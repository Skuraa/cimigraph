import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { openDatabase, migrate } from '../src/database.js';
import { parseTokens, createApi } from '../src/service-http.js';
import { catalog } from '../src/catalog.js';

const writer = randomUUID();
const reader = randomUUID();
const tokens = parseTokens(JSON.stringify([
  { token: writer, knowledgeBases: '*', write: true },
  { token: reader, knowledgeBases: ['kb1'], write: false },
]));
const graph = {
  name: '支付服务', lastCommit: '0123456', nodes: [
    { id: 'f', label: 'Function', properties: { name: 'pay' } },
    { id: 'g', label: 'Function', properties: { name: 'send' } },
  ],
  relationships: [{ type: 'CALLS', sourceId: 'f', targetId: 'g' }],
};
const root = '/api/v1/knowledge-bases/kb1/graphs';
const other = root.replace('kb1', 'kb2');

test('configuration fails closed', async () => {
  for (const input of ['', '{}', '[]', '[{"token":"weak"}]']) assert.throws(() => parseTokens(input));
  await assert.rejects(openDatabase({}));
});

const postgres = process.env.TEST_DATABASE_URL;
for (const driver of ['sqlite', 'postgres']) {
  test(driver + ' HTTP contract', { skip: driver === 'postgres' && !postgres }, async t => {
    const options = { CIMIGRAPH_DRIVER: driver, CIMIGRAPH_SQLITE: ':memory:', DATABASE_URL: postgres };
    const db = await openDatabase(options);
    const replica = driver === 'postgres' ? await openDatabase(options) : db;
    const clients = [db, replica].map(conn => createApi(conn, tokens));
    for (const server of clients) {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
    }
    t.after(async () => {
      for (const server of clients) {
        server.close();
        await once(server, 'close');
      }
      if (replica !== db) await replica.close();
      await db.close();
    });
    await Promise.all([migrate(db), migrate(replica)]);
    async function call(path, { method = 'GET', body, token = writer, etag, target = 0 } = {}) {
      const response = await fetch('http://127.0.0.1:' + clients[target].address().port + path, {
        method, headers: {
          Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
          ...(etag ? { 'If-Match': etag } : {}),
        },
        body: body && JSON.stringify(body),
      });
      const status = response.status;
      return { status, etag: response.headers.get('etag'), body: status === 204 ? null : await response.json() };
    }
    const id = randomUUID();
    const path = root + '/' + id;
    const put = { method: 'PUT', body: graph };
    await t.test('probes, validation, scoped authorization', async () => {
      for (const endpoint of ['/livez', '/readyz']) assert.equal((await call(endpoint, { token: '' })).status, 200);
      assert.equal((await call(root, { token: 'invalid' })).status, 401);
      assert.equal((await call(other, { token: reader })).status, 403);
      assert.equal((await call(path, { ...put, token: reader })).status, 403);
      assert.equal((await call(root + '?limit=201')).status, 400);
      assert.equal((await call(root + '?cursor=bad%2Fid')).status, 400);
      assert.equal((await call(path, { ...put, body: { ...graph, nodes: [] } })).status, 400);
      assert.equal((await call(path, { ...put, body: { ...graph, nodes: graph.nodes.slice(0, 1) } })).status, 400);
    });
    await t.test('one winner on concurrent create, no cross-KB reads or writes', async () => {
      const result = await Promise.all([0, 1].map(target => call(path, { ...put, target })));
      assert.deepEqual(result.map(r => r.status).sort(), [201, 409]);
      const got = await call(path, { token: reader, target: 1 });
      assert.equal(got.body.name, graph.name);
      assert.deepEqual(got.body.stats, { nodes: 2, edges: 1 });
      assert.equal((await call(other + '/' + id)).status, 404);
      assert.equal((await call(other + '/' + id, put)).status, 409);
      assert.equal((await call(other + '/' + id, { ...put, etag: got.etag })).status, 412);
      assert.equal((await call(other + '/' + id + '/pages/0?revision=' + got.body.revision)).status, 404);
    });
    await t.test('keyset pages, distinct graph IDs, scoped delete', async () => {
      const second = path + '-z';
      const inserted = await call(second, put);
      assert.equal(inserted.status, 201);
      const first = await call(root + '?limit=1&cursor=' + id.slice(0, -1), { target: 1 });
      assert.equal(first.body.nextCursor, id);
      const next = await call(root + '?limit=1&cursor=' + first.body.nextCursor);
      assert.equal(next.body.items[0].graphId, id + '-z');
      assert.equal((await call(second, { method: 'DELETE' })).status, 428);
      assert.equal((await call(second, { method: 'DELETE', etag: inserted.etag, target: 1 })).status, 204);
      assert.equal((await call(second)).status, 404);
    });
    await t.test('multi-page refresh, stale requests and interrupted publication', async () => {
      const old = await call(path);
      const page = path + '/pages/0?revision=' + old.body.revision;
      assert.equal((await call(page)).body[2].data.type, 'CALLS');
      const large = { ...graph, nodes: Array.from({ length: 501 }, (_, i) => ({ id: String(i), label: 'File' })), relationships: [] };
      const writes = await Promise.all([0, 1].map(target => call(path, { ...put, target, etag: old.etag, body: large })));
      assert.deepEqual(writes.map(w => w.status).sort(), [200, 412]);
      assert.equal((await call(page)).status, 409);
      const current = await call(path);
      assert.equal(current.body.pages, 2);
      for (const stats of [{ nodes: 502 }, { edges: 1 }]) {
        const truncated = await call(path, {
          ...put, etag: current.etag, body: { ...large, stats }, target: 1,
        });
        assert.equal(truncated.status, 400);
        assert.deepEqual((await call(path)).body, current.body);
      }
      function* failed() {
        for (const data of large.nodes) yield { type: 'node', data };
        throw new Error('export interrupted');
      }
      await assert.rejects(catalog(replica).publish('kb1', id, graph, failed(), current.body.revision), /interrupted/);
      assert.deepEqual((await call(path)).body, current.body);
      const last = await call(path + '/pages/1?revision=' + current.body.revision);
      assert.equal(last.body[0].data.id, '500');
      assert.equal((await call(path, { method: 'DELETE', etag: old.etag })).status, 412);
      assert.equal((await call(path, { method: 'DELETE', etag: current.etag })).status, 204);
      assert.equal((await call(path)).status, 404);
      assert.deepEqual(await db.query('SELECT page FROM cimigraph_pages WHERE graph_id=?', [id]), []);
    });
  });
}
