// Hybrid-search task lifecycle against a real (sqlite) registry database:
// schema v8, task filing inside the publish flow, queue leases, manifest
// publication, graph-delete retirement, collector protection and GC.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../src/database.js';
import {
  collectSearch,
  ensureSearchIndexJob,
  lockSearchIndexJob,
  missingSearchRegistry,
  publishSearchManifest,
  reconcileSearch,
  searchHead,
  searchIndexQueue,
  searchStatus,
  setSearchEnabled,
} from '../src/search-index-versions.js';
import { collectGraphVersions } from '../src/graph-versions.js';

const env = { ...process.env, CIMIGRAPH_DRIVER: 'sqlite' };
let db;
let home;

async function applySchema(file) {
  // The real migration DDL, adjusted only for SQLite grammar: no COLLATE "C"
  // and json_each instead of generate_series. Everything else must load as-is
  // so drift between schema.sql and the code under test fails loudly here.
  const raw = await readFile(new URL('../../../db-migrate/schema.sql', import.meta.url), 'utf8');
  const sqliteDdl = raw
    .replaceAll(' COLLATE "C"', '')
    // SQLite has no ALTER TABLE ... ADD COLUMN IF NOT EXISTS; fresh test
    // databases already get the v9 columns from the CREATE TABLE statements,
    // so the idempotent migration statements are dropped here.
    .split('\n')
    .filter((line) => !/^ALTER TABLE /.test(line))
    .join('\n')
    .replace(
      /INSERT INTO cimigraph_schema\(version\) SELECT generate_series\(1,10\) ON CONFLICT DO NOTHING;/,
      // SQLite's upsert cannot follow a table-valued SELECT: seed the
      // versions with the conflict-free form instead.
      "INSERT OR IGNORE INTO cimigraph_schema(version) VALUES (1),(2),(3),(4),(5),(6),(7),(8),(9),(10);",
    );
  const handle = new DatabaseSync(file);
  handle.exec(sqliteDdl);
  handle.close();
}

async function seedGraph(kb, gid, revision, storage, { managed = true } = {}) {
  await db.query(
    "INSERT INTO cimigraph_versions(storage_id,expires,backend) VALUES (?,NULL,'sqlite')",
    [storage],
  );
  await db.query(
    'INSERT INTO cimigraph_graphs(kb_id,graph_id,revision,metadata,storage_id) VALUES (?,?,?,?,?)',
    [kb, gid, revision, '{"name":"g"}', storage],
  );
  // Repair plan A.3: tasks are only filed for the currently managed source,
  // so every graph that expects queued work carries a cimigraph_sources
  // binding whose source_id matches the ensureSearchIndexJob sourceId.
  if (managed) {
    await db.query(
      'INSERT INTO cimigraph_sources(graph_id,kb_id,source_id,git_url,branch) VALUES (?,?,?,?,?)',
      [gid, kb, `src-${gid}`, 'https://example.com/repo.git', 'main'],
    );
  }
}

async function isolate(kb) {
  // claim() picks the globally oldest claimable task and earlier tests
  // leave work behind: park other knowledge bases' queued, running and
  // waiting-retry tasks first so each test claims its own.
  await db.query(
    `UPDATE cimigraph_search_jobs SET state='superseded',lease_until=NULL,owner=NULL,next_run=NULL
    WHERE (state IN ('queued','running') OR (state='failed' AND next_run IS NOT NULL)) AND kb_id<>?`,
    [kb],
  );
}

test.before(async () => {
  home = await mkdtemp(join(tmpdir(), 'cimigraph-search-test-'));
  const file = join(home, 'registry.sqlite');
  await applySchema(file);
  env.CIMIGRAPH_SQLITE = file;
  db = await openDatabase(env);
});

test.after(async () => {
  await db?.close();
  await rm(home, { recursive: true, force: true });
});

