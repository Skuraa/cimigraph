// Repair plan D collector tests: the two-phase physical delete state
// machine (pending_delete → deleting → deleted), retry-with-clue on failed
// deletes, manifest-reference protection, running-build guards and idempotent
// rounds. Elasticsearch is faked at the fetch boundary.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../src/database.js';
import { ensureSearchIndexJob, searchIndexQueue, setSearchEnabled } from '../src/search-index-versions.js';
import {
  collectSearchParts,
  gcOnce,
  writersFor,
  PART_DELETE_LEASE_MS,
  PART_DELETE_RETRY_MS,
} from '../src/search-index-gc.js';
import { collectSearch } from '../src/search-index-versions.js';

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
  const home = await mkdtemp(join(tmpdir(), 'cimigraph-gc-test-'));
  const file = join(home, 'registry.sqlite');
  await applySchema(file);
  env.CIMIGRAPH_SQLITE = file;
  db = await openDatabase(env);
});

test.after(async () => {
  await db?.close();
});

function fakeEs() {
  const state = { docs: new Map(), calls: [], deleteResponses: [], countOverride: null };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(String(init.body)) : {};
    state.calls.push({ method, path: u.pathname });
    const json = (obj, status = 200) => ({ status, text: async () => JSON.stringify(obj) });
    if (method === 'POST' && u.pathname === '/idx/_count') {
      const partId = body.query && body.query.term && body.query.term.part_id;
      const n =
        state.countOverride != null
          ? state.countOverride
          : [...state.docs.values()].filter((d) => d.part_id === partId).length;
      return json({ count: n });
    }
    if (method === 'POST' && u.pathname === '/idx/_delete_by_query') {
      if (state.deleteResponses.length) return json(state.deleteResponses.shift());
      const partId = body.query && body.query.term && body.query.term.part_id;
      let deleted = 0;
      for (const [id, doc] of state.docs)
        if (doc.part_id === partId) {
          state.docs.delete(id);
          deleted += 1;
        }
      return json({ deleted, version_conflicts: 0, failures: [] });
    }
    if (method === 'PUT' && u.pathname === '/idx') return json({ acknowledged: true });
    if (method === 'GET' && u.pathname === '/idx/_mapping') return json({ idx: { mappings: {} } });
    return json({ error: `unhandled ${method} ${u.pathname}` }, 400);
  };
  return { state, fetchImpl };
}

async function now() {
  const [row] = await db.query('SELECT CAST(unixepoch()*1000 AS INTEGER) AS now');
  return Number(row.now);
}

async function seedGraph(kb, gid, revision, storage) {
  await db.query("INSERT INTO cimigraph_versions(storage_id,expires,backend) VALUES (?,NULL,'sqlite')", [storage]);
  await db.query(
    'INSERT INTO cimigraph_graphs(kb_id,graph_id,revision,metadata,storage_id) VALUES (?,?,?,?,?)',
    [kb, gid, revision, JSON.stringify({ name: 'g', indexVersion: 1, lineBase: 1, pages: 1, stats: { nodes: 1, edges: 0 } }), storage],
  );
  await db.query(
    'INSERT INTO cimigraph_sources(graph_id,kb_id,source_id,git_url,branch) VALUES (?,?,?,?,?)',
    [gid, kb, `src-${gid}`, 'https://example.com/repo.git', 'main'],
  );
}

async function seedPart(partId, kb, gid, profile, { state = 'pending_delete', deleteAfter = null, docs = 0, es = null, target = 'idx', files = 0 } = {}) {
  await db.query(
    `INSERT INTO cimigraph_search_parts(part_id,kb_id,graph_id,profile_id,bucket_no,digest,target_refs,state,doc_count,delete_after,attempt_id,expected_docs,doc_digest)
     VALUES (?,?,?,? ,0,'digest-1',?, ?, ?, ?, NULL, ?, 'doc-digest')`,
    [partId, kb, gid, profile, JSON.stringify([{ provider: 'elasticsearch', index: target }]), state, docs, deleteAfter, docs],
  );
  for (let i = 0; i < files; i += 1)
    await db.query(
      'INSERT INTO cimigraph_search_files(part_id,path_key,blob_oid,symbol_digest,input_digest,chunk_count) VALUES (?,?,?,?,?,?)',
      [partId, `pk-${i}`, `oid-${i}`, 'sym', 'in', 1],
    );
  if (es)
    for (let i = 0; i < docs; i += 1) es.state.docs.set(`${partId}:${i}`, { part_id: partId, path: `p${i}` });
}

const gcOpts = (es, over = {}) => ({ fetchImpl: es.fetchImpl, log: () => {}, ...over });

