import { clearProjection, project } from './projection.js';
import { randomUUID } from 'node:crypto';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function identifier(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(value)) {
    throw new ApiError(400, 'Invalid identifier');
  }
  return value;
}

function describe(row) {
  return {
    knowledgeBaseId: row.kb_id,
    graphId: row.graph_id,
    revision: row.revision,
    ...JSON.parse(row.metadata),
  };
}

export function catalog(db) {
  return {
    async list(kb, after = '', limit = 50) {
      const rows = await db.query(
        'SELECT * FROM cimigraph_graphs WHERE kb_id=? AND graph_id>? ORDER BY graph_id LIMIT ?',
        [kb, after, limit + 1],
      );
      const items = rows.slice(0, limit).map(describe);
      return { knowledgeBaseId: kb, items, nextCursor: rows.length > limit ? items.at(-1).graphId : null };
    },
    async get(kb, id) {
      const [row] = await db.query('SELECT * FROM cimigraph_graphs WHERE kb_id=? AND graph_id=?', [kb, id]);
      if (!row) throw new ApiError(404, 'Graph not found');
      return describe(row);
    },
    async page(kb, id, revision, page) {
      // One statement, one MVCC snapshot. Never mix versions during pagination.
      const [row] = await db.query(
        `SELECT g.revision,p.payload FROM cimigraph_graphs g
        LEFT JOIN cimigraph_pages p ON p.graph_id=g.graph_id AND p.page=?
        WHERE g.kb_id=? AND g.graph_id=?`,
        [page, kb, id],
      );
      if (!row) throw new ApiError(404, 'Graph not found');
      if (row.revision !== revision) throw new ApiError(409, 'Graph changed. Refresh metadata.');
      if (!row.payload) throw new ApiError(404, 'Page not found');
      return row.payload;
    },
    async remove(kb, id, revision) {
      const rows = await db.query(
        'DELETE FROM cimigraph_graphs WHERE kb_id=? AND graph_id=? AND revision=? RETURNING graph_id',
        [kb, id, revision],
      );
      if (!rows.length) throw new ApiError(412, 'Graph missing or revision changed');
    },
    async publish(kb, id, info, records, expectedRevision, { snapshotId, fromIndex = false } = {}) {
      identifier(kb);
      identifier(id);
      const { name, lastCommit = '', indexedAt = new Date().toISOString() } = info;
      if (
        typeof name !== 'string' ||
        !name.trim() ||
        name.length > 256 ||
        typeof lastCommit !== 'string' ||
        !/^[a-f0-9]{0,64}$/i.test(lastCommit) ||
        typeof indexedAt !== 'string' ||
        !Number.isFinite(Date.parse(indexedAt))
      ) {
        throw new ApiError(400, 'Invalid graph metadata');
      }
      const revision = randomUUID();
      return db.transaction(async (query) => {
        // New IDs are globally unique. The conditional update checks ownership
        // and serializes concurrent publishers before touching the old graph.
        const rows = expectedRevision
          ? await query(
              `UPDATE cimigraph_graphs SET revision=?
            WHERE graph_id=? AND kb_id=? AND revision=? RETURNING graph_id`,
              [revision, id, kb, expectedRevision],
            )
          : await query(
              `INSERT INTO cimigraph_graphs(graph_id,kb_id,revision,metadata) VALUES (?,?,?,?)
            ON CONFLICT(graph_id) DO NOTHING RETURNING graph_id`,
              [id, kb, revision, '{}'],
            );
        if (!rows.length) throw new ApiError(expectedRevision ? 412 : 409, 'Graph ID or revision conflict');
        if (expectedRevision) await clearProjection(query, id);
        if (expectedRevision) await query('DELETE FROM cimigraph_pages WHERE graph_id=?', [id]);

        const stats = { nodes: 0, edges: 0 };
        for (const key of ['files', 'communities', 'processes', 'embeddings']) {
          const count = info.stats?.[key];
          if (Number.isSafeInteger(count) && count >= 0) stats[key] = count;
        }
        let pages = 0,
          bytes = 0,
          chunk = [];
        async function flush() {
          await project(
            query,
            id,
            chunk.map((json) => JSON.parse(json)),
            fromIndex,
          );
          await query('INSERT INTO cimigraph_pages(graph_id,page,payload) VALUES (?,?,?)', [
            id,
            pages++,
            '[' + chunk.join(',') + ']',
          ]);
          bytes = 0;
          chunk = [];
        }
        for await (const record of records) {
          const { type, data } = record ?? {};
          const valid = (str) => typeof str === 'string' && str.length > 0 && !str.includes('\0');
          if (type === 'node' && valid(data?.id) && valid(data.label)) {
            for (const field of ['name', 'className', 'filePath']) {
              const value = data.properties?.[field] ?? data[field];
              if (value != null && (typeof value !== 'string' || value.includes('\0')))
                throw new ApiError(400, 'Invalid ' + field);
            }
            stats.nodes++;
          } else if (
            type === 'relationship' &&
            valid(data?.type) &&
            valid(data.sourceId) &&
            valid(data.targetId)
          )
            stats.edges++;
          else throw new ApiError(400, 'Invalid graph record');
          const json = JSON.stringify({ type, data });
          bytes += Buffer.byteLength(json);
          chunk.push(json);
          if (chunk.length >= 500 || bytes >= 512 * 1024) await flush();
        }
        if (chunk.length) await flush();
        if (!stats.nodes) throw new ApiError(400, 'Empty graph');
        for (const key of ['nodes', 'edges']) {
          if (info.stats?.[key] !== undefined && info.stats[key] !== stats[key]) {
            throw new ApiError(400, 'Graph record count mismatch: ' + key);
          }
        }
        const metadata = {
          name,
          lastCommit,
          indexedAt: new Date(indexedAt).toISOString(),
          stats,
          pages,
          indexVersion: 1,
          lineBase: fromIndex ? 0 : 1,
          ...(snapshotId ? { snapshotId } : {}),
        };
        await query('UPDATE cimigraph_graphs SET metadata=? WHERE graph_id=? AND kb_id=?', [
          JSON.stringify(metadata),
          id,
          kb,
        ]);
        return { knowledgeBaseId: kb, graphId: id, revision, ...metadata };
      });
    },
  };
}
