import { createHash } from 'node:crypto';

// Use fixed width keys for generated UIDs that can exceed PostgreSQL index tuple limits.
export const key = (id) => createHash('sha256').update(id).digest('hex');
export function testFile(path) {
  const normalized = path.replaceAll('\\', '/');
  return (
    /(^|\/)(__tests__|__mocks__|tests?|testing|specs?|uitests)(\/|$)|[._-](test|spec)\.|(^|\/)(test_|conftest\.)/i.test(
      normalized,
    ) || /(Tests?|Spec)\.[^.]+$/.test(normalized)
  );
}

export async function createProjection(query) {
  await query(`CREATE TABLE IF NOT EXISTS cimigraph_nodes (
    graph_id TEXT NOT NULL REFERENCES cimigraph_versions(storage_id) ON DELETE CASCADE,
    nid TEXT NOT NULL, search_name TEXT NOT NULL, path_key TEXT NOT NULL, owner_key TEXT NOT NULL, term TEXT NOT NULL, kind TEXT NOT NULL, is_test INTEGER NOT NULL,
    data TEXT NOT NULL, PRIMARY KEY(graph_id,nid))`);
  await query('CREATE INDEX IF NOT EXISTS cimigraph_term ON cimigraph_nodes(term,graph_id)');
  await query(`CREATE TABLE IF NOT EXISTS cimigraph_edges (
    graph_id TEXT NOT NULL REFERENCES cimigraph_versions(storage_id) ON DELETE CASCADE,
    src TEXT NOT NULL, dst TEXT NOT NULL, rel TEXT NOT NULL, confidence REAL)`);
  for (const col of ['src', 'dst'])
    await query(
      `CREATE INDEX IF NOT EXISTS cimigraph_edges_${col} ON cimigraph_edges(graph_id,${col},rel)`,
    );
  await query(`CREATE TABLE IF NOT EXISTS cimigraph_links (
    consumer TEXT NOT NULL REFERENCES cimigraph_graphs(graph_id) ON DELETE CASCADE,
    provider TEXT NOT NULL REFERENCES cimigraph_graphs(graph_id) ON DELETE CASCADE,
    consumer_revision TEXT NOT NULL, provider_revision TEXT NOT NULL,
    src TEXT NOT NULL, dst TEXT NOT NULL, contract TEXT NOT NULL,
    PRIMARY KEY(consumer,src,provider,dst))`);
  await query('CREATE INDEX IF NOT EXISTS cimigraph_provider ON cimigraph_links(provider,dst)');
}

export async function clearProjection(query, id) {
  for (const table of ['edges', 'nodes'])
    await query('DELETE FROM cimigraph_' + table + ' WHERE graph_id=?', [id]);
}

export async function batch(query, table, rows) {
  if (!rows.length) return;
  const tuple = '(' + rows[0].map(() => '?').join(',') + ')';
  await query(
    'INSERT INTO cimigraph_' + table + ' VALUES ' + rows.map(() => tuple).join(','),
    rows.flat(),
  );
}

export function projectionRows(graph, records, fromIndex = false) {
  const nodes = [],
    edges = [];
  for (const { type, data: d } of records) {
    if (type === 'node') {
      const p = d.properties || {};
      const name = String(p.name || d.name || p.heuristicLabel || d.heuristicLabel || d.id),
        filePath = String(p.filePath || d.filePath || '');
      const line = (v) => (Number.isSafeInteger(v) ? v + (fromIndex ? 1 : 0) : undefined);
      // Communities keep their engine attributes so the read API can list
      // them with names and sizes instead of opaque ids.
      const community =
        d.label === 'Community'
          ? {
              ...((p.heuristicLabel ?? d.heuristicLabel)
                ? { heuristicLabel: String(p.heuristicLabel ?? d.heuristicLabel) }
                : {}),
              ...(Number.isFinite(p.symbolCount ?? d.symbolCount)
                ? { symbolCount: p.symbolCount ?? d.symbolCount }
                : {}),
              ...(Number.isFinite(p.cohesion ?? d.cohesion)
                ? { cohesion: p.cohesion ?? d.cohesion }
                : {}),
            }
          : {};
      const node = {
        id: d.id,
        name,
        kind: d.label,
        filePath,
        startLine: line(p.startLine ?? d.startLine),
        endLine: line(p.endLine ?? d.endLine),
        className:
          p.className ??
          d.className ??
          (d.label === 'Method' ? d.id.split(':').at(-1).split('.').at(-2) : undefined),
        ...community,
      };
      nodes.push([
        graph,
        key(d.id),
        name.toLowerCase(),
        key(filePath),
        key(String(node.className || '')),
        key(name.toLowerCase()),
        d.label,
        testFile(filePath) ? 1 : 0,
        JSON.stringify(node),
      ]);
    } else {
      edges.push([
        graph,
        key(d.sourceId),
        key(d.targetId),
        d.type,
        Number.isFinite(d.confidence) ? d.confidence : null,
      ]);
    }
  }
  return { nodes, edges };
}

export async function project(query, graph, records, fromIndex) {
  const { nodes, edges } = projectionRows(graph, records, fromIndex);
  await batch(query, 'nodes', nodes);
  await batch(query, 'edges', edges);
}

// Upgrade legacy page-only graphs without issuing a new publication or touching other graphs.
export async function backfill(db) {
  const rows = await db.query('SELECT graph_id,metadata FROM cimigraph_graphs');
  for (const r of rows) {
    if (JSON.parse(r.metadata).indexVersion === 1) continue;
    await db.transaction(async (query) => {
      const [row] = await query(
        'SELECT metadata,storage_id FROM cimigraph_graphs WHERE graph_id=?' +
          (db.driver === 'postgres' ? ' FOR UPDATE' : ''),
        [r.graph_id],
      );
      if (!row) return;
      const meta = JSON.parse(row.metadata);
      if (meta.indexVersion === 1) return;
      await clearProjection(query, row.storage_id);
      for (let i = 0; i < meta.pages; i++) {
        const [page] = await query(
          'SELECT payload FROM cimigraph_pages WHERE graph_id=? AND page=?',
          [row.storage_id, i],
        );
        await project(query, row.storage_id, JSON.parse(page.payload), meta.lineBase === 0);
      }
      await query('UPDATE cimigraph_graphs SET metadata=? WHERE graph_id=?', [
        JSON.stringify({ ...meta, indexVersion: 1 }),
        r.graph_id,
      ]);
    });
  }
}