test('unreferenced parts are physically deleted, then dropped from PG', async () => {
  const es = fakeEs();
  const t = await now();
  await seedPart('pt-del1', 'kb-gc1', 'ggc1', 'p1', { deleteAfter: t - 1000, docs: 2, es, files: 2 });

  const result = await collectSearchParts(db, gcOpts(es));
  assert.equal(result.locked, 1);
  assert.equal(result.deleted, 1);
  assert.equal(result.failed, 0);
  // Physical phase: the documents are gone from the index...
  assert.equal([...es.state.docs.values()].filter((d) => d.part_id === 'pt-del1').length, 0);
  assert.ok(es.state.calls.some((c) => c.path === '/idx/_delete_by_query'));
  // ...and the row records the confirmed deletion.
  const [part] = await db.query('SELECT state,delete_attempts FROM cimigraph_search_parts WHERE part_id=?', ['pt-del1']);
  assert.equal(part.state, 'deleted');
  assert.equal(Number(part.delete_attempts), 1);

  // The next PG-side collection round drops the confirmed row and its files.
  await collectSearch(db);
  const gone = await db.query('SELECT * FROM cimigraph_search_parts WHERE part_id=?', ['pt-del1']);
  assert.equal(gone.length, 0);
  const files = await db.query('SELECT * FROM cimigraph_search_files WHERE part_id=?', ['pt-del1']);
  assert.equal(files.length, 0);
});

test('a failed physical delete keeps the clue and retries with a fresh deadline', async () => {
  const es = fakeEs();
  es.state.deleteResponses.push({ deleted: 0, version_conflicts: 0, failures: [{ cause: { type: 'es_test_outage' } }] });
  const t = await now();
  await seedPart('pt-fail1', 'kb-gc2', 'ggc2', 'p1', { deleteAfter: t - 1000, docs: 2, es });

  const result = await collectSearchParts(db, gcOpts(es));
  assert.equal(result.deleted, 0);
  assert.equal(result.failed, 1);
  assert.equal(result.failures[0].error, 'delete_by_query failures: es_test_outage');
  const [part] = await db.query(
    'SELECT state,delete_attempts,delete_after FROM cimigraph_search_parts WHERE part_id=?',
    ['pt-fail1'],
  );
  // Back to pending_delete with a retry deadline and the attempt clue.
  assert.equal(part.state, 'pending_delete');
  assert.equal(Number(part.delete_attempts), 1);
  assert.ok(Number(part.delete_after) > t);

  // The outage heals; the expired retry succeeds on the second round.
  await db.query('UPDATE cimigraph_search_parts SET delete_after=delete_after-120000 WHERE part_id=?', ['pt-fail1']);
  const second = await collectSearchParts(db, gcOpts(es));
  assert.equal(second.deleted, 1);
  const [after] = await db.query('SELECT state,delete_attempts FROM cimigraph_search_parts WHERE part_id=?', ['pt-fail1']);
  assert.equal(after.state, 'deleted');
  assert.equal(Number(after.delete_attempts), 2);
});

test('a residual audit keeps the part retryable', async () => {
  const es = fakeEs();
  // The delete reports success but the audit still sees documents: a
  // misreporting cluster must not mark the part deleted.
  es.state.countOverride = 1;
  const t = await now();
  await seedPart('pt-res1', 'kb-gc3', 'ggc3', 'p1', { deleteAfter: t - 1000, docs: 1, es });

  const result = await collectSearchParts(db, gcOpts(es));
  assert.equal(result.failed, 1);
  assert.match(result.failures[0].error, /residual documents after delete: 1/);
  const [part] = await db.query('SELECT state FROM cimigraph_search_parts WHERE part_id=?', ['pt-res1']);
  assert.equal(part.state, 'pending_delete');
});

test('a part referenced by a live manifest is never locked and revives', async () => {
  const es = fakeEs();
  const t = await now();
  await seedPart('pt-ref1', 'kb-gc4', 'ggc4', 'p1', { deleteAfter: t - 1000, docs: 1, es });
  // A published manifest still references the part (incremental reuse).
  await db.query(
    `INSERT INTO cimigraph_search_manifests(manifest_id,kb_id,graph_id,revision,profile_id,state,expected_chunks,verified_chunks,attempt_id,created)
     VALUES ('mf-1','kb-gc4','ggc4','r1','p1','published',1,1,NULL,?)`,
    [t],
  );
  await db.query("INSERT INTO cimigraph_search_manifest_parts(manifest_id,bucket_no,part_id) VALUES ('mf-1',0,'pt-ref1')");

  const result = await collectSearchParts(db, gcOpts(es));
  assert.equal(result.locked, 0);
  assert.ok(!es.state.calls.some((c) => c.path === '/idx/_delete_by_query'));
  // The PG-side collector revives it out of the delete queue entirely.
  await collectSearch(db);
  const [part] = await db.query('SELECT state,delete_after FROM cimigraph_search_parts WHERE part_id=?', ['pt-ref1']);
  assert.equal(part.state, 'active');
  assert.equal(part.delete_after, null);
});

