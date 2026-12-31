// Search worker (design §8.1 WP3): drains cimigraph_search_jobs, projects the
// graph's embeddable nodes into bucketed ES parts (§5.1 incremental algorithm),
// verifies visibility, then seals the manifest in one queue-locked transaction
// (§4.2). All external seams (embedding pipeline, embed client, ES writer,
// clock, sleep) are injectable so tests run hermetically.

import { createHash, randomUUID } from 'node:crypto';
import {
  searchQueue,
  lockSearchJob,
  publishSearchManifest,
  reconcileSearch,
  SEARCH_MAX_ATTEMPTS,
  SEARCH_RETRY_DELAYS_MS,
} from './search-queue.js';
import { createEsWriter, esDocId } from './es-writer.js';
import { ApiError } from './api-error.js';
import {
  GRAPH_READER_PERMANENT_FAILURES,
  iterateGraphRecords,
  key,
  nodeIdentity,
  openGraph,
} from './graph-reader.js';

// Failures that another claim of the same task cannot fix: no retry is
// scheduled, the task goes terminal immediately (repair plan A2).
const PERMANENT_FAILURES = new Set([
  'permanent_write_error',
  'profile_mismatch',
  'unsupported_source',
  'commit_unavailable',
  'empty_projection',
  'pipeline_no_output',
  'schema_mismatch',
  ...GRAPH_READER_PERMANENT_FAILURES,
]);

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export const SEARCH_PROFILE_TOKENIZER = 'lex-v1';
export const SEARCH_PROFILE_CHUNK_VER = 'v1';
export const SEARCH_PROFILE_ANALYZER_VER = 'v1';
export const SEARCH_PROFILE_POLICY_VER = 'v1';

const LANG_BY_EXT = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  py: 'python', pyi: 'python', go: 'go', java: 'java', rs: 'rust',
  c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', hpp: 'cpp', cxx: 'cpp',
  cs: 'csharp', rb: 'ruby', php: 'php', kt: 'kotlin', swift: 'swift',
  scala: 'scala', sql: 'sql', sh: 'shell', bash: 'shell',
  yml: 'yaml', yaml: 'yaml', json: 'json', md: 'markdown', txt: 'text',
};

const TEST_PATH_RE = /(^|\/)(test|tests|__tests__|__mocks__|spec|specs)(\/|$)|\.(test|spec)\.[a-z]+$|(^|\/)_[a-z0-9_.]+\.(ts|js|py)$/i;

export function stableHash(s) {
  return parseInt(sha256(s).slice(0, 8), 16);
}

export function normalizePathKey(filePath) {
  return String(filePath || '')
    .replace(/\\/g, '/')
    .replace(/^[a-z]:/i, '')
    .replace(/^\/+/, '')
    .split('/')
    .filter((p) => p && p !== '.')
    // Git paths keep their case (repair plan B.3): A.ts and a.ts are
    // distinct files in the index, matching the graph projection.
    .join('/');
}

export function bucketFor(pathKey, buckets) {
  return stableHash(pathKey) % buckets;
}

export function languageFor(filePath) {
  const ext = String(filePath || '').split('.').pop().toLowerCase();
  return LANG_BY_EXT[ext] || 'other';
}

export function isTestPath(filePath) {
  return TEST_PATH_RE.test(String(filePath || ''));
}

// Lexical pre-tokenization (§6.1). Mirrored on the query side by the backend
// retrieval module — keep in sync: NFKC + lowercase; ASCII identifier/number
// runs; CJK runs of length <= 3 emit unigrams, longer runs emit bigrams.
export function lexicalTerms(text) {
  if (!text) return [];
  const norm = String(text).normalize('NFKC').toLowerCase();
  const out = new Set();
  for (const token of norm.match(/[a-z][a-z0-9_$]*|[0-9]+/g) || []) out.add(token);
  for (const run of norm.match(/[\u4e00-\u9fff]+/g) || []) {
    if (run.length <= 3) {
      for (const ch of run) out.add(ch);
    } else {
      for (let i = 0; i + 1 < run.length; i += 1) out.add(run.slice(i, i + 2));
    }
  }
  return [...out].slice(0, 512);
}

