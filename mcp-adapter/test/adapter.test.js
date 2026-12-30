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

test('advertised schemas accept complete requests and reject missing business inputs', async () => {
  // Compile every advertised schema the way SDK clients do; a malformed
  // schema (empty anyOf, one-ended trace, duplicate aliases) must fail here,
  // not as a 400 after the client already sent the call.
  const { AjvJsonSchemaValidator } = await import('@modelcontextprotocol/sdk/validation/ajv');
  const validator = new AjvJsonSchemaValidator();
  const schemas = new Map(TOOLS.map((t) => [t.name, validator.getValidator(t.inputSchema)]));
  const valid = (name, args) => schemas.get(name)(args).valid;
  const graph = { graphId: 'orders' };
  for (const name of ['impact', 'context', 'callers', 'callees']) {
    assert.equal(valid(name, { target: 'pay' }), false, name + ' requires graphId');
    assert.equal(valid(name, graph), false, name + ' requires a target');
    assert.equal(valid(name, { ...graph, target: 'pay' }), true, name);
    assert.equal(valid(name, { ...graph, target_uid: 'pay' }), true, name + ' snake alias');
    assert.equal(valid(name, { ...graph, target: 'pay', targetUid: 'pay' }), true, name);
    // The HTTP API answers "Duplicate target UID" when two spellings combine.
    assert.equal(valid(name, { ...graph, targetUid: 'pay', target_uid: 'pay' }), false, name);
  }
  // Report creation posts to the knowledge-base route; the target may resolve
  // knowledge-base wide, so graphId stays optional there — unlike the tools above.
  assert.equal(valid('impact_report_create', { target: 'pay' }), true, 'report accepts kb scope');
  assert.equal(valid('impact_report_create', {}), false, 'report requires a target');
  assert.equal(valid('impact_report_create', { targetUid: 'pay', target_uid: 'pay' }), false);
  assert.equal(valid('trace', { ...graph, from: 'send' }), false, 'trace needs both ends');
  assert.equal(valid('trace', { ...graph, toUid: 'pay' }), false, 'trace needs both ends');
  assert.equal(valid('trace', { ...graph, from: 'send', toUid: 'pay' }), true, 'trace');
  assert.equal(valid('context', { ...graph, target: 'pay', relationTypes: [] }), false);
  assert.equal(valid('list_graphs', {}), true, 'no-argument schemas stay permissive');
  assert.equal(valid('symbols_search', { query: 'pay' }), true);
  for (const name of [
    'native_explain',
    'native_route_map',
    'native_tool_map',
    'native_shape_check',
    'native_check',
  ])
    assert.equal(valid(name, graph), true, name + ' needs no business arguments');
  assert.equal(valid('native_trace', { ...graph, from: 'send' }), false);
  assert.equal(valid('native_impact', { ...graph, direction: 'upstream' }), false);
  assert.equal(valid('native_rename_preview', { ...graph, new_name: 'charge' }), false);
  for (const [name, args] of Object.entries({
    native_query: { search_query: 'pay' },
    native_impact: { direction: 'upstream', target_uid: 'pay' },
    native_context: { uid: 'pay' },
    native_trace: { from_uid: 'send', to: 'pay' },
    native_api_impact: { file: 'pay.ts' },
    native_pdg_query: { target: 'pay', mode: 'flows' },
    native_read_file: { path: 'pay.ts' },
    native_grep: { pattern: 'pay' },
    native_detect_changes: { base_ref: 'ABCd1234' },
    native_rename_preview: { symbol_uid: 'pay', new_name: 'charge' },
  })) {
    assert.equal(valid(name, graph), false, name + ' requires business inputs');
    assert.equal(valid(name, { ...graph, ...args }), true, name);
  }
});

test('mutating report tools are not advertised as read-only', async () => {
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
  const mcp = new Client({ name: 'adapter-annotations', version: '1.0.0' });
  await mcp.connect(transport);
  try {
    const { tools } = await mcp.listTools();
    const byName = new Map(tools.map((t) => [t.name, t.annotations]));
    assert.equal(byName.get('symbols_search').readOnlyHint, true);
    assert.equal(byName.get('native_grep').readOnlyHint, true);
    const create = byName.get('impact_report_create');
    assert.equal(create.readOnlyHint, false);
    assert.equal(create.destructiveHint, false);
    const cancel = byName.get('impact_report_cancel');
    assert.equal(cancel.readOnlyHint, false);
    assert.equal(cancel.destructiveHint, true);
  } finally {
    await mcp.close();
  }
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
