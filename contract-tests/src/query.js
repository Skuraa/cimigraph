import { neoReads, pinGraphs } from './neo4j.js';
import { randomUUID } from 'node:crypto';
import { ApiError, catalog, identifier } from './catalog.js';
import { batch, key } from './projection.js';
import { queryCache, stableKey } from './cache.js';

const bad = (msg) => {
  throw new ApiError(400, msg);
};
const check = (value, msg) => {
  if (!value) bad(msg);
};
function bounded(n, min, max, name) {
  check(Number.isInteger(n) && n >= min && n <= max, 'Invalid ' + name);
  return n;
}
function text(value, field) {
  check(
    typeof value === 'string' && value.trim() && value.length <= 4096 && !value.includes('\0'),
    'Invalid ' + field,
  );
  return value;
}
const nodeRef = (n) => n.graphId + ':' + key(n.id);
const rowNode = (r) => ({ ...JSON.parse(r.data), graphId: r.graph_id, revision: r.revision });
const list = (a) => a.map(() => '?').join(',');
export const defaultTypes = [
  'CALLS',
  'IMPORTS',
  'EXTENDS',
  'IMPLEMENTS',
  'METHOD_OVERRIDES',
  'METHOD_IMPLEMENTS',
  'INJECTS',
  'ADVISED_BY',
];
const cap = 2000;
const scopeFields = ['graphId', 'revision', 'snapshot', 'includeTests', 'limit', 'offset'];
const identity = [
  'target',
  'targetUid',
  'target_uid',
  'filePath',
  'file_path',
  'className',
  'kind',
];
const options = ['direction', 'maxDepth', 'crossRepository', 'relationTypes', 'minConfidence'];
const traceFields = ['from', 'fromUid', 'fromFile', 'to', 'toUid', 'toFile', 'toGraphId'];
const fields = {
  'symbols/search': ['query', 'kind', 'filePath', 'exact'],
  summary: [],
  communities: [],
  neighbors: ['uid', 'relationTypes'],
  impact: [...identity, ...options],
  context: [...identity, 'relationTypes', 'crossRepository'],
  callers: [...identity, 'crossRepository'],
  callees: [...identity, 'crossRepository'],
  trace: [...traceFields, ...options],
};
export const graphOperations = new Set(Object.keys(fields));

function validate(op, b) {
  for (const f of Object.keys(b))
    check(scopeFields.includes(f) || fields[op].includes(f), 'Unknown parameter ' + f);
  for (const f of ['crossRepository', 'includeTests', 'exact'])
    if (f in b) check(typeof b[f] === 'boolean', 'Invalid ' + f);
  for (const f of [...identity, ...traceFields, 'query']) if (f in b) text(b[f], f);
  if (b.graphId !== undefined) identifier(b.graphId);
  if (b.toGraphId !== undefined) identifier(b.toGraphId);
  if (b.revision !== undefined) {
    identifier(b.revision);
    check(b.graphId, 'revision requires graphId');
  }
  check(
    b.direction === undefined || ['upstream', 'downstream'].includes(b.direction),
    'Invalid direction',
  );
  if (b.relationTypes !== undefined)
    check(
      Array.isArray(b.relationTypes) &&
        b.relationTypes.length > 0 &&
        b.relationTypes.length <= 32 &&
        b.relationTypes.every((t) => typeof t === 'string' && /^[A-Z_]{1,64}$/.test(t)),
      'Invalid relationTypes',
    );
  if ('minConfidence' in b)
    check(
      Number.isFinite(b.minConfidence) && b.minConfidence >= 0 && b.minConfidence <= 1,
      'Invalid minConfidence',
    );
  if ('maxDepth' in b) bounded(b.maxDepth, 1, 8, 'maxDepth');
  if ('limit' in b) bounded(b.limit, 1, 200, 'limit');
  if ('offset' in b) bounded(b.offset, 0, 100000, 'offset');
  if (b.snapshot !== undefined) identifier(b.snapshot);
  check(!b.targetUid || !b.target_uid, 'Duplicate target UID');
  check(!b.filePath || !b.file_path, 'Duplicate file path');
  if (op === 'trace') check(!b.offset, 'trace does not accept offset');
  if (op === 'neighbors') {
    text(b.uid, 'uid');
    check(!b.offset || b.revision || b.snapshot, 'Neighbor pages require a revision or snapshot');
  }
}

