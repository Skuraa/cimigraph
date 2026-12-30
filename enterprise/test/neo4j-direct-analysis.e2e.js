import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { catalog } from '../src/catalog.js';
import { openDatabase, migrate } from '../src/database.js';
import { graphQuery } from '../src/query.js';

test(
  'publish the analyzer output directly to Neo4j without opening LadybugDB',
  {
    skip: process.env.CIMIGRAPH_GRAPH_BACKEND !== 'neo4j' || !process.env.TEST_DATABASE_URL,
  },
  async (t) => {
    const db = await openDatabase({ ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL });
    let retire;
    t.after(async () => {
      try {
        await retire?.();
      } finally {
        await db.close();
      }
    });
    await migrate(db);
    const root = await mkdtemp(join(tmpdir(), 'cimigraph-direct-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { registerHooks } = await import('node:module');
    const loader = registerHooks({
      resolve(specifier, context, nextResolve) {
        assert.ok(!specifier.includes('@ladybugdb/'), 'LadybugDB must not load');
        return nextResolve(specifier, context);
      },
    });
    t.after(() => loader.deregister());
    const { analyzeGraph } = await import('../../cimigraph/dist/engine/analyze-graph.js');
    await writeFile(
      join(root, 'index.ts'),
      'export function f() { return 1; }\nexport function g() { return f(); }\n',
    );
    const { records, stats } = await analyzeGraph(root, () => {}, { pdg: true });
    const kb = randomUUID();
    const id = randomUUID();
    const store = catalog(db);
    const graph = await store.publish(kb, id, { name: id, stats }, records, undefined, {
      fromIndex: true,
    });
    retire = () => store.remove(kb, id, graph.revision);
    const page = JSON.parse(await store.page(kb, id, graph.revision, 0));
    assert.equal(page.filter((r) => r.type === 'node').length, stats.nodes);
    assert.equal(page.filter((r) => r.type === 'relationship').length, stats.edges);
    assert.ok(page.some((r) => r.type === 'node' && r.data.label === 'BasicBlock'));
    assert.ok(page.every((r) => r.type !== 'node' || !Object.hasOwn(r.data.properties, 'content')));
    const impact = await graphQuery(db, kb, 'impact', { graphId: id, target: 'f' });
    assert.equal(impact.byDepth[1][0].name, 'g');
  },
);