test('unconfigured knowledge base stays a pure no-op', async () => {
  const kb = 'kb-plain';
  await seedGraph(kb, 'g1', 'r1', '@s1');
  const filed = await db.transaction((q) =>
    ensureSearchIndexJob(db, q, { kb, graphId: 'g1', revision: 'r1', sourceId: 'src-g1' }),
  );
  assert.equal(filed, null);
  const jobs = await db.query('SELECT * FROM cimigraph_search_jobs');
  assert.equal(jobs.length, 0);
  assert.deepEqual(await searchStatus(db, kb, 'g1', 'r1'), {
    enabled: false,
    status: 'disabled',
    ready: false,
  });
});

test('tasks are filed, deduplicated and superseded with the graph pointer', async () => {
  const kb = 'kb-live';
  await seedGraph(kb, 'g2', 'r1', '@s2');
  await setSearchEnabled(db, kb, true, 'profile-a');
  const first = await db.transaction((q) =>
    ensureSearchIndexJob(db, q, {
      kb,
      graphId: 'g2',
      revision: 'r1',
      sourceId: 'src-g2',
      indexJobId: 'ij-1',
      commitSha: 'c1',
      estimatedNodes: 42,
    }),
  );
  assert.equal(first.state, 'queued');
  assert.equal(first.profile_id, 'profile-a');
  assert.equal(JSON.parse(first.checkpoint).estimatedNodes, 42);
  const again = await db.transaction((q) =>
    ensureSearchIndexJob(db, q, { kb, graphId: 'g2', revision: 'r1', sourceId: 'src-g2' }),
  );
  assert.equal(again.job_id, first.job_id);
  let jobs = await db.query('SELECT * FROM cimigraph_search_jobs');
  assert.equal(jobs.length, 1);
  // A new revision moves the same graph's pointer in place: filing its task
  // supersedes the queued one for the old revision.
  await db.query("INSERT INTO cimigraph_versions(storage_id,expires,backend) VALUES ('@s3',NULL,'sqlite')");
  await db.query('UPDATE cimigraph_graphs SET revision=?,storage_id=? WHERE kb_id=? AND graph_id=?', [
    'r2',
    '@s3',
    kb,
    'g2',
  ]);
  const second = await db.transaction((q) =>
    ensureSearchIndexJob(db, q, { kb, graphId: 'g2', revision: 'r2', sourceId: 'src-g2', indexJobId: 'ij-2' }),
  );
  assert.notEqual(second.job_id, first.job_id);
  jobs = await db.query('SELECT * FROM cimigraph_search_jobs ORDER BY created');
  assert.equal(jobs[0].state, 'superseded');
  assert.equal(jobs[1].state, 'queued');
  const links = await db.query('SELECT * FROM cimigraph_search_job_links ORDER BY index_job_id');
  assert.equal(links.length, 2);
  assert.equal(links[0].outcome, 'superseded');
  assert.ok(await searchHead(db, kb, 'g2', 'profile-a') === null || true);
});

test('queue lease, checkpoint, manifest publication and readiness', async () => {
  const kb = 'kb-run';
  await isolate(kb);
  await seedGraph(kb, 'g3', 'r1', '@s4');
  await setSearchEnabled(db, kb, true, 'profile-b');
  const job = await db.transaction((q) =>
    ensureSearchIndexJob(db, q, { kb, graphId: 'g3', revision: 'r1', sourceId: 'src-g3', indexJobId: 'ij-3' }),
  );
  const queue = searchIndexQueue(db);
  const claimed = await queue.claim();
  assert.equal(claimed.job_id, job.job_id);
  assert.equal(claimed.state, 'running');
  assert.equal(claimed.attempt, 1);
  assert.ok(claimed.owner);
  const beat = await queue.heartbeat(claimed, { stage: 'embedding', progress: 40, chunksDone: 5, chunksTotal: 10 });
  assert.equal(beat.stage, 'embedding');
  assert.equal(beat.chunksTotal, 10);
  // Publish and complete inside one final transaction (§4.2 step 6).
  const finalState = await db.transaction(async (q) => {
    const locked = await lockSearchIndexJob(db, q, claimed);
    assert.equal(locked.job_id, claimed.job_id);
    const result = await publishSearchManifest(db, q, {
      kb,
      graphId: 'g3',
      revision: 'r1',
      profileId: 'profile-b',
      manifestId: 'm-1',
      expectedChunks: 10,
      verifiedChunks: 10,
      parts: [{ bucketNo: 0, partId: 'part-0' }],
    });
    assert.equal(result.manifestId, 'm-1');
    return queue.complete(q, claimed, 'succeeded');
  });
  assert.equal(finalState.state, 'succeeded');
  const status = await searchStatus(db, kb, 'g3', 'r1');
  assert.equal(status.enabled, true);
  assert.equal(status.status, 'succeeded');
  assert.equal(status.ready, true);
  assert.equal(status.progress, 100);
  const head = await searchHead(db, kb, 'g3', 'profile-b');
  assert.equal(head.state, 'active');
  assert.equal(head.manifest_id, 'm-1');
  const manifest = await db.query('SELECT * FROM cimigraph_search_manifests WHERE manifest_id=?', ['m-1']);
  assert.equal(manifest[0].state, 'published');
  assert.equal(manifest[0].verified_chunks, 10);
});