async function find(query, kb, criteria, limit, offset = 0) {
  if (query.graphReads) {
    const rows = await query.graphReads.find(criteria, limit + 1, offset);
    return { items: rows.slice(0, limit).map(rowNode), hasMore: rows.length > limit };
  }
  const { graphId, uid, name, kind, filePath, className, exact, excludeTests } = criteria;
  const conditions = ['g.kb_id=?'],
    values = [kb];
  function add(sql, v) {
    conditions.push(sql);
    values.push(v);
  }
  if (graphId) add('g.graph_id=?', graphId);
  if (uid) add('n.nid=?', key(uid));
  if (name) {
    if (exact) add('n.term=?', key(name.toLowerCase()));
    else
      add(
        "n.search_name LIKE ? ESCAPE '!'",
        '%' + name.toLowerCase().replace(/[!%_]/g, '!$&') + '%',
      );
  }
  if (kind) add('n.kind=?', kind);
  if (excludeTests) conditions.push('n.is_test=0');
  // Filter path and owning class before applying the user-visible page.
  if (filePath) add('n.path_key=?', key(filePath));
  if (className) add('n.owner_key=?', key(className));
  const rows = await query(
    `SELECT g.graph_id,g.revision,n.data FROM cimigraph_nodes n
    JOIN cimigraph_graphs g ON g.storage_id=n.graph_id WHERE ${conditions.join(' AND ')}
    ORDER BY n.search_name,g.graph_id,n.nid LIMIT ? OFFSET ?`,
    [...values, limit + 1, offset],
  );
  return { items: rows.slice(0, limit).map(rowNode), hasMore: rows.length > limit };
}

async function resolve(query, kb, criteria) {
  check(criteria.uid || criteria.name, 'Specify a method name or UID');
  const { items, hasMore } = await find(query, kb, { ...criteria, exact: true }, 30);
  if (!items.length) throw new ApiError(404, 'Symbol not found');
  if (items.length > 1) return { status: 'ambiguous', candidates: items, hasMore };
  return items[0];
}

// Explicit directed consumer -> provider contracts. Both ends are bound to a published revision.
export async function replaceLinks(db, kb, id, body) {
  const { revision, links } = body;
  check(
    Object.keys(body).every((k) => ['graphId', 'revision', 'links'].includes(k)),
    'Unknown link parameter',
  );
  check(Array.isArray(links) && links.length <= 500, 'Expected up to 500 links');
  identifier(revision);
  return db.transaction(async (query) => {
    const store = catalog({ query });
    const current = await query(
      'UPDATE cimigraph_graphs SET revision=revision WHERE graph_id=? AND kb_id=? AND revision=? RETURNING graph_id',
      [id, kb, revision],
    );
    if (!current.length) throw new ApiError(409, 'Consumer revision changed');
    const pinned = db.neo4j && (await pinGraphs(query, kb));
    const reads = pinned && neoReads(db.neo4j, pinned);
    const rows = [],
      seen = new Set();
    for (const link of links) {
      const { sourceId, targetGraphId, targetId, targetRevision, contract } = link || {};
      text(sourceId, 'sourceId');
      text(targetId, 'targetId');
      text(contract, 'contract');
      check(identifier(targetGraphId) !== id, 'Expected a different graph');
      const provider = pinned
        ? pinned.find((g) => g.id === targetGraphId)
        : await store.get(kb, targetGraphId);
      if (!provider) throw new ApiError(404, 'Graph not found');
      if (provider.revision !== identifier(targetRevision))
        throw new ApiError(409, 'Provider revision changed');
      const src = key(sourceId),
        dst = key(targetId);
      const nodes = reads
        ? (
            await reads.linkEndpoints([
              { graph_id: id, endpoint: src },
              { graph_id: targetGraphId, endpoint: dst },
            ])
          ).filter((node) => node.data)
        : await query(
            'SELECT nid FROM cimigraph_nodes n JOIN cimigraph_graphs g ON g.storage_id=n.graph_id WHERE (g.graph_id=? AND nid=?) OR (g.graph_id=? AND nid=?)',
            [id, src, targetGraphId, dst],
          );
      check(nodes.length === 2, 'Unknown endpoint');
      const pair = [src, targetGraphId, dst].join(':');
      check(!seen.has(pair), 'Duplicate contract link');
      seen.add(pair);
      rows.push([id, targetGraphId, revision, targetRevision, src, dst, contract]);
    }
    const {
      knowledgeBaseId,
      graphId,
      revision: currentRevision,
      ...meta
    } = await store.get(kb, id);
    meta.linkRevision = randomUUID();
    await query('UPDATE cimigraph_graphs SET metadata=? WHERE graph_id=? AND kb_id=?', [
      JSON.stringify(meta),
      id,
      kb,
    ]);
    await query('DELETE FROM cimigraph_links WHERE consumer=?', [id]);
    await batch(query, 'links', rows);
    return { graphId: id, revision, count: rows.length };
  });
}

