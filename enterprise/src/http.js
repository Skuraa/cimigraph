import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { ApiError, identifier } from './api-error.js';

export function authorize(tokens, req, kb, readOnly = false, indexing = false) {
  const provided = Buffer.from(req.headers.authorization || '');
  for (const { token, knowledgeBases, write, engine, index, indexAdmin } of tokens) {
    const expected = Buffer.from('Bearer ' + token);
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) continue;
    if (kb === null) {
      if (indexAdmin !== true) throw new ApiError(403, 'Index administrator required');
      return;
    }
    if (knowledgeBases !== '*' && !knowledgeBases.includes(kb))
      throw new ApiError(403, 'Forbidden');
    if (indexing && index !== true) throw new ApiError(403, 'Index access required');
    if (!readOnly && req.method !== 'GET' && !write) throw new ApiError(403, 'Read-only token');
    return engine === true;
  }
  throw new ApiError(401, 'Authentication required');
}

export function parseTokens(raw) {
  let tokens;
  try {
    tokens = JSON.parse(raw);
  } catch {
    /* report no token content */
  }
  if (
    !Array.isArray(tokens) ||
    !tokens.length ||
    tokens.some(
      (t) =>
        typeof t?.token !== 'string' ||
        !/^[!-~]{32,256}$/.test(t.token) ||
        (t.knowledgeBases !== '*' &&
          (!Array.isArray(t.knowledgeBases) || !t.knowledgeBases.every(identifier))) ||
        (t.indexAdmin !== undefined && typeof t.indexAdmin !== 'boolean') ||
        (t.index !== undefined && typeof t.index !== 'boolean') ||
        (t.engine !== undefined && typeof t.engine !== 'boolean') ||
        typeof t.write !== 'boolean',
    ) ||
    new Set(tokens.map((t) => t.token)).size !== tokens.length
  ) {
    throw new Error('Invalid CIMIGRAPH_TOKENS configuration');
  }
  return tokens;
}

export function send(res, status, value) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(typeof value === 'string' ? value : JSON.stringify(value));
}

export async function readBody(req, max) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new ApiError(415, 'Expected application/json');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw new ApiError(413, 'Request too large');
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    /* invalid input */
  }
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new ApiError(400, 'Expected JSON object');
  return body;
}

export function internalToken(value, tokens) {
  if (
    typeof value !== 'string' ||
    !/^[!-~]{32,256}$/.test(value) ||
    tokens.some((t) => t.token === value)
  )
    throw new Error('Set a distinct CIMIGRAPH_INTERNAL_TOKEN (32–256 printable characters)');
  return value;
}

function origin(raw) {
  const url = new URL(raw);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('Expected internal HTTP service origin');
  return url.origin;
}

// Classify the operation, not a substring: a graph may itself be named index-jobs.
function destination(tokens, req, path) {
  if (path === '/api/v1/index-limits') {
    authorize(tokens, req, null);
    return { role: 'parser', max: 1024 };
  }
  const match = /^\/api\/v1\/knowledge-bases\/([^/]+)\/(.+)$/.exec(path);
  if (!match) throw new ApiError(404, 'Route not found');
  const kb = identifier(match[1]),
    op = match[2];
  const index =
    /^index-jobs(?:\/[^/]+(?:\/(?:cancel|retry|events))?)?$|^graphs\/[^/]+\/index-(?:source|jobs)$/.test(
      op,
    );
  const graph = /^graphs\/[^/]+$/.test(op);
  const links = /^(?:graphs\/[^/]+\/)?links$/.test(op);
  const write = links || (graph && req.method !== 'GET');
  const engine = authorize(tokens, req, kb, !write, index);
  if (/^(?:graphs\/[^/]+\/)?tools\//.test(op) && !engine)
    throw new ApiError(403, 'Engine access required');
  return {
    role: index || write ? 'parser' : 'query',
    stream: req.method === 'GET' && /^index-jobs\/[^/]+\/events$/.test(op),
    max: index ? 8192 : graph ? 8 * 1024 * 1024 : links ? 1024 * 1024 : 64 * 1024,
    empty: index && /^index-jobs\/[^/]+\/(cancel|retry)$/.test(op),
  };
}

// No database, engine, filesystem or background job dependencies in the public process.
export function createGateway(
  tokens,
  { parser, query, internal, maxActive = 128, maxStreams = Math.min(32, maxActive) },
) {
  const origins = { parser: origin(parser), query: origin(query) };
  internalToken(internal, tokens);
  if (!Number.isSafeInteger(maxActive) || maxActive < 1) throw new Error('Invalid API concurrency');
  if (!Number.isSafeInteger(maxStreams) || maxStreams < 1)
    throw new Error('Invalid API stream concurrency');
  const active = { parser: 0, query: 0, streams: 0 };
  const server = createServer(async (req, res) => {
    const id = randomUUID();
    res.setHeader('x-request-id', id);
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    let acquired, timer;
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && ['/livez', '/readyz'].includes(url.pathname))
        return send(res, 200, { ok: true });
      const { role, max, empty, stream } = destination(tokens, req, url.pathname);
      // Long-lived progress streams cannot consume the short-lived parser slots.
      const pool = stream ? 'streams' : role;
      if (active[pool] >= (stream ? maxStreams : maxActive))
        throw new ApiError(429, 'Service capacity reached');
      acquired = pool;
      active[pool]++;
      const headers = {
        'x-request-id': id,
        'x-cimigraph-internal': internal,
        authorization: req.headers.authorization,
      };
      for (const name of ['if-match', 'last-event-id'])
        if (req.headers[name] !== undefined) headers[name] = req.headers[name];
      let body;
      if (['POST', 'PUT'].includes(req.method) && !empty) {
        if (Number(req.headers['content-length']) > max)
          throw new ApiError(413, 'Request too large');
        body = JSON.stringify(await readBody(req, max));
        headers['content-type'] = 'application/json';
      } else if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0) {
        throw new ApiError(400, 'Unexpected request body');
      }
      timer = setTimeout(() => controller.abort(), 35000);
      const upstream = await fetch(origins[role] + url.pathname + url.search, {
        method: req.method,
        headers,
        body,
        signal: controller.signal,
        redirect: 'error',
      });
      for (const name of [
        'content-type',
        'cache-control',
        'location',
        'etag',
        'retry-after',
        'www-authenticate',
      ]) {
        const value = upstream.headers.get(name);
        if (value !== null) res.setHeader(name, value);
      }
      if (upstream.headers.get('content-type')?.startsWith('text/event-stream')) {
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(), 3600000);
      }
      res.writeHead(upstream.status);
      if (upstream.body) await pipeline(upstream.body, res);
      else res.end();
    } catch (error) {
      if (res.destroyed || res.headersSent) return res.destroy();
      if (error instanceof ApiError) {
        if (error.status === 429) res.setHeader('Retry-After', '10');
        if (error.status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
        return send(res, error.status, { error: error.message });
      }
      send(res, controller.signal.aborted ? 504 : 503, { error: 'Service unavailable' });
    } finally {
      clearTimeout(timer);
      if (acquired) active[acquired]--;
    }
  });
  server.requestTimeout = 30000;
  return server;
}
