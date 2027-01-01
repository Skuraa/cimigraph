// Search index builder pipeline tests (design §5.1/§7/§9.2): projection into bucketed
// parts, incremental reuse, bounded write retries, permanent-error sealing
// refusal, visibility verification, mid-build cancellation and profile pinning.
// Elasticsearch is faked at the fetch boundary; embedding pipeline and identity
// are injected, so no cimigraph dist build is required to run this file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../src/database.js';
import { ensureSearchIndexJob, publishSearchManifest, searchHead, setSearchEnabled } from '../src/search-index-versions.js';
import { createEsWriter } from '../src/es-writer.js';
import { key } from '../src/projection.js';
import {
  isTestPath,
  lexicalTerms,
  normalizePathKey,
  runSearchIndexOnce,
} from '../src/search-index-builder.js';

const env = { ...process.env, CIMIGRAPH_DRIVER: 'sqlite' };
let db;
let home;

async function applySchema(file) {
  const raw = await readFile(new URL('../../../db-migrate/schema.sql', import.meta.url), 'utf8');
  const sqliteDdl = raw
    .replaceAll(' COLLATE "C"', '')
    // SQLite has no ADD COLUMN IF NOT EXISTS; a fresh database already gets
    // the columns from CREATE TABLE, so the PG-only migration lines are inert.
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('ALTER TABLE '))
    .join('\n')
    .replace(
      /INSERT INTO cimigraph_schema\(version\) SELECT generate_series\(1,10\) ON CONFLICT DO NOTHING;/,
      'INSERT OR IGNORE INTO cimigraph_schema(version) VALUES (1),(2),(3),(4),(5),(6),(7),(8),(9),(10);',
    );
  const handle = new DatabaseSync(file);
  handle.exec(sqliteDdl);
  handle.close();
}

test.before(async () => {
  home = await mkdtemp(join(tmpdir(), 'cimigraph-search-index-builder-test-'));
  const file = join(home, 'registry.sqlite');
  await applySchema(file);
  env.CIMIGRAPH_SQLITE = file;
  db = await openDatabase(env);
});

test.after(async () => {
  await db?.close();
  await rm(home, { recursive: true, force: true });
});

function fakeEs() {
  const state = {
    docs: new Map(),
    calls: [],
    bulkFailures: [],
    countOverride: null,
    mapping: null,
    refreshShards: null,
    mgetOverride: null,
    bulkDropItems: 0,
    onBulk: null,
  };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const path = u.pathname + u.search;
    const method = (init.method || 'GET').toUpperCase();
    const bodyText = String(init.body || '');
    state.calls.push({ method, path });
    const json = (obj, status = 200) => ({ status, text: async () => JSON.stringify(obj) });
    if (method === 'PUT' && u.pathname === '/idx') {
      if (state.mapping) {
        // Second creation attempt: the real engine rejects with
        // resource_already_exists_exception, which sends the builder into the
        // mapping-verification path.
        return json({ error: { type: 'resource_already_exists_exception' } }, 400);
      }
      state.mapping = JSON.parse(bodyText || '{}').mappings || {};
      return json({ acknowledged: true });
    }
    if (method === 'GET' && u.pathname === '/idx/_mapping')
      return json({ idx: { mappings: state.mapping } });
    if (method === 'POST' && u.pathname === '/idx/_bulk') {
      const lines = bodyText.trim().split('\n').map((l) => JSON.parse(l));
      const items = [];
      for (let i = 0; i < lines.length; i += 2) {
        const meta = lines[i];
        const doc = lines[i + 1];
        const fail = state.bulkFailures.shift();
        if (fail) {
          items.push({ index: { _id: meta.index._id, status: fail.status, error: { type: fail.type || 'test_failure' } } });
          continue;
        }
        state.docs.set(meta.index._id, doc);
        items.push({ index: { _id: meta.index._id, status: 201 } });
      }
      if (state.onBulk) await state.onBulk(state);
      if (state.bulkDropItems > 0) items.splice(items.length - state.bulkDropItems, state.bulkDropItems);
      return json({ errors: items.some((it) => it.index.status >= 400), items });
    }
    if (method === 'POST' && u.pathname === '/idx/_refresh') {
      if (state.refreshShards) return json({ _shards: state.refreshShards });
      return json({ _shards: { total: 1, successful: 1 } });
    }
    if (method === 'POST' && u.pathname === '/idx/_search') {
      // Repair plan F.2: vector reuse lookup by content-addressed key.
      const body = JSON.parse(bodyText || '{}');
      const filter = (body.query && body.query.bool && body.query.bool.filter) || [];
      const kb = filter.find((f) => f.term && f.term.kb_id);
      const profile = filter.find((f) => f.term && f.term.profile_id);
      const wanted = filter.find((f) => f.terms && f.terms.vector_key);
      const keys = wanted ? wanted.terms.vector_key : null;
      const hits = [];
      const seen = new Set();
      for (const [id, doc] of state.docs) {
        if (kb && doc.kb_id !== kb.term.kb_id) continue;
        if (profile && doc.profile_id !== profile.term.profile_id) continue;
        if (keys) {
          if (!keys.includes(doc.vector_key) || seen.has(doc.vector_key)) continue;
          seen.add(doc.vector_key);
        }
        hits.push({ _id: id, _source: { vector_key: doc.vector_key, embedding: doc.embedding } });
        if (hits.length >= (body.size || 10)) break;
      }
      return json({ hits: { hits } });
    }
    if (method === 'POST' && u.pathname === '/idx/_mget') {
      const body = JSON.parse(bodyText || '{}');
      if (state.mgetOverride) {
        const overridden = state.mgetOverride(body);
        if (overridden) return json(overridden);
      }
      const docs = (body.ids || []).map((id) => ({
        _id: id,
        found: state.docs.has(id),
        _source: state.docs.get(id),
      }));
      return json({ docs });
    }
    if (method === 'POST' && u.pathname === '/idx/_count') {
      const q = bodyText ? JSON.parse(bodyText) : {};
      const partId = q.query && q.query.term && q.query.term.part_id;
      const n =
        typeof state.countOverride === 'function'
          ? state.countOverride(partId)
          : state.countOverride !== null
            ? state.countOverride
            : [...state.docs.values()].filter((d) => d.part_id === partId).length;
      return json({ count: n });
    }
    return json({ error: `unhandled ${method} ${path}` }, 400);
  };
  return { state, fetchImpl };
}

async function isolate(kb) {
  // Supersede every other knowledge base's live work AND requeueable failed
  // jobs (their fixed next_run is always in the past relative to db time), so
  // claim() deterministically picks this test's own freshly queued job.
  await db.query(
    "UPDATE cimigraph_search_jobs SET state='superseded',lease_until=NULL,owner=NULL,next_run=NULL " +
      "WHERE (state IN ('queued','running') OR (state='failed' AND next_run IS NOT NULL)) AND kb_id<>?",
    [kb],
  );
}