// An asynchronous batch contains parents from one graph only. It resumes
// by destination UID (one shortest path per symbol) or by contract key.
export async function step(query, kb, b, frontier, direction, types, budget, cursor = null) {
  const up = direction === 'upstream';
  const reads = query.graphReads;
  const [near, far, local, remote] = up
    ? ['dst', 'src', 'provider', 'consumer']
    : ['src', 'dst', 'consumer', 'provider'];
  const byGraph = new Map(),
    hits = [];
  let stale = false,
    clippedLinks = false;
  for (const n of frontier) {
    if (!byGraph.has(n.graphId)) byGraph.set(n.graphId, new Map());
    byGraph.get(n.graphId).set(key(n.id), n);
  }
  const testFilter = b.includeTests ? '' : ' AND n.is_test=0';
  let expanded = 0;
  for (const [id, parents] of byGraph) {
    if (++expanded > 32) return { hits, stale, truncated: true };
    const ids = [...parents.keys()];
    const rows = cursor?.links
      ? []
      : reads
        ? await reads.expand(id, ids, up, types, b, cursor?.after, budget - hits.length + 1)
        : await query(
            `SELECT n.nid,e.${near} AS parent,e.rel,e.confidence,g.graph_id,g.revision,n.data
      FROM cimigraph_edges e JOIN cimigraph_nodes n ON n.graph_id=e.graph_id AND n.nid=e.${far}
      JOIN cimigraph_graphs g ON g.storage_id=n.graph_id
      WHERE g.kb_id=? AND g.graph_id=? AND e.${near} IN (${list(ids)}) AND e.rel IN (${list(types)})
      AND coalesce(e.confidence,1)>=? ${testFilter} ${cursor?.after ? 'AND e.' + far + ' > ?' : ''}
      ORDER BY e.${far},e.rel,e.${near},e.confidence DESC LIMIT ?`,
            [
              kb,
              id,
              ...ids,
              ...types,
              b.minConfidence ?? 0,
              ...(cursor?.after ? [cursor.after] : []),
              budget - hits.length + 1,
            ],
          );
    let next;
    if (cursor && rows.length > budget) {
      rows.pop();
      next = { after: rows.at(-1).nid };
    } else if (cursor && b.crossRepository && !cursor.links) {
      next = { links: true };
    }
    if (b.crossRepository && (!cursor || cursor.links) && rows.length <= budget - hits.length) {
      const links = await query(
        `SELECT l.${near} AS parent,l.${far} AS endpoint,l.contract,g.graph_id,g.revision,${reads ? '' : 'n.data,n.is_test,'}
        l.${local}_revision AS local_rev,l.${remote}_revision AS remote_rev
        FROM cimigraph_links l JOIN cimigraph_graphs g ON g.graph_id=l.${remote}
        ${reads ? '' : 'LEFT JOIN cimigraph_nodes n ON n.graph_id=g.storage_id AND n.nid=l.' + far}
        WHERE g.kb_id=? AND l.${local}=? AND l.${near} IN (${list(ids)})
        ${cursor?.tuple ? 'AND (g.graph_id,l.' + near + ',l.' + far + ') > (?,?,?)' : ''}
        ORDER BY g.graph_id,l.${near},l.${far} LIMIT ?`,
        [kb, id, ...ids, ...(cursor?.tuple ?? []), budget - hits.length - rows.length + 1],
      );
      const clipped = links.length > budget - hits.length - rows.length;
      if (cursor && clipped) {
        links.pop();
        const last = links.at(-1);
        next = { links: true, tuple: [last.graph_id, last.parent, last.endpoint] };
      }
      if (reads) await reads.linkEndpoints(links);
      for (const l of links) {
        if (!b.includeTests && l.is_test) continue;
        if (
          l.local_rev !== parents.get(l.parent).revision ||
          l.remote_rev !== l.revision ||
          !l.data
        ) {
          stale = true;
          continue;
        }
        rows.push({ ...l, rel: 'CONTRACT', confidence: 1 });
      }
      if (clipped) clippedLinks = true;
    }
    for (const r of rows) {
      if (hits.length >= budget) return { hits, stale, truncated: true };
      const parent = parents.get(r.parent);
      hits.push({
        ...rowNode(r),
        relationType: r.rel,
        confidence: r.confidence,
        contract: r.contract,
        via: { graphId: parent.graphId, id: parent.id },
      });
    }
    if (cursor) return { hits, stale, next };
  }
  return { hits, stale, truncated: clippedLinks };
}

