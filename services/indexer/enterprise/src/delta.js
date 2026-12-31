// Compare the full export, including cross-file effects and deletions. Keep a
// bounded patch in memory. Large or reordered exports spill to a new version.
import { ApiError } from './api-error.js';
import { key, project } from './projection.js';

function difference(changes) {
  const counts = new Map();
  function count(payload, weight) {
    if (!payload) return;
    for (const item of JSON.parse(payload)) {
      const record = JSON.stringify(item);
      counts.set(record, (counts.get(record) ?? 0) + weight);
    }
  }
  for (const { before, after } of changes.values()) {
    count(before, -1);
    count(after, 1);
  }
  const insert = [],
    remove = [];
  for (const [record, n] of counts) {
    for (let i = 0; i < Math.abs(n); i++) (n > 0 ? insert : remove).push(JSON.parse(record));
  }
  return { insert, remove };
}

export function deltaWriter(db, old, fromIndex, stage) {
  const meta = old && JSON.parse(old.metadata);
  let enabled = meta?.indexVersion === 1 && meta.lineBase === (fromIndex ? 0 : 1);
  let bytes = 0;
  const changes = new Map();
  async function prior(page) {
    if (page >= meta.pages) return null;
    const [row] = await db.query(
      `SELECT payload FROM cimigraph_pages p JOIN cimigraph_graphs g ON g.storage_id=p.graph_id
      WHERE g.storage_id=? AND g.revision=? AND p.page=?`,
      [old.storage_id, old.revision, page],
    );
    if (!row) throw new ApiError(412, 'Graph revision conflict');
    return row.payload;
  }
  async function spill(pages) {
    enabled = false;
    for (let page = 0; page < pages; page++)
      await stage(page, changes.get(page)?.after ?? (await prior(page)));
    changes.clear();
  }
  async function compare(page, after, pages) {
    const before = await prior(page);
    if (before === after) return;
    changes.set(page, { before, after });
    bytes += Buffer.byteLength(before ?? '') + Buffer.byteLength(after ?? '');
    if (changes.size > 8 || bytes > 4 * 1024 * 1024) await spill(pages);
  }
  return {
    async write(page, payload) {
      if (!enabled) return stage(page, payload);
      await compare(page, payload, page + 1);
    },
    async finish(pages) {
      if (!enabled) return;
      if (meta.pages - pages > 8) return spill(pages);
      for (let page = pages; enabled && page < meta.pages; page++) await compare(page, null, pages);
      if (!enabled) return;
      const { insert, remove } = difference(changes);
      if (insert.length + remove.length > 128) return spill(pages);
      const storage = old.storage_id;
      return {
        storage,
        async apply(q) {
          // Called only inside the conditional revision update transaction.
          // Preserve multiplicity even for equal parallel CALLS edges.
          const rid = db.driver === 'postgres' ? 'ctid' : 'rowid';
          for (const { type, data: d } of remove) {
            const deleted =
              type === 'node'
                ? await q('DELETE FROM cimigraph_nodes WHERE graph_id=? AND nid=? RETURNING nid', [
                    storage,
                    key(d.id),
                  ])
                : await q(
                    `DELETE FROM cimigraph_edges WHERE ${rid}=(SELECT ${rid} FROM cimigraph_edges
                WHERE graph_id=? AND src=? AND dst=? AND rel=? AND confidence IS NOT DISTINCT FROM CAST(? AS REAL) LIMIT 1) RETURNING src`,
                    [
                      storage,
                      key(d.sourceId),
                      key(d.targetId),
                      d.type,
                      Number.isFinite(d.confidence) ? d.confidence : null,
                    ],
                  );
            if (deleted.length !== 1)
              throw new ApiError(409, 'Inconsistent projection. Rebuild the graph query index');
          }
          await project(q, storage, insert, fromIndex);
          for (const [page, { after }] of changes) {
            if (after === null)
              await q('DELETE FROM cimigraph_pages WHERE graph_id=? AND page=?', [storage, page]);
            else
              await q(
                `INSERT INTO cimigraph_pages(graph_id,page,payload) VALUES (?,?,?)
              ON CONFLICT(graph_id,page) DO UPDATE SET payload=excluded.payload`,
                [storage, page, after],
              );
          }
        },
      };
    },
  };
}
