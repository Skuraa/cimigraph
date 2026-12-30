// Run after npm run build --prefix cimigraph-web, with Chrome installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openDatabase, migrate } from '../src/database.js';
import { catalog } from '../src/catalog.js';
import { chromium } from '../../cimigraph-web/node_modules/playwright/index.mjs';
import { preview } from '../../cimigraph-web/node_modules/vite/dist/node/index.js';

test('fanout report from browser through web proxy to API', async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), 'cimigraph-report-'));
  const token = randomUUID();
  const env = {
    ...process.env,
    CIMIGRAPH_DRIVER: 'sqlite',
    CIMIGRAPH_SQLITE: join(tmp, 'local.sqlite'),
    PORT: '0',
    HOST: '127.0.0.1',
    CIMIGRAPH_TOKENS: JSON.stringify([{ token, knowledgeBases: ['shop'], write: false }]),
  };
  const db = await openDatabase(env);
  let api, web, browser;
  t.after(async () => {
    await browser?.close();
    web?.httpServer.close();
    if (api && api.exitCode === null) {
      api.kill('SIGTERM');
      await once(api, 'exit');
    }
    await db.close();
    await rm(tmp, { recursive: true, force: true });
  });
  await migrate(db);
  function* fanout() {
    yield { type: 'node', data: { id: 'price', label: 'Function' } };
    for (let i = 0; i < 2507; i++) {
      yield {
        type: 'node',
        data: { id: 'caller' + i, label: 'Function', filePath: 'src/' + i + '.js' },
      };
      yield {
        type: 'relationship',
        data: { sourceId: 'caller' + i, targetId: 'price', type: 'CALLS' },
      };
    }
  }
  await catalog(db).publish('shop', 'checkout', { name: 'checkout' }, fanout());
  api = spawn(process.execPath, [join(import.meta.dirname, '../src/server.js')], {
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const [line] = await once(api.stdout, 'data');
  const upstream = 'http://127.0.0.1:' + line.toString().match(/port (\d+)/)[1];
  web = await preview({
    root: resolve(import.meta.dirname, '../../cimigraph-web'),
    configFile: false,
    preview: { host: '127.0.0.1', port: 0, proxy: { '/api': upstream } },
  });
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ locale: 'zh-CN' });
  page.setDefaultTimeout(12000);
  await page.addInitScript(() => localStorage.setItem('cimigraph.lng', 'zh-CN'));
  await page.goto(web.resolvedUrls.local[0] + '?view=impact&kb=shop');
  await page.locator('[type=password]').fill(token);
  await page.getByPlaceholder('calculateDiscount').fill('price');
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await page.getByText('price', { exact: true }).click();
  const click = (name) => page.getByRole('button', { name, exact: true }).click();
  await click('分析全部调用方');
  const cancelled = page.waitForResponse((r) => r.request().method() === 'DELETE');
  await click('取消分析');
  assert.equal((await cancelled).status(), 200);
  await click('分析全部调用方');
  await page.getByText('异步分析报告 · 第 1 页').waitFor();
  assert.match(await page.locator('body').innerText(), /2507/);
  const first = await page.locator('section button.group').first().innerText();
  await click('下一页');
  await page.getByText('异步分析报告 · 第 2 页').waitFor();
  assert.notEqual(await page.locator('section button.group').first().innerText(), first);
  await click('上一页');
  await page.getByText('异步分析报告 · 第 1 页').waitFor();
  assert.equal(await page.locator('section button.group').first().innerText(), first);
  await page.getByText(/返回搜索结果/).click();
  await page.getByText('price', { exact: true }).waitFor();
});