async function walk(query, kb, b, target, direction, types, depthLimit, end) {
  const seen = new Map([[nodeRef(target), target]]),
    byDepth = {},
    byDepthCounts = {};
  const { offset = 0, limit = 30 } = b;
  let frontier = [target],
    truncated = false,
    stale = false,
    hasMore = false,
    remaining = cap;
  for (let depth = 1; frontier.length && depth <= depthLimit; depth++) {
    const stepResult = await step(query, kb, b, frontier, direction, types, remaining);
    stale ||= stepResult.stale;
    truncated ||= stepResult.truncated;
    remaining -= stepResult.hits.length;
    frontier = [];
    for (const n of stepResult.hits) {
      if (seen.has(nodeRef(n))) continue;
      n.depth = depth;
      seen.set(nodeRef(n), n);
      frontier.push(n);
    }
    if (frontier.length) {
      byDepthCounts[depth] = frontier.length;
      byDepth[depth] = frontier.slice(offset, offset + limit);
      hasMore ||= frontier.length > offset + limit;
    }
    if (end && seen.has(nodeRef(end))) break;
    if (!remaining || truncated) {
      truncated = true;
      break;
    }
  }
  const coverage = {
    direction,
    maxDepth: depthLimit,
    truncated,
    partial: truncated || stale,
    staleLinks: stale,
    crossRepository: b.crossRepository ? 'explicit-contracts' : 'off',
  };
  if (end) {
    const path = [];
    let cur = seen.get(nodeRef(end));
    while (cur) {
      path.unshift(cur);
      cur = cur.via && seen.get(nodeRef(cur.via));
    }
    return { ...coverage, found: !!path.length, path };
  }
  const files = new Map();
  for (const n of [...seen.values()].slice(1))
    if (n.filePath)
      files.set(n.graphId + ':' + n.filePath, { graphId: n.graphId, filePath: n.filePath });
  return {
    ...coverage,
    target,
    impactedCount: seen.size - 1,
    directCount: byDepthCounts[1] ?? 0,
    indirectCount: seen.size - 1 - (byDepthCounts[1] ?? 0),
    byDepth,
    byDepthCounts,
    hasMore,
    hasMoreFiles: files.size > offset + limit,
    impactedFiles: [...files.values()].slice(offset, offset + limit),
    fileCount: files.size,
  };
}

export async function queryScope(query, kb, b, pin = true) {
  const store = catalog({ query });
  const wide = !b.graphId || b.crossRepository;
  const pinned =
    pin && query.neo4j ? await pinGraphs(query, kb, wide ? undefined : b.graphId) : null;
  const pinnedById =
    pinned &&
    new Map(pinned.map((g) => [g.id, { ...JSON.parse(g.metadata), revision: g.revision }]));
  async function verify(id, rev) {
    const graph = pinnedById ? pinnedById.get(id) : await store.get(kb, id);
    if (!graph) throw new ApiError(404, 'Graph not found');
    if (rev && graph.revision !== rev) throw new ApiError(409, 'Graph changed. Refresh metadata.');
    if (graph.indexVersion !== 1) throw new ApiError(409, 'Rebuild the graph query index');
    return graph;
  }
  const graph = b.graphId && (await verify(b.graphId, b.revision));
  let snapshot = graph?.revision;
  if (wide) {
    const entries =
      pinnedById ||
      new Map(
        (
          await query(
            'SELECT graph_id,revision,metadata FROM cimigraph_graphs WHERE kb_id=? ORDER BY graph_id',
            [kb],
          )
        ).map((r) => [r.graph_id, { ...JSON.parse(r.metadata), revision: r.revision }]),
      );
    snapshot = key(JSON.stringify([...entries].map(([id, r]) => [id, r.revision, r.linkRevision])));
    if ([...entries.values()].some((r) => r.indexVersion !== 1))
      throw new ApiError(409, 'Rebuild the graph query index');
  }
  if (b.snapshot !== undefined && b.snapshot !== snapshot)
    throw new ApiError(409, 'Knowledge base changed. Restart the query.');
  if (pinned) query.graphReads = neoReads(query.neo4j, pinned);
  return { verify, snapshot };
}

