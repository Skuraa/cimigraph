import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { migrate, openDatabase } from '../src/database.js';
import { graphQuery } from '../src/query.js';
import { backfill } from '../src/projection.js';
import { catalog } from '../src/catalog.js';
import { indexQueue, migrateQueue } from '../src/index-queue.js';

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
    },
  );
