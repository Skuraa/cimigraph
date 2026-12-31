import neo4j from 'neo4j-driver';
import { ApiError } from './api-error.js';
import { key, projectionRows } from './projection.js';

const edgeRows = (edges) =>
  edges.map(([, src, dst, rel, confidence]) => ({ src, dst, rel, confidence }));
const createEdges = `CALL {
  UNWIND $edges AS row
  MATCH (s:CimiNode {storage:$storage,nid:row.src}), (d:CimiNode {storage:$storage,nid:row.dst})
  CREATE (s)-[e:CIMI_EDGE {storage:$storage,rel:row.rel}]->(d)
  SET e.confidence=row.confidence RETURN count(e) AS count
}`;

export async function openNeo4j(env) {
  if (!env.CIMIGRAPH_GRAPH_BACKEND || env.CIMIGRAPH_GRAPH_BACKEND === 'sql') return;
  if (
    env.CIMIGRAPH_GRAPH_BACKEND !== 'neo4j' ||
    !env.CIMIGRAPH_NEO4J_URL ||
    !env.CIMIGRAPH_NEO4J_PASSWORD
  )
    throw new Error('Set CIMIGRAPH_GRAPH_BACKEND=neo4j with its URL and password');
  const driver = neo4j.driver(
    env.CIMIGRAPH_NEO4J_URL,
    neo4j.auth.basic('neo4j', env.CIMIGRAPH_NEO4J_PASSWORD),
    {
      disableLosslessIntegers: true,
      connectionAcquisitionTimeout: 5000,
      maxTransactionRetryTime: 0,
    },
  );
  async function run(cypher, params = {}, write = false) {
    const session = driver.session({
      database: env.CIMIGRAPH_NEO4J_DATABASE || 'neo4j',
      defaultAccessMode: write ? neo4j.session.WRITE : neo4j.session.READ,
    });
    try {
      const result = await session.run(cypher, params, { timeout: 20000 });
      return result.records.map((r) => r.toObject());
    } catch (error) {
      if (neo4j.isRetriableError(error)) {
        const unavailable = new ApiError(503, 'Graph storage unavailable. Retry shortly.');
        unavailable.cause = error;
        unavailable.code = 'GRAPH_STORAGE_UNAVAILABLE';
        throw unavailable;
      }
      throw error;
    } finally {
      await session.close();
    }
  }
  const page = async (storage, index) => {
    const [row] = await run(
      'MATCH (p:CimiPage {storage:$storage, page:$page}) RETURN p.payload AS payload',
      { storage, page: neo4j.int(index) },
    );
    return row?.payload;
  };
  return {
    run,
    close: () => driver.close(),
    async ready() {
      await run('RETURN 1');
    },
    async migrate() {
      await run(
        'CREATE CONSTRAINT cimi_node IF NOT EXISTS FOR (n:CimiNode) REQUIRE (n.storage,n.nid) IS UNIQUE',
        {},
        true,
      );
      await run(
        'CREATE CONSTRAINT cimi_page IF NOT EXISTS FOR (p:CimiPage) REQUIRE (p.storage,p.page) IS UNIQUE',
        {},
        true,
      );
      await run(
        'CREATE INDEX cimi_term IF NOT EXISTS FOR (n:CimiNode) ON (n.storage,n.term)',
        {},
        true,
      );
      await run(
        'CREATE INDEX cimi_edge_version IF NOT EXISTS FOR ()-[e:CIMI_EDGE]-() ON (e.storage)',
        {},
        true,
      );
      await run('CREATE TEXT INDEX cimi_name IF NOT EXISTS FOR (n:CimiNode) ON (n.name)', {}, true);
      await run('CALL db.awaitIndexes(20)', {}, true);
    },
    page,
    async stage(storage, index, payload, fromIndex) {
      const { nodes, edges } = projectionRows(storage, JSON.parse(payload), fromIndex);
      const rows = nodes.map(([, nid, name, path, owner, term, kind, test, data]) => ({
        nid,
        name,
        path,
        owner,
        term,
        kind,
        test: Boolean(test),
        data,
      }));
      // The native exporter emits every node before its relationships. HTTP
      // uploads may interleave them, so resolve those endpoints in a later pass.
      const [{ count }] = await run(
        `CREATE (:CimiPage {storage:$storage,page:$page,payload:$payload})
         FOREACH (row IN $rows | CREATE (n:CimiNode) SET n = row, n.storage = $storage)
         WITH 1 AS staged
         ${createEdges} RETURN count`,
        { storage, page: neo4j.int(index), payload, rows, edges: fromIndex ? edgeRows(edges) : [] },
        true,
      );
      if (fromIndex && count !== edges.length)
        throw new ApiError(400, 'Unknown relationship endpoint');
    },
    async attachEdges(storage, index) {
      const { edges } = projectionRows(storage, JSON.parse(await page(storage, index)));
      if (!edges.length) return;
      const [{ count }] = await run(
        `${createEdges} RETURN count`,
        { storage, edges: edgeRows(edges) },
        true,
      );
      if (count !== edges.length) throw new ApiError(400, 'Unknown relationship endpoint');
    },
    async validate(storage, pages, stats) {
      const [counts] = await run(
        `CALL { MATCH (n:CimiNode {storage:$storage}) RETURN count(n) AS nodes }
         CALL { MATCH ()-[e:CIMI_EDGE {storage:$storage}]->() RETURN count(e) AS edges }
         CALL { MATCH (p:CimiPage {storage:$storage}) RETURN count(p) AS pages }
         RETURN nodes,edges,pages`,
        { storage },
      );
      if (counts.nodes !== stats.nodes || counts.edges !== stats.edges || counts.pages !== pages)
        throw new ApiError(400, 'Graph record count mismatch');
    },
    async collect(storage) {
      for (const [match, variable, limit] of [
        ['()-[r:CIMI_EDGE {storage:$storage}]->()', 'r', 5000],
        ['(n:CimiNode {storage:$storage})', 'n', 5000],
        ['(p:CimiPage {storage:$storage})', 'p', 32],
      ]) {
        const [{ count }] = await run(
          `MATCH ${match} WITH ${variable} LIMIT ${limit} DELETE ${variable} RETURN count(*) AS count`,
          { storage },
          true,
        );
        if (count) return true;
      }
      return false;
    },
  };
}

