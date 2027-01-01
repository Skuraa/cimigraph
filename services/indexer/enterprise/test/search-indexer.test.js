// Repair plan D search indexer tests: single-flight claims across replicas, lease
// recovery after a dead holder, and the supervise state machine (crash,
// cancel, graceful stop, timeout, lost write-back, attempt exhaustion).
// Most tests fake the child at the spawn boundary. The CLI test also
// exercises the real fork, with local HTTP substitutes for ES and embeddings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../src/database.js';
import { ensureSearchIndexJob, searchIndexQueue, setSearchEnabled } from '../src/search-index-versions.js';
import { executeSearchIndexJob } from '../src/search-index-builder.js';
import { superviseSearchIndexJob } from '../src/search-indexer.js';

const env = { ...process.env, CIMIGRAPH_DRIVER: 'sqlite' };
let db, home;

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
  home = await mkdtemp(join(tmpdir(), 'cimigraph-search-indexer-test-'));
  const file = join(home, 'registry.sqlite');
  await applySchema(file);
  env.CIMIGRAPH_SQLITE = file;
  db = await openDatabase(env);
});

test.after(async () => {
  await db?.close();
  if (home) await rm(home, { recursive: true, force: true, maxRetries: 3 });
});

function fakeEs() {
  const state = { docs: new Map(), calls: [] };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method || 'GET').toUpperCase();
    const bodyText = String(init.body || '');
    state.calls.push({ method, path: u.pathname });
    const json = (obj, status = 200) => ({ status, text: async () => JSON.stringify(obj) });
    if (method === 'PUT' && u.pathname === '/idx') return json({ acknowledged: true });
    if (method === 'GET' && u.pathname === '/idx/_mapping') return json({ idx: { mappings: {} } });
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

