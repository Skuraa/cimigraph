import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { openDatabase, migrate } from '../src/database.js';

// For an isolated test database only. Optional KB + graph IDs exercise every
// page of an existing graph read-only through the same rolling restart.
const url = process.env.TEST_DATABASE_URL;
const kb = process.env.TEST_KB || 'smoke';
const existing = process.env.TEST_GRAPH;
const token = randomUUID();
const env = {
  ...process.env,
  DATABASE_URL: url,
  CIMIGRAPH_DRIVER: 'postgres',
  CIMIGRAPH_TOKENS: JSON.stringify([{ token, knowledgeBases: [kb], write: !existing }]),
  HOST: '127.0.0.1',
  PORT: '0',
};
async function launch() {
  const child = spawn(process.execPath, ['src/server.js'], {
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const [line] = await Promise.race([
    once(child.stdout, 'data'),
    once(child, 'exit').then(([code]) => {
      throw new Error('Server did not start, exit ' + code);
    }),
  ]);
  const port = line.toString().match(/port (\d+)/)?.[1];
  assert.ok(port);
  return {
    async call(path, options = {}) {
      const res = await fetch(
        'http://127.0.0.1:' +
          port +
          '/api/v1/knowledge-bases/' +
          kb +
          (path.startsWith('/impact-jobs') ? '' : '/graphs') +
          path,
        {
          ...options,
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        },
      );
      assert.ok(res.ok, 'HTTP ' + res.status);
      return res.json();
    },
    async stop() {
      if (child.exitCode !== null) return;
      const exit = once(child, 'exit');
      child.kill('SIGTERM');
      assert.equal((await exit)[0], 0);
    },
  };
}

test('three server processes, PostgreSQL, rolling restart and page counts', async (t) => {
  assert.ok(url, 'Set TEST_DATABASE_URL to an isolated PostgreSQL database');
  const db = await openDatabase(env);
  const servers = [];
  const id = existing || randomUUID();
  const path = '/' + id;
  t.after(async () => {
    await Promise.all(servers.map((server) => server.stop()));
    if (!existing)
      await db.query('DELETE FROM cimigraph_graphs WHERE kb_id=? AND graph_id=?', [kb, id]);
    await db.close();
  });
  if (!existing) await migrate(db);
  for (let i = 0; i < 3; i++) servers.push(await launch());
  if (!existing) {
    const nodes = Array.from({ length: 3200 }, (_, i) => ({ id: 'n' + i, label: 'Function' }));
    const relationships = nodes
      .slice(1)
      .map((n, i) => ({ sourceId: nodes[i].id, targetId: n.id, type: 'CALLS' }));
    await servers[0].call(path, {
      method: 'PUT',
      body: JSON.stringify({ name: 'chain', nodes, relationships }),
    });
  }
  const metadata = await servers[1].call(path);
  async function verifyImpact() {
    if (existing && !process.env.TEST_TARGET) return;
    const body = JSON.stringify({
      revision: metadata.revision,
      maxDepth: 3,
      ...(existing ? { target: process.env.TEST_TARGET } : { targetUid: 'n3199' }),
    });
    const results = await Promise.all(
      servers.map((server) => server.call(path + '/impact', { method: 'POST', body })),
    );
    for (const result of results) assert.deepEqual(result, results[0]);
    assert.ok(results[0].directCount > 0);
    if (!existing) assert.equal(results[0].impactedCount, 3);
    t.diagnostic(
      JSON.stringify({
        direct: results[0].directCount,
        indirect: results[0].indirectCount,
        partial: results[0].partial,
      }),
    );
    return results[0];
  }
  const initial = await verifyImpact();
  if (!existing) {
    const job = await servers[0].call('/impact-jobs', {
      method: 'POST',
      body: JSON.stringify({ graphId: id, targetUid: 'n3199' }),
    });
    await servers[0].stop();
    let report;
    for (let i = 0; i < 100; i++) {
      report = await servers[1 + (i % 2)].call('/impact-jobs/' + job.jobId);
      if (report.status === 'succeeded') break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(report.status, 'succeeded', report.reason);
    assert.equal(report.impactedCount, 3);
    assert.equal(report.partial, false);
    servers[0] = await launch();
    assert.deepEqual(await servers[0].call('/impact-jobs/' + job.jobId), report);
  }
  const counts = { node: 0, relationship: 0 };
  for (let page = 0; page < metadata.pages; page++) {
    if (page === Math.floor(metadata.pages / 2)) {
      await servers[0].stop();
      assert.deepEqual(await servers[2].call(path), metadata);
      servers[0] = await launch();
      assert.deepEqual(await servers[0].call(path), metadata);
    }
    const records = await servers[page % 3].call(
      path + '/pages/' + page + '?revision=' + metadata.revision,
    );
    for (const row of records) counts[row.type]++;
  }
  assert.deepEqual(await verifyImpact(), initial);
  assert.equal(counts.node, metadata.stats.nodes);
  assert.equal(counts.relationship, metadata.stats.edges);
  t.diagnostic(JSON.stringify({ pages: metadata.pages, ...counts }));
});
