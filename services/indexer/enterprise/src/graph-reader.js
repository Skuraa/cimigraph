// Repair plan B.1/B.2/B.3: one trusted, validated data source for search
// builds. The reader pins the exact graph row the job was filed for (kb,
// graph, revision, storage), reads cimigraph_versions.backend plus the graph
// metadata (pages/stats/lineBase), and streams records page by page in
// bounded batches, re-verifying the revision inside every batch: the SQL
// delta writer patches cimigraph_pages in place while the graph row moves to
// a new revision, so a mid-read change must abort the whole candidate —
// never mix two revisions into one manifest. Every page is checked for page
// number, JSON structure and node totals; reads over budget fail. Node
// identity follows the plan: keep the original data.id, reuse projection.js
// key()/testFile(), and normalize lines to 1-based per the graph's lineBase.
import { ApiError } from './api-error.js';
import { key, testFile } from './projection.js';

// Failure codes surfaced through the queue (search-index-builder.js maps err.code
// to the job's failure column). Integrity failures are permanent: rerunning
// the same graph read cannot fix a missing page or an untrusted metadata
// block — the graph must be republished (controlled rebuild).
export const GRAPH_READER_PERMANENT_FAILURES = [
  'graph_page_missing',
  'graph_page_corrupt',
  'graph_node_count_mismatch',
  'graph_read_over_budget',
  'graph_metadata_untrusted',
  'graph_storage_unavailable',
];

function readerFailure(code, detail) {
  const err = new ApiError(500, `graph read failed (${code}): ${detail}`);
  err.code = code;
  return err;
}

function intEnv(name, fallback) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

// Shared node conversion (plan B.3): one function defines the identity the
// search side projects — original data.id, projection-style name/filePath
// extraction, and line numbers converted to 1-based via the graph's lineBase
// (lineBase 0 graphs store 0-based lines, e.g. imports from an existing
// index; the projection table applies the same +1 for those).
export function nodeIdentity(data, { lineBase }) {
  const d = data || {};
  const props = d.properties || {};
  const line = (v) => (Number.isSafeInteger(v) ? v + (lineBase === 0 ? 1 : 0) : undefined);
  return {
    id: String(d.id ?? ''),
    label: String(d.label || props.label || ''),
    name: String(props.name ?? d.name ?? ''),
    filePath: String(props.filePath ?? d.filePath ?? props.path ?? d.path ?? ''),
    startLine: line(props.startLine ?? d.startLine),
    endLine: line(props.endLine ?? d.endLine),
  };
}

// Pins the data source for one job: graph row (revision + storage must still
// match the job), trusted metadata contract, and the storage backend.
export async function openGraph(db, job, opts = {}) {
  const [row] = await db.query(
    'SELECT revision,storage_id,metadata FROM cimigraph_graphs WHERE graph_id=? AND kb_id=?',
    [job.graph_id, job.kb_id],
  );
  if (
    !row ||
    String(row.revision) !== String(job.revision) ||
    row.storage_id !== job.storage_id
  ) {
    // Not permanent by itself: a superseding publication (or unbind) moves the
    // row forward and reconciliation supersedes this job on the next cycle.
    throw readerFailure('graph_changed', `graph ${job.graph_id} no longer at revision ${job.revision}`);
  }
  let meta;
  try {
    meta = row.metadata == null ? null : JSON.parse(row.metadata);
  } catch {
    meta = null;
  }
  // Trusted metadata contract (plan B.2): graphs published after the search
  // indexVersion/lineBase contract carry pages, stats.nodes and lineBase.
  // Legacy graphs without it enter a controlled rebuild instead of being read
  // with unverifiable totals.
  if (
    !meta ||
    meta.indexVersion !== 1 ||
    !Number.isSafeInteger(meta.pages) ||
    meta.pages < 0 ||
    !Number.isSafeInteger(meta?.stats?.nodes) ||
    meta.stats.nodes < 0 ||
    (meta.lineBase !== 0 && meta.lineBase !== 1)
  ) {
    throw readerFailure(
      'graph_metadata_untrusted',
      `graph ${job.graph_id} metadata lacks the pages/stats/lineBase contract; republish required`,
    );
  }
  const [version] = await db
    .query('SELECT backend FROM cimigraph_versions WHERE storage_id=?', [job.storage_id])
    .catch(() => []);
  const backend = String(version?.backend || 'sql');
  if (backend !== 'neo4j' && backend !== 'sql' && backend !== 'sqlite') {
    throw readerFailure('graph_storage_unavailable', `storage ${job.storage_id} backend ${backend}`);
  }
  const maxNodes = opts.maxNodes ?? intEnv('CIMIGRAPH_SEARCH_MAX_NODES', 1000000);
  if (meta.stats.nodes > maxNodes) {
    throw readerFailure(
      'graph_read_over_budget',
      `graph ${job.graph_id} declares ${meta.stats.nodes} nodes, budget ${maxNodes}`,
    );
  }
  return {
    graphId: job.graph_id,
    storageId: job.storage_id,
    revision: job.revision,
    backend: backend === 'neo4j' ? 'neo4j' : 'sql',
    lineBase: meta.lineBase,
    expectedPages: meta.pages,
    expectedNodes: meta.stats.nodes,
    maxNodes,
  };
}

