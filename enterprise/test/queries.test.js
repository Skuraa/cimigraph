import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { migrate, openDatabase } from '../src/database.js';
import { catalog } from '../src/catalog.js';
import { backfill } from '../src/projection.js';
import { createApi, parseTokens } from '../src/service-http.js';

const node = (id, name, extra = {}) => ({
  id,
  label: 'Method',
  properties: { name, filePath: id + '.ts', ...extra },
});
const calls = (sourceId, targetId) => ({ sourceId, targetId, type: 'CALLS', confidence: 0.85 });
const member = (sourceId, targetId) => ({ sourceId, targetId, type: 'MEMBER_OF', confidence: 0.9 });
const community = (id, heuristicLabel, symbolCount) => ({
  id,
  label: 'Community',
  properties: { heuristicLabel, symbolCount, cohesion: 0.5 },
});
const order = {
  name: 'order',
  nodes: [
    node('discount', 'calculateDiscount', { className: 'PricingService', startLine: 32 }),
    node('delivery', 'calculateDiscount', { className: 'FreightService' }),
    node('price', 'priceOrder'),
    node('checkout', 'checkout'),
    node('control', 'submitOrder'),
    node('unit', 'testDiscount', { filePath: 'test/discount.test.ts' }),
    community('comm-a', 'payments', 3),
  ],
  relationships: [
    calls('price', 'discount'),
    calls('checkout', 'price'),
    calls('control', 'checkout'),
    calls('price', 'discount'),
    calls('unit', 'discount'),
    calls('discount', 'control'),
    member('delivery', 'comm-a'),
  ],
};
const client = {
  name: 'client',
  nodes: [node('submit', 'submit'), node('price', 'cart'), community('comm-b', 'billing', 2)],
  relationships: [calls('price', 'submit'), member('submit', 'comm-b')],
};

