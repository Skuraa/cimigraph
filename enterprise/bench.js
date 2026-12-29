import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { openDatabase, migrate } from './src/database.js';
import { createApi, parseTokens } from './src/service-http.js';

const size = Number(process.env.GRAPHS || 50000);
const rounds = Number(process.env.ROUNDS || 40);
assert.ok(Number.isSafeInteger(size) && size >= 100 && Number.isSafeInteger(rounds) && rounds >= 5);
const dir = mkdtempSync(join(tmpdir(), 'cimigraph-bench-'));
process.env.CIMIGRAPH_HOME = dir;
const { readRegistry, getGlobalRegistryPath } = await import('../cimigraph/dist/storage/repo-manager.js');
const db = await openDatabase(process.env.TEST_DATABASE_URL
  ? { DATABASE_URL: process.env.TEST_DATABASE_URL } : { CIMIGRAPH_DRIVER: 'sqlite', CIMIGRAPH_SQLITE: join(dir, 'db.sqlite') });
const prefix = randomUUID();
const token = randomUUID();
const api = createApi(db, parseTokens(JSON.stringify([{ token, knowledgeBases: '*', write: false }])));
const kb = i => prefix + '-' + Math.floor(i / 10);
const rows = Array.from({ length: size }, (_, i) => ({
  knowledgeBaseId: kb(i), graphId: prefix + '-' + String(i).padStart(9, '0'),
  revision: randomUUID(), name: 'repository-' + i, indexedAt: '2026-01-01T00:00:00.000Z',
  lastCommit: 'abc1234', stats: { nodes: 4500 + i, edges: 6700 + i, files: 210 }, pages: 23,
}));
function summary(times) {
  const sorted = times.slice().sort((a, b) => a - b);
  const percentile = p => +sorted[Math.ceil(p * times.length) - 1].toFixed(3);
  return { p50ms: percentile(.50), p95ms: percentile(.95) };
}
try {
  await migrate(db);
  writeFileSync(getGlobalRegistryPath(), JSON.stringify(rows.map(row => ({
    ...row, path: '/repo/' + row.name, storagePath: '/repo/' + row.name + '/.cimigraph',
  }))));
  await db.transaction(async query => {
    for (let i = 0; i < rows.length; i += 250) {
      const batch = rows.slice(i, i + 250);
      await query('INSERT INTO cimigraph_graphs(graph_id,kb_id,revision,metadata) VALUES ' +
        batch.map(() => '(?,?,?,?)').join(','),
        batch.flatMap(({ knowledgeBaseId, graphId, revision, ...info }) =>
          [graphId, knowledgeBaseId, revision, JSON.stringify(info)]));
    }
  });
  // Exercise the existing HTTP handler and auth for both paths. Only swap
  // the metadata lookup. The baseline has no KB field natively, so supply
  // it in the fixture and filter the registry without any Git subprocesses.
  const baseline = createApi({
    async query(sql, [id]) {
      assert.match(sql, /FROM cimigraph_graphs WHERE kb_id/);
      return (await readRegistry()).filter(x => x.knowledgeBaseId === id)
        .map(({ knowledgeBaseId, graphId, revision, path, storagePath, ...info }) =>
          ({ kb_id: knowledgeBaseId, graph_id: graphId, revision, metadata: JSON.stringify(info) }));
    },
  }, parseTokens(JSON.stringify([{ token, knowledgeBases: '*', write: false }])));
  try {
    for (const server of [api, baseline]) {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
    }
    async function measure(server, id, times) {
      const start = performance.now();
      const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1/knowledge-bases/' + id + '/graphs',
        { headers: { authorization: 'Bearer ' + token } });
      assert.equal(res.status, 200);
      const body = await res.json();
      times?.push(performance.now() - start);
      return body;
    }
    const scan = [], indexed = [];
    for (let i = 0; i < rounds + 5; i++) {
      const id = kb((i * 1237) % size);
      const slow = () => measure(baseline, id, i >= 5 ? scan : null);
      const fast = () => measure(api, id, i >= 5 ? indexed : null);
      const [a, b] = i % 2 ? [await fast(), await slow()] : [await slow(), await fast()];
      assert.deepEqual(a, b);
      assert.ok(a.items.length);
    }
    const registry = summary(scan), database = summary(indexed);
    console.log(JSON.stringify({ size, rounds, driver: db.driver, registry, database,
      p50Speedup: +(registry.p50ms / database.p50ms).toFixed(2),
      p95Speedup: +(registry.p95ms / database.p95ms).toFixed(2) }));
  } finally {
    baseline.close();
    api.close();
  }
} finally {
  await db.query('DELETE FROM cimigraph_graphs WHERE graph_id LIKE ?', [prefix + '-%']);
  await db.close();
  rmSync(dir, { recursive: true, force: true });
}
