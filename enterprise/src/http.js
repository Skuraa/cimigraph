import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { ApiError, catalog, identifier } from './catalog.js';

function authorize(tokens, req, kb) {
  const provided = Buffer.from(req.headers.authorization || '');
  for (const { token, knowledgeBases, write } of tokens) {
    const expected = Buffer.from('Bearer ' + token);
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) continue;
    if (knowledgeBases !== '*' && !knowledgeBases.includes(kb)) throw new ApiError(403, 'Forbidden');
    if (req.method !== 'GET' && !write) throw new ApiError(403, 'Read-only token');
    return;
  }
  throw new ApiError(401, 'Authentication required');
}

export function parseTokens(raw) {
  let tokens;
  try { tokens = JSON.parse(raw); } catch { /* report no token content */ }
  if (!Array.isArray(tokens) || !tokens.length || tokens.some(t =>
    typeof t?.token !== 'string' || !/^[!-~]{32,256}$/.test(t.token) ||
    (t.knowledgeBases !== '*' && (!Array.isArray(t.knowledgeBases) || !t.knowledgeBases.every(identifier))) ||
    typeof t.write !== 'boolean') || new Set(tokens.map(t => t.token)).size !== tokens.length) {
    throw new Error('Invalid CIMIGRAPH_TOKENS configuration');
  }
  return tokens;
}

function send(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(typeof value === 'string' ? value : JSON.stringify(value));
}

async function readGraph(req) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new ApiError(415, 'Expected application/json');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) throw new ApiError(413, 'Use the index job for large graphs');
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* invalid input */ }
  if (!Array.isArray(body?.nodes) || !Array.isArray(body.relationships)) {
    throw new ApiError(400, 'Expected nodes and relationships arrays');
  }
  function* records() {
    const ids = new Set();
    for (const data of body.nodes) {
      if (ids.has(data?.id)) throw new ApiError(400, 'Duplicate node');
      ids.add(data?.id);
      yield { type: 'node', data };
    }
    for (const data of body.relationships) {
      if (!ids.has(data?.sourceId) || !ids.has(data?.targetId)) throw new ApiError(400, 'Unknown endpoint');
      yield { type: 'relationship', data };
    }
  }
  return { info: body, records: records() };
}

export function createApi(db, tokens) {
  const store = catalog(db);
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/livez') return send(res, 200, { ok: true });
      if (req.method === 'GET' && url.pathname === '/readyz') {
        await db.query('SELECT graph_id FROM cimigraph_graphs LIMIT 0');
        return send(res, 200, { ok: true });
      }
      const route = /^\/api\/v1\/knowledge-bases\/([^/]+)\/graphs(?:\/([^/]+)(?:\/pages\/(\d+))?)?$/.exec(url.pathname);
      if (!route) throw new ApiError(404, 'Route not found');
      const kb = identifier(route[1]);
      authorize(tokens, req, kb);
      const id = route[2] && identifier(route[2]);
      const params = url.searchParams;
      if (req.method === 'GET') {
        if (!id) {
          const limit = Number(params.get('limit') ?? '50');
          if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new ApiError(400, 'Invalid limit');
          const after = params.has('cursor') ? identifier(params.get('cursor')) : '';
          return send(res, 200, await store.list(kb, after, limit));
        }
        if (route[3]) {
          const page = Number(route[3]);
          if (page > 2147483647) throw new ApiError(400, 'Invalid page');
          return send(res, 200, await store.page(kb, id, identifier(params.get('revision')), page));
        }
        const graph = await store.get(kb, id);
        res.setHeader('ETag', '"' + graph.revision + '"');
        return send(res, 200, graph);
      }
      if (!id || route[3]) throw new ApiError(405, 'Method not allowed');
      const condition = req.headers['if-match'];
      const revision = condition?.match(/^"([a-f0-9-]{36})"$/)?.[1];
      if (condition !== undefined && !revision) throw new ApiError(400, 'Invalid If-Match');
      if (req.method === 'PUT') {
        const { info, records } = await readGraph(req);
        const result = await store.publish(kb, id, info, records, revision);
        res.setHeader('ETag', '"' + result.revision + '"');
        return send(res, revision ? 200 : 201, result);
      }
      if (req.method === 'DELETE') {
        if (!revision) throw new ApiError(428, 'If-Match required');
        await store.remove(kb, id, revision);
        return send(res, 204);
      }
      throw new ApiError(405, 'Method not allowed');
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
        return send(res, err.status, { error: err.message });
      }
      console.error('Request failed', err.code ?? err.name);
      return send(res, 503, { error: 'Service unavailable' });
    }
  });
  server.requestTimeout = 30000;
  return server;
}