// Repair plan B.4: the embedding configuration is resolved by merging the
// compiled retrieval module's DEFAULT_EMBEDDING_CONFIG with explicit
// overrides, then validated at startup — input budget, chunk size, overlap
// and dimensions must be sane before any job is claimed.
export function validateEmbeddingConfig(config) {
  const positiveInt = (name) => {
    const value = config?.[name];
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new ApiError(500, `invalid embedding config: ${name} must be a positive integer`);
    }
  };
  positiveInt('maxInputChars');
  positiveInt('dimensions');
  positiveInt('maxSnippetLength');
  positiveInt('chunkSize');
  positiveInt('maxDescriptionLength');
  const overlap = config.overlap;
  if (!Number.isSafeInteger(overlap) || overlap < 0 || overlap >= config.chunkSize) {
    throw new ApiError(500, 'invalid embedding config: overlap must be in [0, chunkSize)');
  }
  if (config.modelId != null && typeof config.modelId !== 'string') {
    throw new ApiError(500, 'invalid embedding config: modelId must be a string');
  }
  return config;
}

export async function resolveEmbeddingConfig(overrides = {}) {
  const mod = await import('../../cimigraph/dist/core/retrieval/index.js');
  const merged = {
    ...mod.DEFAULT_EMBEDDING_CONFIG,
    ...(process.env.CIMIGRAPH_EMBEDDING_MODEL
      ? { modelId: process.env.CIMIGRAPH_EMBEDDING_MODEL }
      : {}),
    ...overrides,
  };
  return { mod, config: validateEmbeddingConfig(merged) };
}

async function* defaultPipeline(node, { config } = {}) {
  const mod = await import('../../cimigraph/dist/core/retrieval/index.js');
  yield* mod.iterateEmbeddingInputs(node, config ?? mod.DEFAULT_EMBEDDING_CONFIG);
}

async function defaultEmbed(texts) {
  const mod = await import('../../cimigraph/dist/core/retrieval/index.js');
  return mod.httpEmbed(texts);
}

