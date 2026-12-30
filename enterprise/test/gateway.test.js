import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { migrate, openDatabase } from '../src/database.js';
import { createApi } from '../src/service-http.js';
import { createGateway, parseTokens } from '../src/http.js';
import { sourcePolicy } from '../src/index-queue.js';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.listening && new Promise((resolve) => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

test('public API relays only authorized operations; parser outage does not affect reads', async (t) => {
  const db = await openDatabase({ CIMIGRAPH_DRIVER: 'sqlite', CIMIGRAPH_SQLITE: ':memory:' });
  t.after(() => db.close());
  await migrate(db);
  const writer = randomUUID(),
    reader = randomUUID(),
    internal = randomUUID();
  const tokens = parseTokens(
    JSON.stringify([
      { token: writer, knowledgeBases: ['shop'], write: true, index: true },
      { token: reader, knowledgeBases: ['shop'], write: false },
    ]),
  );
  const gitUrl = 'https://code.example.org/orders.git',
    branch = 'main';
  const policy = sourcePolicy(JSON.stringify([{ knowledgeBaseId: 'shop', gitUrl, branch }]));
  const parserServer = createApi(db, tokens, policy, { query: false, native: false, internal });
  const parser = await listen(t, parserServer);
  const query = await listen(t, createApi(db, tokens, undefined, { index: false, internal }));
  const api = await listen(t, createGateway(tokens, { parser, query, internal }));
  const kb = '/api/v1/knowledge-bases/shop',
    graph = kb + '/graphs/orders';
  const call = (origin, path, method = 'GET', body, token = writer, extra = {}) =>
    fetch(origin + path, {
      method,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...extra },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
  const data = {
    name: 'orders',
    nodes: [{ id: 'pay', label: 'Method', name: 'pay', filePath: 'pay.js' }],
    relationships: [],
  };
  assert.equal((await call(query, graph)).status, 401);
  assert.equal(
    (await call(parser, graph, 'PUT', data, writer, { 'x-cimigraph-internal': 'wrong' })).status,
    401,
  );
  assert.equal(
    (await call(query, graph, 'PUT', data, writer, { 'x-cimigraph-internal': internal })).status,
    404,
  );
  assert.equal((await call(api, graph, 'PUT', data, reader)).status, 403);
  assert.equal((await call(api, graph.replace('shop', 'other'))).status, 403);
  assert.equal(
    (await call(api, graph + '/impact', 'POST', { target: 'x'.repeat(65536) })).status,
    413,
  );
  const created = await call(api, graph, 'PUT', data, writer, {
    'x-cimigraph-internal': 'spoof',
    'x-request-id': 'spoof',
  });
  assert.equal(created.status, 201);
  assert.notEqual(created.headers.get('x-request-id'), 'spoof');
  assert.ok(created.headers.get('x-request-id'));
  const tag = created.headers.get('etag');
  assert.ok(tag);
  assert.equal((await call(api, graph)).headers.get('etag'), tag);
  assert.equal(
    (await call(api, graph, 'DELETE', undefined, writer, { 'if-match': `"${randomUUID()}"` }))
      .status,
    412,
  );
  const queued = await call(api, graph + '/index-jobs', 'POST', {
    requestId: 'demo',
    gitUrl,
    branch,
  });
  assert.equal(queued.status, 202);
  const location = queued.headers.get('location');
  assert.equal(location, kb + '/index-jobs/' + (await queued.json()).jobId);
  const limited = await listen(t, createGateway(tokens, { parser, query, internal, maxActive: 1 }));
  const events = await call(limited, location + '/events');
  try {
    assert.match(events.headers.get('content-type'), /text\/event-stream/);
    assert.equal((await call(limited, location)).status, 200);
    assert.equal((await call(limited, location + '/events')).status, 429);
    assert.equal((await call(limited, location + '/cancel', 'POST')).status, 200);
    assert.match(await events.text(), /"status":"cancelled"/);
  } finally {
    if (!events.bodyUsed) await events.body.cancel();
  }
  const resumed = await call(limited, location + '/events');
  assert.match(await resumed.text(), /"status":"cancelled"/);

  const sourcePath = graph + '/index-source';
  const taskPath = graph + '/index-jobs';
  const source = await call(api, sourcePath);
  const { sourceId } = await source.json();
  const sourceTag = source.headers.get('etag');
  assert.equal(sourceTag, `"${sourceId}"`);
  const submit = (requestId, tag) =>
    call(
      api,
      taskPath,
      'POST',
      { requestId, gitUrl, branch },
      writer,
      tag === undefined ? {} : { 'if-match': tag },
    );
  assert.equal((await submit('malformed-condition', '*')).status, 400);
  assert.equal((await submit('empty-condition', '')).status, 400);
  const refresh = await submit('conditional-refresh', sourceTag);
  assert.equal(refresh.status, 202);
  assert.equal((await call(api, refresh.headers.get('location') + '/cancel', 'POST')).status, 200);
  assert.equal((await call(api, sourcePath + '?sourceId=' + sourceId, 'DELETE')).status, 204);
  assert.equal((await submit('stale-refresh', sourceTag)).status, 412);
  assert.equal((await call(api, sourcePath)).status, 404);
  assert.deepEqual(
    (await (await call(api, taskPath)).json()).items.map((job) => job.requestId).sort(),
    ['conditional-refresh', 'demo'],
  );
  assert.equal((await submit('new-binding')).status, 202);
  assert.equal((await submit('stale-after-rebind', sourceTag)).status, 412);
  await new Promise((resolve) => parserServer.close(resolve));
  assert.equal((await call(api, location)).status, 503);
  assert.equal((await call(api, location, 'GET', undefined, reader)).status, 403);
  assert.equal((await call(api, graph, 'GET', undefined, reader)).status, 200);
  assert.equal((await call(api, graph + '/impact', 'POST', { target: 'pay' }, reader)).status, 200);
});