for (const driver of ['sqlite', 'postgres'])
  test(
    driver + ' HTTP knowledge base queries',
    { skip: driver === 'postgres' && !process.env.TEST_DATABASE_URL },
    async (t) => {
      const reader = randomUUID(),
        writer = randomUUID(),
        kb = randomUUID(),
        a = randomUUID(),
        b = randomUUID();
      const opts = {
        CIMIGRAPH_DRIVER: driver,
        CIMIGRAPH_SQLITE: ':memory:',
        DATABASE_URL: process.env.TEST_DATABASE_URL,
        ...(driver === 'postgres' && {
          CIMIGRAPH_GRAPH_BACKEND: process.env.CIMIGRAPH_GRAPH_BACKEND,
          CIMIGRAPH_NEO4J_URL: process.env.CIMIGRAPH_NEO4J_URL,
          CIMIGRAPH_NEO4J_PASSWORD: process.env.CIMIGRAPH_NEO4J_PASSWORD,
        }),
      };
      const db = await openDatabase(opts),
        other = driver === 'postgres' ? await openDatabase(opts) : db;
      await migrate(db);
      const store = catalog(db);
      const tokens = parseTokens(
        JSON.stringify([
          { token: reader, knowledgeBases: [kb], write: false },
          { token: writer, knowledgeBases: '*', write: true },
        ]),
      );
      const servers = [db, other].map((d) => createApi(d, tokens));
      for (const s of servers) {
        s.listen(0, '127.0.0.1');
        await once(s, 'listening');
      }
      t.after(async () => {
        for (const s of servers) s.close();
        await db.query('DELETE FROM cimigraph_graphs WHERE kb_id=?', [kb]);
        if (other !== db) await other.close();
        await db.close();
      });
      async function request(route, body, expected = 200, method = 'POST', token = reader, etag) {
        const port = servers[method === 'PUT' ? 0 : 1].address().port;
        const r = await fetch('http://127.0.0.1:' + port + '/api/v1/knowledge-bases/' + route, {
          method,
          headers: {
            authorization: 'Bearer ' + token,
            'content-type': 'application/json',
            ...(etag ? { 'if-match': '"' + etag + '"' } : {}),
          },
          body: JSON.stringify(body),
        });
        const data = await r.json();
        assert.equal(r.status, expected, route + ' ' + JSON.stringify(data).slice(0, 170));
        return data;
      }
      const path = kb + '/graphs/' + a,
        pathB = kb + '/graphs/' + b;
      const first = await request(path, order, 201, 'PUT', writer);
      const second = await request(pathB, client, 201, 'PUT', writer);
      const target = { target: 'calculateDiscount', className: 'PricingService' };
      await t.test('scope, input bounds and read-only operations', async () => {
        await request('other/impact', target, 403);
        await request('other/impact', { graphId: a, ...target }, 404, 'POST', writer);
        await request(path + '/impact', { ...target, maxDepth: 1000 }, 400);
        await request(path + '/impact', { ...target, limit: null }, 400);
        const duplicateUid = await request(kb + '/impact', { targetUid: 'price' });
        assert.equal(duplicateUid.status, 'ambiguous');
        assert.deepEqual(new Set(duplicateUid.candidates.map((n) => n.graphId)), new Set([a, b]));
        await request(path + '/impact', { ...target, repo: 'another' }, 400);
        await request(path + '/impact', { ...target, graphId: b }, 400);
        await request(path + '/tools/impact', target, 404);
        await request(path + '/links', {}, 403, 'PUT');
        await request(path + '/impact', target, 401, 'POST', '');
      });
      await t.test('summary inventories labels and relations for the first screen', async () => {
        const kbSummary = await request(kb + '/summary', {});
        assert.deepEqual(
          Object.fromEntries(kbSummary.graphs.map((g) => [g.graphId, [g.nodes, g.edges]])),
          { [a]: [7, 7], [b]: [3, 2] },
        );
        assert.equal(kbSummary.labels.Method, 8);
        assert.equal(kbSummary.relations.CALLS, 7);
        assert.equal(kbSummary.labels.Community, 2);
        assert.equal(kbSummary.relations.MEMBER_OF, 2);
        const scoped = await request(path + '/summary', {});
        assert.equal(scoped.snapshot, first.revision);
        assert.deepEqual(scoped.graphs, [
          { graphId: a, revision: first.revision, nodes: 7, edges: 7 },
        ]);
        assert.equal(scoped.labels.Method, 6);
        await request(path + '/summary', { surprise: 1 }, 400);
      });
      await t.test('neighbors expand one hop around a known node id', async () => {
        await request(kb + '/neighbors', { uid: 'price' }, 409);
        const scoped = await request(path + '/neighbors', { uid: 'price' });
        assert.equal(scoped.anchor.name, 'priceOrder');
        assert.deepEqual(new Set(scoped.edges.map((e) => e.node.graphId)), new Set([a]));
        assert.deepEqual(scoped.edges.map((e) => [e.direction, e.node.id]).sort(), [
          ['in', 'checkout'],
          ['out', 'discount'],
          ['out', 'discount'],
        ]);
        const cart = await request(kb + '/neighbors', { graphId: b, uid: 'price' });
        assert.equal(cart.anchor.name, 'cart');
        assert.deepEqual(
          cart.edges.map((e) => [e.direction, e.node.graphId, e.node.id]),
          [['out', b, 'submit']],
        );
        const unique = await request(kb + '/neighbors', { uid: 'submit' });
        assert.equal(unique.anchor.graphId, b);
        assert.equal(unique.edges[0].node.name, 'cart');
        const filtered = await request(path + '/neighbors', {
          uid: 'price',
          relationTypes: ['IMPORTS'],
        });
        assert.deepEqual(filtered.edges, []);
        const hidden = await request(path + '/neighbors', { uid: 'unit', includeTests: false });
        assert.equal(hidden.anchor.name, 'testDiscount');
        assert.deepEqual(
          hidden.edges.filter((e) => e.node.filePath.startsWith('test/')),
          [],
        );
        await request(path + '/neighbors', { uid: 'missing' }, 404);
        await request(path + '/neighbors', {}, 400);
      });
      await t.test('lists published communities for the first screen', async () => {
        const list = await request(kb + '/communities', {});
        assert.equal(list.hasMore, false);
        assert.deepEqual(list.items.map((c) => c.name).sort(), ['billing', 'payments']);
        const payments = list.items.find((c) => c.name === 'payments');
        assert.equal(payments.graphId, a);
        assert.equal(payments.revision, first.revision);
        assert.equal(payments.symbolCount, 3);
        assert.equal(payments.cohesion, 0.5);
        const scoped = await request(path + '/communities', {});
        assert.deepEqual(
          scoped.items.map((c) => c.name),
          ['payments'],
        );
        const pageOne = await request(kb + '/communities', { limit: 1 });
        assert.equal(pageOne.hasMore, true);
        const pageTwo = await request(kb + '/communities', { limit: 1, offset: 1 });
        assert.equal(pageTwo.hasMore, false);
        assert.deepEqual(
          [...pageOne.items, ...pageTwo.items].map((c) => c.id).sort(),
          list.items.map((c) => c.id).sort(),
        );
        await request(path + '/communities', { revision: second.revision }, 409);
        await request(path + '/communities', { limit: 0 }, 400);
        await request(path + '/communities', { surprise: 1 }, 400);
        const members = await request(path + '/neighbors', {
          uid: 'comm-a',
          relationTypes: ['MEMBER_OF'],
        });
        assert.equal(members.anchor.name, 'payments');
        assert.deepEqual(
          members.edges.map((e) => [e.direction, e.node.id]),
          [['in', 'delivery']],
        );
      });
      await t.test('filters neighbors before limiting and pins subsequent pages', async () => {
        const payload = { uid: 'discount', includeTests: false };
        const filtered = await request(path + '/neighbors', { ...payload, limit: 3 });
        assert.equal(filtered.edges.length, 3);
        assert.ok(filtered.edges.every((e) => e.node.id !== 'unit'));
        assert.equal(filtered.truncated, false);
        assert.equal(filtered.nextOffset, null);
        const firstPage = await request(path + '/neighbors', {
          ...payload,
          limit: 1,
          revision: first.revision,
        });
        assert.equal(firstPage.snapshot, first.revision);
        assert.equal(firstPage.nextOffset, 1);
        assert.equal(firstPage.truncated, true);
        const remainder = await request(path + '/neighbors', {
          ...payload,
          limit: 2,
          offset: firstPage.nextOffset,
          snapshot: firstPage.snapshot,
        });
        assert.deepEqual([...firstPage.edges, ...remainder.edges], filtered.edges);
        assert.equal(remainder.nextOffset, null);
        await request(path + '/neighbors', { ...payload, offset: 1 }, 400);
        await request(path + '/neighbors', { ...payload, revision: second.revision }, 409);
        await request(
          path + '/neighbors',
          { ...payload, offset: 1, snapshot: second.revision },
          409,
        );
        // Omitting includeTests matches the documented traversal default:
        // test code is excluded unless explicitly asked for.
        const defaulted = await request(path + '/neighbors', { uid: 'discount', limit: 3 });
        assert.ok(defaulted.edges.every((e) => e.node.id !== 'unit'));
        assert.equal(defaulted.truncated, false);
        const inclusive = await request(path + '/neighbors', {
          uid: 'discount',
          limit: 3,
          includeTests: true,
        });
        assert.ok(inclusive.edges.some((e) => e.node.id === 'unit'));
      });
      await t.test(
        'reports bounded traversal and distinguishes test paths from production code',
        async () => {
          const hub = kb + '/graphs/' + randomUUID();
          const nodes = Array.from({ length: 2002 }, (_, i) =>
            node('file' + i, 'fn' + i, {
              filePath: i === 1 ? 'src/latest.ts' : 'file' + i + '.ts',
            }),
          );
          const relationships = nodes.slice(1).map((n) => calls(n.id, nodes[0].id));
          await request(hub, { name: 'fanout', nodes, relationships }, 201, 'PUT', writer);
          const res = await request(hub + '/impact', { targetUid: 'file0', limit: 4 });
          assert.equal(res.partial, true);
          assert.equal(res.truncated, true);
          assert.equal(res.impactedCount, 2000);
          assert.equal(res.byDepth[1].length, 4);
          const found = await request(hub + '/symbols/search', {
            query: 'fn1',
            exact: true,
            includeTests: false,
          });
          assert.equal(found.items.length, 1);
        },
      );
      await t.test('disambiguation, cycles, depth, test inclusion and pagination', async () => {
        const amb = await request(kb + '/impact', { target: 'calculateDiscount' });
        assert.equal(amb.status, 'ambiguous');
        assert.equal(amb.candidates.length, 2);
        const result = await request(kb + '/impact', { ...target, includeTests: true, limit: 1 });
        assert.deepEqual(result.byDepthCounts, { 1: 2, 2: 1, 3: 1 });
        assert.equal(result.target.startLine, 32);
        assert.equal(result.hasMore, true);
        assert.equal(result.impactedCount, 4);
        const next = await request(kb + '/impact', {
          ...target,
          includeTests: true,
          limit: 1,
          offset: 1,
          snapshot: result.snapshot,
        });
        assert.notEqual(result.byDepth[1][0].id, next.byDepth[1][0].id);
        const short = await request(path + '/impact', { targetUid: 'discount', maxDepth: 2 });
        assert.equal(short.impactedCount, 2);
        assert.equal(short.byDepth[2][0].name, 'checkout');
        assert.equal(
          (await request(path + '/impact', { targetUid: 'discount', minConfidence: 0.9 }))
            .impactedCount,
          0,
        );
        assert.equal(
          (await request(path + '/context', { targetUid: 'discount' })).downstream.byDepth[1][0]
            .name,
          'submitOrder',
        );
        assert.equal(
          (await request(path + '/callees', { targetUid: 'price' })).byDepth[1][0].id,
          'discount',
        );
        assert.equal((await request(path + '/callers', target)).byDepth[1][0].id, 'price');
        assert.equal(
          (await request(kb + '/symbols/search', { query: 'discount', kind: 'Method' })).items
            .length,
          2, // testDiscount is hidden unless tests are asked for
        );
        assert.equal(
          (
            await request(kb + '/symbols/search', {
              query: 'discount',
              kind: 'Method',
              includeTests: true,
            })
          ).items.length,
          3,
        );
        assert.equal((await request(path + '/symbols/search', { query: '%' })).items.length, 0);
        await request(path + '/impact', { target: 'absent' }, 404);
      });
      await t.test(
        'versioned contracts between repositories, shortest path and stale snapshots',
        async () => {
          const links = [
            {
              sourceId: 'submit',
              targetId: 'control',
              targetGraphId: a,
              targetRevision: first.revision,
              contract: 'POST /order',
            },
          ];
          await request(pathB + '/links', { revision: second.revision, links }, 200, 'PUT', writer);
          const q = { ...target, crossRepository: true, maxDepth: 6 };
          const result = await request(path + '/impact', q);
          assert.equal(result.byDepth[4][0].contract, 'POST /order');
          assert.equal(result.byDepth[5][0].graphId, b);
          assert.equal(result.byDepth[5][0].id, 'price');
          const putLinks = (value, status) =>
            request(
              pathB + '/links',
              {
                revision: second.revision,
                links: value,
              },
              status,
              'PUT',
              writer,
            );
          // Invalid replacements must leave the current links and snapshot usable.
          await putLinks([{ ...links[0], targetId: 'absent' }], 400);
          await putLinks([{ ...links[0], targetRevision: randomUUID() }], 409);
          await putLinks([{ ...links[0], targetGraphId: randomUUID() }], 404);
          assert.deepEqual(
            await request(path + '/impact', { ...q, snapshot: result.snapshot }),
            result,
          );
          await putLinks([], 200);
          await request(path + '/impact', { ...q, snapshot: result.snapshot }, 409);
          assert.equal((await request(path + '/impact', q)).impactedCount, 3);
          await putLinks(links, 200);
          const trace = await request(pathB + '/trace', {
            fromUid: 'price',
            toGraphId: a,
            toUid: 'discount',
            crossRepository: true,
          });
          assert.deepEqual(
            trace.path.map((n) => n.id),
            ['price', 'submit', 'control', 'checkout', 'price', 'discount'],
          );
          await request(pathB, client, 200, 'PUT', writer, second.revision);
          await request(path + '/impact', { ...q, snapshot: result.snapshot }, 409);
          const stale = await request(path + '/impact', q);
          assert.equal(stale.staleLinks, true);
          assert.equal(stale.partial, true);
          assert.equal(stale.impactedCount, 3);
          await request(pathB + '/impact', { target: 'cart', revision: second.revision }, 409);
        },
      );
      await t.test(
        'backfill uses existing pages, avoids changing revision, survives rollback',
        { skip: Boolean(db.neo4j) },
        async () => {
          const { knowledgeBaseId, graphId, revision, indexVersion, ...old } = first;
          await db.query('UPDATE cimigraph_graphs SET metadata=? WHERE graph_id=?', [
            JSON.stringify(old),
            a,
          ]);
          await db.query('DELETE FROM cimigraph_nodes WHERE graph_id=?', [a]);
          await request(path + '/impact', target, 409);
          await backfill(db);
          await backfill(db);
          await assert.rejects(store.publish(kb, a, { name: 'bad' }, [], revision));
          const res = await request(path + '/impact', { ...target, revision });
          assert.equal(res.impactedCount, 3);
          await request(path, client, 200, 'PUT', writer, revision);
          await request(path + '/impact', target, 404);
        },
      );
    },
  );
