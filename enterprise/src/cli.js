#!/usr/bin/env node
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { fileURLToPath } from 'node:url';
import { ApiError, identifier } from './api-error.js';
import { validateSource } from './git-source-validation.js';

const usage = `usage: cli.js --url BASE --kb KB <command> [args]
Read the bearer token from CIMIGRAPH_API_TOKEN.
  graphs [cursor]                    list published graphs
  get GRAPH                          graph metadata + stats
  summary                            per-graph node/edge counts
  symbols TERM [--limit N] [--offset N --snapshot ID]
  impact GRAPH TARGET_UID [--depth N] [--limit N] [--offset N --snapshot ID]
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
    url.protocol === 'https:' || ['127.0.0.1', '[::1]'].includes(url.hostname),
    'Gateway must use HTTPS except on loopback',
  );
  return url.origin;
}

async function call(url, token, { method = 'GET', body } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  let response;
  try {
    response = await new Promise((resolve, reject) => {
      const request = url.startsWith('https:') ? httpsRequest : httpRequest;
      const req = request(
        url,
        {
          method,
          // Direct connection even when Node is configured to proxy by default.
          agent: false,
          signal: AbortSignal.timeout(30000),
          headers: {
            authorization: 'Bearer ' + token,
            accept: 'application/json',
            ...(payload === undefined
              ? {}
              : {
                  'content-type': 'application/json',
                  'content-length': Buffer.byteLength(payload),
                }),
          },
        },
        resolve,
      );
      req.once('error', reject);
      req.end(payload);
    });
  } catch {
    throw new Error('Gateway request failed or timed out');
  }
  const status = response.statusCode;
  if (status < 200 || status >= 300) {
    response.destroy();
    if (status >= 300 && status < 400) throw new Error('Gateway redirect refused');
    throw new Error(`Gateway returned HTTP ${status}`);
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response) {
      size += chunk.length;
      if (size > 32 * 1024 * 1024) break;
      chunks.push(chunk);
    }
    if (size <= 32 * 1024 * 1024) return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } catch {
    throw new Error('Gateway returned invalid JSON or the response was interrupted');
  }
  throw new Error('Gateway response exceeded 32 MiB');
}

function text(value, name, max = 4096) {
  requireArg(value.trim() && value.length <= max && !value.startsWith('--'), `Invalid ${name}`);
  return value;
}

function queryWindow(args, impact = false) {
  const values = {};
  const bounds = { '--limit': [1, 200], '--offset': [0, 100000], '--depth': [1, 8] };
  for (let i = 0; i < args.length; i += 2) {
    const [flag, raw] = args.slice(i, i + 2);
    requireArg(
      raw !== undefined &&
        !raw.startsWith('--') &&
        !Object.hasOwn(values, flag) &&
        (['--limit', '--offset', '--snapshot'].includes(flag) || (impact && flag === '--depth')),
      'Invalid query option',
    );
    if (flag === '--snapshot') {
      values[flag] = identifier(raw);
    } else {
      const [min, max] = bounds[flag];
      const n = Number(raw);
      requireArg(/^\d+$/.test(raw) && n >= min && n <= max, `Invalid ${flag}`);
      values[flag] = n;
    }
  }
  requireArg(!values['--offset'] || values['--snapshot'], 'A positive --offset needs --snapshot');
  return {
    ...(values['--snapshot'] ? { snapshot: values['--snapshot'] } : {}),
    ...(values['--offset'] !== undefined ? { offset: values['--offset'] } : {}),
    ...(values['--limit'] !== undefined ? { limit: values['--limit'] } : {}),
    ...(impact ? { maxDepth: values['--depth'] ?? 3 } : {}),
  };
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
      requireArg(args.length >= 1, 'Expected search term');
      return post('/symbols/search', {
        query: text(args[0], 'search term'),
        limit: 20,
        ...queryWindow(args.slice(1)),
      });
    case 'impact':
      requireArg(args.length >= 2, 'Expected graph ID and target UID');
      return post('/impact', {
        graphId: identifier(args[0]),
        targetUid: text(args[1], 'target UID'),
        ...queryWindow(args.slice(2), true),
      });
    case 'jobs':
      count(0, 1);
      return [(args.length ? graph() : '') + '/index-jobs?limit=50'];
    case 'submit': {
      count(4, 5);
      requireArg(args.length === 4 || args[4] === '--full', 'Only --full is accepted for submit');
      const [id, requestId, gitUrl, branch] = args;
      validateSource(gitUrl, branch);
      return post(`/graphs/${identifier(id)}/index-jobs`, {
        requestId: identifier(requestId),
        gitUrl,
        branch,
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

function print(value) {
  process.stdout.on('error', () => {
    /* Report once in the write callback. */
  });
  process.stdout.write(value + '\n', (error) => {
    if (error) {
      console.error('Could not write CLI output');
      process.exitCode = 1;
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === '--help') {
    print(usage);
  } else {
    try {
      print(JSON.stringify(await run(argv), null, 2));
    } catch (error) {
      const badInput = error instanceof UsageError || error instanceof ApiError;
      console.error(error.message);
      if (badInput) console.error(usage);
      process.exitCode = badInput ? 2 : 1;
    }
  }
}
