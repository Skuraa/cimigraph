// Search worker pipeline tests (design §5.1/§7/§9.2): projection into bucketed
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
import { ensureSearchJob, searchHead, setSearchEnabled } from '../src/index-versions.js';
import { createEsWriter } from '../src/es-writer.js';
import {
  isTestPath,
  lexicalTerms,
  normalizePathKey,
  runSearchOnce,
} from '../src/search-worker.js';

const env = { ...process.env, CIMIGRAPH_DRIVER: 'sqlite' };
let db;
let home;

async function applySchema(file) {
  const raw = await readFile(new URL('../../../migrate/schema.sql', import.meta.url), 'utf8');
  const sqliteDdl = raw
    .replaceAll(' COLLATE "C"', '')
    .replace(
      /INSERT INTO cimigraph_schema\(version\) SELECT generate_series\(1,8\) ON CONFLICT DO NOTHING;/,
      "INSERT OR IGNORE INTO cimigraph_schema(version) VALUES (1),(2),(3),(4),(5),(6),(7),(8);",
    );
  const handle = new DatabaseSync(file);
  handle.exec(sqliteDdl);
  handle.close();
}

test.before(async () => {
  home = await mkdtemp(join(tmpdir(), 'cimigraph-worker-test-'));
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
  };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const path = u.pathname + u.search;
    const method = (init.method || 'GET').toUpperCase();
    const bodyText = String(init.body || '');
    state.calls.push({ method, path });
    const json = (obj, status = 200) => ({ status, text: async () => JSON.stringify(obj) });
    if (method === 'PUT' && u.pathname === '/idx') return json({ acknowledged: true });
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
      return json({ errors: items.some((it) => it.index.status >= 400), items });
    }
    if (method === 'POST' && u.pathname === '/idx/_refresh') return json({ _shards: {} });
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

async function seedGraph(kb, gid, revision, storage, nodes, { link = true } = {}) {
  await db.query("INSERT INTO cimigraph_versions(storage_id,expires,backend) VALUES (?,NULL,'sqlite')", [storage]);
  if (link) {
    await db.query(
      'INSERT INTO cimigraph_graphs(kb_id,graph_id,revision,metadata,storage_id) VALUES (?,?,?,?,?)',
      [kb, gid, revision, '{"name":"g"}', storage],
    );
  }
  await db.query('INSERT INTO cimigraph_pages(graph_id,page,payload) VALUES (?,?,?)', [
    storage,
    1,
    JSON.stringify(nodes.map((n) => ({ type: 'node', data: n }))),
  ]);
}

const fileNode = (filePath, content, name) => ({
  label: 'File',
  name: name || filePath.split('/').pop(),
  properties: { filePath, content, startLine: 1, endLine: 40 },
});

const pipeline = async function* (node) {
  // Content-sensitive so the digest actually changes when content changes.
  yield { text: `${node.name} lexical body ${node.content ?? ''}`, startLine: 1, endLine: 2 };
};
const embed = async (texts) => texts.map((_, i) => Float32Array.from([i % 4, 1, 2, 3]));
const identity = async () => ({ model: 'model-x', dimensions: 4, provider: 'http:test' });
const fastSleep = async () => {};

