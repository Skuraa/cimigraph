// Two layers of verification for the adapter:
//  1. dispatchTool/readResource against a real enterprise API (in-process,
//     SQLite) — every mapped HTTP operation and its error surface.
//  2. the stdio server end to end: spawn the adapter, speak MCP with the SDK
//     client, and confirm a tool call round-trips to the same HTTP API.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { openDatabase, migrate } from '../../enterprise/src/database.js';
import { catalog } from '../../enterprise/src/catalog.js';
import { createApi } from '../../enterprise/src/service-http.js';
import { TOOLS, createApiClient, dispatchTool, readResource } from '../src/api.js';

const kb = randomUUID();
const node = (id) => ({
  type: 'node',
  data: { id, label: 'Method', name: id, filePath: id + '.ts' },
});
const edge = (sourceId, targetId) => ({
  type: 'relationship',
  data: { type: 'CALLS', sourceId, targetId },
});
const records = [
  node('pay'),
  node('send'),
  node('extra'),
  edge('send', 'pay'),
  edge('extra', 'send'),
];

let db, api, token, client;

before(async () => {
  db = await openDatabase({ CIMIGRAPH_DRIVER: 'sqlite', CIMIGRAPH_SQLITE: ':memory:' });
  await migrate(db);
  await catalog(db).publish(kb, 'orders', { name: 'orders' }, records);
  token = randomUUID();
  api = createApi(db, [{ token, knowledgeBases: [kb], write: false }]);
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  client = createApiClient({
    baseUrl: 'http://127.0.0.1:' + api.address().port,
    token,
    kb,
  });
});

after(async () => {
  api.close();
  await once(api, 'close');
  await db.close();
});

test('the tool table maps every projection and native operation', () => {
  const names = TOOLS.map((t) => t.name);
  for (const expected of [
    'list_graphs',
    'symbols_search',
    'impact',
    'context',
    'callers',
    'callees',
    'trace',
    'impact_report_create',
    'impact_report_read',
    'impact_report_cancel',
  ])
    assert.ok(names.includes(expected), expected);
  // All 15 read-only engine operations are exposed with the native_ prefix;
  // mutating tools and raw cypher are deliberately absent.
  assert.equal(names.filter((n) => n.startsWith('native_')).length, 15);
  assert.equal(names.filter((n) => n === 'native_rename' || n === 'native_cypher').length, 0);
});

test('read tools answer from the HTTP API', async () => {
  const listed = JSON.parse((await dispatchTool(client, 'list_graphs')).content[0].text);
  assert.equal(listed.items[0].graphId, 'orders');
  const found = JSON.parse(
    (await dispatchTool(client, 'symbols_search', { query: 'pay', exact: true })).content[0].text,
  );
  assert.equal(found.items[0].id, 'pay');
  const impact = JSON.parse(
    (await dispatchTool(client, 'impact', { graphId: 'orders', target: 'pay' })).content[0].text,
  );
  assert.equal(impact.impactedCount, 2);
  assert.equal(impact.byDepth[1][0].id, 'send');
});

test('async reports can be created, read and cancelled', async () => {
  const report = JSON.parse(
    (
      await dispatchTool(client, 'impact_report_create', {
        graphId: 'orders',
        target: 'pay',
      })
    ).content[0].text,
  );
  assert.ok(report.jobId);
  const status = JSON.parse(
    (await dispatchTool(client, 'impact_report_read', { jobId: report.jobId })).content[0].text,
  );
  assert.ok(['queued', 'running'].includes(status.status));
  const cancelled = JSON.parse(
    (await dispatchTool(client, 'impact_report_cancel', { jobId: report.jobId })).content[0].text,
  );
  assert.equal(cancelled.status, 'cancelled');
});

test('errors keep their HTTP status and unknown tools are refused', async () => {
  await assert.rejects(dispatchTool(client, 'impact', { graphId: 'absent', target: 'x' }), {
    status: 404,
  });
  await assert.rejects(dispatchTool(client, 'native_grep', { graphId: 'orders' }), {
    status: 403, // read-only token lacks engine permission
  });
  await assert.rejects(dispatchTool(client, 'cypher', {}), { status: 404 });
});

test('resources expose graph lists and metadata', async () => {
  const list = await readResource(client, `cimigraph://kb/${kb}/graphs`);
  assert.equal(JSON.parse(list.contents[0].text).items[0].graphId, 'orders');
  const meta = await readResource(client, `cimigraph://kb/${kb}/graphs/orders`);
  assert.equal(JSON.parse(meta.contents[0].text).name, 'orders');
  await assert.rejects(readResource(client, 'cimigraph://kb/other/things'), {
    status: 404,
  });
});

test('stdio server speaks MCP end to end against the same API', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(import.meta.dirname, '..', 'src', 'index.js')],
    env: {
      ...process.env,
      CIMIGRAPH_API_URL: 'http://127.0.0.1:' + api.address().port,
      CIMIGRAPH_API_TOKEN: token,
      CIMIGRAPH_KB: kb,
    },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'adapter-test', version: '1.0.0' });
  await client.connect(transport);
  try {
    const tools = await client.listTools();
    assert.ok(tools.tools.some((t) => t.name === 'symbols_search'));
    const result = await client.callTool({
      name: 'symbols_search',
      arguments: { query: 'pay', exact: true },
    });
    assert.equal(result.isError, undefined);
    assert.equal(JSON.parse(result.content[0].text).items[0].id, 'pay');
    const denied = await client.callTool({
      name: 'native_grep',
      arguments: { graphId: 'orders', pattern: 'x' },
    });
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /403/);
  } finally {
    await client.close();
  }
});