test('a running build guards its own parts but not other graphs', async () => {
  const es = fakeEs();
  const kb = 'kb-gc5';
  await setSearchEnabled(db, kb, true, 'p1');
  await seedGraph(kb, 'ggc5a', 'r1', '@gc5a');
  await seedGraph(kb, 'ggc5b', 'r1', '@gc5b');
  const job = await db.transaction((q) =>
    ensureSearchIndexJob(db, q, { kb, graphId: 'ggc5a', revision: 'r1', sourceId: 'src-ggc5a', indexJobId: null }),
  );
  // The build for ggc5a is running with a valid lease.
  const claimed = await searchIndexQueue(db).claim();
  assert.equal(claimed.job_id, job.job_id);
  const t = await now();
  await seedPart('pt-guarded', kb, 'ggc5a', 'p1', { deleteAfter: t - 1000, docs: 1, es });
  await seedPart('pt-free', kb, 'ggc5b', 'p1', { deleteAfter: t - 1000, docs: 1, es });

  const result = await collectSearchParts(db, gcOpts(es));
  // The busy graph's part is untouched; the other graph's part is collected
  // — the collector keeps making progress while builds run.
  assert.equal(result.locked, 1);
  assert.equal(result.deleted, 1);
  const [guarded] = await db.query('SELECT state FROM cimigraph_search_parts WHERE part_id=?', ['pt-guarded']);
  assert.equal(guarded.state, 'pending_delete');
  const [free] = await db.query('SELECT state FROM cimigraph_search_parts WHERE part_id=?', ['pt-free']);
  assert.equal(free.state, 'deleted');
});

test('a part whose collector died mid-delete is re-locked and finished', async () => {
  const es = fakeEs();
  const t = await now();
  // 'deleting' with an expired lease: the collector crashed between locking
  // and confirming.
  await seedPart('pt-stuck', 'kb-gc6', 'ggc6', 'p1', { state: 'deleting', deleteAfter: t - 1000, docs: 1, es });

  const result = await collectSearchParts(db, gcOpts(es));
  assert.equal(result.locked, 1);
  assert.equal(result.deleted, 1);
  const [part] = await db.query('SELECT state,delete_attempts FROM cimigraph_search_parts WHERE part_id=?', ['pt-stuck']);
  assert.equal(part.state, 'deleted');
  assert.equal(Number(part.delete_attempts), 1);
});

test('an unsupported physical target surfaces as a retryable failure', async () => {
  const es = fakeEs();
  const t = await now();
  await seedPart('pt-s3', 'kb-gc7', 'ggc7', 'p1', { deleteAfter: t - 1000, docs: 1, es, target: 'idx' });
  // Target refs claim a provider the collector cannot talk to.
  await db.query(
    "UPDATE cimigraph_search_parts SET target_refs='[{\"provider\":\"s3\",\"bucket\":\"b\"}]' WHERE part_id='pt-s3'",
  );
  const result = await collectSearchParts(db, gcOpts(es));
  assert.equal(result.failed, 1);
  assert.match(result.failures[0].error, /unsupported physical target/);
  const [part] = await db.query('SELECT state,delete_attempts FROM cimigraph_search_parts WHERE part_id=?', ['pt-s3']);
  assert.equal(part.state, 'pending_delete');
  assert.equal(Number(part.delete_attempts), 1);
});

test('gcOnce runs a full idempotent round', async () => {
  const es = fakeEs();
  const t = await now();
  await seedPart('pt-round1', 'kb-gc8', 'ggc8', 'p1', { deleteAfter: t - 1000, docs: 2, es, files: 1 });

  const first = await gcOnce(db, gcOpts(es));
  assert.equal(first.parts.locked, 1);
  assert.equal(first.parts.deleted, 1);
  const [mid] = await db.query('SELECT state FROM cimigraph_search_parts WHERE part_id=?', ['pt-round1']);
  assert.equal(mid.state, 'deleted');

  // The second round drops the confirmed row and locks nothing new.
  const second = await gcOnce(db, gcOpts(es));
  assert.equal(second.parts.locked, 0);
  assert.equal(second.parts.deleted, 0);
  const rows = await db.query('SELECT * FROM cimigraph_search_parts WHERE part_id=?', ['pt-round1']);
  assert.equal(rows.length, 0);
});

test('writersFor caches one writer per target and rejects unknown providers', () => {
  const es = fakeEs();
  const factory = writersFor(db, { baseUrl: 'http://es.test', fetchImpl: es.fetchImpl });
  const a = factory({ provider: 'elasticsearch', index: 'idx' });
  const b = factory({ provider: 'elasticsearch', index: 'idx' });
  assert.equal(a, b);
  assert.notEqual(a, factory({ provider: 'elasticsearch', index: 'other' }));
  assert.throws(() => factory({ provider: 's3', bucket: 'b' }), /unsupported physical target/);
  // Retry windows are part of the contract the tests rely on.
  assert.ok(PART_DELETE_LEASE_MS > 0 && PART_DELETE_RETRY_MS > 0);
});
