// Run with Node 24 against a local cimigraph serve instance with an indexed repo.
// Measures decoded response bodies for different views, not equivalent work or FPS.
import assert from 'node:assert/strict';
import { pageRequest } from '../src/lib/graph-explorer.ts';

const [repo, text, port = '4747'] = process.argv.slice(2);
assert(repo && text && /^\d+$/.test(port), 'Expected: repository symbol [local port]');
const url = 'http://127.0.0.1:' + port + '/api/';
async function read(path, options) {
  const res = await fetch(url + path, {
    ...options,
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      'Accept-Encoding': 'identity',
      ...(process.env.CIMIGRAPH_ACCESS_TOKEN
        ? { Authorization: 'Bearer ' + process.env.CIMIGRAPH_ACCESS_TOKEN }
        : {}),
    },
  });
  assert(res.ok, 'HTTP ' + res.status);
  return res;
}

async function page(selection) {
  const { cypher, params, size } = pageRequest(selection, 0);
  const res = await read('query', {
    method: 'POST',
    body: JSON.stringify({ repo, cypher, params }),
  });
  const data = await res.arrayBuffer();
  const { result } = JSON.parse(new TextDecoder().decode(data));
  assert(Array.isArray(result) && result.length <= size + 1);
  return { bytes: data.byteLength, rows: result.slice(0, size) };
}

const groups = await page({ type: 'communities' });
const matches = await page({ type: 'search', text });
const focus = matches.rows.find((item) => item.name === text);
assert(focus, 'Choose a symbol with an exact match on the first page');
const callers = await page({ type: 'callers', id: focus.id });
const callees = await page({ type: 'callees', id: focus.id });
const graph = await read('graph?stream=true&repo=' + encodeURIComponent(repo));
assert.match(graph.headers.get('content-type'), /ndjson/);
let bytes = 0;
let records = 0;
for await (const chunk of graph.body) {
  bytes += chunk.byteLength;
  for (const b of chunk) if (b === 10) records++;
}
assert(records > 0);
console.log(
  JSON.stringify({
    symbol: text,
    full: { records, bytes },
    lightweight: {
      communityBytes: groups.bytes,
      searchBytes: matches.bytes,
      callerBytes: callers.bytes,
      calleeBytes: callees.bytes,
      totalBytes: groups.bytes + matches.bytes + callers.bytes + callees.bytes,
      visibleCallNodes: 1 + callers.rows.length + callees.rows.length,
    },
  }),
);
