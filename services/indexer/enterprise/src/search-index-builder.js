// Search index builder (design §8.1 WP3): drains cimigraph_search_jobs, projects the
// graph's embeddable nodes into bucketed ES parts (§5.1 incremental algorithm),
// verifies visibility, then seals the manifest in one queue-locked transaction
// (§4.2). All external seams (embedding pipeline, embed client, ES writer,
// clock, sleep) are injectable so tests run hermetically.

import { createHash, randomUUID } from 'node:crypto';
import {
  searchIndexQueue,
  lockSearchIndexJob,
  publishSearchManifest,
  reconcileSearch,
  SEARCH_MAX_ATTEMPTS,
  SEARCH_RETRY_DELAYS_MS,
} from './search-index-queue.js';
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
  // Repair plan C: ES content that claims this build's part ids but does
  // not belong to it (wrong kb/graph/source/profile) or lacks the required
  // vectors is corruption, not bad luck — retrying cannot fix it.
  'part_ownership_mismatch',
  'duplicate_node_identity',
  'candidate_missing',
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

// Lexical pre-tokenization (§6.1). Mirrored on the query side by the API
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

function partIdFor(attemptId, bucket, digest) {
  // Repair plan C: part identities are globally unique per attempt — a
  // retried attempt never reuses (and therefore never overwrites) a part
  // that a previous attempt already wrote or published.
  return `pt-${sha256(`${attemptId}\0${bucket}\0${digest}`).slice(0, 32)}`;
}

// Repair plan F.2: the reuse lookup is scoped to THIS graph, profile and
// physical target — never "the newest head for this kb", which could
// silently import a different graph's parts. Only parts referenced by the
// graph's active head manifest (i.e. verified and currently published) and
// still in state 'active' with matching targets are reusable.
export async function priorVerifiedParts(db, { kb, graphId, profileId, targets }) {
  // Repair plan F.2/F.3: the reuse scope is this graph's own verified
  // history — every head the graph ever published, newest first, not just
  // the currently active one. A new revision retires the old head before
  // the worker runs, so requiring state='active' would disable reuse at
  // exactly the moment it should fire. Cross-graph borrowing stays banned:
  // the join is keyed on (kb, graph, profile).
  const rows = await db.query(
    `SELECT mp.bucket_no AS bucket_no, mp.part_id AS part_id, p.digest AS digest,
            p.doc_count AS doc_count, p.target_refs AS target_refs, p.state AS state
     FROM cimigraph_search_heads h
     JOIN cimigraph_search_manifest_parts mp ON mp.manifest_id=h.manifest_id
     JOIN cimigraph_search_parts p ON p.part_id=mp.part_id
     WHERE h.kb_id=? AND h.graph_id=? AND h.profile_id=?
     ORDER BY h.updated DESC`,
    [kb, graphId, profileId],
  );
  const out = new Map();
  for (const row of rows) {
    if (row.state !== 'active') continue;
    let refs;
    try {
      refs = JSON.parse(row.target_refs || '[]');
    } catch {
      refs = null;
    }
    const sameTargets =
      Array.isArray(refs) &&
      refs.length === targets.length &&
      refs.every((r, i) => {
        const t = targets[i];
        return (
          r &&
          t &&
          r.provider === t.provider &&
          r.index === t.index &&
          Number(r.schema_version) === Number(t.schema_version)
        );
      });
    if (!sameTargets) continue;
    // Newest head wins: rows are ordered by head recency, so the first part
    // seen for a bucket is from the graph's most recent verified manifest.
    if (out.has(Number(row.bucket_no))) continue;
    out.set(Number(row.bucket_no), {
      partId: row.part_id,
      digest: row.digest,
      docCount: Number(row.doc_count),
    });
  }
  return out;
}

