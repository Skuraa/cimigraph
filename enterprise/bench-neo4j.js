// Run against an empty, dedicated catalogue. Use BENCH_REUSE=1 for read-only graph measurements after restart.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createApi } from './src/service-http.js';
import { openDatabase, migrate } from './src/database.js';
import { catalog } from './src/catalog.js';
import { impactJobs } from './src/impact-jobs.js';
import { replaceLinks } from './src/query.js';

const size = Number(process.argv[2] ?? 50000);
const concurrency = Number(process.argv[3] ?? 4);
const samples = Number(process.argv[4] ?? 120);
assert.ok(Number.isSafeInteger(size) && size >= 5000);
assert.ok(Number.isSafeInteger(concurrency) && concurrency > 0 && concurrency <= 16);
assert.ok(Number.isSafeInteger(samples) && samples >= 100);
const kb = 'benchmark';
const graph = 'provider';
const consumer = 'consumer';
const token = 'local-benchmark';
const node = (id, name = id) => ({
  type: 'node',
  data: { id, name, label: 'Function', filePath: id + '.ts' },
});
const edge = (sourceId, targetId) => ({
  type: 'relationship',
  data: { sourceId, targetId, type: 'CALLS', confidence: 0.875 },
});
function* records(edit = false) {
  for (let i = 0; i < size; i++) yield node(String(i), edit && i === 1 ? 'changed' : 'fn' + i);
  for (let i = 1; i < size; i++) yield edge(String(i), String(i <= 600 ? 0 : i - 600));
}
const db = await openDatabase();
const store = catalog(db);
const server = createApi(db, [{ token, knowledgeBases: [kb], write: false }]);
const emit = (value) => console.log(JSON.stringify(value));
const options = { fromIndex: true };
const stable = (value) =>
  JSON.stringify(value, (k, v) => (['revision', 'snapshot'].includes(k) ? undefined : v));
const digest = (value) => createHash('sha256').update(value).digest('hex');
async function storage(phase) {
  const relations = await db.query(`
    SELECT table_name, pg_total_relation_size(table_name::regclass)::text AS bytes
    FROM unnest(ARRAY['cimigraph_nodes','cimigraph_edges','cimigraph_pages']) AS table_name
  `);
  emit({
    phase,
    pg: Object.fromEntries(relations.map(({ table_name, bytes }) => [table_name, Number(bytes)])),
  });
}

try {
  await migrate(db);
  const reuse = process.env.BENCH_REUSE === '1';
  let start;
  emit({ backend: db.neo4j ? 'neo4j' : 'postgres', size, concurrency, samples, reuse });
  if (reuse) {
    assert.equal((await store.get(kb, graph)).stats.nodes, size);
  } else {
    assert.equal((await store.list(kb)).items.length, 0, 'Benchmark catalogue must be empty');
    start = performance.now();
    const full = await store.publish(kb, graph, { name: graph }, records(), undefined, options);
    emit({ phase: 'full', ms: performance.now() - start, stats: full.stats, pages: full.pages });
    await storage('storage-after-full');
    start = performance.now();
    const edit = await store.publish(
      kb,
      graph,
      { name: graph },
      records(true),
      full.revision,
      options,
    );
    emit({ phase: 'single-symbol-update', ms: performance.now() - start, stats: edit.stats });
    await storage('storage-after-update');
    const linked = await store.publish(
      kb,
      consumer,
      { name: consumer },
      [node('remote'), node('entry'), edge('entry', 'remote')],
      undefined,
      options,
    );
    await replaceLinks(db, kb, consumer, {
      revision: linked.revision,
      links: [
        {
          sourceId: 'remote',
          targetGraphId: graph,
          targetId: '1200',
          targetRevision: edit.revision,
          contract: 'invoke',
        },
      ],
    });
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/v1/knowledge-bases/${kb}/graphs/`;
  for (const [route, args] of [
    [graph + '/symbols/search', { query: 'fn10', exact: true }],
    [graph + '/symbols/search', { query: 'fn10', limit: 50 }],
    [graph + '/neighbors', { uid: '0', limit: 100 }],
    [graph + '/impact', { targetUid: '0', maxDepth: 3, limit: 200, crossRepository: true }],
    [
      consumer + '/trace',
      { fromUid: 'entry', toGraphId: graph, toUid: '0', crossRepository: true },
    ],
  ]) {
    const hit = async () => {
      const started = performance.now();
      const response = await fetch(base + route, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(40000),
      });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      if (route.endsWith('/trace')) assert.ok(body.found);
      return { ms: performance.now() - started, body: stable(body) };
    };
    let first;
    try {
      first = await hit();
    } catch (error) {
      emit({ route, args, error: error.message });
      continue;
    }
    for (let j = 0; j < 12; j++) assert.equal((await hit()).body, first.body);
    const times = [];
    start = performance.now();
    let next = 0;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (next++ < samples) {
          const result = await hit();
          assert.equal(result.body, first.body);
          times.push(result.ms);
        }
      }),
    );
    const elapsed = performance.now() - start;
    times.sort((a, b) => a - b);
    const percentile = (p) => times[Math.ceil(times.length * p) - 1];
    emit({
      route,
      args,
      signature: digest(first.body),
      bytes: Buffer.byteLength(first.body),
      firstMs: first.ms,
      p50: percentile(0.5),
      p95: percentile(0.95),
      p99: percentile(0.99),
      requestsPerSecond: (samples * 1000) / elapsed,
    });
  }
  const reportUrl = new URL('../impact-jobs', base);
  const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + token };
  start = performance.now();
  const response = await fetch(reportUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ graphId: graph, targetUid: '0', maxDepth: 6, crossRepository: true }),
  });
  assert.equal(response.status, 202);
  const submission = await response.json();
  const jobs = impactJobs(db);
  let batches = 0;
  while (await jobs.advance()) batches++;
  const readyMs = performance.now() - start;
  const entries = [];
  let cursor = 0;
  let result;
  do {
    const pageUrl = new URL(reportUrl + '/' + submission.jobId);
    pageUrl.searchParams.set('cursor', cursor);
    pageUrl.searchParams.set('limit', 200);
    const page = await fetch(pageUrl, { headers });
    assert.equal(page.status, 200);
    result = await page.json();
    assert.equal(result.status, 'succeeded', result.reason);
    entries.push(...result.items);
    cursor = result.nextCursor;
  } while (cursor);
  assert.equal(entries.length, 3602);
  emit({
    phase: 'durable-report',
    batches,
    readyMs,
    pagedMs: performance.now() - start,
    byDepth: result.byDepthCounts,
    count: entries.length,
    signature: digest(stable(entries)),
  });
} finally {
  if (server.listening) await new Promise((resolve) => server.close(resolve));
  await db.close();
}
