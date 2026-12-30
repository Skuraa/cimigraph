import { deltaWriter } from './delta.js';
import { touchVersion, retireVersion } from './versions.js';
import { dbTime, lockGraph, retireSnapshot } from './index-queue.js';
import { project } from './projection.js';
import { pinGraphs } from './neo4j.js';
import { randomUUID } from 'node:crypto';

import { ApiError, identifier } from './api-error.js';
export { ApiError, identifier };

function indexedPath(data) {
  const path = data.properties?.filePath ?? data.filePath;
  return typeof path === 'string' &&
    path.split('/').every((part) => part && part !== '.' && part !== '..')
    ? path
    : null;
}

function describe(row) {
  const metadata = JSON.parse(row.metadata);
  delete metadata.fileManifest;
  return {
    knowledgeBaseId: row.kb_id,
    graphId: row.graph_id,
    revision: row.revision,
    ...metadata,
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
      return {
        knowledgeBaseId: kb,
        items,
        nextCursor: rows.length > limit ? items.at(-1).graphId : null,
      };
    },
    async get(kb, id) {
      const [row] = await db.query('SELECT * FROM cimigraph_graphs WHERE kb_id=? AND graph_id=?', [
        kb,
        id,
      ]);
      if (!row) throw new ApiError(404, 'Graph not found');
      return describe(row);
    },
    async page(kb, id, revision, page) {
      if (db.neo4j) {
        for (let attempt = 0; ; attempt++) {
          try {
            return await db.read(async (query) => {
              const [graph] = await pinGraphs(query, kb, id);
              if (!graph) throw new ApiError(404, 'Graph not found');
              if (graph.revision !== revision)
                throw new ApiError(409, 'Graph changed. Refresh metadata.');
              const payload = await db.neo4j.page(graph.storage, page);
              if (!payload) throw new ApiError(404, 'Page not found');
              return payload;
            });
          } catch (error) {
            if (error.code !== '40001') throw error;
            if (attempt >= 2) throw new ApiError(409, 'Graph changed. Refresh metadata.');
          }
        }
      }
      // One statement, one MVCC snapshot. Never mix versions during pagination.
      const [row] = await db.query(
        `SELECT g.revision,p.payload FROM cimigraph_graphs g
        LEFT JOIN cimigraph_pages p ON p.graph_id=g.storage_id AND p.page=?
        WHERE g.kb_id=? AND g.graph_id=?`,
        [page, kb, id],
      );
      if (!row) throw new ApiError(404, 'Graph not found');
      if (row.revision !== revision) throw new ApiError(409, 'Graph changed. Refresh metadata.');
      if (!row.payload) throw new ApiError(404, 'Page not found');
      return row.payload;
    },
    async tree(kb, id, revision, path, offset, limit, search) {
      const [row] = await db.query(
        'SELECT revision,metadata FROM cimigraph_graphs WHERE kb_id=? AND graph_id=?',
        [kb, id],
      );
      if (!row) throw new ApiError(404, 'Graph not found');
      if (row.revision !== revision) throw new ApiError(409, 'Graph changed. Refresh metadata.');
      const metadata = JSON.parse(row.metadata);
      let manifest = metadata.fileManifest;
      if (!manifest) {
        const files = new Set();
        for (let page = 0; page < metadata.pages; page++) {
          for (const { type, data } of JSON.parse(await this.page(kb, id, revision, page))) {
            const file = type === 'node' && indexedPath(data);
            if (file) files.add(file);
          }
        }
        manifest = { complete: false, paths: [...files] };
      }
      const entries = new Map();
      const prefix = path ? path + '/' : '';
      for (const file of manifest.paths) {
        if (search) {
          if (file.toLowerCase().includes(search)) entries.set(file, 'file');
          continue;
        }
        if (!file.startsWith(prefix)) continue;
        const rest = file.slice(prefix.length);
        const slash = rest.indexOf('/');
        if (rest)
          entries.set(
            slash < 0 ? file : prefix + rest.slice(0, slash),
            slash < 0 ? 'file' : 'directory',
          );
      }
      const ordered = [...entries.keys()].sort();
      return {
        revision,
        complete: manifest.complete,
        items: ordered
          .slice(offset, offset + limit)
          .map((path) => ({ path, type: entries.get(path) })),
        nextOffset: offset + limit < ordered.length ? offset + limit : null,
      };
    },
    async remove(kb, id, revision) {
      return db.transaction(async (query) => {
        await lockGraph(db, query, id);
        if (
          (
            await query('SELECT graph_id FROM cimigraph_sources WHERE graph_id=? AND kb_id=?', [
              id,
              kb,
            ])
          ).length
        )
          throw new ApiError(409, 'Unbind the source before deleting the graph');
        const rows = await query(
          'DELETE FROM cimigraph_graphs WHERE kb_id=? AND graph_id=? AND revision=? RETURNING metadata,storage_id',
          [kb, id, revision],
        );
        if (!rows.length) throw new ApiError(412, 'Graph missing or revision changed');
        await retireVersion(db, query, rows[0].storage_id);
        const meta = JSON.parse(rows[0].metadata);
        if (meta.snapshotId) await retireSnapshot(db, query, meta.snapshotId);
      });
    },
    async publish(
      kb,
      id,
      info,
      records,
      expectedRevision,
      { snapshotId, fromIndex = false, sourceId, onPublish, timings, trackedPaths } = {},
    ) {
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
      const storage = '@' + revision;
      async function checkBinding(query) {
        const [binding] = await query(
          'SELECT kb_id,source_id FROM cimigraph_sources WHERE graph_id=?',
          [id],
        );
        if (binding?.source_id !== sourceId || (binding && binding.kb_id !== kb))
          throw new ApiError(409, 'Source binding conflict');
        const [old] = await query(
          'SELECT kb_id,revision,metadata,storage_id FROM cimigraph_graphs WHERE graph_id=?',
          [id],
        );
        if (expectedRevision ? old?.kb_id !== kb || old.revision !== expectedRevision : old)
          throw new ApiError(expectedRevision ? 412 : 409, 'Graph ID or revision conflict');
        return old;
      }
      let started = performance.now();
      const previous = await checkBinding(db.query);
      let staged = false;
      const neo = db.neo4j;
      async function stage(page, payload) {
        if (!staged)
          await db.query(
            `INSERT INTO cimigraph_versions(storage_id,expires,backend) VALUES (?,${dbTime(db)}+3600000,?)`,
            [storage, neo ? 'neo4j' : 'sql'],
          );
        staged = true;
        await db.transaction(async (query) => {
          await touchVersion(db, query, storage);
          if (neo) return neo.stage(storage, page, payload, fromIndex);
          await project(query, storage, JSON.parse(payload), fromIndex);
          await query('INSERT INTO cimigraph_pages(graph_id,page,payload) VALUES (?,?,?)', [
            storage,
            page,
            payload,
          ]);
        });
      }
      const writer = neo ? null : deltaWriter(db, previous, fromIndex, stage);
      try {
        const stats = { nodes: 0, edges: 0 };
        for (const key of ['files', 'communities', 'processes', 'embeddings']) {
          const count = info.stats?.[key];
          if (Number.isSafeInteger(count) && count >= 0) stats[key] = count;
        }
        let pages = 0,
          bytes = 0,
          chunk = [];
        async function flush() {
          const before = performance.now();
          await (writer ? writer.write : stage)(pages++, '[' + chunk.join(',') + ']');
          if (timings) timings.importMs = (timings.importMs ?? 0) + performance.now() - before;
          bytes = 0;
          chunk = [];
        }
        const indexedPaths = new Set();
        for await (const record of records) {
          const { type, data } = record ?? {};
          const valid = (str) => typeof str === 'string' && str.length > 0 && !str.includes('\0');
          if (type === 'node' && valid(data?.id) && valid(data.label)) {
            for (const field of ['name', 'className', 'filePath']) {
              const value = data.properties?.[field] ?? data[field];
              if (value != null && (typeof value !== 'string' || value.includes('\0')))
                throw new ApiError(400, 'Invalid ' + field);
            }
            const path = indexedPath(data);
            if (path) indexedPaths.add(path);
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
        if (timings) timings.exportMs = performance.now() - started - (timings.importMs ?? 0);
        started = performance.now();
        if (neo) {
          for (let page = 0; !fromIndex && page < pages; page++) {
            await db.transaction(async (query) => {
              await touchVersion(db, query, storage);
              await neo.attachEdges(storage, page);
            });
          }
          await neo.validate(storage, pages, stats);
        }
        const patch = await writer?.finish(pages);
        if (timings) timings.finalizeImportMs = performance.now() - started;
        const metadata = {
          name,
          lastCommit,
          indexedAt: new Date(indexedAt).toISOString(),
          stats,
          pages,
          indexVersion: 1,
          lineBase: fromIndex ? 0 : 1,
          ...(trackedPaths !== undefined ? { completeFileManifest: true } : {}),
          ...(sourceId ? { sourceId } : {}),
          ...(snapshotId ? { snapshotId } : {}),
        };
        const fileManifest = {
          complete: trackedPaths !== undefined,
          paths: trackedPaths ?? [...indexedPaths],
        };
        started = performance.now();
        const result = await db.transaction(async (query) => {
          await lockGraph(db, query, id);
          const old = await checkBinding(query);
          if (!patch) await touchVersion(db, query, storage, true);
          if (old) {
            const rows = await query(
              'UPDATE cimigraph_graphs SET revision=?,metadata=?,storage_id=? WHERE graph_id=? AND kb_id=? AND revision=? RETURNING graph_id',
              [
                revision,
                JSON.stringify({ ...metadata, fileManifest }),
                patch?.storage ?? storage,
                id,
                kb,
                expectedRevision,
              ],
            );
            if (!rows.length) throw new ApiError(412, 'Graph revision conflict');
            const meta = JSON.parse(old.metadata);
            if (meta.snapshotId) await retireSnapshot(db, query, meta.snapshotId);
            if (patch) await patch.apply(query);
            else await retireVersion(db, query, old.storage_id);
          } else {
            await query(
              'INSERT INTO cimigraph_graphs(graph_id,kb_id,revision,metadata,storage_id) VALUES (?,?,?,?,?)',
              [id, kb, revision, JSON.stringify({ ...metadata, fileManifest }), storage],
            );
          }
          if (onPublish) await onPublish(query, revision);
          return { knowledgeBaseId: kb, graphId: id, revision, ...metadata };
        });
        if (timings) timings.switchMs = performance.now() - started;
        return result;
      } catch (error) {
        // A lost COMMIT acknowledgement must never retire a live revision.
        if (staged)
          await db
            .query(
              `UPDATE cimigraph_versions SET expires=${neo ? dbTime(db) : '0'} WHERE storage_id=? AND expires IS NOT NULL`,
              [storage],
            )
            .catch(() => {});
        throw error;
      }
    },
  };
}