async function seedGraph(kb, gid, revision, storage, nodes, { link = true, lineBase = 1 } = {}) {
  await db.query("INSERT INTO cimigraph_versions(storage_id,expires,backend) VALUES (?,NULL,'sqlite')", [storage]);
  if (link) {
    await db.query(
      'INSERT INTO cimigraph_graphs(kb_id,graph_id,revision,metadata,storage_id) VALUES (?,?,?,?,?)',
      [
        kb,
        gid,
        revision,
        // Repair plan B metadata contract: trusted graphs declare pages,
        // stats and lineBase so the search reader can validate totals.
        JSON.stringify({
          name: 'g',
          indexVersion: 1,
          lineBase,
          pages: 1,
          stats: { nodes: nodes.length, edges: 0 },
        }),
        storage,
      ],
    );
    // Repair plan A.3: only the currently managed source may build, so the
    // builder's graphs carry a cimigraph_sources binding matching queueJob.
    await db.query(
      'INSERT INTO cimigraph_sources(graph_id,kb_id,source_id,git_url,branch) VALUES (?,?,?,?,?)',
      [gid, kb, `src-${gid}`, 'https://example.com/repo.git', 'main'],
    );
  }
  await db.query('INSERT INTO cimigraph_pages(graph_id,page,payload) VALUES (?,?,?)', [
    storage,
    0,
    JSON.stringify(nodes.map((n) => ({ type: 'node', data: n }))),
  ]);
}

const fileNode = (filePath, content, name) => ({
  id: `node:${filePath}:${name || filePath.split('/').pop()}`,
  label: 'File',
  name: name || filePath.split('/').pop(),
  properties: { filePath, content, startLine: 1, endLine: 40 },
});

// Raw seeder for repair plan B reader cases: explicit metadata, explicit
// page payloads, optional backend.
async function seedGraphRaw(kb, gid, revision, storage, meta, pages, { backend = 'sqlite' } = {}) {
  await db.query('INSERT INTO cimigraph_versions(storage_id,expires,backend) VALUES (?,NULL,?)', [
    storage,
    backend,
  ]);
  await db.query(
    'INSERT INTO cimigraph_graphs(kb_id,graph_id,revision,metadata,storage_id) VALUES (?,?,?,?,?)',
    [kb, gid, revision, typeof meta === 'string' ? meta : JSON.stringify(meta), storage],
  );
  await db.query(
    'INSERT INTO cimigraph_sources(graph_id,kb_id,source_id,git_url,branch) VALUES (?,?,?,?,?)',
    [gid, kb, `src-${gid}`, 'https://example.com/repo.git', 'main'],
  );
  for (const [page, payload] of pages)
    await db.query('INSERT INTO cimigraph_pages(graph_id,page,payload) VALUES (?,?,?)', [
      storage,
      page,
      typeof payload === 'string' ? payload : JSON.stringify(payload),
    ]);
}

const trustedMeta = (nodes, pages, { lineBase = 1 } = {}) => ({
  name: 'g',
  indexVersion: 1,
  lineBase,
  pages,
  stats: { nodes, edges: 0 },
});

const pipeline = async function* (node) {
  // Content-sensitive so the digest actually changes when content changes.
  yield { text: `${node.name} lexical body ${node.content ?? ''}`, startLine: 1, endLine: 2 };
};
const embed = async (texts) => texts.map((_, i) => Float32Array.from([i % 4, 1, 2, 3]));
const identity = async () => ({ model: 'model-x', dimensions: 4, provider: 'http:test' });
const fastSleep = async () => {};

const builderOpts = (es, over = {}) => ({
  esUrl: 'http://es.test',
  esIndex: 'idx',
  buckets: 1,
  batchSize: 2,
  pipeline,
  embed,
  identity,
  fetchImpl: es.fetchImpl,
  sleep: fastSleep,
  clock: () => 1700000000000,
  ...over,
});

async function queueJob(kb, gid, rev) {
  return db.transaction((q) =>
    ensureSearchIndexJob(db, q, { kb, graphId: gid, revision: rev, sourceId: `src-${gid}`, indexJobId: `ij-${kb}-${rev}` }),
  );
}

test('projects nodes into parts, seals the manifest and pins the profile', async () => {
  const kb = 'kb-w1';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w1');
  await seedGraph(kb, 'g1', 'r1', '@sw1', [
    fileNode('src/a.ts', 'aaa', 'a.ts'),
    fileNode('src/b.ts', 'bbb', 'b.ts'),
  ]);
  const job = await queueJob(kb, 'g1', 'r1');
  const es = fakeEs();
  const result = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(result.state, 'succeeded');
  assert.equal(result.totalDocs, 2);
  assert.equal(result.parts.length, 1);
  assert.ok(result.parts[0].partId.startsWith('pt-'));
  assert.equal(es.state.docs.size, 2);
  const doc = [...es.state.docs.values()][0];
  assert.equal(doc.kb_id, kb);
  assert.equal(doc.profile_id, 'profile-w1');
  assert.equal(doc.kind, 'File');
  assert.equal(doc.language, 'typescript');
  assert.ok(doc.name_terms.includes('a.ts') || doc.name_terms.includes('ts'));
  assert.ok(doc.body_terms.includes('lexical'));
  assert.deepEqual(doc.embedding, [0, 1, 2, 3].map(Number));
  assert.match(doc.vector_key, /^[0-9a-f]{64}$/);
  for (const id of es.state.docs.keys()) assert.match(id, /^[0-9a-f]{64}$/);
  const [jobRow] = await db.query('SELECT state FROM cimigraph_search_jobs WHERE job_id=?', [job.job_id]);
  assert.equal(jobRow.state, 'succeeded');
  const [manifest] = await db.query(
    'SELECT * FROM cimigraph_search_manifests WHERE kb_id=? AND state IN (\'published\')',
    [kb],
  );
  assert.equal(manifest.expected_chunks, 2);
  assert.equal(manifest.verified_chunks, 2);
  const head = await searchHead(db, kb, 'g1', 'profile-w1');
  assert.equal(head.state, 'active');
  assert.equal(head.manifest_id, manifest.manifest_id);
  const [part] = await db.query('SELECT * FROM cimigraph_search_parts WHERE part_id=?', [result.parts[0].partId]);
  assert.equal(part.state, 'active');
  assert.equal(part.doc_count, 2);
  const files = await db.query('SELECT * FROM cimigraph_search_files WHERE part_id=?', [part.part_id]);
  assert.equal(files.length, 2);
  const [profile] = await db.query('SELECT * FROM cimigraph_search_profiles WHERE profile_id=?', ['profile-w1']);
  assert.equal(profile.model_digest, 'model-x');
  assert.equal(profile.dims, 4);
  const targets = JSON.parse(profile.targets);
  assert.equal(targets[0].provider, 'elasticsearch');
});

