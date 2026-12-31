// Local HTTP latency against a pre-published graph in a dedicated benchmark database.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { openDatabase } from './src/database.js';
import { createApi } from './src/service-http.js';
import { identifier } from './src/catalog.js';

const [kb, graphId, target] = process.argv.slice(2);
if (!target) throw new Error('Usage: node enterprise/bench-impact.js KB_ID GRAPH_ID UNIQUE_SYMBOL');
const db = await openDatabase();
const token = randomUUID();
const server = createApi(db, [{ token, knowledgeBases: [identifier(kb)], write: false }]);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const url =
    'http://127.0.0.1:' +
    server.address().port +
    '/api/v1/knowledge-bases/' +
    kb +
    '/graphs/' +
    identifier(graphId) +
    '/impact';
  const options = {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ target, maxDepth: 3 }),
  };
  let expected;
  for (let round = 1; round <= 2; round++) {
    const samples = [];
    for (let i = 0; i < 110; i++) {
      const start = performance.now();
      const response = await fetch(url, options);
      const data = await response.json();
      const ms = performance.now() - start;
      assert.equal(response.status, 200);
      assert.ok(data.target && !data.partial, 'Choose an unambiguous symbol with bounded fanout');
      expected ??= data;
      assert.deepEqual(data, expected);
      if (i >= 10) samples.push(ms);
    }
    samples.sort((a, b) => a - b);
    console.log(
      JSON.stringify({
        round,
        target,
        graphId,
        count: expected.impactedCount,
        responseBytes: Buffer.byteLength(JSON.stringify(expected)),
        samples: samples.length,
        p50ms: samples[49],
        p95ms: samples[94],
        p99ms: samples[98],
      }),
    );
  }
} finally {
  server.close();
  await once(server, 'close');
  await db.close();
}
