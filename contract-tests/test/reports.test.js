import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { migrate, openDatabase } from '../src/database.js';
import { catalog } from '../src/catalog.js';
import { graphQuery, replaceLinks } from '../src/query.js';
import { createApi } from '../src/service-http.js';
import { impactJobs } from '../src/impact-jobs.js';
import { collectVersions } from '../src/versions.js';
import { pinGraphs } from '../src/neo4j.js';

const node = (id) => ({
  type: 'node',
  data: { id, label: 'Function', name: id, filePath: id + '.js' },
});
const edge = (sourceId, targetId) => ({
  type: 'relationship',
  data: { type: 'CALLS', sourceId, targetId },
});
function* records() {
  yield node('hub');
  for (let i = 0; i < 2507; i++) yield node('caller' + i);
  for (let i = 0; i < 2507; i++) yield edge('caller' + i, 'hub');
  for (let i = 0; i < 530; i++) yield edge('caller3', 'hub');
  yield node('outside');
  yield edge('outside', 'caller1');
  yield edge('outside', 'caller2400');
  yield edge('hub', 'outside');
}

for (const driver of ['sqlite', 'postgres'])
  test(
    driver + ' staged publication and durable impact',
    { skip: driver === 'postgres' && !process.env.TEST_DATABASE_URL },
    async (t) => {
      const env = {
        CIMIGRAPH_DRIVER: driver,
        CIMIGRAPH_SQLITE: ':memory:',
        DATABASE_URL: process.env.TEST_DATABASE_URL,
        ...(driver === 'postgres' && {
          CIMIGRAPH_GRAPH_BACKEND: process.env.CIMIGRAPH_GRAPH_BACKEND,
          CIMIGRAPH_NEO4J_URL: process.env.CIMIGRAPH_NEO4J_URL,
          CIMIGRAPH_NEO4J_PASSWORD: process.env.CIMIGRAPH_NEO4J_PASSWORD,
        }),
      };
      const db = await openDatabase(env),
        replica = driver === 'sqlite' ? db : await openDatabase(env);
      const id = randomUUID(),
        kb = randomUUID(),
        token = randomUUID(),
        second = randomUUID(),
        store = catalog(db);
      await migrate(db);
      if (driver === 'postgres') {
        const [columns] = await db.query(`SELECT count(DISTINCT attcollation) AS n FROM pg_attribute
      WHERE (attrelid='cimigraph_graphs'::regclass AND attname='storage_id') OR
        (attrelid IN ('cimigraph_nodes'::regclass,'cimigraph_edges'::regclass) AND attname='graph_id')`);
        assert.equal(Number(columns.n), 1, 'Storage joins need the same indexed collation');
      }
      const api = createApi(
        replica,
        [token, second].map((token) => ({ token, write: false, knowledgeBases: [kb] })),
      );
      api.listen(0, '127.0.0.1');
      await once(api, 'listening');
      const base =
        'http://127.0.0.1:' + api.address().port + '/api/v1/knowledge-bases/' + kb + '/impact-jobs';
      async function request(method, suffix, body, status = 200, auth = token) {
        const r = await fetch(base + suffix, {
          method,
          headers: { authorization: 'Bearer ' + auth, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = await r.json();
        assert.equal(r.status, status, JSON.stringify(data).slice(0, 180));
        return data;
      }
      t.after(async () => {
        api.close();
        await db.query('DELETE FROM cimigraph_reports WHERE kb_id=?', [kb]);
        for (const g of (await store.list(kb)).items) await store.remove(kb, g.graphId, g.revision);
        if (replica !== db) await replica.close();
        await db.close();
      });
      const first = await store.publish(kb, id, { name: 'one' }, [node('initial')]);
      async function* staging() {
        let n = 0;
        for (const record of records()) {
          yield record;
          if ([500, 5000].includes(++n)) {
            const page = await catalog(replica).page(kb, id, first.revision, 0);
            assert.equal(JSON.parse(page)[0].data.id, 'initial');
            assert.equal(
              (await graphQuery(replica, kb, 'symbols/search', { query: 'hub' })).items.length,
              0,
            );
            assert.equal((await store.list(kb)).items.length, 1);
          }
        }
      }
      const current = await store.publish(kb, id, { name: 'current' }, staging(), first.revision);
      await assert.rejects(
        store.publish(kb, id, { name: 'lost' }, [node('lost')], current.revision, {
          onPublish() {
            throw new Error('lease lost');
          },
        }),
        /lease lost/,
      );
      assert.equal((await store.get(kb, id)).revision, current.revision);
      if (db.neo4j) {
        // Simulate advancing past the disconnected-write grace window.
        await db.query(
          "UPDATE cimigraph_versions SET expires=0 WHERE backend='neo4j' AND expires IS NOT NULL",
        );
      }
      while (await collectVersions(db)) {
        /* drain retired revisions */
      }
      assert.equal(
        (
          await db.query('SELECT storage_id FROM cimigraph_versions WHERE storage_id=?', [
            '@' + first.revision,
          ])
        ).length,
        0,
      );
      // Small multiset patches preserve an identical parallel edge, update a
      // renamed node, delete the old caller and leave untouched records alone.
      const small = randomUUID();
      const parallel = { type: 'relationship', data: { ...edge('f', 'g').data, confidence: 0.87 } };
      const v1 = await store.publish(kb, small, { name: 'delta' }, [
        node('f'),
        node('g'),
        node('obsolete'),
        parallel,
        parallel,
        edge('obsolete', 'f'),
      ]);
      const renamed = node('g');
      renamed.data.name = 'newName';
      const v2 = await store.publish(
        kb,
        small,
        { name: 'delta' },
        [node('f'), renamed, node('next'), parallel, edge('next', 'f')],
        v1.revision,
      );
      const [physical] = await db.query(
        'SELECT storage_id FROM cimigraph_graphs WHERE graph_id=?',
        [small],
      );
      assert.equal(physical.storage_id, '@' + (db.neo4j ? v2.revision : v1.revision));
      const [edgeCount] = await db.query(
        'SELECT COUNT(*) AS n FROM cimigraph_edges WHERE graph_id=?',
        [physical.storage_id],
      );
      assert.equal(Number(edgeCount.n), db.neo4j ? 0 : 2);
      if (db.neo4j) {
        await t.test(
          'Neo4j reader pins a retired version until its PG transaction ends',
          async () => {
            const pinnedGraph = randomUUID();
            const before = await store.publish(kb, pinnedGraph, { name: 'before' }, [
              node('before'),
            ]);
            const storage = '@' + before.revision;
            await replica.read(async (query) => {
              await pinGraphs(query, kb, pinnedGraph);
              await store.publish(
                kb,
                pinnedGraph,
                { name: 'after' },
                [node('after')],
                before.revision,
              );
              await db.query('UPDATE cimigraph_versions SET expires=0 WHERE storage_id=?', [
                storage,
              ]);
              while (await collectVersions(db)) {}
              assert.ok(await db.neo4j.page(storage, 0));
            });
            while (await collectVersions(db)) {}
            assert.equal(await db.neo4j.page(storage, 0), undefined);
          },
        );
        await t.test('only one publisher can replace the same revision', async () => {
          const graph = randomUUID();
          const before = await store.publish(kb, graph, { name: 'before' }, [node('before')]);
          const options = [store, catalog(replica)];
          const results = await Promise.allSettled(
            options.map((writer, i) =>
              writer.publish(
                kb,
                graph,
                { name: 'writer' + i },
                [node('writer' + i)],
                before.revision,
              ),
            ),
          );
          const [winner] = results.filter((r) => r.status === 'fulfilled');
          const failures = results.filter((r) => r.status === 'rejected');
          assert.equal(failures.length, 1);
          assert.equal(failures[0].reason.status, 412);
          assert.equal((await store.get(kb, graph)).revision, winner.value.revision);
          const actual = JSON.parse(await store.page(kb, graph, winner.value.revision, 0));
          assert.equal(actual[0].data.id, winner.value.name);
          for (const table of ['pages', 'nodes', 'edges']) {
            const [row] = await db.query(
              `SELECT count(*) AS count FROM cimigraph_${table} WHERE graph_id=?`,
              ['@' + winner.value.revision],
            );
            assert.equal(Number(row.count), 0);
          }
        });
        await t.test('incomplete candidate cannot become active', async () => {
          await assert.rejects(
            store.publish(
              kb,
              small,
              { name: 'bad' },
              [node('f'), edge('f', 'absent')],
              v2.revision,
            ),
            /Unknown relationship endpoint/,
          );
          assert.equal((await store.get(kb, small)).revision, v2.revision);
        });
      }
      const patched = await graphQuery(db, kb, 'impact', {
        graphId: small,
        revision: v2.revision,
        target: 'newName',
      });
      assert.equal(patched.byDepth[2][0].id, 'next');
      await assert.rejects(store.page(kb, small, v1.revision, 0), { status: 409 });
      const args = { graphId: id, targetUid: 'hub', maxDepth: 3 };
      const fast = await graphQuery(db, kb, 'impact', args);
      assert.equal(fast.partial, true);
      const submit = async (body = args) => '/' + (await request('POST', '', body, 202)).jobId;
      const path = await submit();
      await request('GET', path, undefined, 404, second);
      await request('GET', path + '?limit=201', undefined, 400);
      async function finish(path) {
        for (let i = 0; i < 160; i++) {
          await impactJobs(i % 2 ? replica : db).advance();
          const r = await request('GET', path);
          if (!['queued', 'running'].includes(r.status)) return r;
        }
        assert.fail('did not finish');
      }
      const result = await finish(path);
      assert.equal(result.status, 'succeeded', result.reason);
      assert.equal(result.partial, false);
      assert.equal(result.fileCount, 2508);
      assert.deepEqual(result.byDepthCounts, { 1: 2507, 2: 1 });
      const seen = new Set();
      let cursor = 0;
      do {
        const r = await request('GET', path + '?limit=157&cursor=' + cursor);
        for (const item of r.items) {
          assert.ok(!seen.has(item.id) && item.id !== 'hub');
          seen.add(item.id);
        }
        cursor = r.nextCursor;
      } while (cursor);
      assert.equal(seen.size, 2508);
      const cancel = await submit();
      await impactJobs(db).advance();
      assert.equal((await request('DELETE', cancel)).status, 'cancelled');
      const other = randomUUID();
      const c = await store.publish(kb, other, { name: 'consumer' }, [
        node('origin'),
        node('entry'),
        edge('entry', 'origin'),
      ]);
      await replaceLinks(db, kb, other, {
        revision: c.revision,
        links: [
          {
            sourceId: 'origin',
            targetGraphId: id,
            targetId: 'outside',
            targetRevision: current.revision,
            contract: 'invoke',
          },
        ],
      });
      const cross = { graphId: id, targetUid: 'outside', crossRepository: true, maxDepth: 2 };
      const crossPath = await submit(cross);
      const report = await finish(crossPath);
      assert.equal(report.items.find((x) => x.id === 'origin').relationType, 'CONTRACT');
      let chunk = report;
      while (!chunk.items.some((x) => x.id === 'entry') && chunk.nextCursor)
        chunk = await request('GET', crossPath + '?limit=200&cursor=' + chunk.nextCursor);
      assert.equal(chunk.items.find((x) => x.id === 'entry').depth, 2);
      const remote = { graphId: small, targetUid: 'next', crossRepository: true, maxDepth: 2 };
      for (let i = 0; i < 34; i++) {
        const graph = randomUUID();
        const version = await store.publish(kb, graph, { name: 'module' + i }, [
          node('f'),
          node('g'),
          edge('g', 'f'),
        ]);
        await replaceLinks(db, kb, graph, {
          revision: version.revision,
          links: [
            {
              sourceId: 'f',
              targetGraphId: small,
              targetId: 'next',
              targetRevision: v2.revision,
              contract: 'invoke',
            },
          ],
        });
      }
      assert.equal((await graphQuery(db, kb, 'impact', remote)).truncated, true);
      const wide = await finish(await submit(remote));
      assert.deepEqual(wide.byDepthCounts, { 1: 34, 2: 34 });
      assert.equal(wide.partial, false);
      const pending = await submit();
      await impactJobs(db).advance();
      await store.publish(kb, id, { name: 'updated' }, [node('outside')], current.revision);
      assert.equal((await finish(pending)).reason, 'snapshot_changed');
      const stale = await finish(await submit(cross));
      assert.equal(stale.staleLinks, true);
      assert.equal(stale.partial, true);
      assert.equal((await request('GET', path)).snapshot, current.revision);
      await db.query('UPDATE cimigraph_reports SET expires=0 WHERE kb_id=?', [kb]);
      await impactJobs(db).prune();
      await request('GET', path, undefined, 404);
    },
  );
