// Repair plan D admin tests: init idempotence, enable idempotence (no
// duplicate backfill tasks), disable revocation, the read-only inventory
// (per-graph readiness + ES residual anomalies) and target-readiness refusal.
// Elasticsearch is faked at the fetch boundary.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../src/database.js';
import {
  ensureSearchIndexJob,
  searchSettings,
  setSearchEnabled,
  searchIndexQueue,
} from '../src/search-index-versions.js';
import { executeSearchIndexJob } from '../src/search-index-builder.js';
import { adminInit, adminEnable, adminDisable, adminBackfill, adminCheck } from '../src/search-index-admin.js';

const env = { ...process.env, CIMIGRAPH_DRIVER: 'sqlite' };
let db;

async function applySchema(file) {
  const raw = await readFile(new URL('../../../db-migrate/schema.sql', import.meta.url), 'utf8');
  const sqliteDdl = raw
    .replaceAll(' COLLATE "C"', '')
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
  const home = await mkdtemp(join(tmpdir(), 'cimigraph-admin-test-'));
  const file = join(home, 'registry.sqlite');
  await applySchema(file);
  env.CIMIGRAPH_SQLITE = file;
  db = await openDatabase(env);
});

test.after(async () => {
  await db?.close();
});

const embeddingConfig = {
  maxInputChars: 4000,
  dimensions: 4,
  maxSnippetLength: 256,
  chunkSize: 128,
  maxDescriptionLength: 256,
  overlap: 16,
  modelId: 'model-x',
};

function fakeEs() {
  const state = { docs: new Map(), calls: [], mapping: null };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method || 'GET').toUpperCase();
    const bodyText = String(init.body || '');
    state.calls.push({ method, path: u.pathname });
    const json = (obj, status = 200) => ({ status, text: async () => JSON.stringify(obj) });
    if (method === 'PUT' && u.pathname === '/idx') {
      if (state.mapping)
        return json({ error: { type: 'resource_already_exists_exception' } }, 400);
      state.mapping = JSON.parse(bodyText || '{}').mappings || {};
      return json({ acknowledged: true });
    }
    if (method === 'GET' && u.pathname === '/idx/_mapping') return json({ idx: { mappings: state.mapping || {} } });
    if (method === 'POST' && u.pathname === '/idx/_bulk') {
      const lines = bodyText.trim().split('\n').map((l) => JSON.parse(l));
      const items = [];
      for (let i = 0; i < lines.length; i += 2) {
        state.docs.set(lines[i].index._id, lines[i + 1]);
        items.push({ index: { _id: lines[i].index._id, status: 201 } });
      }
      return json({ errors: false, items });
    }
    if (method === 'POST' && u.pathname === '/idx/_refresh')
      return json({ _shards: { total: 1, successful: 1 } });
    if (method === 'POST' && u.pathname === '/idx/_search') {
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
      return json({ count: [...state.docs.values()].filter((d) => d.part_id === partId).length });
    }
    return json({ error: `unhandled ${method} ${u.pathname}` }, 400);
  };
  return { state, fetchImpl };
}