test('identical rebuilds reuse verified parts without rewriting ES (repair plan F)', async () => {
  const kb = 'kb-w2';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w2');
  await seedGraph(kb, 'g2', 'r1', '@sw2', [fileNode('src/a.ts', 'aaa', 'a.ts')]);
  await queueJob(kb, 'g2', 'r1');
  const es = fakeEs();
  const first = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(first.state, 'succeeded');
  assert.equal(first.parts[0].reused, false);
  const firstPartId = first.parts[0].partId;
  const docsAfterFirst = es.state.docs.size;
  assert.equal(first.reuse.reusedParts, 0);
  assert.equal(first.reuse.modelInputs, 1, 'first build embeds its one chunk');

  // New revision, identical content: the part digest matches the verified
  // prior part of THIS graph, so the build reuses the published part — no
  // ES bulk write, no inference, no fresh part id. The manifest count grows
  // because each revision publishes its own view of the same parts.
  // graph_id is the PK of cimigraph_graphs, so later revisions only swap the
  // pointer below; storage rows are freshly seeded with link=false.
  await seedGraph(kb, 'g2', 'r2', '@sw2b', [fileNode('src/a.ts', 'aaa', 'a.ts')], { link: false });
  await db.query('UPDATE cimigraph_graphs SET revision=?,storage_id=? WHERE kb_id=? AND graph_id=?', ['r2', '@sw2b', kb, 'g2']);
  await queueJob(kb, 'g2', 'r2');
  const bulkBefore = es.state.calls.filter((c) => c.path.startsWith('/idx/_bulk')).length;
  const second = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(second.state, 'succeeded');
  assert.equal(second.parts.length, 1);
  assert.equal(second.parts[0].partId, firstPartId, 'identical content reuses the published part id');
  assert.equal(second.parts[0].reused, true);
  assert.equal(second.reuse.reusedParts, 1);
  assert.equal(second.reuse.reusedDocs, 1);
  assert.equal(second.reuse.modelInputs, 0, 'no inference for a reused part');
  assert.equal(es.state.docs.size, docsAfterFirst, 'reused part rewrites nothing');
  const bulkAfter = es.state.calls.filter((c) => c.path.startsWith('/idx/_bulk')).length;
  assert.equal(bulkAfter, bulkBefore, 'reused build performs no bulk write');
  const head = await searchHead(db, kb, 'g2', 'profile-w2');
  const manifests = await db.query(
    'SELECT manifest_id FROM cimigraph_search_manifests WHERE kb_id=? ORDER BY created',
    [kb],
  );
  assert.equal(manifests.length, 2);
  assert.equal(head.manifest_id, manifests[manifests.length - 1].manifest_id);
  // The previously published part keeps its active state — both manifests
  // reference it, and the rebuild never mutates it.
  const [oldPart] = await db.query('SELECT state FROM cimigraph_search_parts WHERE part_id=?', [firstPartId]);
  assert.equal(oldPart.state, 'active');

  // Changed content: digest changes -> a fresh part with its own ES writes.
  await seedGraph(kb, 'g2', 'r3', '@sw2c', [fileNode('src/a.ts', 'CHANGED', 'a.ts')], { link: false });
  await db.query('UPDATE cimigraph_graphs SET revision=?,storage_id=? WHERE kb_id=? AND graph_id=?', ['r3', '@sw2c', kb, 'g2']);
  await queueJob(kb, 'g2', 'r3');
  const third = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(third.state, 'succeeded');
  assert.equal(third.parts[0].reused, false);
  assert.notEqual(third.parts[0].partId, firstPartId);
  assert.equal(third.reuse.modelInputs, 1, 'changed content embeds once');
  assert.ok(es.state.docs.size > docsAfterFirst);
});

test('retryable bulk failures are retried until confirmed', async () => {
  const kb = 'kb-w3';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w3');
  await seedGraph(kb, 'g3', 'r1', '@sw3', [fileNode('src/a.ts', 'aaa', 'a.ts')]);
  await queueJob(kb, 'g3', 'r1');
  const es = fakeEs();
  es.state.bulkFailures.push({ status: 429, type: 'es_rejected_execution_exception' });
  es.state.bulkFailures.push({ status: 503, type: 'es_timeout' });
  const result = await runSearchIndexOnce(db, builderOpts(es, { writeAttempts: 4 }));
  assert.equal(result.state, 'succeeded');
  assert.equal(es.state.docs.size, 1);
});

test('permanent bulk errors fail the job and never seal a manifest', async () => {
  const kb = 'kb-w4';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w4');
  await seedGraph(kb, 'g4', 'r1', '@sw4', [fileNode('src/a.ts', 'aaa', 'a.ts')]);
  await queueJob(kb, 'g4', 'r1');
  const es = fakeEs();
  es.state.bulkFailures.push({ status: 400, type: 'mapper_parsing_exception' });
  const result = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(result.state, 'failed');
  assert.equal(result.failure, 'permanent_write_error');
  const manifests = await db.query('SELECT * FROM cimigraph_search_manifests WHERE kb_id=?', [kb]);
  assert.equal(manifests.length, 0);
  const head = await searchHead(db, kb, 'g4', 'profile-w4');
  assert.equal(head, null);
  const [job] = await db.query('SELECT state,failure FROM cimigraph_search_jobs WHERE kb_id=?', [kb]);
  assert.equal(job.state, 'failed');
  assert.equal(job.failure, 'permanent_write_error');
});

test('visibility mismatch schedules a retry instead of sealing short', async () => {
  const kb = 'kb-w5';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w5');
  await seedGraph(kb, 'g5', 'r1', '@sw5', [fileNode('src/a.ts', 'aaa', 'a.ts')]);
  await queueJob(kb, 'g5', 'r1');
  const es = fakeEs();
  const writer = createEsWriter({
    baseUrl: 'http://es.test',
    index: 'idx',
    fetchImpl: es.fetchImpl,
    verifyRetries: 0,
  });
  es.state.countOverride = () => 0;
  const result = await runSearchIndexOnce(db, builderOpts(es, { writer }));
  // A visibility mismatch is transient (repair plan A.2): nothing is sealed
  // and the task waits out its database-time retry backoff.
  assert.equal(result.state, 'retry_scheduled');
  assert.equal(result.failure, 'visibility_mismatch');
  assert.ok(result.nextRun > 1700000000000);
  const manifests = await db.query('SELECT * FROM cimigraph_search_manifests WHERE kb_id=?', [kb]);
  assert.equal(manifests.length, 0);
  const [job] = await db.query('SELECT state,failure,next_run FROM cimigraph_search_jobs WHERE kb_id=?', [kb]);
  assert.equal(job.state, 'failed');
  assert.equal(job.failure, 'visibility_mismatch');
  assert.ok(job.next_run > 1700000000000);
});

