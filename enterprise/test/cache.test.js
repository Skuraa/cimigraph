import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { closeCaches, queryCache } from '../src/cache.js';
import { catalog } from '../src/catalog.js';
import { migrate, openDatabase } from '../src/database.js';
import { createApi } from '../src/service-http.js';

// Closing a stalled client can send a TCP reset before the close event.
// Wait for resource release in both cases and propagate unexpected errors.
function awaitSocketClose(socket) {
  return new Promise((resolve, reject) => {
    socket.once('error', (err) => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
    socket.once('close', resolve);
  });
}

// ASCII-only fixture for the RESP commands exercised by these tests. Stall a
// command without closing TCP, so reconnect-on-socket-error alone cannot pass.
async function redisFixture(t) {
  const sockets = new Set();
  const entries = new Map();
  const fixture = { stall: 'SELECT', seen: [] };
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let pending = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      pending += chunk;
      for (;;) {
        const count = /^\*(\d+)\r\n/.exec(pending);
        if (!count) return;
        let offset = count[0].length;
        const args = [];
        for (let i = 0; i < Number(count[1]); i++) {
          const length = /^\$(\d+)\r\n/.exec(pending.slice(offset));
          if (!length) return;
          const start = offset + length[0].length;
          offset = start + Number(length[1]) + 2;
          if (pending.length < offset) return;
          args.push(pending.slice(start, offset - 2));
        }
        pending = pending.slice(offset);
        const [command, key, value] = args;
        fixture.seen.push(command);
        if (command === fixture.stall) continue;
        if (command === 'SET') entries.set(key, value);
        const stored = entries.get(key);
        socket.write(
          command !== 'GET'
            ? '+OK\r\n'
            : stored === undefined
              ? '$-1\r\n'
              : `$${stored.length}\r\n${stored}\r\n`,
        );
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = new Promise((resolve) => server.close(resolve));
    for (const socket of sockets) socket.destroy();
    await closed;
    await closeCaches();
  });
  return { url: `redis://127.0.0.1:${server.address().port}/1`, fixture, sockets, server };
}

test(
  'a late TCP connect after shutdown never starts serving requests',
  { timeout: 3000 },
  async (t) => {
    const { url, sockets, server } = await redisFixture(t);
    const accepted = once(server, 'connection');
    const cache = queryCache(url);
    const pending = cache.get('probe');
    await closeCaches();
    const [socket] = await accepted;
    if (!socket.closed) await awaitSocketClose(socket);
    assert.equal(await pending, null);
    assert.equal(sockets.size, 0);
  },
);

test('invalid projection query limits are rejected before listening', () => {
  const original = process.env.CIMIGRAPH_MAX_ACTIVE_QUERIES;
  try {
    for (const value of ['0', '-1', '', '1.2', 'NaN', 'Infinity', '9007199254740992']) {
      process.env.CIMIGRAPH_MAX_ACTIVE_QUERIES = value;
      assert.throws(
        () => createApi({}, [], undefined, { index: false }),
        /CIMIGRAPH_MAX_ACTIVE_QUERIES/,
      );
    }
  } finally {
    if (original === undefined) delete process.env.CIMIGRAPH_MAX_ACTIVE_QUERIES;
    else process.env.CIMIGRAPH_MAX_ACTIVE_QUERIES = original;
  }
});

test('a refused first connection recovers on demand without a background retry loop', async (t) => {
  const { url, fixture, server } = await redisFixture(t);
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  const cache = queryCache(url);
  assert.equal(await cache.get('missing'), null);
  fixture.stall = undefined;
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  await sleep(350);
  assert.equal(fixture.seen.length, 0);
  await cache.set('probe', { ok: true });
  assert.deepEqual(await cache.get('probe'), { ok: true });
});

