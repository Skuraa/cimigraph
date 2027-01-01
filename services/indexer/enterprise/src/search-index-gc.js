// Standalone search index garbage collector (repair plan D): reconciliation, physical
// deletion of unreferenced parts, orphan re-checks and retention pruning run
// here on their own cadence, so a busy graph queue never starves them. The
// hourly piggyback that used to live in graph-indexer.js is retired.
//
// Physical deletion is a two-phase state machine:
//   pending_delete --(lock tx)--> deleting --(deletePart + audit)--> deleted
// 'deleting' is a lease (delete_after doubles as its deadline): a collector
// crash mid-delete is recovered simply by the next run re-locking the row.
// A failed delete returns the part to pending_delete with a retry deadline;
// delete_attempts preserves the clue across restarts.
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { openDatabase } from './database.js';
import { createEsWriter } from './es-writer.js';
import { dbTime } from './db-time.js';
import { collectSearch, missingSearchRegistry, reconcileSearch } from './search-index-versions.js';

// A locked physical delete must finish within this window before another
// collector may re-claim it. Generous on purpose: a slow ES with a large
// part is preferable to a stampede of overlapping delete_by_query calls.
export const PART_DELETE_LEASE_MS = 300000;
// A failed physical delete waits this long before its retry; the same
// deadline also guards the very first attempt after pending_delete expires.
export const PART_DELETE_RETRY_MS = 60000;
// One bounded unit of work per transaction: locks, deletes and confirmations
// are all capped so a single slow ES never wedges the loop.
const PART_BATCH = 64;

