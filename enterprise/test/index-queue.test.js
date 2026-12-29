import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID, createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { migrate, openDatabase } from '../src/database.js';
import { catalog } from '../src/catalog.js';
import { indexQueue, sourcePolicy } from '../src/index-queue.js';
import { createApi, parseTokens } from '../src/service-http.js';
import { indexingClient, githubWebhook, startSchedule } from '../integration/knowledge-base.js';

const gitUrl = 'https://code.example.org/acme/shop.git',
  branch = 'main';
const build = (requestId, extra = {}) => ({ requestId, gitUrl, branch, ...extra });
for (const driver of ['sqlite', 'postgres'])
  test(
    driver + ' shared index queue',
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
      const replica = driver === 'postgres' ? await openDatabase(opts) : db;
      const jobs = indexQueue(db, policy),
        other = indexQueue(replica, policy);
      const token = randomUUID(),
        writer = randomUUID(),
        admin = randomUUID();
      const api = createApi(
        db,
        parseTokens(
          JSON.stringify([
            { token: admin, knowledgeBases: [], write: false, indexAdmin: true },
            { token, knowledgeBases: [kb], index: true, write: false },
            { token: writer, knowledgeBases: [kb], write: true },
          ]),
        ),
        policy,
      );
      api.listen(0, '127.0.0.1');
      await once(api, 'listening');
      const baseUrl = 'http://127.0.0.1:' + api.address().port;
      const args = { knowledgeBaseId: kb, graphId: a, baseUrl, token };
      const client = indexingClient(args);
      t.after(async () => {
        api.close();
        await db.query('UPDATE cimigraph_index_limits SET max_running=2,max_queued=100 WHERE id=1');
        for (const table of ['index_jobs', 'sources', 'graphs'])
          await db.query('DELETE FROM cimigraph_' + table + ' WHERE kb_id=?', [kb]);
        if (replica !== db) await replica.close();
        await db.close();
      });
      await t.test('scoped submission, duplicate requests and approved sources', async () => {
        await assert.rejects(
          indexingClient({ ...args, token: writer }).submit('denied', gitUrl, branch),
          {
            status: 403,
          },
        );
        await assert.rejects(
          client.submit('denied', 'https://another.example.org/demo.git', branch),
          {
            status: 403,
          },
        );
        await assert.rejects(client.submit('denied', 'file:///tmp/source', branch), {
          status: 400,
        });
        await assert.rejects(client.submit('denied', gitUrl, '--all'), { status: 400 });
        const [first, duplicate] = await Promise.all([
          client.submit('r1', gitUrl, branch),
          other.submit(kb, a, build('r1')),
        ]);
        assert.equal(first.jobId, duplicate.jobId);
        // Replaying identical parameters is idempotent; the same requestId with
        // different parameters is rejected.
        assert.equal((await client.refresh('r1')).jobId, first.jobId);
        await assert.rejects(client.submit('r1', gitUrl, branch, true), { status: 409 });
        await assert.rejects(
          indexingClient({ ...args, knowledgeBaseId: 'elsewhere' }).status(first.jobId),
          {
            status: 403,
          },
        );
        assert.equal((await client.status(first.jobId)).status, 'queued');
        assert.ok(!('trigger' in (await client.status(first.jobId))));
        await assert.rejects(catalog(db).publish(kb, a, { name: 'manual' }, []), { status: 409 });
        await assert.rejects(jobs.unbind(kb, a, (await client.source()).sourceId), { status: 409 });
      });
      await t.test(
        'global queue cap, independent claimers, single writer and expired leases',
        async () => {
          const limits = async (caller, maxRunning) =>
            fetch(baseUrl + '/api/v1/index-limits', {
              method: 'PUT',
              headers: { Authorization: 'Bearer ' + caller, 'Content-Type': 'application/json' },
              body: JSON.stringify({ maxRunning, maxQueued: 4, maxPerKb: 2 }),
            });
          assert.equal((await limits(token, 1)).status, 403);
          assert.equal((await limits(admin, 0)).status, 400);
          assert.equal((await (await limits(admin, 2)).json()).maxQueued, 4);
          await jobs.submit(kb, a, build('r2'));
          await jobs.submit(kb, b, build('r3'));
          await jobs.submit(kb, c, build('r4'));
          await assert.rejects(client.refresh('backpressure'), { status: 429 });
          const active = (
            await Promise.all([jobs.claim(), other.claim(), jobs.claim(), other.claim()])
          ).filter(Boolean);
          assert.equal(active.length, 2);
          assert.notEqual(active[0].graph_id, active[1].graph_id);
          assert.equal((await (await limits(admin, 1)).json()).running, 2);
          assert.equal(await jobs.claim(), undefined);
          await limits(admin, 2);
          const old = active[0];
          await jobs.heartbeat(old, 'analyze', 30);
          assert.equal((await jobs.get(kb, old.job_id)).progress, 30);
          await db.query('UPDATE cimigraph_index_jobs SET lease_until=0 WHERE job_id=?', [
            old.job_id,
          ]);
          const reclaimed = await other.claim();
          assert.ok(reclaimed);
          assert.notEqual(reclaimed.owner, old.owner);
          await assert.rejects(
            catalog(db).publish(
              kb,
              old.graph_id,
              { name: 'stale' },
              [{ type: 'node', data: { id: 'stale', label: 'Function' } }],
              undefined,
              {
                sourceId: old.source_id,
                onPublish: (q, rev) => jobs.complete(q, old, 'succeeded', rev),
              },
            ),
            { status: 409 },
          );
          await assert.rejects(catalog(db).get(kb, old.graph_id), { status: 404 });
          for (const j of [active[1], reclaimed])
            await jobs.complete(db.query, j, 'failed', null, 'test');
          let pending;
          while ((pending = await jobs.claim()))
            await jobs.complete(db.query, pending, 'failed', null, 'test');
          await db.query('UPDATE cimigraph_index_limits SET max_queued=100 WHERE id=1');
        },
      );
      await t.test(
        'three lost leases terminate, then task history expires independently',
        async () => {
          const request = await client.refresh('leases');
          for (let n = 1; n <= 3; n++) {
            const j = await jobs.claim();
            assert.equal(j.job_id, request.jobId);
            assert.equal(j.attempts, n);
            await db.query('UPDATE cimigraph_index_jobs SET lease_until=0 WHERE job_id=?', [
              j.job_id,
            ]);
          }
          assert.equal(await other.claim(), undefined);
          assert.equal((await client.status(request.jobId)).error, 'lease_expired');
          await db.query('UPDATE cimigraph_index_jobs SET finished=1 WHERE job_id=?', [
            request.jobId,
          ]);
          await jobs.prune();
          await assert.rejects(client.status(request.jobId), { status: 404 });
          assert.equal((await client.source()).gitUrl, gitUrl);
        },
      );
      await t.test(
        'signed webhook, branch filtering, retry idempotency and time buckets',
        async () => {
          const secret = randomUUID();
          const hook = createServer(githubWebhook(client, secret));
          hook.listen(0, '127.0.0.1');
          await once(hook, 'listening');
          t.after(() => hook.close());
          async function deliver(ref, key = secret) {
            const body = JSON.stringify({ repository: { clone_url: gitUrl }, ref });
            const sig = 'sha256=' + createHmac('sha256', key).update(body).digest('hex');
            return (
              await fetch('http://127.0.0.1:' + hook.address().port, {
                method: 'POST',
                body,
                headers: { 'x-github-event': 'push', 'x-hub-signature-256': sig },
              })
            ).status;
          }
          assert.equal(await deliver('refs/heads/main', 'invalid'), 401);
          assert.equal(await deliver('refs/heads/other'), 204);
          const before = (await client.list()).items.length;
          assert.equal(await deliver('refs/heads/main'), 202);
          assert.equal(await deliver('refs/heads/main'), 202);
          // Identical signed deliveries create exactly one task (requestId = body digest).
          assert.equal((await client.list()).items.length, before + 1);
          let resolve;
          const ready = new Promise((r) => {
            resolve = r;
          });
          const stop = startSchedule(
            { scheduled: async (slot) => resolve(await client.scheduled(slot)) },
            60,
          );
          stop();
          const scheduled = await ready;
          assert.ok(scheduled.jobId);
          assert.equal(
            (await client.scheduled('slot1')).jobId,
            (await client.scheduled('slot1')).jobId,
          );
        },
      );
      await t.test('a conditional refresh cannot recreate a removed binding', async () => {
        const id = randomUUID();
        const first = await jobs.submit(kb, id, build('initial-binding'));
        const { sourceId } = await jobs.binding(kb, id);
        await jobs.cancel(kb, first.jobId);
        await jobs.unbind(kb, id, sourceId);
        await assert.rejects(other.submit(kb, id, build('late-refresh'), sourceId), {
          status: 412,
        });
        await assert.rejects(jobs.binding(kb, id), { status: 404 });
        assert.deepEqual(
          (await jobs.list(kb, id, 10)).items.map((j) => j.jobId),
          [first.jobId],
        );
        const fresh = await jobs.submit(kb, id, build('new-binding'));
        const next = await jobs.binding(kb, id);
        assert.notEqual(next.sourceId, sourceId);
        await assert.rejects(other.submit(kb, id, build('old-tag'), sourceId), { status: 412 });
        const refresh = await other.submit(kb, id, build('current-tag'), next.sourceId);
        assert.notEqual(refresh.jobId, fresh.jobId);
        assert.equal(
          (await jobs.submit(kb, id, build('current-tag'), next.sourceId)).jobId,
          refresh.jobId,
        );
      });
    },
  );