async function defaultIdentity() {
  const mod = await import('../../cimigraph/dist/core/retrieval/index.js');
  return mod.resolveEmbeddingIdentity();
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function intEnv(name, fallback) {
  const raw = process.env[name];
  const parsed = raw === undefined || raw === '' ? NaN : Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export async function ensureSearchProfile(db, { profileId, identity, targets, tokenizer }) {
  const digest = identity.model;
  const existing = await db.query(
    'SELECT profile_id,model_digest,dims,targets FROM cimigraph_search_profiles WHERE profile_id=?',
    [profileId],
  );
  if (existing.length) {
    const row = existing[0];
    if (row.model_digest !== digest || row.dims !== identity.dimensions) {
      const err = new Error(
        `search profile '${profileId}' pins model ${row.model_digest}/${row.dims}d, engine is ${digest}/${identity.dimensions}d`,
      );
      err.code = 'profile_mismatch';
      throw err;
    }
    return { profileId, reused: true };
  }
  await db.query(
    `INSERT INTO cimigraph_search_profiles(profile_id,kb_id,model_digest,dims,metric,tokenizer,
       prompt_ver,chunk_ver,analyzer_ver,policy_ver,targets,created,retired)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL)`,
    [
      profileId,
      identity.kbId || null,
      digest,
      identity.dimensions,
      'cosine',
      tokenizer,
      String(identity.promptVer || 'v1'),
      SEARCH_PROFILE_CHUNK_VER,
      SEARCH_PROFILE_ANALYZER_VER,
      SEARCH_PROFILE_POLICY_VER,
      JSON.stringify(targets),
      Date.now(),
    ],
  );
  return { profileId, reused: false };
}

// §5.1: prior parts of the most recent manifest for kb+profile. The newest
// 'stale' head (a newer revision was just published over it) is still the
// right reuse candidate — its parts live in ES and can be shared; only
// 'retired' (switch-off/profile switch) fully withdraws them.
export async function priorParts(db, kb, profileId) {
  const [head] = await db.query(
    `SELECT manifest_id FROM cimigraph_search_heads
     WHERE kb_id=? AND profile_id=? AND state IN ('active','stale')
     ORDER BY updated DESC LIMIT 1`,
    [kb, profileId],
  );
  if (!head) return new Map();
  const rows = await db.query(
    `SELECT mp.bucket_no AS bucket_no, mp.part_id AS part_id, p.digest AS digest, p.doc_count AS doc_count
     FROM cimigraph_search_manifest_parts mp
     JOIN cimigraph_search_parts p ON p.part_id=mp.part_id
     WHERE mp.manifest_id=?`,
    [head.manifest_id],
  );
  const out = new Map();
  for (const row of rows) {
    out.set(Number(row.bucket_no), {
      partId: row.part_id,
      digest: row.digest,
      docCount: Number(row.doc_count),
    });
  }
  return out;
}

function partIdFor(kb, profileId, bucket, digest) {
  return `pt-${sha256(`${kb}\0${profileId}\0${bucket}\0${digest}`).slice(0, 32)}`;
}

export async function runSearchOnce(db, opts = {}) {
  const {
    esUrl = process.env.CIMIGRAPH_SEARCH_ES_URL || 'http://127.0.0.1:9200',
    esIndex = process.env.CIMIGRAPH_SEARCH_ES_INDEX || 'cimigraph-code',
    esApiKey = process.env.CIMIGRAPH_SEARCH_ES_API_KEY || '',
    buckets = intEnv('CIMIGRAPH_SEARCH_BUCKETS', 256),
    batchSize = intEnv('CIMIGRAPH_SEARCH_BATCH', 200),
    writeAttempts = intEnv('CIMIGRAPH_SEARCH_WRITE_ATTEMPTS', 4),
    schemaVersion = 1,
    pipeline = defaultPipeline,
    embed = defaultEmbed,
    identity = null,
    fetchImpl = fetch,
    clock = Date.now,
    sleep = defaultSleep,
    log = (...args) => console.error(...args),
    writer: injectedWriter = null,
    // Repair plan B: reader knobs (page batch size, node budget, injected
    // page reader for the neo4j backend) and the merged embedding config.
    reader = {},
    embeddingConfig = null,
  } = opts;

  // Repair plan B.4: validate the inference configuration at startup, before
  // any job is claimed — a broken budget/chunk/overlap/dims combination is a
  // process-level misconfiguration, not a job failure.
  let config = null;
  if (embeddingConfig) config = validateEmbeddingConfig(embeddingConfig);
  else if (pipeline === defaultPipeline) {
    // Default pipeline in use: validate the merged DEFAULT + env config now.
    config = (await resolveEmbeddingConfig()).config;
  }

  await reconcileSearch(db).catch(() => {});
  const q = searchQueue(db);
  const job = await q.claim();
  if (!job) return { claimed: false };

  // Repair plan A2: transient failures schedule the next claim on the
  // database clock — attempt 1 waits 30s, attempt 2 waits 120s, attempt 3 is
  // terminal (failed + next_run IS NULL). Permanent failures never schedule
  // a retry. The stored failure is the redacted code only; raw error text
  // stays in the process log together with the job id.
  const fail = async (failure) => {
    const attempt = Number(job.attempt) || 1;
    const permanent = PERMANENT_FAILURES.has(failure);
    const backoff = SEARCH_RETRY_DELAYS_MS[attempt - 1];
    const retryable = !permanent && attempt < SEARCH_MAX_ATTEMPTS && backoff != null;
    let row = null;
    try {
      // retryDelayMs anchors the backoff to clock_timestamp() inside the
      // completion transaction, so a skewed worker clock cannot starve or
      // accelerate the retry.
      row = await db.transaction((tx) =>
        q.complete(tx, job, 'failed', { failure, retryDelayMs: retryable ? backoff : null }),
      );
    } catch (writeBack) {
      // Repair plan A1: the write-back itself failed. Record a redacted
      // error plus the job id, then re-read the row — if the update
      // committed but the receipt was lost, the row already holds the
      // intended state and the task stays where it is; otherwise the row
      // is no longer ours and reconciliation owns its next state.
      log(`search job ${job.job_id} failure write-back error: ${writeBack.code || 'write_back_error'}`);
      const [current] = await db
        .query('SELECT state,next_run,owner FROM cimigraph_search_jobs WHERE job_id=?', [job.job_id])
        .catch(() => []);
      const settled =
        current &&
        (current.state === 'failed' || current.state === 'cancelled' || current.state === 'superseded') &&
        (!retryable || current.next_run != null);
      if (!settled) {
        log(
          `search job ${job.job_id} lease lost during failure write-back; ` +
            `state=${current ? current.state : 'gone'}`,
        );
      }
    }
    return {
      claimed: true,
      state: retryable ? 'retry_scheduled' : 'failed',
      failure,
      nextRun: row ? row.next_run : null,
    };
  };

  try {
    const engineIdentity = identity
      ? await identity()
      : await defaultIdentity();
    const resolvedIdentity = { ...engineIdentity, kbId: job.kb_id };
    const targets = [{ provider: 'elasticsearch', index: esIndex, schema_version: schemaVersion }];
    const writer = injectedWriter || createEsWriter({ baseUrl: esUrl, index: esIndex, apiKey: esApiKey, fetchImpl });

    const profile = await ensureSearchProfile(db, {
      profileId: job.profile_id,
      identity: resolvedIdentity,
      targets,
      tokenizer: SEARCH_PROFILE_TOKENIZER,
    });
    await writer.ensureSchema({ dims: resolvedIdentity.dimensions });

    const checkpoint = job.checkpoint ? JSON.parse(job.checkpoint) : {};
    const writtenParts = new Set(checkpoint.writtenParts || []);
    const prior = await priorParts(db, job.kb_id, job.profile_id);

    // Pass 1: project every embeddable node into per-bucket file groups.
    const bucketFiles = new Map(); // bucket -> Map(pathKey -> file)
    const projection = await projectGraph(db, job, {
      pipeline,
      embed,
      buckets,
      bucketFiles,
      config,
      reader,
    });

    // Pass 2: per bucket decide reuse vs write.
    const parts = [];
    for (const [bucket, files] of [...bucketFiles.entries()].sort((a, b) => a[0] - b[0])) {
      const digestInput = [...files.values()]
        .map((f) => `${f.pathKey}\0${f.inputDigest}`)
        .sort()
        .join('\n');
      const digest = sha256(digestInput);
      const priorPart = prior.get(bucket);
      if (priorPart && priorPart.digest === digest && !writtenParts.has(priorPart.partId)) {
        parts.push({
          bucketNo: bucket,
          partId: priorPart.partId,
          digest,
          files,
          docCount: priorPart.docCount,
          reused: true,
          write: false,
        });
        continue;
      }
      parts.push({
        bucketNo: bucket,
        partId: partIdFor(job.kb_id, job.profile_id, bucket, digest),
        digest,
        files,
        docCount: 0,
        reused: false,
        write: true,
      });
    }
    finalizeRecords(parts, { profileId: job.profile_id, dims: resolvedIdentity.dimensions });

    // Repair plan B.2: the chunker must emit at least one input for every
    // node it accepts — a file node with zero chunks is a silent drop and a
    // hard, permanent failure.
    if (projection.excluded.no_chunks > 0) {
      const result = await fail('pipeline_no_output');
      return { ...result, parts, projection };
    }
    // Repair plan B.2: zero-document publishing is allowed only when the
    // graph is itself empty, or when every single node has an explicit
    // structural exclusion (no usable file path). Anything else means
    // records were dropped without explanation and nothing is sealed.
    const excludedTotal = Object.values(projection.excluded).reduce((n, c) => n + c, 0);
    // Count records on the current projection (docCount is only finalized
    // in Pass 3, so measure from the file groups themselves).
    const recordTotal = [...bucketFiles.values()].reduce(
      (n, files) => n + [...files.values()].reduce((m, f) => m + f.records.length, 0),
      0,
    );
    if (recordTotal === 0 && projection.nodesSeen > 0 && excludedTotal !== projection.nodesSeen) {
      const result = await fail('empty_projection');
      return { ...result, parts, projection };
    }

    // Pass 3: write new parts with bounded retries; check cancellation between parts.
    for (const part of parts) {
      if (!part.write) continue;
      const chunks = [];
      for (const file of part.files.values()) {
        for (const record of file.records) chunks.push(record);
      }
      part.docCount = chunks.length;
      if (writtenParts.has(part.partId)) continue;
      const cancelled = await cancelRequested(db, job);
      if (cancelled) {
        await db.transaction((tx) => q.complete(tx, job, 'cancelled', {}));
        return { claimed: true, state: 'cancelled', parts };
      }
      const outcome = await writePartWithRetry(writer, part, chunks, {
        batchSize,
        writeAttempts,
        sleep,
      });
      if (outcome.error) {
        const result = await fail(outcome.error);
        return { ...result, parts };
      }
      const visible = await writer.verifyVisible(part.partId, part.docCount);
      if (!visible.visible) {
        const result = await fail('visibility_mismatch');
        return { ...result, parts };
      }
      writtenParts.add(part.partId);
      await touchLease(q, job, { writtenParts: [...writtenParts] });
    }

    // Pass 4: seal — parts/files rows plus the manifest under the queue lock.
    const totalDocs = parts.reduce((n, p) => n + p.docCount, 0);
    const manifestId = `mf-${randomUUID()}`;
    let sealed = false;
    try {
      await db.transaction(async (tx) => {
        await lockSearchJob(db, tx, job);
        for (const part of parts) {
          await tx(
            `INSERT INTO cimigraph_search_parts(part_id,kb_id,graph_id,profile_id,bucket_no,digest,target_refs,state,doc_count)
             VALUES (?,?,?,?,?,?,?,?,?)
             ON CONFLICT(part_id) DO UPDATE SET state='active',digest=EXCLUDED.digest,
               doc_count=EXCLUDED.doc_count,target_refs=EXCLUDED.target_refs,delete_after=NULL`,
            [
              part.partId,
              job.kb_id,
              job.graph_id,
              job.profile_id,
              part.bucketNo,
              part.digest,
              JSON.stringify(targets),
              'active',
              part.docCount,
            ],
          );
          for (const file of part.files.values()) {
            await tx(
              `INSERT INTO cimigraph_search_files(part_id,path_key,blob_oid,symbol_digest,input_digest,chunk_count)
               VALUES (?,?,?,?,?,?)
               ON CONFLICT(part_id,path_key) DO UPDATE SET input_digest=EXCLUDED.input_digest,
                 chunk_count=EXCLUDED.chunk_count,symbol_digest=EXCLUDED.symbol_digest`,
              [part.partId, file.pathKey, file.blobOid, file.symbolDigest, file.inputDigest, file.records.length],
            );
          }
        }
        await publishSearchManifest(db, tx, {
          kb: job.kb_id,
          graphId: job.graph_id,
          revision: job.revision,
          profileId: job.profile_id,
          manifestId,
          expectedChunks: totalDocs,
          verifiedChunks: totalDocs,
          parts: parts.map((p) => ({ bucketNo: p.bucketNo, partId: p.partId })),
        });
        await q.complete(tx, job, 'succeeded');
      });
      sealed = true;
    } catch (sealError) {
      // Repair plan A4: a lost PG commit receipt is re-verified by job,
      // attempt and manifest — a transaction that actually committed keeps
      // its success instead of being reported (and retried) as failed.
      const [row] = await db
        .query('SELECT state,attempt FROM cimigraph_search_jobs WHERE job_id=?', [job.job_id])
        .catch(() => []);
      const committed =
        row &&
        row.state === 'succeeded' &&
        Number(row.attempt) === Number(job.attempt) &&
        (await db
          .query('SELECT manifest_id FROM cimigraph_search_manifests WHERE manifest_id=?', [manifestId])
          .then((r) => r.length > 0)
          .catch(() => false));
      if (committed) {
        log(`search job ${job.job_id} seal receipt lost but commit verified by manifest`);
        sealed = true;
      } else {
        throw sealError;
      }
    }
    if (sealed)
      return {
        claimed: true,
        state: 'succeeded',
        manifestId,
        totalDocs,
        projection,
        parts: parts.map((p) => ({
          bucketNo: p.bucketNo, partId: p.partId, docs: p.docCount, reused: p.reused,
        })),
      };
  } catch (err) {
    // Repair plan A4: losing the lease or a requested cancel aborts
    // inference and writes immediately — this process no longer owns the
    // outcome, so no further ES traffic happens on its behalf.
    if (err instanceof ApiError && err.status === 409) {
      // The combined lease/cancel 409 cannot be told apart by message: the
      // row decides. A live cancel bit ends the task cancelled; otherwise
      // this process lost the lease and reconciliation owns the outcome.
      const [row] = await db
        .query('SELECT cancel_requested FROM cimigraph_search_jobs WHERE job_id=?', [job.job_id])
        .catch(() => []);
      if (row && row.cancel_requested) {
        try {
          await db.transaction((tx) => q.complete(tx, job, 'cancelled', {}));
          return { claimed: true, state: 'cancelled' };
        } catch {
          // already revoked by the platform — reconciliation owns it
        }
      }
      log(`search job ${job.job_id} aborted: lease lost`);
      return { claimed: true, state: 'lost_lease' };
    }
    const failure = err && err.code ? err.code : 'internal_error';
    log(`search job ${job.job_id} failed: ${failure}`);
    const result = await fail(failure);
    return { ...result, error: err.message };
  }
}

async function cancelRequested(db, job) {
  const rows = await db.query(
    'SELECT cancel_requested FROM cimigraph_search_jobs WHERE job_id=?',
    [job.job_id],
  );
  return Boolean(rows.length && rows[0].cancel_requested);
}

async function touchLease(q, job, patch) {
  // Repair plan A4: lease loss or a requested cancel aborts the build — the
  // thrown 409 propagates to the run loop, which stops all further inference
  // and ES writes immediately instead of continuing on a dead lease.
  await q.heartbeat(job, patch);
}

async function writePartWithRetry(writer, part, chunks, { batchSize, writeAttempts, sleep }) {
  const pending = [...chunks];
  let confirmedTotal = 0;
  let attempt = 0;
  while (pending.length) {
    const batch = pending.splice(0, batchSize);
    const res = await writer.writeBatch({ partId: part.partId }, batch);
    if (res.permanent && res.permanent.length) {
      const err = new Error(`permanent write errors for part ${part.partId}`);
      err.code = 'permanent_write_error';
      return { error: 'permanent_write_error', detail: res.permanent.slice(0, 5) };
    }
    confirmedTotal += res.confirmed.length;
    if (res.retryable.length) {
      pending.unshift(...res.retryable);
      attempt += 1;
      if (attempt > writeAttempts) {
        return { error: 'write_timeout', detail: `${pending.length} chunks unconfirmed` };
      }
      await sleep(Math.min(8000 * 2 ** (attempt - 1), 30000));
    }
  }
  return { confirmed: confirmedTotal };
}

// Repair plan B.3: clamp a pipeline chunk's line range into the node's own
// bounds (after lineBase conversion) so chunk positions never drift outside
// the symbol they belong to.
function clampChunkLines(piece, node) {
  let startLine = Number.isSafeInteger(piece.startLine) ? piece.startLine : node.startLine;
  let endLine = Number.isSafeInteger(piece.endLine) ? piece.endLine : node.endLine;
  const boundsValid =
    Number.isSafeInteger(node.startLine) &&
    Number.isSafeInteger(node.endLine) &&
    node.endLine >= node.startLine &&
    node.startLine > 0;
  if (boundsValid) {
    startLine = Math.min(Math.max(startLine, node.startLine), node.endLine);
    endLine = Math.min(Math.max(endLine, startLine), node.endLine);
  }
  return { startLine, endLine };
}

// Repair plan B.2/B.3: projects the pinned graph snapshot into per-bucket
// file groups. Exclusions are explicit and counted — a node without a usable
// file path is a recorded exclusion, never a silent drop — and the zero-doc
// policy in runSearchOnce decides publishability from these counts.
async function projectGraph(db, job, { pipeline, embed, buckets, bucketFiles, config, reader }) {
  const open = await openGraph(db, job, reader);
  const projection = {
    nodesSeen: 0,
    excluded: { no_file_path: 0, empty_path_key: 0, no_chunks: 0 },
  };
  for await (const { records } of iterateGraphRecords(db, job, open, reader)) {
    for (const record of records) {
      if (record.type !== 'node') continue;
      const identity = nodeIdentity(record.data, open);
      if (!identity.id) {
        const err = new ApiError(500, 'graph node without id');
        err.code = 'graph_page_corrupt';
        throw err;
      }
      const props = record.data.properties || {};
      const node = {
        ...identity,
        id: identity.id,
        content: props.content ?? record.data.content ?? '',
        classDeclaration: props.classDeclaration ?? record.data.classDeclaration ?? null,
        methodNames: props.methodNames ?? record.data.methodNames ?? null,
        fieldNames: props.fieldNames ?? record.data.fieldNames ?? null,
      };
      projection.nodesSeen += 1;
      if (!node.filePath) {
        projection.excluded.no_file_path += 1;
        continue;
      }
      const pathKey = normalizePathKey(node.filePath);
      if (!pathKey) {
        projection.excluded.empty_path_key += 1;
        continue;
      }
      const bucket = bucketFor(pathKey, buckets);
      let files = bucketFiles.get(bucket);
      if (!files) {
        files = new Map();
        bucketFiles.set(bucket, files);
      }
      let file = files.get(pathKey);
      if (!file) {
        file = {
          pathKey,
          inputDigest: null,
          blobOid: null,
          symbolDigest: null,
          records: [],
          textAcc: [],
          contentAcc: [],
          symbolAcc: [],
        };
        files.set(pathKey, file);
      }
      file.contentAcc.push(node.content || '');
      file.symbolAcc.push(String(node.name || ''));
      const pieces = [];
      for await (const piece of pipeline(node, { config })) pieces.push(piece);
      if (!pieces.length) {
        projection.excluded.no_chunks += 1;
        continue;
      }
      {
      let vectors = null;
      try {
        vectors = await embed(pieces.map((p) => p.text));
      } catch (err) {
        const wrapped = new Error(`embedding failure: ${err.message}`);
        wrapped.code = 'embedding_failure';
        throw wrapped;
      }
      pieces.forEach((piece, i) => {
        const vector = vectors && vectors[i] ? vectors[i] : null;
        file.records.push({
          id: null, // assigned once partId known — see finalize below
          kbId: job.kb_id,
          graphId: job.graph_id,
          sourceId: job.source_id,
          partId: null,
          profileId: job.profile_id,
          // Repair plan B.3: the node UID is the projection key of the
          // original data.id, so hits resolve directly through context and
          // impact lookups against cimigraph_nodes.
          nodeUid: key(node.id),
          nodeKey: `${node.label}:${node.name}`,
          pathKey,
          kind: node.label,
          language: languageFor(node.filePath),
          filePath: node.filePath,
          name: node.name,
          className: node.classDeclaration ? node.classDeclaration.name || null : null,
          signature: null,
          ...clampChunkLines(piece, node),
          chunkOrdinal: i,
          subpartOrdinal: 0,
          isTest: isTestPath(node.filePath),
          contentMode: 'metadata',
          nameExact: node.name,
          nameTerms: lexicalTerms(node.name),
          pathTerms: lexicalTerms(pathKey),
          signatureTerms: [],
          bodyTerms: lexicalTerms(piece.text),
          vectorKey: null,
          docDigest: sha256(piece.text),
          vector,
        });
        file.textAcc.push(piece.text);
      });
      }
      file.inputDigest = sha256(file.textAcc.join('\u0000'));
      file.blobOid = sha256(file.contentAcc.join('\u0000'));
      file.symbolDigest = sha256(file.symbolAcc.join('\u0000'));
    }
  }
  return projection;
}

// Assigns part-scoped ids (doc id + vector key) once partIds are known.
export function finalizeRecords(parts, { profileId, dims }) {
  for (const part of parts) {
    for (const file of part.files.values()) {
      for (const record of file.records) {
        record.partId = part.partId;
        record.id = esDocId(part.partId, record.nodeUid, record.chunkOrdinal, record.subpartOrdinal);
        record.vectorKey = sha256(
          `${profileId}\0${dims}\0${SEARCH_PROFILE_TOKENIZER}\0${record.pathKey}\0${record.nodeUid}\0${record.docDigest}`,
        );
      }
    }
  }
}