const intEnv = (name, fallback) => {
  const raw = process.env[name];
  const parsed = raw === undefined || raw === '' ? NaN : Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

function esUrl() {
  return process.env.CIMIGRAPH_SEARCH_ES_URL || 'http://127.0.0.1:9200';
}
function esIndex() {
  return process.env.CIMIGRAPH_SEARCH_ES_INDEX || 'cimigraph-code';
}
function esApiKey() {
  return process.env.CIMIGRAPH_SEARCH_ES_API_KEY || '';
}

// One writer per registered physical target; targets are pinned per part at
// registration time, so a mid-flight index rename never misroutes a delete.
export function writersFor(db, { baseUrl = esUrl(), apiKey = esApiKey(), fetchImpl = fetch } = {}) {
  const cache = new Map();
  return (target) => {
    if (!target || target.provider !== 'elasticsearch') {
      throw new Error(`unsupported physical target ${JSON.stringify(target)}`);
    }
    const key = `${target.baseUrl || baseUrl}\0${target.index}`;
    if (!cache.has(key)) {
      cache.set(
        key,
        createEsWriter({
          baseUrl: target.baseUrl || baseUrl,
          index: target.index,
          apiKey: target.apiKey ?? apiKey,
          fetchImpl,
        }),
      );
    }
    return cache.get(key);
  };
}

// Lock due parts in a SHORT transaction (repair plan D): re-check the
// manifest references, in-flight builds and running leases while the row is
// locked, then mark 'deleting' — a state no new manifest can reference. The
// rollback window is honoured by delete_after: nothing younger than the
// grace period is ever locked here.
async function lockDueParts(db, limit = PART_BATCH) {
  const now = dbTime(db);
  return db.transaction(async (q) => {
    const rows = await q(
      `SELECT part_id,target_refs,delete_attempts FROM cimigraph_search_parts
       WHERE state IN ('pending_delete','deleting') AND delete_after IS NOT NULL AND delete_after<=${now}
       AND NOT EXISTS (SELECT 1 FROM cimigraph_search_manifest_parts p
         WHERE p.part_id=cimigraph_search_parts.part_id)
       AND NOT EXISTS (SELECT 1 FROM cimigraph_search_jobs j
         WHERE j.kb_id=cimigraph_search_parts.kb_id AND j.graph_id=cimigraph_search_parts.graph_id
         AND j.profile_id=cimigraph_search_parts.profile_id AND j.state='running' AND j.lease_until>${now})
       LIMIT ${limit}` + (db.driver === 'postgres' ? ' FOR UPDATE OF cimigraph_search_parts SKIP LOCKED' : ''),
    );
    if (!rows.length) return [];
    const ids = rows.map((r) => r.part_id);
    const holes = ids.map(() => '?').join(',');
    await q(
      `UPDATE cimigraph_search_parts SET state='deleting',delete_after=${now}+${PART_DELETE_LEASE_MS},
       delete_attempts=delete_attempts+1 WHERE part_id IN (${holes})`,
      ids,
    );
    return rows;
  });
}

// Physical deletion phase, outside any transaction: per registered target,
// delete_by_query (conflicts tolerated), then a residual audit. Only a
// confirmed zero leaves the row 'deleted'; anything else keeps the clue and
// schedules a retry.
export async function collectSearchParts(db, opts = {}) {
  const {
    writerFor = writersFor(db, opts),
    log = (...args) => console.error(...args),
    limit = PART_BATCH,
  } = opts;
  const now = dbTime(db);
  const locked = await lockDueParts(db, limit);
  let deleted = 0;
  const failures = [];
  for (const part of locked) {
    const partId = part.part_id;
    let targets = [];
    try {
      targets = JSON.parse(part.target_refs || '[]');
      if (!Array.isArray(targets) || !targets.length) {
        throw new Error('no registered physical targets');
      }
      for (const target of targets) {
        const writer = writerFor(target);
        const res = await writer.deletePart(partId);
        // Bulk failures from _delete_by_query are real errors; version
        // conflicts are tolerated re-deletes and rely on the audit below.
        if (res.failures && res.failures.length) {
          throw new Error(`delete_by_query failures: ${res.failures.join(',')}`);
        }
        const audit = await writer.auditPart(partId);
        if (audit.count > 0) {
          throw new Error(`residual documents after delete: ${audit.count}`);
        }
      }
      await db.query(
        `UPDATE cimigraph_search_parts SET state='deleted',delete_after=NULL WHERE part_id=? AND state='deleting'`,
        [partId],
      );
      deleted += 1;
    } catch (error) {
      // Keep the clue and retry: the part goes back to pending_delete with a
      // fresh deadline; delete_attempts already counted this try.
      await db
        .query(
          `UPDATE cimigraph_search_parts SET state='pending_delete',delete_after=${now}+${PART_DELETE_RETRY_MS}
           WHERE part_id=? AND state='deleting'`,
          [partId],
        )
        .catch(() => {});
      log(
        `search part ${partId} physical delete failed (attempt ${Number(part.delete_attempts) + 1}): ` +
          `${error.code || error.message}`,
      );
      failures.push({ partId, error: error.code || error.message });
    }
  }
  return { locked: locked.length, deleted, failed: failures.length, failures };
}

// One full collection round (repair plan D): reconciliation follows the
// active graph revision; the PG-side collector marks and drops; the physical
// phase deletes from ES. Each stage is its own bounded transaction so a
// restart between them is safe and idempotent.
export async function gcOnce(db, opts = {}) {
  // Reconciliation first: it may retire manifests and orphan parts, which
  // immediately feeds the marking phase below.
  const reconcile = await reconcileSearch(db);
  const collected = await collectSearch(db);
  const parts = await collectSearchParts(db, opts);
  return { reconcile, collected, parts };
}

// Resident entry point: node src/search-index-gc.js [--once]
async function main() {
  const once = process.argv.includes('--once');
  const intervalMs = intEnv('CIMIGRAPH_SEARCH_GC_INTERVAL_MS', 300000);
  const db = await openDatabase();
  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    do {
      try {
        // A pre-migration database simply skips the search stages.
        try {
          const result = await gcOnce(db);
          if (once || result.parts.locked || result.reconcile.superseded) {
            console.log(JSON.stringify({ gc: 'done', ...result }));
          }
        } catch (error) {
          if (!missingSearchRegistry(error)) throw error;
        }
        if (!once) await sleep(intervalMs);
      } catch (err) {
        console.error('Search index GC unavailable', err.code || err.name);
        if (once) throw err;
        await sleep(3000);
      }
    } while (!stopping && !once);
  } finally {
    await db.close();
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
