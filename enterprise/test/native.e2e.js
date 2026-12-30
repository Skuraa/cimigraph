import { promisify } from 'node:util';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase, migrate } from '../src/database.js';
import { createApi } from '../src/service-http.js';
import { catalog } from '../src/catalog.js';

test('compare HTTP impact with native analysis across two committed snapshots', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'cimigraph-native-'));
  const repo = join(tmp, 'shop');
  for (const dir of ['src', 'test']) mkdirSync(join(repo, dir), { recursive: true });
  const root = join(tmp, 'snapshots');
  mkdirSync(root);
  process.env.CIMIGRAPH_SNAPSHOT_ROOT = root;
  const env = {
    ...process.env,
    CIMIGRAPH_HOME: join(tmp, 'home'),
    CIMIGRAPH_SQLITE: join(tmp, 'index.sqlite'),
    CIMIGRAPH_DRIVER: process.env.TEST_DATABASE_URL ? 'postgres' : 'sqlite',
    DATABASE_URL: process.env.TEST_DATABASE_URL,
  };
  const db = await openDatabase(env);
  await migrate(db);
  const token = randomUUID(),
    kb = randomUUID(),
    id = randomUUID();
  const api = createApi(db, [{ token, knowledgeBases: [kb], write: false, engine: true }]);
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(async () => {
    api.close();
    await once(api, 'close');
    await db.query('DELETE FROM cimigraph_graphs WHERE kb_id=?', [kb]);
    await db.close();
    rmSync(tmp, { recursive: true, force: true });
  });
  const base =
    'http://127.0.0.1:' +
    api.address().port +
    '/api/v1/knowledge-bases/' +
    kb +
    '/graphs/' +
    id +
    '/';
  async function post(op, args, status = 200) {
    const res = await fetch(base + op, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(args),
    });
    const data = await res.json();
    assert.equal(res.status, status, op + ' ' + JSON.stringify(data).slice(0, 150));
    return data;
  }
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  async function publish(name) {
    git('add', '.');
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      name,
    );
    await promisify(execFile)(
      process.execPath,
      ['src/index-repository.js', kb, id, repo, '--pdg'],
      {
        env,
        timeout: 120000,
      },
    );
  }
  git('init', '-q', '-b', 'main');
  writeFileSync(
    join(repo, 'src/checkout.ts'),
    "import { priceOrder } from './order';\nexport function checkout(amount: number) {\n  return { total: priceOrder(amount) };\n}\n",
  );
  writeFileSync(
    join(repo, 'src/controller.ts'),
    "import { checkout } from './checkout';\nexport function submitOrder(amount: number) {\n  return checkout(amount);\n}\n",
  );
  writeFileSync(
    join(repo, 'src/freight.ts'),
    'export class FreightService {\n  calculateDiscount(km: number) { return km > 500 ? 5 : 0; }\n}\nexport function freightQuote(km: number) {\n  return 20 - new FreightService().calculateDiscount(km);\n}\n',
  );
  writeFileSync(
    join(repo, 'src/order.ts'),
    "import { PricingService } from './pricing';\nexport function priceOrder(amount: number) {\n  const pricing = new PricingService();\n  return amount - pricing.calculateDiscount(amount);\n}\n",
  );
  writeFileSync(
    join(repo, 'src/pricing.ts'),
    'export class PricingService {\n  calculateDiscount(amount: number) {\n    return amount > 100 ? amount * 0.1 : 0;\n  }\n}\n',
  );
  writeFileSync(
    join(repo, 'test/pricing.test.ts'),
    "import { PricingService } from '../src/pricing';\nexport function testDiscount() {\n  const pricing = new PricingService();\n  return pricing.calculateDiscount(120) === 12;\n}\n",
  );
  await publish('first');
  const commit = git('rev-parse', 'HEAD');
  const args = {
    target: 'calculateDiscount',
    file_path: 'src/pricing.ts',
    direction: 'upstream',
    includeTests: true,
  };
  const projection = await post('impact', args);
  assert.deepEqual(projection.byDepthCounts, { 1: 2, 2: 1, 3: 1 });
  assert.equal(projection.target.startLine, 2);
  const native = await post('tools/impact', args);
  const ids = (r) =>
    Object.entries(r.byDepth).map(([depth, nodes]) => [depth, nodes.map((n) => n.id).sort()]);
  assert.deepEqual(ids(projection), ids(native.result));
  assert.equal(native.revision, projection.target.revision);
  assert.equal((await post('tools/context', { name: 'priceOrder' })).result.status, 'found');
  assert.equal(
    (await post('tools/trace', { from: 'submitOrder', to: 'priceOrder' })).result.hopCount,
    2,
  );
  const grep = await post('tools/grep', { pattern: 'priceOrder' });
  assert.ok(grep.result.results.some((hit) => hit.filePath === 'src/order.ts'));
  const preview = await post('tools/rename_preview', {
    symbol_name: 'priceOrder',
    new_name: 'computePrice',
  });
  assert.equal(preview.result.applied, false);
  assert.equal(preview.result.planning_status, 'ready');
  const search = await post('tools/query', { search_query: 'priceOrder' });
  assert.match(JSON.stringify(search.result), /priceOrder/);
  for (const [op, params, field] of [
    ['pdg_query', { mode: 'flows', target: 'priceOrder' }, 'results'],
    ['explain', { target: 'priceOrder' }, 'findings'],
    ['api_impact', { route: '/missing' }, 'error'],
    ['tool_map', {}, 'tools'],
    ['route_map', {}, 'routes'],
    ['shape_check', {}, 'routes'],
    ['check', {}, 'cycleCount'],
  ]) {
    const { result } = await post('tools/' + op, params);
    assert.ok(Object.hasOwn(result, field), op);
  }
  const file = { path: 'src/pricing.ts' };
  writeFileSync(join(repo, file.path), 'export const updated = 1;');
  assert.match((await post('tools/read_file', file)).result.content, /class PricingService/);
  await post('tools/rename', {}, 404);
  await post('tools/context', { name: 'priceOrder', repo: '/tmp' }, 400);
  await post('tools/read_file', { path: '../source' }, 400);
  await post('tools/read_file', { path: '.git/config' }, 404);
  await post('tools/rename_preview', { new_name: 'x', dry_run: false }, 400);
  await publish('updated');
  await post('tools/impact', { ...args, revision: native.revision }, 409);
  await post('impact', args, 404);
  assert.match((await post('tools/read_file', file)).result.content, /updated/);
  const changes = await post('tools/detect_changes', { base_ref: commit });
  assert.ok(!changes.result.error, changes.result.error);
  // D05: every native query above, the refused ones included, left no lease.
  assert.deepEqual(
    await db.query('SELECT reader FROM cimigraph_snapshot_reads WHERE snapshot_id=?', [
      (await catalog(db).get(kb, id)).snapshotId,
    ]),
    [],
  );
});