async function neighborhood(query, kb, b) {
  // Resolve one anchor before selecting edges. Raw UIDs only identify a node
  // within a graph; identical UIDs across a KB must never join each other's edges.
  const { items, hasMore } = await find(query, kb, { graphId: b.graphId, uid: b.uid }, 1);
  if (hasMore) throw new ApiError(409, 'UID is ambiguous. Specify graphId.');
  const [anchor] = items;
  if (!anchor) throw new ApiError(404, 'Symbol not found');
  const nid = key(anchor.id);
  const limit = b.limit ?? 50;
  const offset = b.offset ?? 0;
  const rows = query.graphReads
    ? await query.graphReads.neighbors(anchor, b.relationTypes, b.includeTests, limit + 1, offset)
    : await query(
        `WITH adjacent AS MATERIALIZED (
       SELECT g.graph_id,g.revision,e.graph_id AS storage,e.rel,e.src,e.dst,e.confidence
       FROM cimigraph_graphs g JOIN cimigraph_edges e ON e.graph_id=g.storage_id
       WHERE g.kb_id=? AND g.graph_id=? AND g.revision=? AND (e.src=? OR e.dst=?)
       ${b.relationTypes ? `AND e.rel IN (${list(b.relationTypes)})` : ''}
     )
     SELECT e.rel,e.src,e.confidence,n.data,e.graph_id,e.revision
     FROM adjacent e
     JOIN cimigraph_nodes n ON n.graph_id=e.storage AND n.nid=CASE WHEN e.src=? THEN e.dst ELSE e.src END
     ${b.includeTests ? '' : 'WHERE n.is_test=0'}
     ORDER BY e.rel,e.src,e.dst,CASE WHEN e.confidence IS NULL THEN 1 ELSE 0 END,e.confidence
     LIMIT ? OFFSET ?`,
        [
          kb,
          anchor.graphId,
          anchor.revision,
          nid,
          nid,
          ...(b.relationTypes ?? []),
          nid,
          limit + 1,
          offset,
        ],
      );
  const truncated = rows.length > limit;
  return {
    anchor,
    edges: rows.slice(0, limit).map((row) => ({
      type: row.rel,
      direction: row.src === nid ? 'out' : 'in',
      node: rowNode(row),
      confidence: row.confidence,
    })),
    truncated,
    nextOffset: truncated && offset + limit <= 100000 ? offset + limit : null,
  };
}

