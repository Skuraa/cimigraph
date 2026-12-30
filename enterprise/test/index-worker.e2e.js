import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { readdirSync, existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { openDatabase, migrate } from '../src/database.js';
import { sourcePolicy, indexQueue } from '../src/index-queue.js';
import { createApi } from '../src/service-http.js';
import { createGateway } from '../src/http.js';
import { indexingClient } from '../integration/knowledge-base.js';

test(
  'split-role gateway, real Git worker, source snapshots and Neo4j queries',
  { timeout: 180000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'cimigraph-worker-'));
    const kb = randomUUID(),
      graphId = randomUUID(),
      gitUrl = 'https://example.org/qa/sample.git',
      branch = 'main';
    const repo = join(dir, 'repo'),
      root = join(dir, 'cache');
    mkdirSync(repo);
    mkdirSync(root);
    const env = {
      ...process.env,
      CIMIGRAPH_INDEX_ROOT: root,
      CIMIGRAPH_DRIVER: process.env.TEST_DATABASE_URL ? 'postgres' : 'sqlite',
      DATABASE_URL: process.env.TEST_DATABASE_URL,
      CIMIGRAPH_SQLITE: join(dir, 'db.sqlite'),
      CIMIGRAPH_INDEX_SOURCES: JSON.stringify([{ knowledgeBaseId: kb, gitUrl, branch }]),
      CIMIGRAPH_INDEX_MIRRORS: JSON.stringify({ [gitUrl]: repo }),
    };
    const db = await openDatabase(env);
    await migrate(db);
    const policy = sourcePolicy(env.CIMIGRAPH_INDEX_SOURCES);
    const token = randomUUID(),
      internal = randomUUID();
    const tokens = [{ token, knowledgeBases: [kb], index: true, write: false, engine: true }];
    const listen = async (server) => {
      server.listen(0, '127.0.0.1');
      t.after(() => new Promise((resolve) => server.close(resolve)));
      await once(server, 'listening');
      return 'http://127.0.0.1:' + server.address().port;
    };
    const parser = await listen(
      createApi(db, tokens, policy, { query: false, native: false, internal }),
    );
    const query = await listen(createApi(db, tokens, undefined, { index: false, internal }));
    const baseUrl = await listen(createGateway(tokens, { parser, query, internal }));
    const previousRoot = process.env.CIMIGRAPH_SNAPSHOT_ROOT;
    process.env.CIMIGRAPH_SNAPSHOT_ROOT = root;
    const args = {
      baseUrl,
      token,
      knowledgeBaseId: kb,
      graphId,
    };
    const client = indexingClient(args);
    const snapshots = new Set();
    t.after(async () => {
      if (previousRoot === undefined) delete process.env.CIMIGRAPH_SNAPSHOT_ROOT;
      else process.env.CIMIGRAPH_SNAPSHOT_ROOT = previousRoot;
      await db.query('UPDATE cimigraph_index_limits SET max_running=2 WHERE id=1');
      for (const table of ['index_jobs', 'sources', 'graphs'])
        await db.query('DELETE FROM cimigraph_' + table + ' WHERE kb_id=?', [kb]);
      for (const snapshot of snapshots)
        await db.query('DELETE FROM cimigraph_retired_indexes WHERE snapshot_id=?', [snapshot]);
      await db.close();
      rmSync(dir, { force: true, recursive: true });
    });
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', branch);
    function commit(caller) {
      writeFileSync(
        join(repo, 'order.ts'),
        'export function discount(){return 42;}\nexport function ' +
          caller +
          '(){return discount();}\n',
      );
      git('add', 'order.ts');
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--no-gpg-sign',
        '-qm',
        caller,
      );
      return git('rev-parse', 'HEAD');
    }
    const worker = (changes = {}) =>
      promisify(execFile)(process.execPath, ['src/index-worker.js', '--once'], {
        env: { ...env, ...changes },
        timeout: 90000,
      });
    const kbPath = `${baseUrl}/api/v1/knowledge-bases/${kb}`;
    const viaGateway = (route, body, signal = AbortSignal.timeout(10000)) =>
      fetch(kbPath + route, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body && JSON.stringify(body),
        signal,
      });
    const graphResult = async (op = '', body) => {
      const response = await viaGateway(`/graphs/${graphId}${op}`, body);
      const data = await response.json();
      assert.equal(
        response.status,
        200,
        `${op || 'metadata'}: ${JSON.stringify(data).slice(0, 200)}`,
      );
      return data;
    };
    const read = async () => {
      const graph = await graphResult();
      snapshots.add(graph.snapshotId);
      return graph;
    };
    const caller = async () =>
      (await graphResult('/impact', { target: 'discount' })).byDepth[1][0].name;
    const sourceText = async (revision) =>
      (await graphResult('/tools/read_file', { path: 'order.ts', revision })).result.content;
    writeFileSync(join(repo, 'README.md'), '# Orders\n');
    git('add', 'README.md');
    const firstSha = commit('oldPrice');
    const first = await client.submit('bind', gitUrl, branch);
    const progress = await viaGateway(
      `/index-jobs/${first.jobId}/events`,
      undefined,
      AbortSignal.timeout(90000),
    );
    assert.equal(progress.status, 200);
    assert.match(progress.headers.get('content-type'), /^text\/event-stream/);
    const events = progress.text();
    events.catch(() => {});
    const running = worker();
    running.catch(() => {});
    let observed = false;
    for (let i = 0; i < 120; i++) {
      const s = await client.status(first.jobId);
      if (s.status === 'running') {
        assert.ok(s.progress >= 5 && s.progress < 100);
        observed = true;
        break;
      }
      await sleep(50);
    }
    assert.ok(observed);
    await db.query('UPDATE cimigraph_index_limits SET max_running=1 WHERE id=1');
    const second = indexingClient({ ...args, graphId: randomUUID() });
    const queued = await second.submit('second', gitUrl, branch);
    await worker();
    assert.equal((await second.status(queued.jobId)).status, 'queued');
    await running;
    assert.match(await events, /"status":"succeeded"/);
    await worker();
    assert.equal((await second.status(queued.jobId)).status, 'succeeded');
    const original = await read();
    assert.equal(original.lastCommit, firstSha);
    const directory = await graphResult('/tree?revision=' + original.revision);
    assert.equal(directory.complete, true);
    assert.deepEqual(directory.items, [
      { path: 'README.md', type: 'file' },
      { path: 'order.ts', type: 'file' },
    ]);
    assert.equal(await caller(), 'oldPrice');
    assert.match(await sourceText(original.revision), /oldPrice/);
    const updatedSha = commit('newPrice');
    const update = await client.push('event-1');
    await worker();
    const result = await client.status(update.jobId);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.strategy, 'full');
    assert.equal(result.commit, updatedSha);
    assert.equal(result.progress, 100);
    assert.equal(await caller(), 'newPrice');
    const current = await read();
    assert.match(await sourceText(current.revision), /newPrice/);
    assert.deepEqual(readdirSync(join(root, current.snapshotId, '.cimigraph')), ['enterprise-snapshot.json']);
    assert.match(readFileSync(join(root, original.snapshotId, 'order.ts'), 'utf8'), /oldPrice/);
    await db.query('UPDATE cimigraph_retired_indexes SET retired=1 WHERE snapshot_id=?', [
      original.snapshotId,
    ]);
    const check = await client.scheduled('slot-1');
    await worker();
    assert.equal((await client.status(check.jobId)).status, 'skipped');
    assert.equal((await read()).revision, current.revision);
    assert.equal(existsSync(join(root, original.snapshotId)), false);
    assert.equal(existsSync(join(root, current.snapshotId)), true);
    const broken = await client.refresh('fail');
    await worker({
      CIMIGRAPH_INDEX_MIRRORS: JSON.stringify({ [gitUrl]: join(dir, 'not-present') }),
    });
    assert.equal((await client.status(broken.jobId)).error, 'fetch_failed');
    assert.equal((await read()).revision, current.revision);
    const manual = await client.refresh('manual', true);
    await worker();
    assert.equal((await client.status(manual.jobId)).strategy, 'full');
    assert.notEqual((await read()).revision, current.revision);
    const sealed = await read();
    writeFileSync(join(root, sealed.snapshotId, '.cimigraph', 'enterprise-snapshot.json'), '');
    const repair = await client.refresh('repair-damaged-snapshot');
    await worker();
    const repaired = await client.status(repair.jobId);
    assert.equal(repaired.status, 'succeeded');
    assert.equal(repaired.strategy, 'full');
    assert.notEqual((await read()).revision, sealed.revision);
    assert.match(await sourceText((await read()).revision), /newPrice/);

    const configure = await client.refresh('enable-pdg');
    await worker({ CIMIGRAPH_INDEX_PDG: '1' });
    const configured = await client.status(configure.jobId);
    assert.equal(configured.status, 'succeeded');
    assert.equal(configured.strategy, 'full');

    const queue = indexQueue(db, policy);
    const beforeCancel = await read();
    commit('shouldNotPublish');
    await t.test(
      'worker records cancellation observed by its child before the parent heartbeat',
      async () => {
        const bin = join(dir, 'cancel-git');
        mkdirSync(bin);
        const marker = join(bin, 'entered'),
          release = join(bin, 'release');
        // Gate the first Git subprocess in the attempt, before its next
        // heartbeat. This does not alter the Worker, child or repository hooks.
        writeFileSync(
          join(bin, 'git'),
          `#!/bin/sh
: > "$TEST_GIT_ENTERED"
while [ ! -f "$TEST_GIT_RELEASE" ]; do sleep 0.05; done
PATH="$TEST_REAL_GIT_PATH" exec git "$@"
`,
          { mode: 0o755 },
        );
        const job = await client.refresh('cancel-before-child-check', true);
        const active = worker({
          PATH: bin + ':' + env.PATH,
          TEST_REAL_GIT_PATH: env.PATH,
          TEST_GIT_ENTERED: marker,
          TEST_GIT_RELEASE: release,
        });
        void active.catch(() => {});
        try {
          for (let i = 0; !existsSync(marker) && i < 100; i++) await sleep(50);
          assert.ok(existsSync(marker), 'attempt reached its Git subprocess');
          const [{ owner }] = await db.query(
            'SELECT owner FROM cimigraph_index_jobs WHERE job_id=?',
            [job.jobId],
          );
          assert.ok(owner);
          snapshots.add(owner); // also remove the retired, never-published attempt in teardown
          assert.equal((await queue.cancel(kb, job.jobId)).status, 'running');
        } finally {
          writeFileSync(release, '');
          await active;
        }
        const cancelled = await client.status(job.jobId);
        assert.equal(cancelled.status, 'cancelled');
        assert.equal(cancelled.error, 'cancelled');
        assert.equal((await read()).revision, beforeCancel.revision);
      },
    );
    const source = await client.source();
    await queue.unbind(kb, graphId, source.sourceId);
    await assert.rejects(client.refresh('after-unbind'), { status: 404 });
    assert.equal(await caller(), 'newPrice');
  },
);