// Repair plan F.2: vector keys are content addresses — model space (profile,
// dims), template (tokenizer) and the actual inference input (path, node,
// chunk text digest). They never depend on the attempt, so a vector written
// by any earlier build of the same profile is a valid inference cache hit.
function vectorKeyFor({ profileId, dims, pathKey, nodeUid, docDigest }) {
  return sha256(
    `${profileId}\0${dims}\0${SEARCH_PROFILE_TOKENIZER}\0${pathKey}\0${nodeUid}\0${docDigest}`,
  );
}

// Resolve and validate the embedding configuration for this process (repair
// plan B.4): a broken budget/chunk/overlap/dims combination is a process-level
// misconfiguration, not a job failure, so it must surface before any claim.
async function startupConfig(opts) {
  const { pipeline = defaultPipeline, embeddingConfig = null } = opts;
  if (embeddingConfig) return validateEmbeddingConfig(embeddingConfig);
  if (pipeline === defaultPipeline) {
    // Default pipeline in use: validate the merged DEFAULT + env config now.
    return (await resolveEmbeddingConfig()).config;
  }
  return null;
}

export async function runSearchIndexOnce(db, opts = {}) {
  const config = await startupConfig(opts);
  await reconcileSearch(db).catch(() => {});
  const q = searchIndexQueue(db);
  const job = await q.claim();
  if (!job) return { claimed: false };
  // Repair plan D: claiming and execution are separate entry points. The
  // resident indexer claims in the parent process and forks the execution
  // child, so the two processes can never each claim a task.
  return executeSearchIndexJob(db, job, { ...opts, config });
}