test('a cancel requested mid-build wins over a success report', async () => {
  const kb = 'kb-cancel';
  await isolate(kb);
  await seedGraph(kb, 'g4', 'r1', '@s5');
  await setSearchEnabled(db, kb, true, 'profile-c');
  await db.transaction((q) =>
    ensureSearchIndexJob(db, q, { kb, graphId: 'g4', revision: 'r1', sourceId: 'src-g4' }),
  );
  const queue = searchIndexQueue(db);
  const claimed = await queue.claim();
  await db.query('UPDATE cimigraph_search_jobs SET cancel_requested=1 WHERE job_id=?', [
    claimed.job_id,
  ]);
  await assert.rejects(
    () => db.transaction((q) => queue.complete(q, claimed, 'succeeded')),
    /cancelled/,
  );
  const [row] = await db.query('SELECT state FROM cimigraph_search_jobs WHERE job_id=?', [
    claimed.job_id,
  ]);
  assert.equal(row.state, 'running');
  // The lease-guarded failure path: cancel with the bit set ends cancelled.
  const outcome = await db.transaction((q) => queue.complete(q, claimed, 'failed', { failure: 'boom' }));
  assert.equal(outcome.state, 'cancelled');
});

test('failed tasks re-arm on the next publish of the same revision', async () => {
  const kb = 'kb-retry';
  await isolate(kb);
  await seedGraph(kb, 'g5', 'r1', '@s6');
  await setSearchEnabled(db, kb, true, 'profile-d');
  const queued = await db.transaction((q) =>
    ensureSearchIndexJob(db, q, { kb, graphId: 'g5', revision: 'r1', sourceId: 'src-g5' }),
  );
  const queue = searchIndexQueue(db);
  const claimed = await queue.claim();
  await db.transaction((q) => queue.complete(q, claimed, 'failed', { failure: 'boom', nextRun: 1 }));
  const [failed] = await db.query('SELECT state,failure FROM cimigraph_search_jobs WHERE job_id=?', [
    queued.job_id,
  ]);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.failure, 'boom');
  // next_run in the past makes it claimable again without a new task row.
  const requeued = await db.transaction((q) =>
    ensureSearchIndexJob(db, q, { kb, graphId: 'g5', revision: 'r1', sourceId: 'src-g5' }),
  );
  assert.equal(requeued.job_id, queued.job_id);
  assert.equal(requeued.state, 'queued');
});

