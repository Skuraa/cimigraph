import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect } from 'node:net';
import { migrate, openDatabase } from '../src/database.js';
import { catalog } from '../src/catalog.js';
import { createApi, parseTokens } from '../src/service-http.js';
import { indexQueue, sourcePolicy } from '../src/index-queue.js';
import { graphQuery } from '../src/query.js';
import { queryCache, stableKey } from '../src/cache.js';

const gitUrl = 'https://code.example.org/acme/roles.git',
  branch = 'main';
const REDIS_URL = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:56379';
const reachable = (url) => {
  const target = new URL(url);
  return new Promise((resolve) => {
    const socket = connect({ port: Number(target.port || 6379), host: target.hostname }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
};
const node = (id) => ({
  type: 'node',
  data: { id, label: 'Method', name: id, filePath: id + '.js' },
});
const edge = (sourceId, targetId) => ({
  type: 'relationship',
  data: { type: 'CALLS', sourceId, targetId },
});

for (const driver of ['sqlite', 'postgres'])
  test(
    driver + ' roles, cancellation, retry, progress stream and versioned cache',
    { skip: driver === 'postgres' && !process.env.TEST_DATABASE_URL },
    async (t) => {
      const opts = {
        CIMIGRAPH_DRIVER: driver,
        CIMIGRAPH_SQLITE: ':memory:',
        DATABASE_URL: process.env.TEST_DATABASE_URL,
      };
      const kb = randomUUID(),
        a = randomUUID(),
        b = randomUUID(),
        c = randomUUID();
      const policy = sourcePolicy(JSON.stringify([{ knowledgeBaseId: kb, gitUrl, branch }]));
      const db = await openDatabase(opts);
      await migrate(db);
      const index = randomUUID(),
        reader = randomUUID();
      const tokens = parseTokens(
        JSON.stringify([
          { token: index, knowledgeBases: [kb], index: true, write: false },
          { token: reader, knowledgeBases: [kb], write: false },
        ]),
      );
      const parser = createApi(db, tokens, policy, { query: false, native: false });
      const query = createApi(db, tokens, policy, { index: false });
      for (const api of [parser, query]) {
        api.listen(0, '127.0.0.1');
        await once(api, 'listening');
      }
      const base = (api) => 'http://127.0.0.1:' + api.address().port;
      async function call(api, path, { method = 'GET', token = index, body } = {}) {
        const res = await fetch(base(api) + path, {
          method,
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: body && JSON.stringify(body),
        });
        return { status: res.status, body: res.status === 204 ? null : await res.json() };
      }
      const store = catalog(db);
      const queue = indexQueue(db, policy);
      const drain = async () => {
        for (let job; (job = await queue.claim()); )
          await queue.complete(db.query, job, 'failed', null, 'test');
      };
      t.after(async () => {
        await queryCache(REDIS_URL)?.close();
        await queryCache('redis://127.0.0.1:1/')?.close();
        for (const api of [parser, query]) {
          api.close();
          await once(api, 'close');
        }
        await db.query('DELETE FROM cimigraph_graphs WHERE kb_id=?', [kb]);
        await db.query('DELETE FROM cimigraph_index_jobs WHERE kb_id=?', [kb]);
        await db.query('DELETE FROM cimigraph_sources WHERE kb_id=?', [kb]);
        await db.close();
      });
      await store.publish(kb, a, { name: 'orders' }, [
        node('pay'),
        node('send'),
        edge('pay', 'send'),
      ]);

      await t.test('parser and query roles serve disjoint route classes', async () => {
        const submitted = await call(
          parser,
          `/api/v1/knowledge-bases/${kb}/graphs/${a}/index-jobs`,
          {
            method: 'POST',
            body: { requestId: 'r1', gitUrl, branch },
          },
        );
        assert.equal(submitted.status, 202);
        assert.equal(submitted.body.status, 'queued');
        // Graph reads and analysis queries belong to the query role.
        assert.equal((await call(parser, `/api/v1/knowledge-bases/${kb}/graphs`)).status, 404);
        assert.equal(
          (
            await call(parser, `/api/v1/knowledge-bases/${kb}/impact`, {
              method: 'POST',
              body: { target: 'pay' },
            })
          ).status,
          404,
        );
        // Index submission and limits belong to the parser role.
        assert.equal((await call(query, `/api/v1/knowledge-bases/${kb}/graphs`)).status, 200);
        assert.equal((await call(query, `/api/v1/index-limits`)).status, 404);
        assert.equal(
          (
            await call(query, `/api/v1/knowledge-bases/${kb}/graphs/${b}/index-jobs`, {
              method: 'POST',
              body: { requestId: 'r2', gitUrl, branch },
            })
          ).status,
          404,
        );
        await queue.cancel(kb, submitted.body.jobId);
        await drain();
      });

      await t.test('cancellation of queued and running tasks, then retry', async () => {
        const first = await queue.submit(kb, b, { requestId: 'c1', gitUrl, branch });
        assert.equal((await queue.cancel(kb, first.jobId)).status, 'cancelled');
        await drain(); // a cancelled task is never claimed
        assert.equal((await queue.get(kb, first.jobId)).status, 'cancelled');
        // Running tasks are revoked: the next heartbeat refuses to renew.
        const running = await queue.submit(kb, c, { requestId: 'c2', gitUrl, branch });
        const job = await queue.claim();
        assert.equal(job.job_id, running.jobId);
        await queue.heartbeat(job, 'analyze', 30);
        assert.equal((await queue.cancel(kb, running.jobId)).status, 'running');
        await assert.rejects(queue.heartbeat(job, 'analyze', 40), { status: 409 });
        // A revoke blocks publication atomically: even a worker that already
        // decided "success" cannot publish after the cancel lands.
        await assert.rejects(queue.complete(db.query, job, 'succeeded', randomUUID()), {
          status: 409,
        });
        // If the child exits on cancellation before the parent observes it,
        // the parent can report a generic failure. The row decides the outcome.
        await queue.complete(db.query, job, 'failed', null, 'analyze_failed');
        const cancelled = await queue.get(kb, running.jobId);
        assert.equal(cancelled.status, 'cancelled');
        assert.equal(cancelled.stage, 'cancelled');
        assert.equal(cancelled.error, 'cancelled');
        assert.equal(cancelled.revision, null);
        const retried = await call(
          parser,
          `/api/v1/knowledge-bases/${kb}/index-jobs/${running.jobId}/retry`,
          {
            method: 'POST',
          },
        );
        assert.equal(retried.status, 202);
        assert.equal(retried.body.status, 'queued');
        assert.match(retried.body.requestId, /^c2-retry-[0-9a-f-]{36}$/);
        // Succeeded tasks are terminal in a different sense: no retry.
        await drain(); // the retried task above is still queued; empty first
        const done = await queue.submit(kb, b, { requestId: 'c3', gitUrl, branch });
        const claimed = await queue.claim();
        await queue.complete(db.query, claimed, 'succeeded', null);
        assert.equal((await queue.get(kb, done.jobId)).status, 'succeeded');
        await assert.rejects(queue.retry(kb, done.jobId), { status: 409 });
        await assert.rejects(queue.retry(kb, randomUUID()), { status: 404 });
        await drain();
      });

      await t.test('progress stream emits snapshots and ends on a terminal state', async () => {
        const job = await queue.submit(kb, a, { requestId: 's1', gitUrl, branch });
        const res = await fetch(
          base(parser) + `/api/v1/knowledge-bases/${kb}/index-jobs/${job.jobId}/events`,
          { headers: { Authorization: 'Bearer ' + index } },
        );
        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-type'), /text\/event-stream/);
        const readAll = (async () => {
          let text = '';
          for await (const chunk of res.body) text += Buffer.from(chunk).toString();
          return text;
        })();
        await queue.cancel(kb, job.jobId);
        const text = await Promise.race([
          readAll,
          new Promise((_, reject) => setTimeout(() => reject(new Error('stream stalled')), 10000)),
        ]);
        assert.match(text, /"status":"queued"/);
        assert.match(text, /"status":"cancelled"/);
      });

      await t.test(
        'SSE reconnect replays terminal state after progress resets on another attempt',
        async (t) => {
          const replicaDb = driver === 'postgres' ? await openDatabase(opts) : db;
          const replica = createApi(replicaDb, tokens, policy, { query: false, native: false });
          replica.listen(0, '127.0.0.1');
          await once(replica, 'listening');
          t.after(async () => {
            const closed = new Promise((resolve) => replica.close(resolve));
            replica.closeAllConnections();
            await closed;
            if (replicaDb !== db) await replicaDb.close();
          });

          const job = await queue.submit(kb, a, { requestId: 's2', gitUrl, branch });
          const path = `/api/v1/knowledge-bases/${kb}/index-jobs/${job.jobId}/events`;
          const headers = { Authorization: 'Bearer ' + index };
          const first = await queue.claim();
          assert.equal(first.job_id, job.jobId);
          await queue.heartbeat(first, 'analyze', 80);
          const open = async (api, cursor) => {
            const response = await fetch(base(api) + path, {
              headers: cursor ? { ...headers, 'Last-Event-ID': cursor } : headers,
              signal: AbortSignal.timeout(5000),
            });
            assert.equal(response.status, 200);
            return response;
          };
          const firstFrame = async (api, cursor) => {
            const reader = (await open(api, cursor)).body.getReader();
            let frame = '';
            try {
              while (!frame.includes('\n\n')) {
                const { value, done } = await reader.read();
                assert.equal(done, false);
                frame += Buffer.from(value).toString();
              }
              return frame.split('\n\n')[0];
            } finally {
              await reader.cancel();
            }
          };
          const frame = await firstFrame(parser);
          assert.match(frame, /"progress":80/);
          const cursor = /^id: (.+)$/m.exec(frame)?.[1];
          assert.ok(cursor);
          assert.equal(await firstFrame(replica, cursor), ': unchanged');

          await db.query('UPDATE cimigraph_index_jobs SET lease_until=0 WHERE job_id=?', [
            job.jobId,
          ]);
          const next = await queue.claim();
          assert.equal(next.job_id, job.jobId);
          assert.equal(next.attempts, 2);
          const active = await firstFrame(replica, cursor);
          assert.match(active, /"status":"running"/);
          assert.match(active, /"progress":5/);
          await queue.complete(db.query, next, 'failed', null, 'test');
          const resume = async (id) => (await open(replica, id)).text();
          const terminal = await resume(cursor);
          assert.match(terminal, /"status":"failed"/);
          assert.match(terminal, /"progress":5/);
          const terminalId = /^id: (.+)$/m.exec(terminal)?.[1];
          assert.ok(terminalId && terminalId !== cursor);
          assert.equal(
            await resume('80'),
            terminal,
            'legacy numeric cursors do not suppress state',
          );
          assert.equal(await resume(terminalId), terminal, 'terminal state is always replayed');
        },
      );

      await t.test(
        'per-knowledge-base quota bounds one tenant from monopolising the pool',
        async () => {
          await db.query(
            'UPDATE cimigraph_index_limits SET max_running=2, max_queued=100, max_per_kb=1 WHERE id=1',
          );
          try {
            const ids = new Set([
              (await queue.submit(kb, b, { requestId: 'q1', gitUrl, branch })).jobId,
              (await queue.submit(kb, c, { requestId: 'q2', gitUrl, branch })).jobId,
            ]);
            const first = await queue.claim();
            assert.ok(ids.delete(first.job_id));
            // The global budget (2) would allow a second task; the KB quota (1) does not.
            assert.equal(await queue.claim(), undefined);
            await queue.complete(db.query, first, 'failed', null, 'test');
            const second = await queue.claim();
            assert.ok(ids.delete(second.job_id));
            await queue.complete(db.query, second, 'failed', null, 'test');
          } finally {
            await db.query(
              'UPDATE cimigraph_index_limits SET max_running=2, max_queued=100, max_per_kb=1 WHERE id=1',
            );
          }
        },
      );

      await t.test(
        'redis cache is versioned and optional',
        { skip: !(await reachable(REDIS_URL)) },
        async () => {
          process.env.CIMIGRAPH_REDIS_URL = REDIS_URL;
          try {
            // An unbound graph: managed graphs can only be republished by the parser.
            const d = randomUUID();
            await store.publish(kb, d, { name: 'cart' }, [
              node('pay'),
              node('send'),
              edge('pay', 'send'),
            ]);
            const body = { graphId: d, target: 'pay' };
            const first = await graphQuery(db, kb, 'impact', body);
            const stored = await queryCache(REDIS_URL).get(
              stableKey(kb, 'impact', first.snapshot, body),
            );
            assert.deepEqual(stored, first);
            // A new revision changes the snapshot, so the old entry cannot serve.
            const current = await store.get(kb, d);
            await store.publish(
              kb,
              d,
              { name: 'cart' },
              [node('pay'), node('send'), edge('pay', 'send'), node('extra')],
              current.revision,
            );
            const fresh = await graphQuery(db, kb, 'impact', body);
            assert.notEqual(fresh.snapshot, first.snapshot);
            // Unreachable Redis degrades to the database without changing answers.
            process.env.CIMIGRAPH_REDIS_URL = 'redis://127.0.0.1:1/';
            const degraded = await graphQuery(db, kb, 'impact', body);
            assert.deepEqual(degraded, fresh);
          } finally {
            delete process.env.CIMIGRAPH_REDIS_URL;
          }
        },
      );
    },
  );