async function verifySnapshot(db, job, open) {
  const [row] = await db.query(
    'SELECT revision,storage_id FROM cimigraph_graphs WHERE graph_id=? AND kb_id=?',
    [job.graph_id, job.kb_id],
  );
  if (
    !row ||
    String(row.revision) !== String(job.revision) ||
    row.storage_id !== open.storageId
  ) {
    throw readerFailure(
      'graph_changed',
      `graph ${job.graph_id} moved while reading (page pass); discarding candidate`,
    );
  }
}

// Streams { page, records } in bounded batches. Page numbers must run
// 0..pages-1 contiguously, payloads must be JSON arrays of
// {type:'node'|'relationship', data} records, and the total node count must
// equal stats.nodes at the end. The revision is re-verified before every
// batch so a concurrent delta republish aborts the read mid-stream.
export async function* iterateGraphRecords(db, job, open, opts = {}) {
  const pageSize = opts.pageSize ?? intEnv('CIMIGRAPH_SEARCH_PAGE_BATCH', 8);
  const pageReader =
    opts.pageReader ??
    (open.backend === 'neo4j'
      ? async (storageId, page) => {
          if (!db.neo4j || typeof db.neo4j.page !== 'function') {
            throw readerFailure(
              'graph_storage_unavailable',
              `neo4j page reader missing for storage ${storageId}`,
            );
          }
          return db.neo4j.page(storageId, page);
        }
      : null);
  let nextPage = 0;
  let nodesSeen = 0;
  let relationshipsSeen = 0;
  while (nextPage < open.expectedPages) {
    await verifySnapshot(db, job, open);
    const upper = Math.min(nextPage + pageSize, open.expectedPages) - 1;
    const rows =
      open.backend === 'neo4j'
        ? []
        : await db.query(
            'SELECT page,payload FROM cimigraph_pages WHERE graph_id=? AND page BETWEEN ? AND ? ORDER BY page',
            [open.storageId, nextPage, upper],
          );
    for (let page = nextPage; page <= upper; page += 1) {
      let payload;
      if (open.backend === 'neo4j') {
        payload = await pageReader(open.storageId, page);
      } else {
        const row = rows.find((r) => Number(r.page) === page);
        if (!row) {
          throw readerFailure('graph_page_missing', `page ${page} of storage ${open.storageId}`);
        }
        payload = row.payload;
      }
      let records;
      try {
        records = JSON.parse(payload);
      } catch {
        throw readerFailure('graph_page_corrupt', `page ${page} is not valid JSON`);
      }
      if (!Array.isArray(records)) {
        throw readerFailure('graph_page_corrupt', `page ${page} payload is not an array`);
      }
      for (const record of records) {
        if (!record || typeof record !== 'object') {
          throw readerFailure('graph_page_corrupt', `page ${page} holds a non-object record`);
        }
        if (record.type === 'node') {
          nodesSeen += 1;
          if (nodesSeen > open.maxNodes) {
            throw readerFailure('graph_read_over_budget', `over ${open.maxNodes} nodes while reading`);
          }
          if (!record.data || typeof record.data !== 'object') {
            throw readerFailure('graph_page_corrupt', `page ${page} node without data`);
          }
        } else if (record.type === 'relationship') {
          relationshipsSeen += 1;
        } else {
          throw readerFailure(
            'graph_page_corrupt',
            `page ${page} record type ${JSON.stringify(record.type)}`,
          );
        }
      }
      yield { page, records };
    }
    nextPage = upper + 1;
  }
  if (nodesSeen !== open.expectedNodes) {
    throw readerFailure(
      'graph_node_count_mismatch',
      `graph ${open.graphId} declares ${open.expectedNodes} nodes, pages hold ${nodesSeen}`,
    );
  }
}

export { key, testFile };