async function seedGraph(kb, gid, revision, storage, nodes = []) {
  await db.query("INSERT INTO cimigraph_versions(storage_id,expires,backend) VALUES (?,NULL,'sqlite')", [storage]);
  await db.query(
    'INSERT INTO cimigraph_graphs(kb_id,graph_id,revision,metadata,storage_id) VALUES (?,?,?,?,?)',
    [
      kb,
      gid,
      revision,
      JSON.stringify({ name: 'g', indexVersion: 1, lineBase: 1, pages: 1, stats: { nodes: nodes.length, edges: 0 } }),
      storage,
    ],
  );
  await db.query(
    'INSERT INTO cimigraph_sources(graph_id,kb_id,source_id,git_url,branch) VALUES (?,?,?,?,?)',
    [gid, kb, `src-${gid}`, 'https://example.com/repo.git', 'main'],
  );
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

const pipeline = async function* (node) {
  yield { text: `${node.name} lexical body ${node.content ?? ''}`, startLine: 1, endLine: 2 };
};
const embed = async (texts) => texts.map((_, i) => Float32Array.from([i % 4, 1, 2, 3]));
const identity = async () => ({ model: 'model-x', dimensions: 4, provider: 'http:test' });

const builderOpts = (es, over = {}) => ({
  esUrl: 'http://es.test',
  esIndex: 'idx',
  buckets: 1,
  batchSize: 2,
  pipeline,
  embed,
  identity,
  fetchImpl: es.fetchImpl,
  sleep: async () => {},
  clock: () => 1700000000000,
  ...over,
});

async function queueJob(kb, gid, rev) {
  return db.transaction((q) =>
    ensureSearchIndexJob(db, q, { kb, graphId: gid, revision: rev, sourceId: `src-${gid}`, indexJobId: `ij-${kb}-${rev}` }),
  );
}

async function isolate(kb) {
  await db.query(
    "UPDATE cimigraph_search_jobs SET state='superseded',lease_until=NULL,owner=NULL,next_run=NULL " +
      "WHERE (state IN ('queued','running') OR (state='failed' AND next_run IS NOT NULL)) AND kb_id<>?",
    [kb],
  );
}

// Drives one graph through a full successful build so later assertions have a
// published manifest, an active head and real ES documents to inspect.
async function buildOnce(kb, gid, rev, storage, es) {
  await setSearchEnabled(db, kb, true, 'p-admin');
  await seedGraph(kb, gid, rev, storage, [
    fileNode('src/a.ts', 'aaa', 'a.ts'),
    fileNode('src/b.ts', 'bbb', 'b.ts'),
  ]);
  await queueJob(kb, gid, rev);
  const job = await searchIndexQueue(db).claim();
  const result = await executeSearchIndexJob(db, job, builderOpts(es));
  assert.equal(result.state, 'succeeded');
}

test('init is idempotent: the second run verifies the mapping instead of recreating', async () => {
  const es = fakeEs();
  const opts = { baseUrl: 'http://es.test', index: 'idx', fetchImpl: es.fetchImpl, embeddingConfig };
  const first = await adminInit(db, opts);
  assert.deepEqual(first, { index: 'idx', dims: 4, model: 'model-x', ready: true });
  const puts = es.state.calls.filter((c) => c.method === 'PUT' && c.path === '/idx').length;
  assert.equal(puts, 1);

  const second = await adminInit(db, opts);
  assert.deepEqual(second, first);
  // A second PUT was attempted, rejected with resource_already_exists, and
  // resolved through the mapping verification (the GET below).
  assert.equal(es.state.calls.filter((c) => c.method === 'PUT' && c.path === '/idx').length, 2);
  assert.ok(es.state.calls.some((c) => c.method === 'GET' && c.path === '/idx/_mapping'));
});

test('enable is idempotent: re-running files no duplicate task', async () => {
  const kb = 'kb-adm2';
  await isolate(kb);
  await seedGraph(kb, 'gadm2', 'r1', '@adm2');
  const es = fakeEs();
  const opts = { baseUrl: 'http://es.test', index: 'idx', fetchImpl: es.fetchImpl, embeddingConfig };

  const first = await adminEnable(db, kb, { ...opts, profileId: 'p-admin2' });
  assert.equal(first.enabled, true);
  assert.equal(first.backfill.created, 1);
  assert.equal(first.backfill.graphs, 1);

  const second = await adminEnable(db, kb, { ...opts, profileId: 'p-admin2' });
  assert.equal(second.backfill.created, 0);
  const jobs = await db.query('SELECT state FROM cimigraph_search_jobs WHERE kb_id=?', [kb]);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].state, 'queued');
});

test('enable refuses an unreachable target without flipping the switch', async () => {
  const kb = 'kb-adm3';
  await isolate(kb);
  await seedGraph(kb, 'gadm3', 'r1', '@adm3');
  const broken = async () => ({ status: 503, text: async () => '{"error":"unavailable"}' });
  await assert.rejects(
    adminEnable(db, kb, { baseUrl: 'http://es.test', index: 'idx', fetchImpl: broken, embeddingConfig, profileId: 'p-admin3' }),
  );
  // No switch, no tasks: the failure left the plane untouched.
  const settings = await searchSettings(db, kb);
  assert.equal(settings, null);
  const jobs = await db.query('SELECT * FROM cimigraph_search_jobs WHERE kb_id=?', [kb]);
  assert.equal(jobs.length, 0);
});