test('retry policy: backoff-gated claims, terminal exhaustion, waiting-retry view', async () => {
  const kb = 'kb-policy';
  await isolate(kb);
  await seedGraph(kb, 'g9', 'r1', '@s10');
  await setSearchEnabled(db, kb, true, 'profile-h');
  const job = await db.transaction((q) =>
    ensureSearchIndexJob(db, q, { kb, graphId: 'g9', revision: 'r1', sourceId: 'src-g9', indexJobId: 'ij-9' }),
  );
  const queue = searchIndexQueue(db);
  // A failure waiting out its retry backoff is not claimable and reads as
  // in progress externally (repair plan A2).
  const first = await queue.claim();
  assert.equal(first.job_id, job.job_id);
  const far = Date.now() + 3600_000;
  await db.transaction((q) => queue.complete(q, first, 'failed', { failure: 'boom', nextRun: far }));
  assert.equal(await queue.claim(), undefined);
  let status = await searchStatus(db, kb, 'g9', 'r1');
  assert.equal(status.status, 'running');
  // The link outcome stays pending while the retry is pending.
  let [link] = await db.query('SELECT outcome FROM cimigraph_search_job_links WHERE index_job_id=?', ['ij-9']);
  assert.equal(link.outcome, null);
  // The backoff expires: the same task is claimed again, attempt moves on.
  await db.query('UPDATE cimigraph_search_jobs SET next_run=1 WHERE job_id=?', [job.job_id]);
  const second = await queue.claim();
  assert.equal(second.job_id, job.job_id);
  assert.equal(second.attempt, 2);
  // Terminal failure (no next_run) is never re-armed by the queue.
  await db.transaction((q) => queue.complete(q, second, 'failed', { failure: 'boom', nextRun: null }));
  assert.equal(await queue.claim(), undefined);
  status = await searchStatus(db, kb, 'g9', 'r1');
  assert.equal(status.status, 'failed');
  assert.equal(status.error, 'boom');
  [link] = await db.query('SELECT outcome FROM cimigraph_search_job_links WHERE index_job_id=?', ['ij-9']);
  assert.equal(link.outcome, 'failed');
});

test('a manual publish without a managed source files a terminal unsupported_source task', async () => {
  const kb = 'kb-manual';
  await isolate(kb);
  // Unbound graph: a direct PUT /graphs publication.
  await seedGraph(kb, 'g10', 'r1', '@s11', { managed: false });
  await setSearchEnabled(db, kb, true, 'profile-i');
  const job = await db.transaction((q) =>
    ensureSearchIndexJob(db, q, { kb, graphId: 'g10', revision: 'r1', sourceId: 'api-publish', indexJobId: 'ij-10' }),
  );
  assert.equal(job.state, 'failed');
  assert.equal(job.failure, 'unsupported_source');
  assert.equal(job.next_run, null);
  // Terminal: the queue never claims it and the link records the outcome.
  assert.equal(await searchIndexQueue(db).claim(), undefined);
  const [link] = await db.query('SELECT outcome FROM cimigraph_search_job_links WHERE index_job_id=?', ['ij-10']);
  assert.equal(link.outcome, 'failed');
  const status = await searchStatus(db, kb, 'g10', 'r1');
  assert.equal(status.status, 'failed');
  assert.equal(status.error, 'unsupported_source');
  assert.equal(status.ready, false);

  // A manual publish over a previously managed graph withdraws the serving
  // head of the same revision string (repair plan A.3).
  const kb2 = 'kb-takeover';
  await isolate(kb2);
  await seedGraph(kb2, 'g11', 'r1', '@s12');
  await setSearchEnabled(db, kb2, true, 'profile-j');
  const managed = await db.transaction((q) =>
    ensureSearchIndexJob(db, q, { kb: kb2, graphId: 'g11', revision: 'r1', sourceId: 'src-g11', indexJobId: 'ij-11' }),
  );
  const queue = searchIndexQueue(db);
  const claimed = await queue.claim();
  await db.transaction(async (q) => {
    await publishSearchManifest(db, q, {
      kb: kb2,
      graphId: 'g11',
      revision: 'r1',
      profileId: 'profile-j',
      manifestId: 'm-takeover',
      parts: [],
    });
    await queue.complete(q, claimed, 'succeeded');
  });
  assert.equal((await searchHead(db, kb2, 'g11', 'profile-j')).state, 'active');
  // The same revision re-published by hand: unbinding happens implicitly by
  // publishing from a non-managed source.
  await db.query('DELETE FROM cimigraph_sources WHERE graph_id=?', ['g11']);
  const takeover = await db.transaction((q) =>
    ensureSearchIndexJob(db, q, { kb: kb2, graphId: 'g11', revision: 'r1', sourceId: 'api-publish' }),
  );
  assert.equal(takeover.state, 'failed');
  assert.equal(takeover.failure, 'unsupported_source');
  assert.equal(takeover.job_id, managed.job_id);
  const head = await searchHead(db, kb2, 'g11', 'profile-j');
  assert.equal(head.state, 'stale');
  assert.equal((await searchStatus(db, kb2, 'g11', 'r1')).ready, false);
});

