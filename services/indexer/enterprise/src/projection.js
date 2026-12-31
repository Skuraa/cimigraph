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
