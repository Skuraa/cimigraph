#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { ApiError, identifier } from './api-error.js';

const usage = `usage: cli.js --url BASE --kb KB <command> [args]
Read the bearer token from CIMIGRAPH_API_TOKEN.
  graphs [cursor]                    list published graphs
  get GRAPH                          graph metadata + stats
  summary                            per-graph node/edge counts
  symbols TERM                       symbol search across the knowledge base
  impact GRAPH TARGET_UID [--depth N]
  jobs [GRAPH]                       recent index tasks
  submit GRAPH REQUEST_ID GIT_URL BRANCH [--full]
  status JOB                         one index task
  cancel JOB | retry JOB`;

class UsageError extends Error {}

function requireArg(ok, message) {
  if (!ok) throw new UsageError(message);
}

function apiOrigin(raw) {
  requireArg(
    /^https?:\/\/[^\s/@?#\\]+\/?$/.test(raw),
    'Use a gateway origin without a path or credentials',
  );
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new UsageError('Invalid gateway origin');
  }
  requireArg(
    url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname),
    'Gateway must use HTTPS except on loopback',
  );
  return url.origin;
}

async function call(url, token, { method = 'GET', body } = {}) {
  let response;
  try {
    response = await fetch(url, {
      method,
      redirect: 'manual',
      signal: AbortSignal.timeout(30000),
      headers: {
        authorization: 'Bearer ' + token,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error('Gateway request failed or timed out');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status >= 300 && response.status < 400)
      throw new Error('Gateway redirect refused');
    throw new Error(`Gateway returned HTTP ${response.status}`);
  }
  try {
    return await response.json();
  } catch {
    throw new Error('Gateway returned invalid JSON or the response was interrupted');
  }
}

function text(value, name, max = 4096) {
  requireArg(value.trim() && value.length <= max && !value.startsWith('--'), `Invalid ${name}`);
  return value;
}

function commandRequest(command, args) {
  const count = (min, max = min) =>
    requireArg(args.length >= min && args.length <= max, 'Invalid command arguments');
  const graph = () => `/graphs/${identifier(args[0])}`;
  const job = () => `/index-jobs/${identifier(args[0])}`;
  const post = (path, body) => [path, { method: 'POST', body }];
  switch (command) {
    case 'graphs':
      count(0, 1);
      return ['/graphs?limit=50' + (args.length ? '&cursor=' + identifier(args[0]) : '')];
    case 'get':
      count(1);
      return [graph()];
    case 'summary':
      count(0);
      return post('/summary', {});
    case 'symbols':
      count(1);
      return post('/symbols/search', { query: text(args[0], 'search term'), limit: 20 });
    case 'impact': {
      count(2, 4);
      requireArg(
        args.length === 2 || (args[2] === '--depth' && /^[1-8]$/.test(args[3] ?? '')),
        'Use --depth with an integer from 1 to 8',
      );
      return post('/impact', {
        graphId: identifier(args[0]),
        targetUid: text(args[1], 'target UID'),
        maxDepth: args.length === 2 ? 3 : Number(args[3]),
      });
    }
    case 'jobs':
      count(0, 1);
      return [(args.length ? graph() : '') + '/index-jobs?limit=50'];
    case 'submit': {
      count(4, 5);
      requireArg(args.length === 4 || args[4] === '--full', 'Only --full is accepted for submit');
      const [id, requestId, gitUrl, branch] = args;
      requireArg(
        gitUrl.length <= 1024 &&
          /^https:\/\/[A-Za-z0-9.-]+(?::[0-9]+)?\/[A-Za-z0-9._/-]+$/.test(gitUrl),
        'Use an approved HTTPS Git URL without credentials',
      );
      return post(`/graphs/${identifier(id)}/index-jobs`, {
        requestId: identifier(requestId),
        gitUrl,
        branch: text(branch, 'branch', 200),
        ...(args.length === 5 ? { full: true } : {}),
      });
    }
    case 'status':
      count(1);
      return [job()];
    case 'cancel':
    case 'retry':
      count(1);
      return post(`${job()}/${command}`);
    default:
      throw new UsageError('Unknown or missing command');
  }
}

export async function run(argv, token = process.env.CIMIGRAPH_API_TOKEN) {
  const args = [...argv];
  const options = new Map();
  while (args[0]?.startsWith('--')) {
    const [flag, value] = args.splice(0, 2);
    requireArg(
      ['--url', '--kb'].includes(flag) && value && !value.startsWith('--') && !options.has(flag),
      'Expected --url and --kb before the command',
    );
    options.set(flag, value);
  }
  requireArg(options.size === 2, 'Both --url and --kb are required');
  requireArg(typeof token === 'string' && /^[!-~]{32,256}$/.test(token), 'Set CIMIGRAPH_API_TOKEN');
  const origin = apiOrigin(options.get('--url'));
  const kb = identifier(options.get('--kb'));
  const [command, ...rest] = args;
  const [path, request] = commandRequest(command, rest);
  return call(`${origin}/api/v1/knowledge-bases/${kb}${path}`, token, request);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === '--help') {
    console.log(usage);
  } else {
    try {
      console.log(JSON.stringify(await run(argv), null, 2));
    } catch (error) {
      const badInput = error instanceof UsageError || error instanceof ApiError;
      console.error(error.message);
      if (badInput) console.error(usage);
      process.exitCode = badInput ? 2 : 1;
    }
  }
}