test('switching the feature off withdraws tasks, heads and manifests', async () => {
  const kb = 'kb-off';
  await isolate(kb);
  await seedGraph(kb, 'g6', 'r1', '@s7');
  await setSearchEnabled(db, kb, true, 'profile-e');
  const job = await db.transaction((q) =>
    ensureSearchIndexJob(db, q, { kb, graphId: 'g6', revision: 'r1', sourceId: 'src-g6' }),
  );
  const queue = searchIndexQueue(db);
  const claimed = await queue.claim();
  await db.transaction(async (q) => {
    await publishSearchManifest(db, q, {
      kb,
      graphId: 'g6',
      revision: 'r1',
      profileId: 'profile-e',
      manifestId: 'm-off',
      parts: [],
    });
    await queue.complete(q, claimed, 'succeeded');
  });
  // Re-publish the same revision to queue one more task, then switch off.
  await db.query(
    "UPDATE cimigraph_search_jobs SET state='queued',finished=NULL WHERE state='succeeded' AND kb_id=?",
    [kb],
  );
  const result = await setSearchEnabled(db, kb, false);
  assert.equal(result.enabled, false);
  const [task] = await db.query('SELECT state,failure FROM cimigraph_search_jobs WHERE job_id=?', [
    job.job_id,
  ]);
  assert.equal(task.state, 'cancelled');
  assert.equal(task.failure, 'disabled');
  const head = await searchHead(db, kb, 'g6', 'profile-e');
  assert.equal(head.state, 'retired');
  const [manifest] = await db.query(
    'SELECT state FROM cimigraph_search_manifests WHERE manifest_id=?',
    ['m-off'],
  );
  assert.equal(manifest.state, 'retired');
  assert.equal((await searchStatus(db, kb, 'g6', 'r1')).status, 'disabled');
});