test('cancellation requested mid-build ends cancelled with nothing sealed', async () => {
  const kb = 'kb-w6';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w6');
  await seedGraph(kb, 'g6', 'r1', '@sw6', [fileNode('src/a.ts', 'aaa', 'a.ts')]);
  await queueJob(kb, 'g6', 'r1');
  const es = fakeEs();
  const cancelDuringProjection = async function* (node) {
    await db.query('UPDATE cimigraph_search_jobs SET cancel_requested=1 WHERE kb_id=?', [kb]);
    yield { text: `${node.name} body`, startLine: 1, endLine: 2 };
  };
  const result = await runSearchIndexOnce(db, builderOpts(es, { pipeline: cancelDuringProjection }));
  assert.equal(result.state, 'cancelled');
  assert.equal(es.state.docs.size, 0, 'nothing written after cancellation is observed');
  const manifests = await db.query('SELECT * FROM cimigraph_search_manifests WHERE kb_id=?', [kb]);
  assert.equal(manifests.length, 0);
});

test('an engine identity that contradicts the pinned profile fails loudly', async () => {
  const kb = 'kb-w7';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w7');
  await seedGraph(kb, 'g7', 'r1', '@sw7', [fileNode('src/a.ts', 'aaa', 'a.ts')]);
  await queueJob(kb, 'g7', 'r1');
  await db.query(
    `INSERT INTO cimigraph_search_profiles(profile_id,kb_id,model_digest,dims,metric,tokenizer,
       prompt_ver,chunk_ver,analyzer_ver,policy_ver,targets,created,retired)
     VALUES ('profile-w7','kb-w7','other-model',4,'cosine','lex-v1','v1','v1','v1','v1','[]',1,NULL)`,
  );
  const es = fakeEs();
  const result = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(result.state, 'failed');
  assert.equal(result.failure, 'profile_mismatch');
});

test('transient failures retry at most three times, then go terminal', async () => {
  const kb = 'kb-w8';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w8');
  await seedGraph(kb, 'g8', 'r1', '@sw8', [fileNode('src/a.ts', 'aaa', 'a.ts')]);
  await queueJob(kb, 'g8', 'r1');
  const es = fakeEs();
  // Two bulk rounds are consumed per attempt cycle with writeAttempts:1, so
  // the failure queue outlives three full job attempts.
  for (let i = 0; i < 12; i += 1) es.state.bulkFailures.push({ status: 429, type: 'es_rejected_execution_exception' });
  const notes = [];
  const opts = builderOpts(es, { writeAttempts: 1, log: (m) => notes.push(m) });
  const backoffs = [];
  let last = await runSearchIndexOnce(db, opts);
  backoffs.push(last.nextRun);
  // Attempt 2 and 3: let the scheduled backoff expire and claim again.
  for (let i = 0; i < 2; i += 1) {
    await db.query('UPDATE cimigraph_search_jobs SET next_run=1 WHERE kb_id=?', [kb]);
    last = await runSearchIndexOnce(db, opts);
    backoffs.push(last.nextRun);
  }
  // Three transient failures consumed all attempts: terminal, no retry.
  assert.equal(last.state, 'failed');
  assert.equal(last.failure, 'write_timeout');
  assert.equal(last.nextRun, null);
  const [job] = await db.query('SELECT state,failure,next_run,attempt FROM cimigraph_search_jobs WHERE kb_id=?', [kb]);
  assert.equal(job.state, 'failed');
  assert.equal(job.failure, 'write_timeout');
  assert.equal(job.next_run, null);
  assert.equal(job.attempt, 3);
  // The exhausted task is never claimable again: terminal failures carry
  // next_run IS NULL and nothing in the system re-arms them except a new
  // publish of the same revision.
  assert.equal(job.next_run, null);
});

test('a cancelled task re-arms on the next publish with a clean state', async () => {
  const kb = 'kb-w9';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w9');
  await seedGraph(kb, 'g9', 'r1', '@sw9', [fileNode('src/a.ts', 'aaa', 'a.ts')]);
  const job = await queueJob(kb, 'g9', 'r1');
  const es = fakeEs();
  const cancelDuringProjection = async function* (node) {
    await db.query('UPDATE cimigraph_search_jobs SET cancel_requested=1 WHERE kb_id=?', [kb]);
    yield { text: `${node.name} body`, startLine: 1, endLine: 2 };
  };
  const cancelled = await runSearchIndexOnce(db, builderOpts(es, { pipeline: cancelDuringProjection }));
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(es.state.docs.size, 0);
  // The next publish of the same revision re-arms the cancelled task with
  // the cancel bit and attempt counter reset (repair plan A.2).
  const requeued = await queueJob(kb, 'g9', 'r1');
  assert.equal(requeued.job_id, job.job_id);
  assert.equal(requeued.state, 'queued');
  assert.equal(requeued.cancel_requested, 0);
  assert.equal(requeued.attempt, 0);
  const rebuilt = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(rebuilt.state, 'succeeded');
  assert.equal(es.state.docs.size, 1);
});

test('a lease stolen mid-build aborts with nothing sealed', async () => {
  const kb = 'kb-w10';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w10');
  await seedGraph(kb, 'g10', 'r1', '@sw10', [fileNode('src/a.ts', 'aaa', 'a.ts')]);
  await queueJob(kb, 'g10', 'r1');
  const es = fakeEs();
  const notes = [];
  // A stale process keeps building while a takeover moved the lease to a
  // new owner: the seal must fail as lost-lease and nothing may be
  // published on the dead lease's behalf.
  const stealLease = async function* (node) {
    yield { text: `${node.name} body`, startLine: 1, endLine: 2 };
  };
  const build = runSearchIndexOnce(
    db,
    builderOpts(es, {
      pipeline: async function* (node) {
        yield* stealLease(node);
        await db.query(
          "UPDATE cimigraph_search_jobs SET owner='ghost',lease_until=1800000000000 WHERE kb_id=?",
          [kb],
        );
      },
      log: (m) => notes.push(m),
    }),
  );
  const result = await build;
  assert.equal(result.state, 'lost_lease');
  assert.ok(notes.some((m) => /lease lost/.test(m)));
  const manifests = await db.query('SELECT * FROM cimigraph_search_manifests WHERE kb_id=?', [kb]);
  assert.equal(manifests.length, 0);
  const head = await searchHead(db, kb, 'g10', 'profile-w10');
  assert.equal(head, null);
});

test('lexical helpers: normalization, test detection and CJK terms', () => {
  // Repair plan B.3: paths keep Git case — A.ts and a.ts stay distinct.
  assert.equal(normalizePathKey('C:\\repo\\Src\\A.ts'), 'repo/Src/A.ts');
  assert.notEqual(normalizePathKey('src/A.ts'), normalizePathKey('src/a.ts'));
  assert.equal(isTestPath('src/__tests__/a.test.ts'), true);
  assert.equal(isTestPath('src/app/a.ts'), false);
  const terms = lexicalTerms('Hello_World 你好世界');
  assert.ok(terms.includes('hello_world'));
  assert.ok(terms.includes('你好') && terms.includes('好世') && terms.includes('世界'));
  assert.deepEqual(lexicalTerms(''), []);
});

