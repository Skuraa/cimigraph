import { deltaWriter } from './delta.js';
import { touchGraphVersion, retireGraphVersion } from './graph-versions.js';
import { dbTime, lockGraph } from './graph-index-queue.js';
import { project } from './projection.js';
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
  delete metadata.snapshotId;
  return {
    knowledgeBaseId: row.kb_id,
    graphId: row.graph_id,
    revision: row.revision,
    ...metadata,
  };
}

export function catalog(db) {
  return {
    async get(kb, id) {
      const [row] = await db.query('SELECT * FROM cimigraph_graphs WHERE kb_id=? AND graph_id=?', [
        kb,
        id,
      ]);
      if (!row) throw new ApiError(404, 'Graph not found');
      return describe(row);
    },
    async publish(
      kb,
      id,
      info,
      records,
      expectedRevision,
      { indexSettings, fromIndex = false, sourceId, onPublish, timings, trackedPaths } = {},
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
          await touchGraphVersion(db, query, storage);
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
              await touchGraphVersion(db, query, storage);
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
          ...(indexSettings ? { indexSettings } : {}),
        };
        const fileManifest = {
          complete: trackedPaths !== undefined,
          paths: trackedPaths ?? [...indexedPaths],
        };
        started = performance.now();
        const result = await db.transaction(async (query) => {
          await lockGraph(db, query, id);
          const old = await checkBinding(query);
          if (!patch) await touchGraphVersion(db, query, storage, true);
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
            if (patch) await patch.apply(query);
            else await retireGraphVersion(db, query, old.storage_id);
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
