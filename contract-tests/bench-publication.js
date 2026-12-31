// Use only a dedicated benchmark database. No resident graph is modified.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openDatabase, migrate } from './src/database.js';
import { catalog } from './src/catalog.js';
import { graphQuery } from './src/query.js';
import { collectVersions } from './src/versions.js';

const size = Number(process.argv[2] ?? 100000);
assert.ok(Number.isSafeInteger(size) && size >= 10000 && size <= 10000000);
const kb = randomUUID(),
  id = randomUUID();
function* records(version, patch = false) {
  for (let i = 0; i < size; i++) {
    yield {
      type: 'node',
      data: {
        id: String(i),
        label: 'Function',
        name: version + (patch && i === 0 ? 'changed' : i),
        filePath: i + '.ts',
      },
    };
    if (i)
      yield {
        type: 'relationship',
        data: { sourceId: String(i), targetId: String(i - 1), type: 'CALLS' },
      };
  }
}
const db = await openDatabase();
const store = catalog(db);
const query = () => graphQuery(db, kb, 'impact', { graphId: id, targetUid: '0' });
try {
  await migrate(db);
  let start = performance.now();
  const a = await store.publish(kb, id, { name: 'a' }, records('a'));
  const createMs = Math.round(performance.now() - start);
  const times = [];
  let active = true;
  const reader = (async () => {
    while (active) {
      const t = performance.now();
      const result = await query();
      times.push(performance.now() - t);
      assert.equal(result.impactedCount, 3);
      const prefix = result.target.name[0];
      for (const nodes of Object.values(result.byDepth))
        for (const n of nodes) assert.equal(n.name[0], prefix);
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  })();
  start = performance.now();
  const b = await store.publish(kb, id, { name: 'b' }, records('b'), a.revision).finally(() => {
    active = false;
  });
  const rebuildMs = Math.round(performance.now() - start);
  await reader;
  assert.equal((await query()).target.name, 'b0');
  start = performance.now();
  const c = await store.publish(kb, id, { name: 'c' }, records('b', true), b.revision);
  const patchMs = Math.round(performance.now() - start);
  assert.equal((await query()).target.name, 'bchanged');
  const [row] = await db.query('SELECT storage_id FROM cimigraph_graphs WHERE graph_id=?', [id]);
  assert.equal(row.storage_id, '@' + b.revision);
  times.sort((x, y) => x - y);
  console.log(
    JSON.stringify({
      driver: db.driver,
      nodes: size,
      edges: size - 1,
      pages: c.pages,
      createMs,
      rebuildMs,
      patchMs,
      samples: times.length,
      impactDuringRebuildP95ms: Number(times[Math.ceil(times.length * 0.95) - 1].toFixed(3)),
    }),
  );
  await store.remove(kb, id, c.revision);
  while (await collectVersions(db)) {
    /* isolated benchmark database */
  }
} finally {
  await db.close();
}