async function isolate(kb) {
  // Supersede every other knowledge base's live work so claim()
  // deterministically picks this test's own freshly queued job.
  await db.query(
    "UPDATE cimigraph_search_jobs SET state='superseded',lease_until=NULL,owner=NULL,next_run=NULL " +
      "WHERE (state IN ('queued','running') OR (state='failed' AND next_run IS NOT NULL)) AND kb_id<>?",
    [kb],
  );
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

const expireLease = (jobId) =>
  db.query('UPDATE cimigraph_search_jobs SET lease_until=lease_until-120000 WHERE job_id=?', [jobId]);

const row = async (jobId) =>
  (await db.query('SELECT state,failure,next_run,owner,attempt FROM cimigraph_search_jobs WHERE job_id=?', [jobId]))[0];

test('search-indexer --once forks the index attempt and publishes searchable documents', async (t) => {
  if (!existsSync(new URL('../../cimigraph/dist/core/retrieval/index.js', import.meta.url))) {
    return t.skip('cimigraph retrieval dist not built');
  }
  const kb = 'kb-cli';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-cli');
  await seedGraph(kb, 'gcli', 'r1', '@cli', [fileNode('src/example.ts', 'example')]);
  const job = await queueJob(kb, 'gcli', 'r1');
  const es = fakeEs();
  const server = createServer(async (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) body += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/embeddings')) {
      const data = JSON.parse(body).input.map((_, index) => ({
        index,
        embedding: [1, 2, 3, 4],
      }));
      return res.end(JSON.stringify({ data }));
    }
    const response = await es.fetchImpl('http://localhost' + req.url, { method: req.method, body });
    res.writeHead(response.status);
    res.end(await response.text());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  const { stderr } = await promisify(execFile)(process.execPath, ['src/search-indexer.js', '--once'], {
    cwd: new URL('../', import.meta.url),
    timeout: 30000,
    env: {
      ...env,
      CIMIGRAPH_SEARCH_ES_URL: url,
      CIMIGRAPH_SEARCH_ES_INDEX: 'idx',
      CIMIGRAPH_EMBEDDING_URL: url,
      CIMIGRAPH_EMBEDDING_MODEL: 'model-cli',
      CIMIGRAPH_EMBEDDING_DIMS: '4',
    },
  });
  assert.equal((await row(job.job_id)).state, 'succeeded', stderr);
  const [doc] = es.state.docs.values();
  assert.equal(doc.graph_id, 'gcli');
  assert.ok(doc.name_terms.includes('example'));
  assert.deepEqual(doc.embedding, [1, 2, 3, 4]);
});

test('two replicas cannot hold one task; a dead holder is recovered and publishes exactly once', async () => {
  const kb = 'kb-run1';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-run1');
  await seedGraph(kb, 'grun1', 'r1', '@run1', [
    fileNode('src/a.ts', 'aaa', 'a.ts'),
    fileNode('src/b.ts', 'bbb', 'b.ts'),
  ]);
  const job = await queueJob(kb, 'grun1', 'r1');
  const queue = searchIndexQueue(db);

  const a = await queue.claim();
  assert.equal(a.job_id, job.job_id);
  assert.equal(Number(a.attempt), 1);
  // A second holder sees nothing to claim while the first holds the lease.
  assert.equal(await queue.claim(), undefined);

  // The first holder dies without settling; its expired lease is requeued and
  // the second holder takes over at attempt 2 with a fresh owner.
  await expireLease(job.job_id);
  const b = await queue.claim();
  assert.equal(b.job_id, job.job_id);
  assert.equal(Number(b.attempt), 2);
  assert.notEqual(b.owner, a.owner);

  const es = fakeEs();
  const result = await executeSearchIndexJob(db, b, builderOpts(es));
  assert.equal(result.state, 'succeeded');
  assert.equal(es.state.docs.size, 2);

  // Exactly one published manifest, one active head, one succeeded row —
  // the dead holder published nothing.
  const manifests = await db.query(
    "SELECT state FROM cimigraph_search_manifests WHERE kb_id=?",
    [kb],
  );
  assert.equal(manifests.filter((m) => m.state === 'published').length, 1);
  const heads = await db.query(
    "SELECT state FROM cimigraph_search_heads WHERE kb_id=? AND profile_id='profile-run1'",
    [kb],
  );
  assert.equal(heads.length, 1);
  assert.equal(heads[0].state, 'active');
  const final = await row(job.job_id);
  assert.equal(final.state, 'succeeded');
  assert.equal(Number(final.attempt), 2);
  const parts = await db.query(
    "SELECT state FROM cimigraph_search_parts WHERE kb_id=? AND profile_id='profile-run1'",
    [kb],
  );
  assert.equal(parts.length, 1);
  assert.equal(parts[0].state, 'active');
  // Nothing is left claimable: no retry, no duplicate.
  assert.equal(await queue.claim(), undefined);
});

test('supervise marks a crashed child failed with a scheduled retry', async () => {
  const kb = 'kb-run2';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-run2');
  await seedGraph(kb, 'grun2', 'r1', '@run2');
  const job = await queueJob(kb, 'grun' + kb.slice(-1), 'r1');
  const claimed = await searchIndexQueue(db).claim();
  assert.equal(claimed.job_id, job.job_id);

  const result = await superviseSearchIndexJob(db, claimed, {
    spawn: () => ({ send() {}, kill() {}, exited: Promise.resolve(1) }),
    renewMs: 60000,
    timeoutMs: 60000,
  });
  assert.equal(result.outcome, 'failed');
  assert.equal(result.failure, 'worker_crashed');
  const after = await row(job.job_id);
  assert.equal(after.state, 'failed');
  assert.equal(after.failure, 'worker_crashed');
  // Repair plan A2: first failure keeps its 30s scheduled retry, so the task
  // is claimable again after the backoff — not terminal.
  assert.ok(after.next_run != null);
});

test('supervise cancels a task whose renewal observes the cancel bit', async () => {
  const kb = 'kb-run3';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-run3');
  await seedGraph(kb, 'grun3', 'r1', '@run3');
  const job = await queueJob(kb, 'grun' + kb.slice(-1), 'r1');
  const claimed = await searchIndexQueue(db).claim();
  await db.query('UPDATE cimigraph_search_jobs SET cancel_requested=1 WHERE job_id=?', [job.job_id]);

  let resolveExit;
  const exited = new Promise((resolve) => {
    resolveExit = resolve;
  });
  const result = await superviseSearchIndexJob(db, claimed, {
    spawn: () => ({ send() {}, kill: () => resolveExit(1), exited }),
    renewMs: 5,
    timeoutMs: 60000,
  });
  assert.equal(result.outcome, 'cancelled');
  const after = await row(job.job_id);
  assert.equal(after.state, 'cancelled');
  assert.equal(after.failure, 'cancelled');
  assert.equal(after.next_run, null);
});

test('a graceful stop leaves the row running for the next holder', async () => {
  const kb = 'kb-run4';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-run4');
  await seedGraph(kb, 'grun4', 'r1', '@run4');
  const job = await queueJob(kb, 'grun' + kb.slice(-1), 'r1');
  const claimed = await searchIndexQueue(db).claim();

  let resolveExit;
  const exited = new Promise((resolve) => {
    resolveExit = resolve;
  });
  const result = await superviseSearchIndexJob(db, claimed, {
    spawn: () => ({ send() {}, kill: () => resolveExit(1), exited }),
    onTerminate: (kill) => {
      setTimeout(() => kill('worker_stopped'), 5);
    },
    renewMs: 60000,
    timeoutMs: 60000,
  });
  assert.equal(result.outcome, 'stopped');
  // The departing pod neither fails the task nor clears ownership: lease
  // expiry + a later claim recovers it at the next attempt.
  const after = await row(job.job_id);
  assert.equal(after.state, 'running');
  assert.equal(after.owner, claimed.owner);
  await expireLease(job.job_id);
  const next = await searchIndexQueue(db).claim();
  assert.equal(next.job_id, job.job_id);
  assert.equal(Number(next.attempt), 2);
});

test('a task that exceeds the supervision timeout fails as job_timeout', async () => {
  const kb = 'kb-run5';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-run5');
  await seedGraph(kb, 'grun5', 'r1', '@run5');
  const job = await queueJob(kb, 'grun' + kb.slice(-1), 'r1');
  const claimed = await searchIndexQueue(db).claim();

  let resolveExit;
  const exited = new Promise((resolve) => {
    resolveExit = resolve;
  });
  const result = await superviseSearchIndexJob(db, claimed, {
    spawn: () => ({ send() {}, kill: () => resolveExit(1), exited }),
    renewMs: 60000,
    timeoutMs: 5,
  });
  assert.equal(result.outcome, 'failed');
  assert.equal(result.failure, 'job_timeout');
  const after = await row(job.job_id);
  assert.equal(after.state, 'failed');
  assert.equal(after.failure, 'job_timeout');
  assert.ok(after.next_run != null);
});

test('a write-back on a lost lease is left to reconciliation', async () => {
  const kb = 'kb-run6';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-run6');
  await seedGraph(kb, 'grun6', 'r1', '@run6');
  const job = await queueJob(kb, 'grun' + kb.slice(-1), 'r1');
  const claimed = await searchIndexQueue(db).claim();
  // The lease expires while the child is still running: whoever requeued the
  // task owns the outcome, so the parent must not write over it.
  await expireLease(job.job_id);

  const result = await superviseSearchIndexJob(db, claimed, {
    spawn: () => ({ send() {}, kill() {}, exited: Promise.resolve(1) }),
    renewMs: 60000,
    timeoutMs: 60000,
  });
  assert.equal(result.outcome, 'settled_externally');
  assert.equal(result.state, 'running');
  const after = await row(job.job_id);
  assert.equal(after.state, 'running');
  // Reconciliation requeues the orphaned row for the next holder.
  const next = await searchIndexQueue(db).claim();
  assert.equal(next.job_id, job.job_id);
  assert.equal(Number(next.attempt), 2);
});

test('the third failed attempt is terminal: no retry is scheduled', async () => {
  const kb = 'kb-run7';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-run7');
  await seedGraph(kb, 'grun7', 'r1', '@run7');
  const job = await queueJob(kb, 'grun' + kb.slice(-1), 'r1');
  const queue = searchIndexQueue(db);
  const child = () => ({ send() {}, kill() {}, exited: Promise.resolve(1) });

  let claimed = await queue.claim();
  assert.equal(Number(claimed.attempt), 1);
  await expireLease(job.job_id);
  claimed = await queue.claim();
  assert.equal(Number(claimed.attempt), 2);
  await expireLease(job.job_id);
  claimed = await queue.claim();
  assert.equal(Number(claimed.attempt), 3);

  const result = await superviseSearchIndexJob(db, claimed, {
    spawn: child,
    renewMs: 60000,
    timeoutMs: 60000,
  });
  assert.equal(result.outcome, 'failed');
  const after = await row(job.job_id);
  assert.equal(after.state, 'failed');
  assert.equal(after.failure, 'worker_crashed');
  // No scheduled retry: claim() never re-arms a terminal failure.
  assert.equal(after.next_run, null);
  assert.equal(await queue.claim(), undefined);
});