// Repair plan B.3: identity and case tests. A.ts and a.ts coexist as
// separate files, and node_uid is the projection key of the original
// data.id — the same digest cimigraph_nodes stores, so context/impact
// resolve search hits directly.
test('case-distinct files coexist and node_uid is the projection key of data.id', async () => {
  const kb = 'kb-w11';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w11');
  await seedGraph(kb, 'g11', 'r1', '@sw11', [
    fileNode('src/A.ts', 'upper', 'A.ts'),
    fileNode('src/a.ts', 'lower', 'a.ts'),
  ]);
  await queueJob(kb, 'g11', 'r1');
  const es = fakeEs();
  const result = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(result.state, 'succeeded');
  assert.equal(result.totalDocs, 2);
  const files = await db.query(
    "SELECT * FROM cimigraph_search_files WHERE part_id=?",
    [result.parts[0].partId],
  );
  assert.equal(files.length, 2);
  assert.deepEqual(
    files.map((f) => f.path_key).sort(),
    ['src/A.ts', 'src/a.ts'],
  );
  const docs = [...es.state.docs.values()];
  const expectedUids = new Set([key('node:src/A.ts:A.ts'), key('node:src/a.ts:a.ts')]);
  assert.deepEqual(new Set(docs.map((d) => d.node_uid)), expectedUids);
});

// Repair plan B.3: graphs imported from an existing index store 0-based
// lines (lineBase 0); the builder converts every position to 1-based.
test('lineBase 0 graphs convert chunk and node lines to 1-based', async () => {
  const kb = 'kb-w12';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w12');
  const node = fileNode('src/zero.ts', 'body', 'zero.ts');
  node.properties.startLine = 4;
  node.properties.endLine = 9;
  await seedGraph(kb, 'g12', 'r1', '@sw12', [node], { lineBase: 0 });
  await queueJob(kb, 'g12', 'r1');
  const es = fakeEs();
  const echoing = async function* (n) {
    yield { text: `${n.name} echo`, startLine: n.startLine, endLine: n.endLine };
  };
  const result = await runSearchIndexOnce(db, builderOpts(es, { pipeline: echoing }));
  assert.equal(result.state, 'succeeded');
  const [doc] = [...es.state.docs.values()];
  assert.equal(doc.start_line, 5);
  assert.equal(doc.end_line, 10);
});

// Repair plan B.3: chunk positions stay within the node's own bounds.
test('chunks outside node bounds are clamped into them', async () => {
  const kb = 'kb-w13';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w13');
  const node = fileNode('src/bounds.ts', 'body', 'bounds.ts');
  node.properties.startLine = 10;
  node.properties.endLine = 20;
  await seedGraph(kb, 'g13', 'r1', '@sw13', [node]);
  await queueJob(kb, 'g13', 'r1');
  const es = fakeEs();
  const wide = async function* () {
    yield { text: 'wide chunk', startLine: 1, endLine: 99 };
  };
  const result = await runSearchIndexOnce(db, builderOpts(es, { pipeline: wide }));
  assert.equal(result.state, 'succeeded');
  const [doc] = [...es.state.docs.values()];
  assert.equal(doc.start_line, 10);
  assert.equal(doc.end_line, 20);
});

// Repair plan B.2: zero-document publishing policy. Empty graphs publish a
// zero-doc manifest; all-excluded graphs too; unexplained drops fail.
test('empty graphs publish a zero-document manifest', async () => {
  const kb = 'kb-w14';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w14');
  await seedGraphRaw(kb, 'g14', 'r1', '@sw14', trustedMeta(0, 0), []);
  await queueJob(kb, 'g14', 'r1');
  const es = fakeEs();
  const result = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(result.state, 'succeeded');
  assert.equal(result.totalDocs, 0);
  const [manifest] = await db.query(
    "SELECT * FROM cimigraph_search_manifests WHERE kb_id=? AND state IN ('published')",
    [kb],
  );
  assert.ok(manifest, 'empty graph publishes a manifest');
  const head = await searchHead(db, kb, 'g14', 'profile-w14');
  assert.equal(head.state, 'active');
});

test('graphs where every node has an explicit exclusion publish zero docs', async () => {
  const kb = 'kb-w15';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w15');
  const community = { id: 'c1', label: 'Community', name: 'core', properties: {} };
  await seedGraph(kb, 'g15', 'r1', '@sw15', [community, { ...community, id: 'c2' }]);
  await queueJob(kb, 'g15', 'r1');
  const es = fakeEs();
  const result = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(result.state, 'succeeded');
  assert.equal(result.totalDocs, 0);
  assert.equal(result.projection.excluded.no_file_path, 2);
  const [manifest] = await db.query(
    "SELECT * FROM cimigraph_search_manifests WHERE kb_id=? AND state IN ('published')",
    [kb],
  );
  assert.ok(manifest);
});

test('unexplained zero-document projections fail permanently', async () => {
  const kb = 'kb-w16';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w16');
  await seedGraph(kb, 'g16', 'r1', '@sw16', [fileNode('src/silent.ts', 'x', 'silent.ts')]);
  await queueJob(kb, 'g16', 'r1');
  const es = fakeEs();
  const silent = async function* () {};
  const result = await runSearchIndexOnce(db, builderOpts(es, { pipeline: silent }));
  assert.equal(result.state, 'failed');
  assert.equal(result.failure, 'pipeline_no_output');
  assert.equal(result.nextRun, null, 'permanent failure never retries');
  const manifests = await db.query('SELECT * FROM cimigraph_search_manifests WHERE kb_id=?', [kb]);
  assert.equal(manifests.length, 0);
});

// Repair plan B.2: the graph reader's integrity contract. A missing page,
// corrupt payload or node-count mismatch is a permanent failure with nothing
// sealed; the graph must be republished (controlled rebuild).
test('a missing page fails the read permanently with nothing sealed', async () => {
  const kb = 'kb-w17';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w17');
  await seedGraphRaw(kb, 'g17', 'r1', '@sw17', trustedMeta(2, 2), [
    [0, [{ type: 'node', data: fileNode('src/a.ts', 'aaa', 'a.ts') }]],
  ]);
  await queueJob(kb, 'g17', 'r1');
  const es = fakeEs();
  const result = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(result.state, 'failed');
  assert.equal(result.failure, 'graph_page_missing');
  assert.equal(result.nextRun, null, 'integrity failures never retry');
  const manifests = await db.query('SELECT * FROM cimigraph_search_manifests WHERE kb_id=?', [kb]);
  assert.equal(manifests.length, 0);
});

