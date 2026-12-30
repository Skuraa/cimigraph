#!/bin/sh
set -eu
# No network, host mounts or real credentials. SQLite files disappear with each container.
docker run --rm -i --network none --read-only --cap-drop=ALL --tmpfs /tmp:rw,mode=1777 \
  -e CIMIGRAPH_DRIVER=sqlite -e CIMIGRAPH_SQLITE=/tmp/service.sqlite \
  "${API_IMAGE:-cimigraph-api:1.0.0}" node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';

assert.equal(process.getuid(), 1000);
execFileSync(process.execPath, ['src/migrate.js']);
const token = randomUUID();
const child = spawn(process.execPath, ['src/server.js'], {
  env: { ...process.env, CIMIGRAPH_TOKENS: JSON.stringify([{ token, knowledgeBases: ['demo'], write: true }]) },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const exit = once(child, 'exit');
try {
  await Promise.race([once(child.stdout, 'data'), exit.then(() => { throw Error('API exited'); })]);
  const base = 'http://127.0.0.1:8080';
  for (const probe of ['/livez', '/readyz']) assert.equal((await fetch(base + probe)).status, 200);
  const list = base + '/api/v1/knowledge-bases/demo/graphs';
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  assert.equal((await fetch(list)).status, 401);
  for (const name of ['billing', 'orders']) {
    const body = JSON.stringify({ name, nodes: [{ id: 'f', label: 'Function' }], relationships: [] });
    assert.equal((await fetch(list + '/' + name, { method: 'PUT', headers, body })).status, 201);
  }
  const { items } = await (await fetch(list, { headers })).json();
  assert.deepEqual(items.map(x => x.graphId), ['billing', 'orders']);
} finally {
  child.kill('SIGTERM');
  assert.equal((await exit)[0], 0);
}
console.log('API container passed');
JS

docker run --rm -i --network none --read-only --cap-drop=ALL \
  --tmpfs /tmp:rw,mode=1777 --tmpfs /work:rw,mode=1777 \
  -e HOME=/work -e CIMIGRAPH_HOME=/work/home -e CIMIGRAPH_GRAPH_NAME=billing \
  -e CIMIGRAPH_DRIVER=sqlite -e CIMIGRAPH_SQLITE=/work/index.sqlite \
  "${CLI_IMAGE:-cimigraph-cli:1.0.0}" sh -es <<'SH'
test "$(id -u)" = 1000
mkdir /work/repo /work/snapshots
export CIMIGRAPH_SNAPSHOT_ROOT=/work/snapshots
cd /work/repo
git init -q
printf '%s\n' 'export function foo(){return 7}' 'export function bar(){return foo()}' > demo.ts
git add demo.ts
git -c user.email=test@example.invalid -c user.name=Test commit -qm demo
cd /app/enterprise
node src/migrate.js
node src/index-repository.js kb-demo billing /work/repo
mkdir /work/queue
export CIMIGRAPH_INDEX_ROOT=/work/queue
export CIMIGRAPH_INDEX_SOURCES='[{"knowledgeBaseId":"kb-demo","gitUrl":"https://code.example.org/billing.git","branch":"main"}]'
export CIMIGRAPH_INDEX_MIRRORS='{"https://code.example.org/billing.git":"/work/repo"}'
git -C /work/repo branch -M main
node --input-type=module <<'JS'
import { openDatabase } from './src/database.js';
import { indexQueue } from './src/index-queue.js';
const db=await openDatabase();
await indexQueue(db).submit('kb-demo','managed',{requestId:'sample',gitUrl:'https://code.example.org/billing.git',branch:'main'});
await db.close();
JS
node src/index-worker.js --once
chmod -R a-w /work/snapshots
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { openDatabase } from './src/database.js';
import { nativeQuery } from './src/native.js';
import { catalog } from './src/catalog.js';
import { snapshotReads } from './src/snapshots.js';
const db = await openDatabase();
const store = catalog(db);
const item = await store.get('kb-demo', 'billing');
const managed = await store.get('kb-demo', 'managed');
assert.equal(managed.lastCommit, item.lastCommit);
assert.equal(managed.stats.nodes, item.stats.nodes);
console.log('Indexer worker container passed');
assert.equal(item.name, 'billing');
const page = JSON.parse(await store.page('kb-demo', 'billing', item.revision, 0));
assert.equal(page.length, item.stats.nodes + item.stats.edges);
assert.ok(page.some(record => record.data.type === 'CALLS'));
const result = await nativeQuery(store, snapshotReads(db), 'kb-demo', 'impact', {
  graphId: 'billing', target: 'foo', direction: 'upstream',
});
assert.equal(result.result.byDepth[1][0].name, 'bar');
await db.close();
console.log('CLI container passed');
JS
SH
