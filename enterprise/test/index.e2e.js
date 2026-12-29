import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase, migrate } from '../src/database.js';
import { createApi, parseTokens } from '../src/service-http.js';

test('analyze a real Git repository, publish, query, change code and refresh', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'cimigraph-e2e-'));
  const repo = join(tmp, 'billing');
  mkdirSync(repo);
  const env = { ...process.env, CIMIGRAPH_HOME: join(tmp, 'home'),
    CIMIGRAPH_DRIVER: process.env.TEST_DATABASE_URL ? 'postgres' : 'sqlite',
    DATABASE_URL: process.env.TEST_DATABASE_URL, CIMIGRAPH_SQLITE: join(tmp, 'index.sqlite') };
  const db = await openDatabase(env);
  const token = randomUUID();
  const api = createApi(db, parseTokens(JSON.stringify([{ token, knowledgeBases: ['billing'], write: false }])));
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(async () => {
    api.close();
    await once(api, 'close');
    await db.close();
    rmSync(tmp, { recursive: true, force: true });
  });
  await migrate(db);
  const id = randomUUID();
  const endpoint = 'http://127.0.0.1:' + api.address().port + '/api/v1/knowledge-bases/billing/graphs';
  async function get(suffix = '') {
    const res = await fetch(endpoint + suffix, { headers: { authorization: 'Bearer ' + token } });
    assert.equal(res.status, 200);
    return res.json();
  }
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  async function publish(symbol) {
    writeFileSync(join(repo, 'index.ts'), 'export function ' + symbol + '(){ return 42; }\nexport function run(){ return ' + symbol + '(); }\n');
    git('add', 'index.ts');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', symbol);
    execFileSync(process.execPath, ['src/index-repository.js', 'billing', id, repo, '--skip-fts'],
      { env, timeout: 120000, stdio: 'inherit' });
    const detail = await get('/' + id);
    assert.equal(detail.lastCommit, git('rev-parse', 'HEAD'));
    assert.ok((await get()).items.some(row => row.graphId === id));
    const records = await get('/' + id + '/pages/0?revision=' + detail.revision);
    assert.ok(records.some(row => row.data.properties?.name === symbol));
    assert.ok(records.some(row => row.data.type === 'CALLS'));
    assert.equal(records.length, detail.stats.nodes + detail.stats.edges);
    return detail;
  }
  const before = await publish('charge');
  const after = await publish('refund');
  assert.notEqual(before.revision, after.revision);
  await db.query('DELETE FROM cimigraph_graphs WHERE graph_id=? AND kb_id=?', [id, 'billing']);
});