test('a corrupt page payload fails the read permanently', async () => {
  const kb = 'kb-w18';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w18');
  await seedGraphRaw(kb, 'g18', 'r1', '@sw18', trustedMeta(1, 1), [[0, '{not json']]);
  await queueJob(kb, 'g18', 'r1');
  const es = fakeEs();
  const result = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(result.state, 'failed');
  assert.equal(result.failure, 'graph_page_corrupt');
  const nonArray = 'kb-w18b';
  await isolate(nonArray);
  await setSearchEnabled(db, nonArray, true, 'profile-w18b');
  await seedGraphRaw(nonArray, 'g18b', 'r1', '@sw18b', trustedMeta(1, 1), [
    [0, JSON.stringify({ not: 'an array' })],
  ]);
  await queueJob(nonArray, 'g18b', 'r1');
  const resultB = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(resultB.state, 'failed');
  assert.equal(resultB.failure, 'graph_page_corrupt');
});

test('a node-count mismatch against the declared stats fails permanently', async () => {
  const kb = 'kb-w19';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w19');
  await seedGraphRaw(kb, 'g19', 'r1', '@sw19', trustedMeta(5, 1), [
    [0, [fileNode('src/a.ts', 'aaa', 'a.ts')].map((n) => ({ type: 'node', data: n }))],
  ]);
  await queueJob(kb, 'g19', 'r1');
  const es = fakeEs();
  const result = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(result.state, 'failed');
  assert.equal(result.failure, 'graph_node_count_mismatch');
});

test('legacy metadata without the trusted contract fails permanently', async () => {
  const kb = 'kb-w20';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w20');
  await seedGraphRaw(kb, 'g20', 'r1', '@sw20', { name: 'legacy' }, [
    [0, [fileNode('src/a.ts', 'aaa', 'a.ts')].map((n) => ({ type: 'node', data: n }))],
  ]);
  await queueJob(kb, 'g20', 'r1');
  const es = fakeEs();
  const result = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(result.state, 'failed');
  assert.equal(result.failure, 'graph_metadata_untrusted');
});

test('a revision change mid-read aborts the candidate as non-permanent', async () => {
  const kb = 'kb-w21';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w21');
  const mk = (i) => ({ type: 'node', data: fileNode(`src/f${i}.ts`, `c${i}`, `f${i}.ts`) });
  await seedGraphRaw(kb, 'g21', 'r1', '@sw21', trustedMeta(2, 2), [
    [0, [mk(1)]],
    [1, [mk(2)]],
  ]);
  await queueJob(kb, 'g21', 'r1');
  const es = fakeEs();
  // The graph row moves to a newer revision while the read is running: the
  // in-flight candidate must be discarded, not sealed, and the job backs off
  // until reconciliation supersedes it in favor of the newer revision's job.
  // Page batches of 1 force the reader's per-batch revision verify to run
  // after the flip, aborting the candidate before any ES write.
  const racing = async function* () {
    await db.query(
      'UPDATE cimigraph_graphs SET revision=? WHERE kb_id=? AND graph_id=?',
      ['r2', kb, 'g21'],
    );
    yield { text: 'racing body', startLine: 1, endLine: 2 };
  };
  const result = await runSearchIndexOnce(
    db,
    builderOpts(es, { pipeline: racing, reader: { pageSize: 1 } }),
  );
  assert.equal(result.state, 'retry_scheduled');
  assert.equal(result.failure, 'graph_changed');
  assert.ok(result.nextRun > 1700000000000);
  assert.equal(es.state.docs.size, 0, 'nothing written after the snapshot moved');
  const manifests = await db.query('SELECT * FROM cimigraph_search_manifests WHERE kb_id=?', [kb]);
  assert.equal(manifests.length, 0);
});

test('reads over the node budget fail permanently', async () => {
  const kb = 'kb-w22';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w22');
  await seedGraph(kb, 'g22', 'r1', '@sw22', [
    fileNode('src/a.ts', 'aaa', 'a.ts'),
    fileNode('src/b.ts', 'bbb', 'b.ts'),
  ]);
  await queueJob(kb, 'g22', 'r1');
  const es = fakeEs();
  const result = await runSearchIndexOnce(db, builderOpts(es, { reader: { maxNodes: 1 } }));
  assert.equal(result.state, 'failed');
  assert.equal(result.failure, 'graph_read_over_budget');
  assert.equal(result.nextRun, null);
});

// Repair plan B.2: the neo4j backend streams the same payload contract from
// CimiPage nodes instead of cimigraph_pages.
test('neo4j-backed graphs read pages through the page reader', async () => {
  const kb = 'kb-w23';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w23');
  const nodes = [fileNode('src/a.ts', 'aaa', 'a.ts'), fileNode('src/b.ts', 'bbb', 'b.ts')];
  const pages = [
    [0, nodes.slice(0, 1).map((n) => ({ type: 'node', data: n }))],
    [1, nodes.slice(1).map((n) => ({ type: 'node', data: n }))],
  ];
  await seedGraphRaw(kb, 'g23', 'r1', '@sw23', trustedMeta(2, 2), [], { backend: 'neo4j' });
  // Neo pages bypass cimigraph_pages; inject the page reader.
  for (const [page, payload] of pages) {
    await db.query('INSERT INTO cimigraph_pages(graph_id,page,payload) VALUES (?,?,?)', [
      '@sw23',
      page,
      JSON.stringify(payload),
    ]);
  }
  await queueJob(kb, 'g23', 'r1');
  const es = fakeEs();
  const result = await runSearchIndexOnce(
    db,
    builderOpts(es, {
      reader: {
        pageReader: async (storageId, page) => {
          const [row] = await db.query(
            'SELECT payload FROM cimigraph_pages WHERE graph_id=? AND page=?',
            [storageId, page],
          );
          return row.payload;
        },
      },
    }),
  );
  assert.equal(result.state, 'succeeded');
  assert.equal(result.totalDocs, 2);
});

test('multi-page graphs stream through in bounded batches', async () => {
  const kb = 'kb-w24';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w24');
  const mk = (i) => ({ type: 'node', data: fileNode(`src/f${i}.ts`, `c${i}`, `f${i}.ts`) });
  await seedGraphRaw(kb, 'g24', 'r1', '@sw24', trustedMeta(6, 3), [
    [0, [mk(1), mk(2)]],
    [1, [mk(3), mk(4)]],
    [2, [mk(5), mk(6)]],
  ]);
  await queueJob(kb, 'g24', 'r1');
  const es = fakeEs();
  const result = await runSearchIndexOnce(db, builderOpts(es, { reader: { pageSize: 2 } }));
  assert.equal(result.state, 'succeeded');
  assert.equal(result.totalDocs, 6);
});