export async function graphQuery(db, kb, op, b, resolveOnly = false) {
  validate(op, b);
  // The snapshot (graph + link revisions across the knowledge base) keys the
  // optional cache and is re-resolved inside the query transaction below: the
  // answer and the snapshot it is cached under always come from one consistent
  // database view, and a concurrent publish retries rather than caching a new
  // result under an old revision (or vice versa).
  const changed = Symbol('knowledge base changed');
  for (let attempt = 0; ; attempt++) {
    const cache = !resolveOnly && queryCache();
    const snapshot = cache && (await db.read((query) => queryScope(query, kb, b, false))).snapshot;
    const cached = cache
      ? stableKey(kb, op === 'neighbors' || op === 'symbols/search' ? op + ':v2' : op, snapshot, b)
      : null;
    if (cached) {
      const hit = await cache.get(cached);
      if (hit) return hit;
    }
    try {
      const result = await db.read(async (query) => {
        const { verify, snapshot: bound } = await queryScope(query, kb, b);
        if (cache && bound !== snapshot) throw changed;
        const base = { knowledgeBaseId: kb, engine: 'projection', snapshot: bound };

        if (op === 'symbols/search') {
          return {
            ...base,
            ...(await find(
              query,
              kb,
              {
                graphId: b.graphId,
                name: text(b.query, 'query'),
                exact: b.exact,
                kind: b.kind,
                filePath: b.filePath,
                excludeTests: !b.includeTests,
              },
              b.limit ?? 30,
              b.offset ?? 0,
            )),
          };
        }
        // Read-only inventory for graph browsing: label/relation totals (W03 first
        // screen), the engine's communities, and one-hop expansion around a
        // known node id (on-demand loading).
        if (op === 'communities') {
          const { items, hasMore } = await find(
            query,
            kb,
            { graphId: b.graphId, kind: 'Community' },
            b.limit ?? 30,
            b.offset ?? 0,
          );
          return {
            ...base,
            hasMore,
            items: items.map(
              ({ graphId, revision, id, name, heuristicLabel, symbolCount, cohesion }) => ({
                graphId,
                revision,
                id,
                name: heuristicLabel ?? name ?? id,
                ...(Number.isFinite(symbolCount) ? { symbolCount } : {}),
                ...(Number.isFinite(cohesion) ? { cohesion } : {}),
              }),
            ),
          };
        }
        if (op === 'summary') {
          const [graphs, labels, relations] = query.graphReads
            ? await query.graphReads.summary()
            : await (async () => {
                const scope = ['g.kb_id=?'],
                  values = [kb];
                if (b.graphId) (scope.push('g.graph_id=?'), values.push(b.graphId));
                const where = scope.join(' AND ');
                const graphs = await query(
                  `SELECT g.graph_id,g.revision,
          (SELECT COUNT(*) FROM cimigraph_nodes n WHERE n.graph_id=g.storage_id) AS nodes,
          (SELECT COUNT(*) FROM cimigraph_edges e WHERE e.graph_id=g.storage_id) AS edges
        FROM cimigraph_graphs g WHERE ${where} ORDER BY g.graph_id`,
                  values,
                );
                const labels = await query(
                  `SELECT n.kind AS k,COUNT(*) AS c FROM cimigraph_nodes n JOIN cimigraph_graphs g ON g.storage_id=n.graph_id
        WHERE ${where} GROUP BY n.kind ORDER BY c DESC`,
                  values,
                );
                const relations = await query(
                  `SELECT e.rel AS r,COUNT(*) AS c FROM cimigraph_edges e JOIN cimigraph_graphs g ON g.storage_id=e.graph_id
        WHERE ${where} GROUP BY e.rel ORDER BY c DESC`,
                  values,
                );
                return [graphs, labels, relations];
              })();
          return {
            ...base,
            graphs: graphs.map((g) => ({
              graphId: g.graph_id,
              revision: g.revision,
              nodes: Number(g.nodes),
              edges: Number(g.edges),
            })),
            labels: Object.fromEntries(labels.map((r) => [r.k, Number(r.c)])),
            relations: Object.fromEntries(relations.map((r) => [r.r, Number(r.c)])),
          };
        }
        if (op === 'neighbors') return { ...base, ...(await neighborhood(query, kb, b)) };
        const trace = op === 'trace';
        const target = await resolve(
          query,
          kb,
          trace
            ? {
                graphId: b.graphId,
                uid: b.fromUid,
                name: b.from,
                filePath: b.fromFile,
                excludeTests: !b.fromUid && !b.includeTests,
              }
            : {
                graphId: b.graphId,
                uid: b.targetUid ?? b.target_uid,
                name: b.target,
                filePath: b.filePath ?? b.file_path,
                kind: b.kind,
                className: b.className,
                excludeTests: !(b.targetUid ?? b.target_uid) && !b.includeTests,
              },
        );
        if (target.status) return { ...base, ...target, field: trace ? 'from' : 'target' };
        if (resolveOnly) return { ...base, target };
        const direction = b.direction ?? (trace ? 'downstream' : 'upstream');
        const types = b.relationTypes ?? (trace ? ['CALLS'] : defaultTypes);
        if (trace) {
          const id = b.toGraphId ?? target.graphId;
          if (id !== target.graphId) {
            check(b.crossRepository, 'Enable crossRepository');
            await verify(id);
          }
          const end = await resolve(query, kb, {
            graphId: id,
            name: b.to,
            uid: b.toUid,
            filePath: b.toFile,
            excludeTests: !b.toUid && !b.includeTests,
          });
          if (end.status) return { ...base, ...end, field: 'to' };
          return {
            ...base,
            from: target,
            to: end,
            ...(await walk(query, kb, b, target, direction, types, b.maxDepth ?? 5, end)),
          };
        }
        if (op === 'context')
          return {
            ...base,
            target,
            upstream: await walk(query, kb, b, target, 'upstream', types, 1),
            downstream: await walk(query, kb, b, target, 'downstream', types, 1),
          };
        const impact = op === 'impact';
        return {
          ...base,
          ...(await walk(
            query,
            kb,
            b,
            target,
            impact ? direction : op === 'callers' ? 'upstream' : 'downstream',
            impact ? types : ['CALLS'],
            impact ? (b.maxDepth ?? 3) : 1,
          )),
        };
      });
      if (cached) await cache.set(cached, result);
      return result;
    } catch (error) {
      if (error !== changed && !(db.neo4j && error.code === '40001')) throw error;
      // A publish raced the query twice in a row — surface it instead of looping.
      if (attempt >= 2) throw new ApiError(409, 'Knowledge base changed. Restart the query.');
    }
  }
}