const workerOpts = (es, over = {}) => ({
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
    ensureSearchJob(db, q, { kb, graphId: gid, revision: rev, sourceId: 'src', indexJobId: `ij-${kb}-${rev}` }),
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
  const result = await runSearchOnce(db, workerOpts(es));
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

test('unchanged buckets reuse the prior part without rewriting ES', async () => {
  const kb = 'kb-w2';
  await isolate(kb);
  await setSearchEnabled(db, kb, true, 'profile-w2');
  await seedGraph(kb, 'g2', 'r1', '@sw2', [fileNode('src/a.ts', 'aaa', 'a.ts')]);
  await queueJob(kb, 'g2', 'r1');
  const es = fakeEs();
  const first = await runSearchOnce(db, workerOpts(es));
  assert.equal(first.state, 'succeeded');
  assert.equal(first.parts[0].reused, false);
  const firstPartId = first.parts[0].partId;
  const docsAfterFirst = es.state.docs.size;

  // New revision, identical content: digest matches -> same part id reused.
  // graph_id is the PK of cimigraph_graphs, so later revisions only swap the
  // pointer below; storage rows are freshly seeded with link=false.
  await seedGraph(kb, 'g2', 'r2', '@sw2b', [fileNode('src/a.ts', 'aaa', 'a.ts')], { link: false });
  await db.query('UPDATE cimigraph_graphs SET revision=?,storage_id=? WHERE kb_id=? AND graph_id=?', ['r2', '@sw2b', kb, 'g2']);
  await queueJob(kb, 'g2', 'r2');
  const second = await runSearchOnce(db, workerOpts(es));
  assert.equal(second.state, 'succeeded');
  assert.equal(second.parts.length, 1);
  assert.equal(second.parts[0].partId, firstPartId);
  assert.equal(second.parts[0].reused, true);
  assert.equal(es.state.docs.size, docsAfterFirst, 'no new ES docs for unchanged bucket');
  const bulkCalls = es.state.calls.filter((c) => c.path.startsWith('/idx/_bulk')).length;
  assert.equal(bulkCalls, 1, 'second run performs no bulk writes');
  const head = await searchHead(db, kb, 'g2', 'profile-w2');
  const manifests = await db.query(
    'SELECT manifest_id FROM cimigraph_search_manifests WHERE kb_id=? ORDER BY created',
    [kb],
  );
  assert.equal(manifests.length, 2);
  assert.equal(head.manifest_id, manifests[manifests.length - 1].manifest_id);

  // Changed content: digest changes -> new part id and a real rewrite.
  await seedGraph(kb, 'g2', 'r3', '@sw2c', [fileNode('src/a.ts', 'CHANGED', 'a.ts')], { link: false });
  await db.query('UPDATE cimigraph_graphs SET revision=?,storage_id=? WHERE kb_id=? AND graph_id=?', ['r3', '@sw2c', kb, 'g2']);
  await queueJob(kb, 'g2', 'r3');
  const third = await runSearchOnce(db, workerOpts(es));
  assert.equal(third.state, 'succeeded');
  assert.notEqual(third.parts[0].partId, firstPartId);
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
  const result = await runSearchOnce(db, workerOpts(es, { writeAttempts: 4 }));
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
  const result = await runSearchOnce(db, workerOpts(es));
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

test('visibility mismatch fails the job instead of sealing short', async () => {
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
  const result = await runSearchOnce(db, workerOpts(es, { writer }));
  assert.equal(result.state, 'failed');
  assert.equal(result.failure, 'visibility_mismatch');
  const manifests = await db.query('SELECT * FROM cimigraph_search_manifests WHERE kb_id=?', [kb]);
  assert.equal(manifests.length, 0);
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
  const result = await runSearchOnce(db, workerOpts(es, { pipeline: cancelDuringProjection }));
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
  const result = await runSearchOnce(db, workerOpts(es));
  assert.equal(result.state, 'failed');
  assert.equal(result.failure, 'profile_mismatch');
});

test('lexical helpers: normalization, test detection and CJK terms', () => {
  assert.equal(normalizePathKey('C:\\repo\\Src\\A.ts'), 'repo/src/a.ts');
  assert.equal(isTestPath('src/__tests__/a.test.ts'), true);
  assert.equal(isTestPath('src/app/a.ts'), false);
  const terms = lexicalTerms('Hello_World 你好世界');
  assert.ok(terms.includes('hello_world'));
  assert.ok(terms.includes('你好') && terms.includes('好世') && terms.includes('世界'));
  assert.deepEqual(lexicalTerms(''), []);
});