// Repair plan B: the ES template this build compiled against must match an
// already-existing index — a stale mapping (different vector dims or field
// types) fails the build permanently before any bulk write.
test('an existing index with a mismatched mapping fails as schema_mismatch', async () => {
  const kb = 'kb-w25';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w25');
  await seedGraph(kb, 'g25', 'r1', '@sw25', [fileNode('src/a.ts', 'aaa', 'a.ts')]);
  await queueJob(kb, 'g25', 'r1');
  const es = fakeEs();
  const good = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(good.state, 'succeeded');
  assert.ok(es.state.mapping, 'first run created the mapping');

  // Same engine, stale template: the existing mapping declares different
  // vector dims than this build's identity.
  es.state.mapping = {
    ...es.state.mapping,
    properties: { ...es.state.mapping.properties, embedding: { ...es.state.mapping.properties.embedding, dims: 999 } },
  };
  const kb2 = 'kb-w25b';
  await isolate(kb2);
  await setSearchEnabled(db, kb2, true, 'profile-w25b');
  await seedGraph(kb2, 'g25b', 'r1', '@sw25b', [fileNode('src/a.ts', 'aaa', 'a.ts')]);
  await queueJob(kb2, 'g25b', 'r1');
  const result = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(result.state, 'failed');
  assert.equal(result.failure, 'schema_mismatch');
  assert.equal(result.nextRun, null, 'template mismatches are permanent');
  const manifests = await db.query('SELECT * FROM cimigraph_search_manifests WHERE kb_id=?', [kb2]);
  assert.equal(manifests.length, 0);
});

test('a matching existing mapping lets the build proceed', async () => {
  const kb = 'kb-w26';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w26');
  await seedGraph(kb, 'g26', 'r1', '@sw26', [fileNode('src/a.ts', 'aaa', 'a.ts')]);
  await queueJob(kb, 'g26', 'r1');
  const es = fakeEs();
  const first = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(first.state, 'succeeded');
  const kb2 = 'kb-w26b';
  await isolate(kb2);
  await setSearchEnabled(db, kb2, true, 'profile-w26b');
  await seedGraph(kb2, 'g26b', 'r1', '@sw26b', [fileNode('src/b.ts', 'bbb', 'b.ts')]);
  await queueJob(kb2, 'g26b', 'r1');
  const second = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(second.state, 'succeeded');
  assert.equal(second.totalDocs, 1);
  const mappingCalls = es.state.calls.filter((c) => c.path === '/idx/_mapping').length;
  assert.ok(mappingCalls >= 1, 'verification queried the existing mapping');
});

// Repair plan B acceptance: one full run with the compiled default chunking
// pipeline (real retrieval dist, default config) — the same pipeline ships in
// production. Skipped when the dist has not been built (it is git-ignored).
test('the compiled default pipeline runs end to end and emits resolvable UIDs', async (t) => {
  let mod;
  try {
    mod = await import('../../cimigraph/dist/core/retrieval/index.js');
  } catch {
    t.skip('cimigraph retrieval dist not built');
    return;
  }
  const kb = 'kb-w27';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w27');
  await seedGraph(kb, 'g27', 'r1', '@sw27', [
    fileNode('src/one.ts', 'alpha', 'one.ts'),
    fileNode('src/two.ts', 'beta', 'two.ts'),
  ]);
  await queueJob(kb, 'g27', 'r1');
  const es = fakeEs();
  // pipeline: undefined falls back to the default (compiled) pipeline; the
  // identity/embed stubs keep the run offline while the chunker stays real.
  const result = await runSearchIndexOnce(db, builderOpts(es, { pipeline: undefined }));
  assert.equal(result.state, 'succeeded');
  assert.ok(result.totalDocs >= 1, 'default pipeline produced documents');
  // Stronger, direct check: every indexed document UID matches the identity
  // the projection would emit for the same graph node.
  const docs = [...es.state.docs.values()];
  const expectedUids = new Set([key('node:src/one.ts:one.ts'), key('node:src/two.ts:two.ts')]);
  assert.deepEqual(new Set(docs.map((d) => d.node_uid)), expectedUids);
  assert.equal(docs.length, result.totalDocs);
  assert.ok(mod.DEFAULT_EMBEDDING_CONFIG, 'real retrieval module in use');
});

// ---------------------------------------------------------------------------
// Repair plan batch C: verify-then-swap. Per-item ES confirmation (mget),
// strict counts/shards, response-shape validation, attempt-scoped candidates,
// head CAS on seal, and superseded endings.
// ---------------------------------------------------------------------------

test('a foreign-owned ES document fails the build as ownership corruption', async () => {
  const kb = 'kb-wc1';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-wc1');
  await seedGraph(kb, 'gc1', 'r1', '@swc1', [fileNode('src/a.ts', 'aaa', 'a.ts')]);
  await queueJob(kb, 'gc1', 'r1');
  const es = fakeEs();
  // After the bulk lands, another tenant's row appears under our doc id —
  // same count, so only the mget ownership check can catch it.
  es.state.onBulk = (state) => {
    const [id, doc] = [...state.docs.entries()][0];
    state.docs.set(id, { ...doc, kb_id: 'kb-foreign' });
  };
  const result = await runSearchIndexOnce(db, builderOpts(es, { writeAttempts: 1 }));
  assert.equal(result.state, 'failed');
  assert.equal(result.failure, 'part_ownership_mismatch');
  const manifests = await db.query('SELECT * FROM cimigraph_search_manifests WHERE kb_id=?', [kb]);
  assert.equal(manifests.length, 0, 'no manifest is sealed over foreign rows');
  const head = await searchHead(db, kb, 'gc1', 'profile-wc1');
  assert.equal(head, null);
});

test('partial shard refreshes are retried as visibility errors, never sealed', async () => {
  const kb = 'kb-wc2';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-wc2');
  await seedGraph(kb, 'gc2', 'r1', '@swc2', [fileNode('src/a.ts', 'aaa', 'a.ts')]);
  await queueJob(kb, 'gc2', 'r1');
  const es = fakeEs();
  es.state.refreshShards = { total: 2, successful: 1 };
  const result = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(result.failure, 'visibility_mismatch');
  assert.ok(['failed', 'retry_scheduled'].includes(result.state));
  const manifests = await db.query('SELECT * FROM cimigraph_search_manifests WHERE kb_id=?', [kb]);
  assert.equal(manifests.length, 0);
});

test('mget transport failures degrade to a retryable visibility error', async () => {
  const kb = 'kb-wc3';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-wc3');
  await seedGraph(kb, 'gc3', 'r1', '@swc3', [fileNode('src/a.ts', 'aaa', 'a.ts')]);
  await queueJob(kb, 'gc3', 'r1');
  const es = fakeEs();
  es.state.mgetOverride = () => ({ status: 503, error: 'unavailable' });
  const result = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(result.failure, 'visibility_mismatch');
  assert.ok(['failed', 'retry_scheduled'].includes(result.state));
});