// A transaction-scoped row lock pins the looked-up versions against the GC's
// FOR UPDATE. Retirement can still set expires (a non-key column).
export async function pinGraphs(query, kb, graphId) {
  const graphs = await query(
    `SELECT g.graph_id AS id,g.revision,v.storage_id AS storage,v.backend,g.metadata
     FROM cimigraph_graphs g JOIN cimigraph_versions v ON v.storage_id=g.storage_id
     WHERE g.kb_id=? ${graphId ? 'AND g.graph_id=?' : ''}
     ORDER BY g.graph_id FOR KEY SHARE OF v`,
    graphId ? [kb, graphId] : [kb],
  );
  if (graphs.some((g) => g.backend !== 'neo4j'))
    throw new ApiError(409, 'Rebuild the graph query index');
  return graphs;
}

const output = 'g.id AS graph_id,g.revision AS revision,n.data AS data';
const scope = 'UNWIND $graphs AS g';
const int = neo4j.int;

export function neoReads(neo, graphs) {
  const scopeGraphs = graphs.map(({ id, revision, storage }) => ({ id, revision, storage }));
  const run = (cypher, params) => neo.run(cypher, { graphs: scopeGraphs, ...params });
  return {
    find(criteria, limit, offset) {
      const { graphId, uid, name, kind, filePath, className, exact, excludeTests } = criteria;
      const filters = [];
      const params = { limit: int(limit), offset: int(offset) };
      if (graphId) params.graphId = graphId;
      function filter(clause, param, value) {
        filters.push(clause);
        params[param] = value;
      }
      if (uid) filter('n.nid=$uid', 'uid', key(uid));
      if (name && exact) filter('n.term=$name', 'name', key(name.toLowerCase()));
      if (name && !exact) filter('n.name CONTAINS $name', 'name', name.toLowerCase());
      if (kind) filter('n.kind=$kind', 'kind', kind);
      if (filePath) filter('n.path=$path', 'path', key(filePath));
      if (className) filter('n.owner=$owner', 'owner', key(className));
      if (excludeTests) filters.push('NOT n.test');
      return run(
        `${scope} ${graphId ? 'WITH g WHERE g.id=$graphId' : ''}
         MATCH (n:CimiNode {storage:g.storage}) ${name && !exact ? 'USING TEXT INDEX n:CimiNode(name)' : ''} ${filters.length ? 'WHERE ' + filters.join(' AND ') : ''}
         RETURN ${output} ORDER BY n.name,g.id,n.nid SKIP $offset LIMIT $limit`,
        params,
      );
    },
    neighbors(anchor, types, tests, limit, offset) {
      return run(
        `${scope} WITH g WHERE g.id=$id AND g.revision=$revision
         MATCH (a:CimiNode {storage:g.storage,nid:$uid})-[e:CIMI_EDGE]-(n:CimiNode)
         WHERE ($tests OR NOT n.test) AND ($types IS NULL OR e.rel IN $types)
         RETURN ${output}, e.rel AS rel, startNode(e).nid AS src, e.confidence AS confidence
         ORDER BY e.rel,src,endNode(e).nid,e.confidence IS NULL,e.confidence SKIP $offset LIMIT $limit`,
        {
          id: anchor.graphId,
          revision: anchor.revision,
          uid: key(anchor.id),
          types: types ?? null,
          tests: !!tests,
          limit: int(limit),
          offset: int(offset),
        },
      );
    },
    expand(id, ids, up, types, b, after, limit) {
      return run(
        `${scope} WITH g WHERE g.id=$id UNWIND $ids AS uid
         MATCH (p:CimiNode {storage:g.storage,nid:uid})${up ? '<-[e:CIMI_EDGE]-' : '-[e:CIMI_EDGE]->'}(n:CimiNode)
         WHERE e.rel IN $types AND coalesce(e.confidence,1.0)>=$confidence
           AND ($tests OR NOT n.test) AND ($after IS NULL OR n.nid>$after)
         RETURN ${output}, n.nid AS nid, p.nid AS parent, e.rel AS rel, e.confidence AS confidence
         ORDER BY nid,rel,parent,confidence IS NOT NULL,confidence DESC LIMIT $limit`,
        {
          id,
          ids,
          types,
          tests: !!b.includeTests,
          confidence: b.minConfidence ?? 0,
          after: after ?? null,
          limit: int(limit),
        },
      );
    },
    async linkEndpoints(links) {
      if (!links.length) return links;
      const rows = await run(
        `UNWIND $links AS link
         WITH link, head([g IN $graphs WHERE g.id=link.graph_id]) AS g
         OPTIONAL MATCH (n:CimiNode {storage:g.storage,nid:link.endpoint})
         RETURN link.index AS index,n.data AS data,n.test AS is_test`,
        { links: links.map(({ graph_id, endpoint }, index) => ({ graph_id, endpoint, index })) },
      );
      for (const { index, ...fields } of rows) Object.assign(links[index], fields);
      return links;
    },
    async summary() {
      const totals = await run(
        `${scope} CALL { WITH g MATCH (n:CimiNode {storage:g.storage}) RETURN count(n) AS nodes }
         CALL { WITH g MATCH ()-[e:CIMI_EDGE {storage:g.storage}]->() RETURN count(e) AS edges }
         RETURN g.id AS graph_id,g.revision AS revision,nodes,edges ORDER BY graph_id`,
      );
      const labels = await run(
        `${scope} MATCH (n:CimiNode {storage:g.storage}) RETURN n.kind AS k,count(*) AS c ORDER BY c DESC`,
      );
      const relations = await run(
        `${scope} MATCH ()-[e:CIMI_EDGE {storage:g.storage}]->() RETURN e.rel AS r,count(*) AS c ORDER BY c DESC`,
      );
      return [totals, labels, relations];
    },
  };
}
