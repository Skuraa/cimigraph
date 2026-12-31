import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const token = 'synthetic-cli-test-token-1234567890';
const scope = '/api/v1/knowledge-bases/kb-a';

function run(args, value = token, extraEnv = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [cli, ...args],
      { env: { ...process.env, CIMIGRAPH_API_TOKEN: value, ...extraEnv }, timeout: 5000 },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }),
    );
  });
}

async function fixture(t) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    calls.push([req.method, req.url, req.headers.authorization, text ? JSON.parse(text) : null]);
    if (req.url === scope + '/graphs/redirect') {
      res.writeHead(302, { location: '/unexpected' }).end();
    } else if (req.url === scope + '/graphs/denied') {
      res.writeHead(403, { 'content-type': 'text/html' }).end(token);
    } else if (req.url === scope + '/graphs/bad-json') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, calls, invoke: (...args) => run(['--url', url, '--kb', 'kb-a', ...args]) };
}

test('CLI routes graph queries and task commands exclusively through the KB API', async (t) => {
  const { invoke, calls } = await fixture(t);
  const repo = 'https://git.example.test/team/repo.git';
  const cases = [
    [['graphs'], 'GET', '/graphs?limit=50'],
    [['graphs', 'previous'], 'GET', '/graphs?limit=50&cursor=previous'],
    [['get', 'repo'], 'GET', '/graphs/repo'],
    [['summary'], 'POST', '/summary', {}],
    [['symbols', 'find price'], 'POST', '/symbols/search', { query: 'find price', limit: 20 }],
    [
      ['symbols', 'find price', '--offset', '20', '--snapshot', 'generation-a', '--limit', '10'],
      'POST',
      '/symbols/search',
      { query: 'find price', snapshot: 'generation-a', limit: 10, offset: 20 },
    ],
    [
      ['impact', 'repo', 'Function:price', '--offset', '30', '--snapshot', 'generation-a'],
      'POST',
      '/impact',
      {
        graphId: 'repo',
        targetUid: 'Function:price',
        maxDepth: 3,
        snapshot: 'generation-a',
        offset: 30,
      },
    ],
    [
      ['impact', 'repo', 'Function:price', '--depth', '2'],
      'POST',
      '/impact',
      {
        graphId: 'repo',
        targetUid: 'Function:price',
        maxDepth: 2,
      },
    ],
    [['jobs'], 'GET', '/index-jobs?limit=50'],
    [['jobs', 'repo'], 'GET', '/graphs/repo/index-jobs?limit=50'],
    [
      ['submit', 'repo', 'req-1', repo, 'main', '--full'],
      'POST',
      '/graphs/repo/index-jobs',
      {
        requestId: 'req-1',
        gitUrl: repo,
        branch: 'main',
        full: true,
      },
    ],
    [
      ['submit', 'repo', 'req-2', repo, 'release/v1'],
      'POST',
      '/graphs/repo/index-jobs',
      {
        requestId: 'req-2',
        gitUrl: repo,
        branch: 'release/v1',
      },
    ],
    [['status', 'job-1'], 'GET', '/index-jobs/job-1'],
    [['cancel', 'job-1'], 'POST', '/index-jobs/job-1/cancel'],
    [['retry', 'job-1'], 'POST', '/index-jobs/job-1/retry'],
  ];
  for (const [args, method, path, body = null] of cases) {
    const result = await invoke(...args);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { ok: true });
    assert.deepEqual(calls.at(-1), [method, scope + path, `Bearer ${token}`, body]);
  }
  assert.equal(calls.length, cases.length);
});

