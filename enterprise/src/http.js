import { impactJobs } from './impact-jobs.js';
import { key } from './projection.js';
import { indexQueue } from './index-queue.js';
import { nativeQuery } from './native.js';
import { graphOperations, graphQuery, replaceLinks } from './query.js';
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { ApiError, catalog, identifier } from './catalog.js';

function authorize(tokens, req, kb, readOnly = false, indexing = false) {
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

function send(res, status, value) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(typeof value === 'string' ? value : JSON.stringify(value));
}

async function readBody(req, max) {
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

async function readGraph(req) {
  const body = await readBody(req, 8 * 1024 * 1024);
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
      if (!ids.has(data?.sourceId) || !ids.has(data?.targetId))
        throw new ApiError(400, 'Unknown endpoint');
      yield { type: 'relationship', data };
    }
  }
  return { info: body, records: records() };
}

export function createApi(db, tokens, policy) {
  const reports = impactJobs(db);
  const jobs = indexQueue(db, policy);
  const store = catalog(db);
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/livez') return send(res, 200, { ok: true });
      if (req.method === 'GET' && url.pathname === '/readyz') {
        await db.query(
          'SELECT g.storage_id FROM cimigraph_graphs g, cimigraph_reports, cimigraph_results, cimigraph_versions, cimigraph_nodes, cimigraph_edges, cimigraph_links, cimigraph_index_jobs, cimigraph_sources, cimigraph_index_limits LIMIT 0',
        );
        return send(res, 200, { ok: true });
      }
      if (url.pathname === '/api/v1/index-limits') {
        authorize(tokens, req, null);
        if (req.method === 'GET') return send(res, 200, await jobs.capacity());
        if (req.method === 'PUT')
          return send(res, 200, await jobs.capacity(await readBody(req, 1024)));
        throw new ApiError(405, 'Method not allowed');
      }
      const report = /^\/api\/v1\/knowledge-bases\/([^/]+)\/impact-jobs(?:\/([^/]+))?$/.exec(
        url.pathname,
      );
      if (report) {
        const kb = identifier(report[1]);
        authorize(tokens, req, kb, true);
        const requester = key(req.headers.authorization);
        if (!report[2] && req.method === 'POST') {
          const result = await reports.submit(kb, requester, await readBody(req, 64 * 1024));
          if (!result.jobId) return send(res, 200, result);
          res.setHeader('Location', url.pathname + '/' + result.jobId);
          return send(res, 202, result);
        }
        if (report[2] && ['GET', 'DELETE'].includes(req.method)) {
          const params = url.searchParams;
          return send(
            res,
            200,
            await reports.read(
              kb,
              requester,
              identifier(report[2]),
              Number(params.get('cursor') ?? 0),
              Number(params.get('limit') ?? 50),
              req.method === 'DELETE',
            ),
          );
        }
        throw new ApiError(405, 'Method not allowed');
      }
      const task =
        /^\/api\/v1\/knowledge-bases\/([^/]+)\/(?:graphs\/([^/]+)\/(index-jobs|index-source)|index-jobs(?:\/([^/]+))?)$/.exec(
          url.pathname,
        );
      if (task) {
        const kb = identifier(task[1]),
          graph = task[2] && identifier(task[2]);
        authorize(tokens, req, kb, true, true);
        if (task[3] === 'index-source') {
          if (req.method === 'GET') return send(res, 200, await jobs.binding(kb, graph));
          if (req.method === 'DELETE') {
            await jobs.unbind(kb, graph, identifier(url.searchParams.get('sourceId')));
            return send(res, 204);
          }
        } else if (req.method === 'GET') {
          if (task[4]) return send(res, 200, await jobs.get(kb, identifier(task[4])));
          return send(
            res,
            200,
            await jobs.list(kb, graph, Number(url.searchParams.get('limit') ?? 50)),
          );
        } else if (graph && req.method === 'POST') {
          const job = await jobs.submit(kb, graph, await readBody(req, 8192));
          res.setHeader('Location', '/api/v1/knowledge-bases/' + kb + '/index-jobs/' + job.jobId);
          return send(res, 202, job);
        }
        throw new ApiError(405, 'Method not allowed');
      }
      const action =
        /^\/api\/v1\/knowledge-bases\/([^/]+)\/(?:graphs\/([^/]+)\/)?(symbols\/search|impact|context|trace|callers|callees|links|tools\/[a-z_]+)$/.exec(
          url.pathname,
        );
      if (action) {
        const kb = identifier(action[1]),
          graph = action[2] && identifier(action[2]),
          op = action[3];
        const mutation = op === 'links';
        const engine = authorize(tokens, req, kb, !mutation);
        if (req.method !== (mutation ? 'PUT' : 'POST'))
          throw new ApiError(405, 'Method not allowed');
        const body = await readBody(req, mutation ? 1024 * 1024 : 64 * 1024);
        if (graph && body.graphId !== undefined && graph !== body.graphId)
          throw new ApiError(400, 'Conflicting graphId');
        if (graph) body.graphId = graph;
        if (mutation) return send(res, 200, await replaceLinks(db, kb, identifier(graph), body));
        if (graphOperations.has(op)) return send(res, 200, await graphQuery(db, kb, op, body));
        if (!engine) throw new ApiError(403, 'Engine access required');
        return send(res, 200, await nativeQuery(store, kb, op.slice(6), body));
      }
      const route =
        /^\/api\/v1\/knowledge-bases\/([^/]+)\/graphs(?:\/([^/]+)(?:\/pages\/(\d+))?)?$/.exec(
          url.pathname,
        );
      if (!route) throw new ApiError(404, 'Route not found');
      const kb = identifier(route[1]);
      authorize(tokens, req, kb);
      const id = route[2] && identifier(route[2]);
      const params = url.searchParams;
      if (req.method === 'GET') {
        if (!id) {
          const limit = Number(params.get('limit') ?? '50');
          if (!Number.isInteger(limit) || limit < 1 || limit > 200)
            throw new ApiError(400, 'Invalid limit');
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
        if (err.status === 429) res.setHeader('Retry-After', '10');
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