test('duplicated mget rows are rejected as a retryable visibility error', async () => {
  const kb = 'kb-wc4';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-wc4');
  await seedGraph(kb, 'gc4', 'r1', '@swc4', [fileNode('src/a.ts', 'aaa', 'a.ts')]);
  await queueJob(kb, 'gc4', 'r1');
  const es = fakeEs();
  es.state.mgetOverride = (body) => {
    const docs = body.ids.map((id) => ({ _id: id, found: true, _source: es.state.docs.get(id) }));
    return { docs: [docs[0], docs[0], ...docs.slice(1)] };
  };
  const result = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(result.failure, 'visibility_mismatch');
  assert.ok(['failed', 'retry_scheduled'].includes(result.state));
  const manifests = await db.query('SELECT * FROM cimigraph_search_manifests WHERE kb_id=?', [kb]);
  assert.equal(manifests.length, 0);
});

test('a malformed bulk response retries the whole batch and times out', async () => {
  const kb = 'kb-wc5';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-wc5');
  await seedGraph(kb, 'gc5', 'r1', '@swc5', [fileNode('src/a.ts', 'aaa', 'a.ts')]);
  await queueJob(kb, 'gc5', 'r1');
  const es = fakeEs();
  es.state.bulkDropItems = 1;
  const result = await runSearchIndexOnce(db, builderOpts(es, { writeAttempts: 2 }));
  assert.equal(result.failure, 'write_timeout');
  assert.ok(['failed', 'retry_scheduled'].includes(result.state));
  const manifests = await db.query('SELECT * FROM cimigraph_search_manifests WHERE kb_id=?', [kb]);
  assert.equal(manifests.length, 0);
  // The write never counted the mangled response as progress.
  const mgetCalls = es.state.calls.filter((c) => c.path.startsWith('/idx/_mget')).length;
  assert.equal(mgetCalls, 0, 'per-item confirmation is skipped for unconfirmed batches');
});

test('candidates are registered before writing and abandoned on write failure', async () => {
  const kb = 'kb-wc6';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-wc6');
  await seedGraph(kb, 'gc6', 'r1', '@swc6', [fileNode('src/a.ts', 'aaa', 'a.ts')]);
  await queueJob(kb, 'gc6', 'r1');
  const es = fakeEs();
  // One persistently unconfirmable batch exhausts the retry budget.
  es.state.countOverride = 5;
  const result = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(result.failure, 'visibility_mismatch');
  assert.ok(['failed', 'retry_scheduled'].includes(result.state));
  // The candidate registration survives as an inspectable row, flagged with
  // the owning attempt and flipped to abandoned by the failure write-back.
  const parts = await db.query('SELECT * FROM cimigraph_search_parts WHERE kb_id=?', [kb]);
  assert.equal(parts.length, 1);
  assert.equal(parts[0].state, 'abandoned');
  assert.ok(parts[0].attempt_id, 'candidate carries the attempt id');
  assert.equal(parts[0].expected_docs, 1);
  assert.match(parts[0].doc_digest, /^[0-9a-f]{64}$/);
});

test('a preempted search head ends the attempt superseded, not failed', async () => {
  const kb = 'kb-wc7';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-wc7');
  await seedGraph(kb, 'gc7', 'r1', '@swc7', [fileNode('src/a.ts', 'aaa', 'a.ts')]);
  await queueJob(kb, 'gc7', 'r1');
  const es = fakeEs();
  // R3 publishes while R2's write is still in flight: the head moves from
  // null to m-pre behind the attempt's back.
  es.state.onBulk = () => {
    if (es.state.__preempted) return;
    es.state.__preempted = true;
    db.transaction(async (q) => {
      await q(
        `INSERT INTO cimigraph_search_parts(part_id,kb_id,graph_id,profile_id,bucket_no,digest,target_refs,state,doc_count)
         VALUES ('pt-pre',?,'gc7','profile-wc7',0,'d-pre','[]','active',0)`,
        [kb],
      );
      await publishSearchManifest(db, q, {
        kb,
        graphId: 'gc7',
        revision: 'r1',
        profileId: 'profile-wc7',
        manifestId: 'm-pre',
        attemptId: 'attempt-pre',
        expectedChunks: 0,
        verifiedChunks: 0,
        parts: [{ bucketNo: 0, partId: 'pt-pre' }],
      });
    });
  };
  const result = await runSearchIndexOnce(db, builderOpts(es));
  assert.equal(result.state, 'superseded');
  const [jobRow] = await db.query('SELECT state,failure FROM cimigraph_search_jobs WHERE kb_id=?', [kb]);
  assert.equal(jobRow.state, 'superseded');
  assert.equal(jobRow.failure, null);
  // The loser's candidates were abandoned; the preempting manifest stays
  // published and the head keeps pointing at it.
  const [mine] = await db.query(
    "SELECT state FROM cimigraph_search_parts WHERE kb_id=? AND part_id<>'pt-pre'",
    [kb],
  );
  assert.equal(mine.state, 'abandoned');
  const head = await searchHead(db, kb, 'gc7', 'profile-wc7');
  assert.equal(head.manifest_id, 'm-pre');
  const [preManifest] = await db.query(
    "SELECT state FROM cimigraph_search_manifests WHERE manifest_id='m-pre'",
  );
  assert.equal(preManifest.state, 'published');
});

test('a lost seal receipt is re-verified instead of reported failed', async () => {
  const kb = 'kb-wc8';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-wc8');
  await seedGraph(kb, 'gc8', 'r1', '@swc8', [fileNode('src/a.ts', 'aaa', 'a.ts')]);
  await queueJob(kb, 'gc8', 'r1');
  const es = fakeEs();
  // Simulate a dropped connection after the seal COMMIT: the transaction
  // resolves server-side, but the client promise rejects. The builder must
  // re-verify by job row + manifest and report success, not failure.
  const origTx = db.transaction.bind(db);
  let sabotageUsed = false;
  db.transaction = (fn) => {
    if (!sabotageUsed && fn.toString().includes("q.complete(tx, job, 'succeeded')")) {
      sabotageUsed = true;
      return origTx(fn).then((value) => {
        throw Object.assign(new Error('connection closed after commit'), { __lostReceipt: true });
      });
    }
    return origTx(fn);
  };
  try {
    const result = await runSearchIndexOnce(db, builderOpts(es));
    assert.equal(result.state, 'succeeded');
    assert.ok(result.manifestId, 'the committed manifest id is reported');
  } finally {
    db.transaction = origTx;
  }
  assert.ok(sabotageUsed, 'the seal commit was sabotaged');
  const [jobRow] = await db.query('SELECT state FROM cimigraph_search_jobs WHERE kb_id=?', [kb]);
  assert.equal(jobRow.state, 'succeeded');
  const manifests = await db.query('SELECT state FROM cimigraph_search_manifests WHERE kb_id=?', [kb]);
  assert.equal(manifests.length, 1);
  assert.equal(manifests[0].state, 'published');
});