test('disable immediately retires serving heads and cancels in-flight tasks', async () => {
  const kb = 'kb-adm4';
  await isolate(kb);
  const es = fakeEs();
  await buildOnce(kb, 'gadm4', 'r1', '@adm4', es);
  // A queued follow-up task for a second revision is in flight.
  await seedGraph(kb, 'gadm4b', 'r1', '@adm4b');
  await queueJob(kb, 'gadm4b', 'r1');

  const result = await adminDisable(db, kb);
  assert.equal(result.enabled, false);
  assert.ok(result.generation >= 1);
  const heads = await db.query('SELECT state FROM cimigraph_search_heads WHERE kb_id=?', [kb]);
  assert.ok(heads.every((h) => h.state === 'retired'));
  const jobs = await db.query('SELECT state,failure FROM cimigraph_search_jobs WHERE kb_id=?', [kb]);
  const queued = jobs.find((j) => j.state === 'cancelled');
  assert.ok(queued, 'queued task must be cancelled');
  assert.equal(queued.failure, 'disabled');
});

test('check reports readiness per graph and residual ES anomalies', async () => {
  const kb = 'kb-adm5';
  await isolate(kb);
  const es = fakeEs();
  await buildOnce(kb, 'gadm5', 'r1', '@adm5', es);
  // A second graph with no head: not ready, but reported rather than hidden.
  await seedGraph(kb, 'gadm5b', 'r1', '@adm5b');

  const clean = await adminCheck(db, kb, { baseUrl: 'http://es.test', index: 'idx', fetchImpl: es.fetchImpl });
  assert.equal(clean.enabled, true);
  assert.equal(clean.graphs.length, 2);
  const ready = clean.graphs.find((g) => g.graphId === 'gadm5');
  assert.equal(ready.ready, true);
  assert.equal(ready.headState, 'active');
  const pending = clean.graphs.find((g) => g.graphId === 'gadm5b');
  assert.equal(pending.ready, false);
  assert.equal(pending.headState, 'none');
  assert.equal(clean.es.reachable, true);
  assert.equal(clean.es.checked, 1);
  assert.deepEqual(clean.es.anomalies, []);

  // Corrupt the index: one serving document vanished under the manifest.
  const [victim] = [...es.state.docs.keys()];
  es.state.docs.delete(victim);
  const corrupt = await adminCheck(db, kb, { baseUrl: 'http://es.test', index: 'idx', fetchImpl: es.fetchImpl });
  assert.equal(corrupt.es.checked, 1);
  assert.equal(corrupt.es.anomalies.length, 1);
  assert.equal(corrupt.es.anomalies[0].expected, 2);
  assert.equal(corrupt.es.anomalies[0].actual, 1);
});

test('backfill skips graphs without a managed source binding', async () => {
  const kb = 'kb-adm6';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'p-admin6');
  // A graph whose source binding never existed (manual publish path).
  await db.query("INSERT INTO cimigraph_versions(storage_id,expires,backend) VALUES ('@adm6',NULL,'sqlite')");
  await db.query(
    'INSERT INTO cimigraph_graphs(kb_id,graph_id,revision,metadata,storage_id) VALUES (?,?,?,?,?)',
    [kb, 'gadm6', 'r1', JSON.stringify({ name: 'g', indexVersion: 1 }), '@adm6'],
  );

  const result = await adminBackfill(db, kb, { batchSize: 4 });
  assert.equal(result.graphs, 1);
  assert.equal(result.scanned, 0);
  assert.equal(result.created, 0);
  assert.deepEqual(result.skipped, [{ graphId: 'gadm6', reason: 'no_source_binding' }]);
  const jobs = await db.query('SELECT * FROM cimigraph_search_jobs WHERE kb_id=?', [kb]);
  assert.equal(jobs.length, 0);
});
