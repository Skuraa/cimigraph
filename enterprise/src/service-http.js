import { impactJobs } from './impact-jobs.js';
import { key } from './projection.js';
import { indexQueue } from './index-queue.js';
import { nativeQuery } from './native.js';
import { graphOperations, graphQuery, replaceLinks } from './query.js';
import { snapshotReads } from './snapshots.js';
import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { ApiError, catalog, identifier } from './catalog.js';

import { authorize, parseTokens, send, readBody } from './http.js';
export { parseTokens };

function ifMatch(req) {
  const condition = req.headers['if-match'];
  if (condition === undefined) return undefined;
  const id = /^"([a-f0-9-]{36})"$/.exec(condition)?.[1];
  if (!id) throw new ApiError(400, 'Invalid If-Match');
  return id;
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

// Roles let one codebase deploy as separate parser and query services: each
// route class is served only by the role that owns it, so a stopped parser
// never takes published-graph queries down with it (and vice versa). Omitted
// roles default to on, keeping single-process deployments and tests unchanged.
export function createApi(db, tokens, policy, roles = {}) {
  const { index: indexRole = true, query: queryRole = true, native: nativeRole = true } = roles;
  const ceiling = Number(process.env.CIMIGRAPH_MAX_ACTIVE_QUERIES ?? 32);
  if (queryRole && (!Number.isSafeInteger(ceiling) || ceiling < 1))
    throw new Error('CIMIGRAPH_MAX_ACTIVE_QUERIES must be a positive safe integer');
  const reports = queryRole && impactJobs(db);
  const jobs = indexRole && indexQueue(db, policy);
  const expected = roles.internal && Buffer.from(roles.internal);
  const store = catalog(db);
  let activeProjectionQueries = 0;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/livez') return send(res, 200, { ok: true });
      if (req.method === 'GET' && url.pathname === '/readyz') {
        await db.query(
          'SELECT g.storage_id,v.backend FROM cimigraph_graphs g, cimigraph_versions v LIMIT 0',
        );
        if (indexRole)
          await db.query(
            'SELECT cancel_requested, retry_of, max_per_kb FROM cimigraph_index_jobs, cimigraph_index_limits LIMIT 0',
          );
        if (queryRole)
          await db.query(
            'SELECT 1 FROM cimigraph_reports, cimigraph_results, cimigraph_nodes, cimigraph_edges, cimigraph_links LIMIT 0',
          );
        // Native queries take snapshot read leases; do not serve before the
        // structure that reclamation relies on exists.
        if (nativeRole)
          await db.query(
            'SELECT 1 FROM cimigraph_snapshot_reads, cimigraph_snapshot_claims LIMIT 0',
          );
        await db.neo4j?.ready();
        return send(res, 200, { ok: true });
      }
      if (expected) {
        const provided = Buffer.from(req.headers['x-cimigraph-internal'] || '');
        if (provided.length !== expected.length || !timingSafeEqual(provided, expected))
          throw new ApiError(401, 'Internal authentication required');
      }
      if (indexRole && url.pathname === '/api/v1/index-limits') {
        authorize(tokens, req, null);
        if (req.method === 'GET') return send(res, 200, await jobs.capacity());
        if (req.method === 'PUT')
          return send(res, 200, await jobs.capacity(await readBody(req, 1024)));
        throw new ApiError(405, 'Method not allowed');
      }
      const report =
        queryRole &&
        /^\/api\/v1\/knowledge-bases\/([^/]+)\/impact-jobs(?:\/([^/]+))?$/.exec(url.pathname);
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
        indexRole &&
        /^\/api\/v1\/knowledge-bases\/([^/]+)\/(?:graphs\/([^/]+)\/(index-jobs|index-source)|index-jobs(?:\/([^/]+)(?:\/(cancel|retry|events))?)?)$/.exec(
          url.pathname,
        );
      if (task) {
        const kb = identifier(task[1]),
          graph = task[2] && identifier(task[2]);
        authorize(tokens, req, kb, true, true);
        if (task[3] === 'index-source') {
          if (req.method === 'GET') {
            const binding = await jobs.binding(kb, graph);
            res.setHeader('ETag', `"${binding.sourceId}"`);
            return send(res, 200, binding);
          }
          if (req.method === 'DELETE') {
            await jobs.unbind(kb, graph, identifier(url.searchParams.get('sourceId')));
            return send(res, 204);
          }
        } else if (task[5] === 'events' && req.method === 'GET') {
          // Any replica can resume from the durable job row. Cursors identify
          // snapshots, not progress thresholds: progress can reset on retry.
          const jobId = identifier(task[4]);
          const first = await jobs.get(kb, jobId); // 404 before committing to the stream
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-store',
            Connection: 'keep-alive',
          });
          let timer;
          res.once('close', () => clearTimeout(timer));
          let previous = req.headers['last-event-id'];
          const emit = (job) => {
            if (res.destroyed) return;
            const data = JSON.stringify(job);
            const cursor = 'v2.' + createHash('sha256').update(data).digest('base64url');
            const terminal = ['succeeded', 'skipped', 'failed', 'cancelled'].includes(job.status);
            // Always replay terminal state, even to a client that already saw it.
            const frame = `id: ${cursor}\ndata: ${data}\n\n`;
            if (terminal) return res.end(frame);
            const writable = res.write(cursor === previous ? ': unchanged\n\n' : frame);
            previous = cursor;
            if (writable) schedule();
            else res.once('drain', schedule);
          };
          function schedule() {
            if (res.destroyed) return;
            timer = setTimeout(async () => {
              try {
                emit(await jobs.get(kb, jobId));
              } catch {
                res.end();
              }
            }, 1500);
          }
          emit(first);
          return;
        } else if (task[5] === 'cancel' && req.method === 'POST')
          return send(res, 200, await jobs.cancel(kb, identifier(task[4])));
        else if (task[5] === 'retry' && req.method === 'POST') {
          const job = await jobs.retry(kb, identifier(task[4]));
          res.setHeader('Location', '/api/v1/knowledge-bases/' + kb + '/index-jobs/' + job.jobId);
          return send(res, 202, job);
        } else if (req.method === 'GET' && !task[5]) {
          if (task[4]) return send(res, 200, await jobs.get(kb, identifier(task[4])));
          return send(
            res,
            200,
            await jobs.list(kb, graph, Number(url.searchParams.get('limit') ?? 50)),
          );
        } else if (graph && req.method === 'POST' && !task[4]) {
          const expectedSourceId = ifMatch(req);
          const job = await jobs.submit(kb, graph, await readBody(req, 8192), expectedSourceId);
          res.setHeader('Location', '/api/v1/knowledge-bases/' + kb + '/index-jobs/' + job.jobId);
          return send(res, 202, job);
        }
        throw new ApiError(405, 'Method not allowed');
      }
      const action =
        /^\/api\/v1\/knowledge-bases\/([^/]+)\/(?:graphs\/([^/]+)\/)?(symbols\/search|summary|communities|neighbors|impact|context|trace|callers|callees|links|tools\/[a-z_]+)$/.exec(
          url.pathname,
        );
      if (action) {
        const kb = identifier(action[1]),
          graph = action[2] && identifier(action[2]),
          op = action[3];
        const mutation = op === 'links';
        if (!(mutation ? indexRole : queryRole)) throw new ApiError(404, 'Route not found');
        const engine = authorize(tokens, req, kb, !mutation);
        if (req.method !== (mutation ? 'PUT' : 'POST'))
          throw new ApiError(405, 'Method not allowed');
        const body = await readBody(req, mutation ? 1024 * 1024 : 64 * 1024);
        if (graph && body.graphId !== undefined && graph !== body.graphId)
          throw new ApiError(400, 'Conflicting graphId');
        if (graph) body.graphId = graph;
        if (mutation) return send(res, 200, await replaceLinks(db, kb, identifier(graph), body));
        if (graphOperations.has(op)) {
          // Q05: projection queries get their own concurrency budget, separate
          // from native analysis (2 per replica) and reports (queue of 100).
          // Overload answers 503 instead of piling onto the database.
          if (activeProjectionQueries >= ceiling)
            throw new ApiError(503, 'Query capacity reached. Retry shortly.');
          activeProjectionQueries++;
          try {
            return send(res, 200, await graphQuery(db, kb, op, body));
          } finally {
            activeProjectionQueries--;
          }
        }
        if (!nativeRole) throw new ApiError(404, 'Route not found');
        if (!engine) throw new ApiError(403, 'Engine access required');
        return send(res, 200, await nativeQuery(store, snapshotReads(db), kb, op.slice(6), body));
      }
      const route =
        (req.method === 'GET' ? queryRole : indexRole) &&
        /^\/api\/v1\/knowledge-bases\/([^/]+)\/graphs(?:\/([^/]+)(?:\/pages\/(\d+)|\/(tree))?)?$/.exec(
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
        if (route[4]) {
          const path = params.get('path') ?? '';
          const search = (params.get('search') ?? '').trim().toLowerCase();
          const offset = Number(params.get('offset') ?? '0');
          const limit = Number(params.get('limit') ?? '100');
          if (
            path.length > 4096 ||
            path.includes('\0') ||
            (path && path.split('/').some((part) => !part || part === '.' || part === '..')) ||
            search.length > 256 ||
            !Number.isSafeInteger(offset) ||
            offset < 0 ||
            !Number.isInteger(limit) ||
            limit < 1 ||
            limit > 200
          )
            throw new ApiError(400, 'Invalid tree query');
          return send(
            res,
            200,
            await store.tree(
              kb,
              id,
              identifier(params.get('revision')),
              path,
              offset,
              limit,
              search,
            ),
          );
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
      if (!id || route[3] || route[4]) throw new ApiError(405, 'Method not allowed');
      const revision = ifMatch(req);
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