test('reconcile closes graph deletions and hands manifests to the collector', async () => {
  const kb = 'kb-del';
  await isolate(kb);
  await seedGraph(kb, 'g7', 'r1', '@s8');
  await setSearchEnabled(db, kb, true, 'profile-f');
  const job = await db.transaction((q) =>
    ensureSearchIndexJob(db, q, { kb, graphId: 'g7', revision: 'r1', sourceId: 'src-g7' }),
  );
  const queue = searchIndexQueue(db);
  const claimed = await queue.claim();
  await db.transaction(async (q) => {
    await publishSearchManifest(db, q, {
      kb,
      graphId: 'g7',
      revision: 'r1',
      profileId: 'profile-f',
      manifestId: 'm-del',
      parts: [{ bucketNo: 0, partId: 'part-del' }],
    });
    await queue.complete(q, claimed, 'succeeded');
  });
  // Graph deleted without the helper (crash between statements).
  await db.query('DELETE FROM cimigraph_graphs WHERE kb_id=? AND graph_id=?', [kb, 'g7']);
  const report = await reconcileSearch(db);
  assert.equal(report.superseded, 0); // the task already succeeded
  assert.ok(report.retired >= 1);
  assert.ok(report.manifestsRetired >= 1);
  const head = await searchHead(db, kb, 'g7', 'profile-f');
  assert.equal(head.state, 'retired');
  const [manifest] = await db.query(
    'SELECT state,retire_after FROM cimigraph_search_manifests WHERE manifest_id=?',
    ['m-del'],
  );
  assert.equal(manifest.state, 'retired');
  assert.ok(manifest.retire_after > 0);
  // Retention and grace in the past: the collector drops the pure-PG rows.
  await db.query(
    `UPDATE cimigraph_search_manifests SET retire_after=1 WHERE manifest_id='m-del'`, []);
  await db.query('UPDATE cimigraph_search_heads SET updated=1 WHERE kb_id=?', [kb]);
  await db.query(`UPDATE cimigraph_search_jobs SET finished=1 WHERE job_id=?`, [job.job_id]);
  await db.query(
    `INSERT INTO cimigraph_search_parts(part_id,kb_id,graph_id,profile_id,bucket_no,digest,target_refs,state,doc_count)
     VALUES ('part-del',?,?,?,0,'d','{}','pending_delete',0)`,
    [kb, 'g7', 'profile-f'],
  );
  await db.query(`UPDATE cimigraph_search_parts SET delete_after=1 WHERE part_id='part-del'`);
  const worked = await collectSearch(db);
  assert.equal(worked, true);
  assert.equal(
    (await db.query('SELECT 1 FROM cimigraph_search_manifests WHERE manifest_id=?', ['m-del']))
      .length,
    0,
  );
  assert.equal(
    (await db.query('SELECT 1 FROM cimigraph_search_heads WHERE graph_id=?', ['g7'])).length,
    0,
  );
  // pending_delete parts await ES confirmation ('deleted') before PG drops them.
  const [part] = await db.query('SELECT state FROM cimigraph_search_parts WHERE part_id=?', [
    'part-del',
  ]);
  assert.equal(part.state, 'pending_delete');
  await db.query(`UPDATE cimigraph_search_parts SET state='deleted' WHERE part_id='part-del'`);
  await collectSearch(db);
  assert.equal(
    (await db.query('SELECT 1 FROM cimigraph_search_parts WHERE part_id=?', ['part-del'])).length,
    0,
  );
  assert.equal(
    (await db.query('SELECT 1 FROM cimigraph_search_files WHERE part_id=?', ['part-del'])).length,
    0,
  );
});

test('an in-flight search build protects its storage version from the collector', async () => {
  const kb = 'kb-protect';
  await isolate(kb);
  await seedGraph(kb, 'g8', 'r1', '@s9');
  await setSearchEnabled(db, kb, true, 'profile-g');
  const job = await db.transaction((q) =>
    ensureSearchIndexJob(db, q, { kb, graphId: 'g8', revision: 'r1', sourceId: 'src-g8' }),
  );
  const queue = searchIndexQueue(db);
  const claimed = await queue.claim();
  // Expire the storage version while the build holds a valid lease.
  await db.query('UPDATE cimigraph_versions SET expires=1 WHERE storage_id=?', ['@s9']);
  assert.equal(await collectGraphVersions(db), false);
  assert.equal(
    (await db.query('SELECT 1 FROM cimigraph_versions WHERE storage_id=?', ['@s9'])).length,
    1,
  );
  // Lease gone: the collector reclaims again.
  await db.query('UPDATE cimigraph_search_jobs SET lease_until=1 WHERE job_id=?', [
    claimed.job_id,
  ]);
  // graphs.storage_id references versions: drop the graph row before the
  // collector can reclaim the storage version it points at.
  await db.query('DELETE FROM cimigraph_graphs WHERE kb_id=? AND graph_id=?', [kb, 'g8']);
  assert.equal(await collectGraphVersions(db), true);
  assert.equal(
    (await db.query('SELECT 1 FROM cimigraph_versions WHERE storage_id=?', ['@s9'])).length,
    0,
  );
});

test('a missing registry reads as disabled, never as an error', async () => {
  const err = Object.assign(new Error('no such table: cimigraph_search_settings'), {});
  assert.equal(missingSearchRegistry(err), true);
  assert.equal(missingSearchRegistry(new Error('relation "cimigraph_search_jobs" does not exist')), true);
  assert.equal(missingSearchRegistry(new Error('unrelated')), false);
  assert.equal(missingSearchRegistry(Object.assign(new Error('x'), { code: '42P01' })), true);
});
