import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { migrate, openDatabase } from '../src/database.js';
import { graphQuery } from '../src/query.js';
import { backfill } from '../src/projection.js';
import { catalog } from '../src/catalog.js';
import { indexQueue, migrateQueue } from '../src/index-queue.js';
import { createApi, parseTokens } from '../src/service-http.js';

for (const driver of ['sqlite', 'postgres'])
  test(
    driver + ' upgrade page-only catalogue twice',
    { skip: driver === 'postgres' && !process.env.TEST_DATABASE_URL },
    async (t) => {
      const env = { CIMIGRAPH_DRIVER: driver, CIMIGRAPH_SQLITE: ':memory:' };
      if (driver === 'postgres') {
        const schema = 'upgrade_' + randomUUID().replaceAll('-', '');
        const url = new URL(process.env.TEST_DATABASE_URL);
        const admin = await openDatabase({ ...env, DATABASE_URL: url.href });
        await admin.query('CREATE SCHEMA ' + schema);
        t.after(async () => {
          await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
          await admin.close();
        });
        url.searchParams.set('options', '-c search_path=' + schema);
        env.DATABASE_URL = url.href;
      }
      const db = await openDatabase(env);
      t.after(() => db.close());
      await db.query(
        'CREATE TABLE cimigraph_graphs(graph_id TEXT PRIMARY KEY, kb_id TEXT NOT NULL, revision TEXT NOT NULL,metadata TEXT NOT NULL)',
      );
      await db.query(
        'CREATE TABLE cimigraph_pages(graph_id TEXT REFERENCES cimigraph_graphs(graph_id) ON DELETE CASCADE,page INTEGER,payload TEXT,PRIMARY KEY(graph_id,page))',
      );
      const record = { type: 'node', data: { label: 'Method', id: 'legacy' } };
      await db.query('INSERT INTO cimigraph_graphs VALUES (?,?,?,?)', [
        'graph',
        'kb',
        'v1',
        JSON.stringify({ pages: 1, name: 'demo' }),
      ]);
      await db.query('INSERT INTO cimigraph_pages VALUES (?,?,?)', [
        'graph',
        0,
        JSON.stringify([record]),
      ]);
      await db.transaction(migrateQueue); // historical queue structure, without retry ancestry
      const jobs = indexQueue(db, () => {});
      const historical = await jobs.submit('kb', 'retry-graph', {
        requestId: 'historical',
        gitUrl: 'https://code.example.org/migration.git',
        branch: 'main',
      });
      await jobs.cancel('kb', historical.jobId);
      await migrate(db);
      const retried = await jobs.retry('kb', historical.jobId);
      await migrate(db);
      assert.equal((await jobs.get('kb', historical.jobId)).status, 'cancelled');
      assert.equal((await jobs.retry('kb', historical.jobId)).jobId, retried.jobId);
      assert.equal(
        (await db.query('SELECT version FROM cimigraph_schema WHERE version=5')).length,
        1,
      );
      await backfill(db);
      const old = await graphQuery(db, 'kb', 'impact', { graphId: 'graph', targetUid: 'legacy' });
      assert.equal(old.snapshot, 'v1');
      const updated = await catalog(db).publish('kb', 'graph', { name: 'demo' }, [record], 'v1');
      assert.equal(
        JSON.parse(await catalog(db).page('kb', 'graph', updated.revision, 0))[0].data.id,
        'legacy',
      );

      // v6: snapshot leases and reclamation claims exist after the upgrade.
      assert.equal(
        (await db.query('SELECT version FROM cimigraph_schema WHERE version=6')).length,
        1,
      );
      // A service that takes read leases withholds readiness until they exist,
      // and a re-run of the migration restores them.
      const probe = createApi(
        db,
        parseTokens(JSON.stringify([{ token: randomUUID(), knowledgeBases: [], write: false }])),
        () => {},
      );
      probe.listen(0, '127.0.0.1');
      await once(probe, 'listening');
      t.after(async () => {
        probe.close();
        await once(probe, 'close');
      });
      const ready = async () =>
        (await fetch(`http://127.0.0.1:${probe.address().port}/readyz`)).status;
      assert.equal(await ready(), 200);
      await db.query('DROP TABLE cimigraph_snapshot_claims');
      await db.query('DROP TABLE cimigraph_snapshot_reads');
      await db.query('DELETE FROM cimigraph_schema WHERE version=6');
      assert.equal(await ready(), 503);
      await migrate(db);
      assert.equal(await ready(), 200);
      // Retire, claim and clear a managed snapshot on the upgraded structure.
      await db.query('INSERT INTO cimigraph_sources VALUES (?,?,?,?,?)', [
        'graph',
        'kb',
        randomUUID(),
        'https://code.example.org/snapshot.git',
        'main',
      ]);
      const [{ source_id: sourceId }] = await db.query(
        "SELECT source_id FROM cimigraph_sources WHERE graph_id='graph'",
      );
      const store = catalog(db);
      const bound = await store.publish(
        'kb',
        'graph',
        { name: 'demo' },
        [record],
        updated.revision,
        { snapshotId: randomUUID(), sourceId },
      );
      await store.publish('kb', 'graph', { name: 'demo' }, [record], bound.revision, {
        snapshotId: randomUUID(),
        sourceId,
      });
      await db.query('UPDATE cimigraph_retired_indexes SET retired=1 WHERE snapshot_id=?', [
        bound.snapshotId,
      ]);
      assert.ok((await jobs.prune()).some((row) => row.snapshot_id === bound.snapshotId));
      await jobs.reclaimed(bound.snapshotId);
      assert.deepEqual(
        await db.query('SELECT snapshot_id FROM cimigraph_retired_indexes WHERE snapshot_id=?', [
          bound.snapshotId,
        ]),
        [],
      );

      await t.test(
        'parser-only readiness rejects v3 until queue migrations complete',
        async (t) => {
          // These tables belong to this test's in-memory database or random schema.
          // Keep the v3 graph/catalogue and queued job; remove only later migrations.
          await db.transaction(async (q) => {
            await q('DROP TABLE cimigraph_snapshot_reads');
            await q('DROP TABLE cimigraph_snapshot_claims');
            await q('DROP INDEX cimigraph_retry_parent');
            await q('ALTER TABLE cimigraph_index_jobs DROP COLUMN retry_of');
            await q('ALTER TABLE cimigraph_index_limits DROP COLUMN max_per_kb');
            await q('ALTER TABLE cimigraph_versions DROP COLUMN backend');
            await q('DELETE FROM cimigraph_schema WHERE version>3');
          });
          assert.equal((await jobs.get('kb', retried.jobId)).status, 'queued');
          const token = randomUUID(),
            internal = randomUUID();
          const parser = createApi(
            db,
            parseTokens(
              JSON.stringify([{ token, knowledgeBases: [], write: false, indexAdmin: true }]),
            ),
            () => {},
            { query: false, native: false, internal },
          );
          parser.listen(0, '127.0.0.1');
          t.after(() => new Promise((resolve) => parser.close(resolve)));
          await once(parser, 'listening');
          const base = `http://127.0.0.1:${parser.address().port}`;
          const status = async () => (await fetch(base + '/readyz')).status;
          const limits = () =>
            fetch(base + '/api/v1/index-limits', {
              method: 'PUT',
              headers: {
                authorization: `Bearer ${token}`,
                'x-cimigraph-internal': internal,
                'content-type': 'application/json',
              },
              body: JSON.stringify({ maxRunning: 2, maxQueued: 20, maxPerKb: 1 }),
            });
          assert.equal(await status(), 503);
          assert.equal((await limits()).status, 503);
          await migrate(db);
          await migrate(db);
          assert.equal(await status(), 200);
          assert.equal((await limits()).status, 200);
          assert.equal((await jobs.claim()).job_id, retried.jobId);
        },
      );
    },
  );