test(
  'closing during a stalled handshake releases the socket and all waiting readers',
  async (t) => {
    const { url, fixture, sockets } = await redisFixture(t);
    const cache = queryCache(url);
    const reads = Array.from({ length: 8 }, () => cache.get('key'));
    for (let i = 0; !fixture.seen.includes('SELECT') && i < 100; i++) await sleep(5);
    assert.equal(sockets.size, 1);
    assert.ok(fixture.seen.includes('SELECT'));
    const closed = awaitSocketClose([...sockets][0]);
    await closeCaches();
    assert.deepEqual(await Promise.all(reads), Array(8).fill(null));
    await closed;
    assert.equal(await cache.get('key'), null);
    assert.equal(sockets.size, 0);
  },
  { timeout: 3000 },
);

test(
  'a stalled Redis handshake or command falls back, frees the query slot, and recovers',
  { timeout: 12000 },
  async (t) => {
    const { url, fixture, sockets } = await redisFixture(t);
    const oldUrl = process.env.CIMIGRAPH_REDIS_URL;
    const oldLimit = process.env.CIMIGRAPH_MAX_ACTIVE_QUERIES;
    process.env.CIMIGRAPH_REDIS_URL = url;
    process.env.CIMIGRAPH_MAX_ACTIVE_QUERIES = '1';
    t.after(() => {
      if (oldUrl === undefined) delete process.env.CIMIGRAPH_REDIS_URL;
      else process.env.CIMIGRAPH_REDIS_URL = oldUrl;
      if (oldLimit === undefined) delete process.env.CIMIGRAPH_MAX_ACTIVE_QUERIES;
      else process.env.CIMIGRAPH_MAX_ACTIVE_QUERIES = oldLimit;
    });
    const db = await openDatabase({ CIMIGRAPH_DRIVER: 'sqlite', CIMIGRAPH_SQLITE: ':memory:' });
    t.after(() => db.close());
    await migrate(db);
    await catalog(db).publish('cache-test', 'shop', { name: 'shop' }, [
      { type: 'node', data: { id: 'pay', label: 'Method', name: 'pay' } },
    ]);
    const api = createApi(
      db,
      [{ token: 'test-reader', knowledgeBases: ['cache-test'] }],
      undefined,
      { index: false },
    );
    api.listen(0, '127.0.0.1');
    await once(api, 'listening');
    t.after(
      () =>
        new Promise((resolve) => {
          api.close(resolve);
          api.closeAllConnections();
        }),
    );
    const query = async (target = 'pay') => {
      const response = await fetch(
        `http://127.0.0.1:${api.address().port}/api/v1/knowledge-bases/cache-test/graphs/shop/symbols/search`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer test-reader', 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: target }),
          signal: AbortSignal.timeout(2000),
        },
      );
      assert.equal(response.status, 200);
      return response.json();
    };
    const expected = await query();
    assert.equal(expected.items[0]?.name, 'pay');
    assert.ok(fixture.seen.includes('SELECT'));
    assert.deepEqual(await query(), expected);

    const cache = queryCache(url);
    async function recover() {
      fixture.stall = undefined;
      const value = { recovered: true };
      for (let i = 0; i < 30; i++) {
        await cache.set('probe', value);
        if ((await cache.get('probe'))?.recovered) return;
        await sleep(50);
      }
      assert.fail('cache did not reconnect');
    }
    await recover();
    fixture.stall = 'GET';
    fixture.seen.length = 0;
    assert.deepEqual(await query(), expected);
    assert.ok(fixture.seen.includes('GET'));
    assert.deepEqual(await query(), expected);

    await recover();
    fixture.stall = 'SET';
    fixture.seen.length = 0;
    assert.deepEqual((await query('missing')).items, []);
    assert.ok(fixture.seen.includes('SET'));
    assert.deepEqual(await query(), expected);
    await recover();
    assert.equal(sockets.size, 1, 'stalled sockets were discarded');
    const closed = awaitSocketClose([...sockets][0]);
    await closeCaches();
    await closed;
    assert.equal(sockets.size, 0);
  },
);