test('CLI refuses invalid credentials, endpoints and arguments before any request', async (t) => {
  const { url, calls } = await fixture(t);
  const base = ['--url', url, '--kb', 'kb-a'];
  const invalid = [
    [...base, '--token', token, 'graphs'],
    ['--url', url, '--kb', '..', 'graphs'],
    ['--url', url + '/unexpected', '--kb', 'kb-a', 'graphs'],
    ['--url', url + '?x=1', '--kb', 'kb-a', 'graphs'],
    ['--url', url.replace('://', '://user@'), '--kb', 'kb-a', 'graphs'],
    ['--url', 'http://public.example.test', '--kb', 'kb-a', 'graphs'],
    ['--url', 'https://[invalid]', '--kb', 'kb-a', 'graphs'],
    ['--url', url, '--url', url, '--kb', 'kb-a', 'graphs'],
    ['--kb', 'kb-a', 'graphs'],
    [...base, 'get'],
    [...base, 'get', '..'],
    [...base, 'impact', 'repo', 'uid', '--depth', '9'],
    [...base, 'symbols', 'price', '--offset', '20'],
    [...base, 'symbols', 'price', '--offset', '20', '--snapshot', '--limit'],
    [...base, 'symbols', 'price', '--limit', '201'],
    [...base, 'symbols', 'price', '--limit', '10', '--limit', '20'],
    [...base, 'symbols', 'price', '--depth', '2'],
    [...base, 'submit', 'repo', 'req-1', 'https://git.example.test/r', 'HEAD'],
    [...base, 'submit', 'repo', 'req-1', 'https://git.example.test/../r', 'main'],
    [...base, 'submit', 'repo', 'req-1', `https://user:${token}@git.example.test/r`, 'main'],
    [...base, 'submit', 'repo', 'req-1', 'https://git.example.test/r', 'main', '--trigger'],
    [...base, 'summary', 'extra'],
    [...base, 'unknown'],
  ];
  for (const args of invalid) {
    const result = await run(args);
    assert.equal(result.code, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.ok(!result.stderr.includes(token));
  }
  assert.equal((await run([...base, 'graphs'], '')).code, 2);
  assert.equal(calls.length, 0);
});

test('CLI does not follow redirects or echo untrusted error responses', async (t) => {
  const { invoke, calls } = await fixture(t);
  for (const [graph, error] of [
    ['redirect', /redirect/i],
    ['denied', /HTTP 403/],
    ['bad-json', /invalid JSON/],
  ]) {
    const result = await invoke('get', graph);
    assert.equal(result.code, 1);
    assert.match(result.stderr, error);
    assert.ok(!result.stderr.includes(token));
    assert.equal(result.stdout, '');
  }
  assert.equal(calls.length, 3);
  assert.ok(calls.every(([, path]) => path.startsWith(scope + '/graphs/')));
});

test('CLI help needs no credentials and connection errors are reported without a stack', async () => {
  const help = await run(['--help'], '');
  assert.equal(help.code, 0);
  assert.match(help.stdout, /CIMIGRAPH_API_TOKEN/);
  // A port of 0 can fall back to the HTTP default. Close the connection
  // before sending headers so the failure is deterministic on any host.
  const server = createServer((req) => req.socket.destroy());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let failed;
  try {
    const url = 'http://127.0.0.1:' + server.address().port;
    failed = await run(['--url', url, '--kb', 'kb-a', 'graphs']);
  } finally {
    server.close();
  }
  assert.equal(failed.code, 1);
  assert.equal(failed.stderr, 'Gateway request failed or timed out\n');
});

test('loopback HTTP connects directly even with an environment proxy configured', async (t) => {
  const gateway = await fixture(t);
  const proxy = await fixture(t);
  const result = await run(['--url', gateway.url, '--kb', 'kb-a', 'graphs'], token, {
    NODE_USE_ENV_PROXY: '1',
    HTTP_PROXY: proxy.url,
    http_proxy: proxy.url,
    NO_PROXY: '',
    no_proxy: '',
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(proxy.calls.length, 0);
  assert.deepEqual(gateway.calls, [['GET', `${scope}/graphs?limit=50`, `Bearer ${token}`, null]]);
});

test('failed stdout writes return a nonzero exit code', async (t) => {
  const { url } = await fixture(t);
  const readOnly = openSync(cli, 'r');
  const child = spawn(process.execPath, [cli, '--url', url, '--kb', 'kb-a', 'graphs'], {
    env: { ...process.env, CIMIGRAPH_API_TOKEN: token },
    stdio: ['ignore', readOnly, 'pipe'],
  });
  closeSync(readOnly);
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const [code] = await once(child, 'close');
  assert.equal(code, 1);
  assert.match(stderr, /Could not write CLI output/);
});