// Execute ONE already-claimed task end-to-end (repair plan D). The job row
// must be leased by the caller's own queue claim; this function owns the
// write attempts, the seal transaction and every completion transition.
export async function executeSearchIndexJob(db, job, opts = {}) {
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
    // Pre-resolved configuration (repair plan D): the indexer validates it
    // before claiming and hands it to the forked child via this field.
    config: resolvedConfig = null,
  } = opts;

  // Repair plan B.4: a directly-invoked child still validates before any
  // inference runs; the parent has already checked before the claim.
  const config =
    resolvedConfig ||
    (embeddingConfig
      ? validateEmbeddingConfig(embeddingConfig)
      : pipeline === defaultPipeline
        ? (await resolveEmbeddingConfig()).config
        : null);
  const q = searchIndexQueue(db);

  // Repair plan A2: transient failures schedule the next claim on the
  // database clock — attempt 1 waits 30s, attempt 2 waits 120s, attempt 3 is
  // terminal (failed + next_run IS NULL). Permanent failures never schedule
  // a retry. The stored failure is the redacted code only; raw error text
  // stays in the process log together with the job id.
  // Repair plan C: this attempt's identity. Every part id derives from it,
  // so a retry after a lost lease produces entirely fresh candidates and
  // can never overwrite a published part.
  let attemptId = null;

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
        (async () => {
          // Repair plan C: this attempt's candidates die with it — the next
          // attempt registers fresh parts, so the old ones are marked for
          // the collector (reconcileSearch) to reclaim from ES.
          if (attemptId) {
            await tx(
              `UPDATE cimigraph_search_parts SET state='abandoned' WHERE attempt_id=? AND state='candidate'`,
              [attemptId],
            ).catch(() => {});
          }
          return q.complete(tx, job, 'failed', { failure, retryDelayMs: retryable ? backoff : null });
        })(),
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

    attemptId = randomUUID();

    // Pass 1 (repair plan F.1): project every embeddable node into
    // per-bucket file groups as inference inputs — no model calls yet.
    const bucketFiles = new Map(); // bucket -> Map(pathKey -> file)
    const projection = await projectGraph(db, job, {
      pipeline,
      buckets,
      bucketFiles,
      config,
      reader,
      dims: resolvedIdentity.dimensions,
    });

    // Pass 2 (repair plan F.1): assign per-attempt part identities. The part
    // digest is content-addressed over the full record skeleton (path, node
    // uid, chunk ordinal, input digest, vector key), so two builds of the
    // same graph content produce the same digest and reuse becomes possible
    // without trusting file-level summaries alone.
    const parts = [];
    for (const [bucket, files] of [...bucketFiles.entries()].sort((a, b) => a[0] - b[0])) {
      const digestInput = [...files.values()]
        .flatMap((f) =>
          f.records.map(
            (r) => `${f.pathKey}\0${r.nodeUid}\0${r.chunkOrdinal}\0${r.docDigest}\0${r.vectorKey}`,
          ),
        )
        .sort()
        .join('\n');
      const digest = sha256(digestInput);
      let fileCount = 0;
      for (const file of files.values()) {
        // Captured before any reuse truncation: the seal writes file rows
        // from these counts after the heavy record data is released.
        file.chunkCount = file.records.length;
        fileCount += 1;
      }
      parts.push({
        bucketNo: bucket,
        partId: partIdFor(attemptId, bucket, digest),
        digest,
        files,
        docCount: 0,
        reused: false,
        fileCount,
      });
    }
    finalizeRecords(parts, { profileId: job.profile_id, dims: resolvedIdentity.dimensions });

    // Pass 2b (repair plan F.2): decide reuse against this graph's verified
    // prior parts — same bucket, same full-skeleton digest, same physical
    // targets. A reused part keeps its published identity: no ES write, no
    // inference, no re-registration; the new manifest simply references it.
    // Parts are immutable, so referencing is safe even if this attempt
    // later fails — the old manifest still pins the part until GC sees no
    // reference at all.
    const prior = await priorVerifiedParts(db, {
      kb: job.kb_id,
      graphId: job.graph_id,
      profileId: job.profile_id,
      targets,
    });
    let reusedParts = 0;
    let reusedDocs = 0;
    let reusedVectors = 0;
    let modelInputs = 0;
    for (const part of parts) {
      const hit = prior.get(part.bucketNo);
      if (!hit || hit.digest !== part.digest) continue;
      part.reused = true;
      part.partId = hit.partId;
      part.docCount = hit.docCount;
      part.expectedDocIds = null;
      part.chunks = [];
      // Release the heavy record data: nothing downstream needs a reused
      // part's chunks (per-bucket streaming keeps memory to the working set).
      for (const file of part.files.values()) file.records = [];
      reusedParts += 1;
      reusedDocs += hit.docCount || 0;
    }
    for (const part of parts) {
      if (part.reused) continue;
      const chunks = [];
      for (const file of part.files.values()) for (const record of file.records) chunks.push(record);
      const expectedDocIds = chunks.map((c) => c.id);
      // Repair plan C: duplicate document ids mean two graph nodes collapsed
      // onto the same identity — a silent overwrite in ES. Fail permanently.
      if (new Set(expectedDocIds).size !== expectedDocIds.length) {
        const result = await fail('duplicate_node_identity');
        return { ...result, parts, projection };
      }
      part.chunks = chunks;
      part.docCount = chunks.length;
      part.expectedDocIds = expectedDocIds;
      part.docDigest = sha256([...expectedDocIds].sort().join('\n'));
    }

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
    // in Pass 3, so measure from the file groups themselves; reused parts
    // already released their records, so use the captured chunk counts).
    const recordTotal = [...bucketFiles.values()].reduce(
      (n, files) => n + [...files.values()].reduce((m, f) => m + (f.chunkCount ?? f.records.length), 0),
      0,
    );
    if (recordTotal === 0 && projection.nodesSeen > 0 && excludedTotal !== projection.nodesSeen) {
      const result = await fail('empty_projection');
      return { ...result, parts, projection };
    }

    // Repair plan C.1: register every candidate part in PostgreSQL BEFORE
    // any ES write — graph, source, profile, physical targets, attempt
    // identity and the expected document digest all become inspectable
    // while the write is still in flight. Only this attempt may re-send its
    // own candidates (idempotent ON CONFLICT DO NOTHING); a lost lease
    // produces a new attempt with fresh ids. The transaction also locks and
    // records the current head as the expected predecessor for the swap.
    let expectedHeadManifest = null;
    await db.transaction(async (tx) => {
      await lockSearchIndexJob(db, tx, job);
      await tx(
        'SELECT storage_id FROM cimigraph_graphs WHERE kb_id=? AND graph_id=? AND revision=?' +
          (db.driver === 'postgres' ? ' FOR UPDATE' : ''),
        [job.kb_id, job.graph_id, job.revision],
      ).then(([graph]) => {
        if (!graph || graph.storage_id !== job.storage_id) {
          const err = new ApiError(409, 'Graph revision is no longer active');
          err.code = 'graph_revision_lost';
          throw err;
        }
      });
      const [head] = await tx(
        'SELECT manifest_id FROM cimigraph_search_heads WHERE kb_id=? AND graph_id=? AND profile_id=?' +
          (db.driver === 'postgres' ? ' FOR UPDATE' : ''),
        [job.kb_id, job.graph_id, job.profile_id],
      );
      expectedHeadManifest = head ? head.manifest_id : null;
      for (const part of [...parts].sort((a, b) => (a.partId < b.partId ? -1 : 1))) {
        if (part.reused) continue; // already registered and active
        await tx(
          `INSERT INTO cimigraph_search_parts(part_id,kb_id,graph_id,profile_id,bucket_no,digest,target_refs,state,
             doc_count,attempt_id,expected_docs,doc_digest)
           VALUES (?,?,?,?,?,?,?,'candidate',0,?,?,?)
           ON CONFLICT(part_id) DO NOTHING`,
          [
            part.partId,
            job.kb_id,
            job.graph_id,
            job.profile_id,
            part.bucketNo,
            part.digest,
            JSON.stringify(targets),
            attemptId,
            part.docCount,
            part.docDigest,
          ],
        );
      }
    });

    // Pass 3 (repair plan F.1): per bucket — backfill missing vectors, write,
    // confirm per item, renew the lease between parts; a requested cancel
    // aborts before each part. Reused parts skip straight to their already
    // measured doc count.
    let verifiedTotal = reusedDocs;
    for (const part of parts) {
      const cancelled = await cancelRequested(db, job);
      if (cancelled) {
        await db.transaction(async (tx) => {
          await tx(
            `UPDATE cimigraph_search_parts SET state='abandoned' WHERE attempt_id=? AND state='candidate'`,
            [attemptId],
          );
          await q.complete(tx, job, 'cancelled', {});
        });
        return { claimed: true, state: 'cancelled', parts };
      }
      if (part.reused) {
        // F.3 verification for a reused part is its part row: the digest
        // matched the full record skeleton, so the published doc set is by
        // construction the one this build would have written.
        part.docCount = part.docCount || 0;
        continue;
      }
      // F.1 backfill: cached inference first (same model space + input, any
      // earlier part of this kb/profile), then live embedding for the rest.
      const missing = part.chunks.filter((c) => !c.vector);
      if (missing.length) {
        const keys = [...new Set(missing.map((c) => c.vectorKey))];
        const cached = await writer.readVectorsByKeys(keys, {
          kbId: job.kb_id,
          profileId: job.profile_id,
        });
        const toEmbed = [];
        for (const chunk of missing) {
          const hit = cached.get(chunk.vectorKey);
          if (hit && hit.vector) {
            chunk.vector = hit.vector;
            reusedVectors += 1;
          } else {
            toEmbed.push(chunk);
          }
        }
        if (toEmbed.length) {
          await touchLease(q, job, { stage: 'embedding', verified: verifiedTotal });
          for (let i = 0; i < toEmbed.length; i += batchSize) {
            const batch = toEmbed.slice(i, i + batchSize);
            let vectors = null;
            try {
              vectors = await embed(batch.map((c) => c.inferenceText));
            } catch (err) {
              const wrapped = new Error(`embedding failure: ${err.message}`);
              wrapped.code = 'embedding_failure';
              throw wrapped;
            }
            batch.forEach((chunk, j) => {
              chunk.vector = vectors && vectors[j] ? vectors[j] : null;
            });
            modelInputs += batch.length;
          }
        }
      }
      const outcome = await writePartWithRetry(writer, part, part.chunks, {
        batchSize,
        writeAttempts,
        sleep,
      });
      if (outcome.error) {
        const result = await fail(outcome.error);
        return { ...result, parts };
      }
      // Repair plan C.2: per-item confirmation — refresh, strict count,
      // the exact document-id set, ownership fields and required vectors,
      // with a MEASURED verified count (never the expected count).
      const confirmation = await writer.confirmPartContents({
        partId: part.partId,
        expectedDocIds: part.expectedDocIds,
        kbId: job.kb_id,
        graphId: job.graph_id,
        sourceId: job.source_id,
        profileId: job.profile_id,
        dims: resolvedIdentity.dimensions,
      });
      const corruption = confirmation.problems.filter(
        (p) => p.kind === 'ownership' || p.kind === 'vector' || p.kind === 'unexpected',
      );
      if (corruption.length) {
        log(
          `search job ${job.job_id} part ${part.partId} ownership corruption: ` +
            corruption.map((p) => p.detail).join('; '),
        );
        const result = await fail('part_ownership_mismatch');
        return { ...result, parts };
      }
      if (!confirmation.verified) {
        const result = await fail('visibility_mismatch');
        return { ...result, parts };
      }
      verifiedTotal += confirmation.verifiedCount;
      part.docCount = confirmation.verifiedCount;
      await touchLease(q, job, { stage: 'writing', verified: verifiedTotal });
      // F.1 per-bucket streaming: the part is confirmed, so its heavy record
      // data can go — the seal only needs the captured file chunk counts.
      part.chunks = null;
      for (const file of part.files.values()) file.records = [];
    }

    // Pass 4: seal — one SHORT transaction (no external calls inside):
    // re-validate the lease, lock the head, verify it still equals the
    // registration-time expectation, activate exactly this attempt's
    // candidates, write the file rows, publish the manifest with the
    // measured verified count, and complete the task.
    const totalDocs = parts.reduce((n, p) => n + p.docCount, 0);
    const manifestId = `mf-${randomUUID()}`;
    let sealed = false;
    let superseded = false;
    try {
      await db.transaction(async (tx) => {
        await lockSearchIndexJob(db, tx, job);
        const [head] = await tx(
          'SELECT manifest_id FROM cimigraph_search_heads WHERE kb_id=? AND graph_id=? AND profile_id=?' +
            (db.driver === 'postgres' ? ' FOR UPDATE' : ''),
          [job.kb_id, job.graph_id, job.profile_id],
        );
        const headManifest = head ? head.manifest_id : null;
        if (headManifest !== expectedHeadManifest) {
          // Repair plan C.3: R3 pre-empted this attempt's swap. R2 ends
          // superseded — never failed, never retried — and its candidates
          // are abandoned for the collector.
          const err = new ApiError(409, 'Search head changed unexpectedly');
          err.code = 'search_head_superseded';
          throw err;
        }
        for (const part of [...parts].sort((a, b) => (a.partId < b.partId ? -1 : 1))) {
          if (part.reused) continue; // already active; the manifest just references it
          const rows = await tx(
            `UPDATE cimigraph_search_parts SET state='active',doc_count=?,target_refs=?,delete_after=NULL
             WHERE part_id=? AND attempt_id=? AND state='candidate' RETURNING part_id`,
            [part.docCount, JSON.stringify(targets), part.partId, attemptId],
          );
          if (!rows.length) {
            // A candidate that vanished or was claimed by a foreign attempt
            // cannot be activated — the build never claimed what it sealed.
            const err = new ApiError(409, `candidate part ${part.partId} missing or foreign`);
            err.code = 'candidate_missing';
            throw err;
          }
          for (const file of part.files.values()) {
            await tx(
              `INSERT INTO cimigraph_search_files(part_id,path_key,blob_oid,symbol_digest,input_digest,chunk_count)
               VALUES (?,?,?,?,?,?)
               ON CONFLICT(part_id,path_key) DO UPDATE SET input_digest=EXCLUDED.input_digest,
                 chunk_count=EXCLUDED.chunk_count,symbol_digest=EXCLUDED.symbol_digest`,
              [part.partId, file.pathKey, file.blobOid, file.symbolDigest, file.inputDigest, file.chunkCount],
            );
          }
        }
        await publishSearchManifest(db, tx, {
          kb: job.kb_id,
          graphId: job.graph_id,
          revision: job.revision,
          profileId: job.profile_id,
          manifestId,
          attemptId,
          expectedChunks: totalDocs,
          // Repair plan C.2: the measured count from per-item confirmation,
          // never the expected value standing in for a measurement.
          verifiedChunks: verifiedTotal,
          parts: parts.map((p) => ({ bucketNo: p.bucketNo, partId: p.partId })),
          expectedHeadManifest,
        });
        await q.complete(tx, job, 'succeeded');
      });
      sealed = true;
    } catch (sealError) {
      if (sealError && sealError.code === 'search_head_superseded') {
        await db.transaction(async (tx) => {
          await tx(
            `UPDATE cimigraph_search_parts SET state='abandoned' WHERE attempt_id=? AND state='candidate'`,
            [attemptId],
          );
          await q.complete(tx, job, 'superseded', {});
        });
        superseded = true;
      } else {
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
    }
    if (superseded)
      return {
        claimed: true,
        state: 'superseded',
        parts: parts.map((p) => ({
          bucketNo: p.bucketNo, partId: p.partId, docs: p.docCount, reused: false,
        })),
      };
    if (sealed)
      return {
        claimed: true,
        state: 'succeeded',
        manifestId,
        totalDocs,
        projection,
        // Repair plan F.4 counters: whole-part reuse, cached vectors and live
        // model inputs — the incremental efficiency evidence.
        reuse: { reusedParts, reusedDocs, reusedVectors, modelInputs },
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
      log(`search job ${job.job_id} aborted: lease lost (${err.code ? err.code + ': ' : ''}${err.message})`);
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
// policy in runSearchIndexOnce decides publishability from these counts.
// Repair plan F.1: pass one of the four-step build — compute the inference
// inputs only. No embedding happens here: records carry their inference
// text, input digest and content-addressed vector key, so the reuse pass can
// decide what actually needs inference before any model call.
async function projectGraph(db, job, { pipeline, buckets, bucketFiles, config, reader, dims }) {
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
      pieces.forEach((piece, i) => {
        const docDigest = sha256(piece.text);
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
          vectorKey: vectorKeyFor({
            profileId: job.profile_id,
            dims,
            pathKey,
            nodeUid: key(node.id),
            docDigest,
          }),
          docDigest,
          // Repair plan F.1: the actual inference input is retained so the
          // backfill pass can embed exactly the chunks with no cached vector.
          inferenceText: piece.text,
          vector: null,
        });
        file.textAcc.push(piece.text);
      });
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
        // Repair plan F.2: the vector key is content-addressed and was
        // already computed during projection; re-deriving it here would only
        // drift from the reuse pass.
        if (!record.vectorKey) {
          record.vectorKey = vectorKeyFor({
            profileId,
            dims,
            pathKey: record.pathKey,
            nodeUid: record.nodeUid,
            docDigest: record.docDigest,
          });
        }
      }
    }
  }
}
