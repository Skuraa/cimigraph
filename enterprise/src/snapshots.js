import { randomUUID } from 'node:crypto';
import { dbTime } from './db-time.js';
import { ApiError } from './api-error.js';

// D05: snapshot read leases. A native query holds a lease on the snapshot it
// runs against, and reclamation claims a retired snapshot only when no live
// lease exists. Both sides serialize on the same per-snapshot lock, so the
// check and the act are atomic on either driver: a reader never joins a
// snapshot that is being reclaimed, and a reclaimer never takes one that is
// being read.

// The parent normally stops a native query at 30 seconds. A 120 second lease
// leaves time for lifecycle cleanup and expires if the reader cannot release it.
// This is a fixed deadline, not protection for arbitrarily suspended workers.
const SNAPSHOT_READ_LEASE_MS = 120000;
const RECLAIM_GRACE_MS = 86400000;

// Additive schema change. Old indexers ignore the new leases and old query
// replicas do not acquire them, so protection requires both sides to upgrade.
export async function migrateSnapshots(q) {
  await q(`CREATE TABLE IF NOT EXISTS cimigraph_snapshot_reads (
    snapshot_id TEXT NOT NULL, reader TEXT NOT NULL, expires BIGINT NOT NULL,
    PRIMARY KEY (snapshot_id, reader))`);
  await q(`CREATE TABLE IF NOT EXISTS cimigraph_snapshot_claims (
    snapshot_id TEXT PRIMARY KEY, claimed BIGINT NOT NULL)`);
}

async function lockSnapshot(db, q, snapshot) {
  // Advisory transaction lock in its own key space; lockGraph uses 31.
  if (db.driver === 'postgres')
    await q('SELECT pg_advisory_xact_lock(hashtextextended(?, 37))', [snapshot]);
}

function snapshotTransaction(db, fn) {
  // Rechecking after a lock must see commits made while waiting for that lock.
  return db.driver === 'postgres'
    ? db.transaction(fn, 'BEGIN ISOLATION LEVEL READ COMMITTED')
    : db.transaction(fn);
}

export function snapshotReads(db) {
  const expires = `${dbTime(db)}+${SNAPSHOT_READ_LEASE_MS}`;
  return {
    // `verify` runs under the same lock, so a pointer switch made since the
    // caller resolved this snapshot is reported there instead of being read through.
    async acquire(snapshot, verify) {
      const reader = randomUUID();
      await snapshotTransaction(db, async (q) => {
        await lockSnapshot(db, q, snapshot);
        const [claimed] = await q('SELECT 1 FROM cimigraph_snapshot_claims WHERE snapshot_id=?', [
          snapshot,
        ]);
        if (claimed) throw new ApiError(409, 'Snapshot reclaimed');
        if (verify) await verify(q);
        // Keep the clock expression in SQL so the database evaluates it as a number.
        await q(
          `INSERT INTO cimigraph_snapshot_reads (snapshot_id,reader,expires) VALUES (?,?,${expires})`,
          [snapshot, reader],
        );
      });
      return reader;
    },
    async release(snapshot, reader) {
      await db.query('DELETE FROM cimigraph_snapshot_reads WHERE snapshot_id=? AND reader=?', [
        snapshot,
        reader,
      ]);
    },
  };
}

// Claim retired snapshots for deletion. Rows already claimed are returned
// again: a reclaimer that died between claiming and deleting must be able to resume.
export async function claimRetired(db) {
  const now = dbTime(db);
  const beforeGrace = `${now}-${RECLAIM_GRACE_MS}`;
  // Sweep in a separate statement so cleanup never holds lease-row locks
  // while waiting on advisory locks held by another reclaimer.
  await db.query(`DELETE FROM cimigraph_snapshot_reads WHERE expires<${beforeGrace}`);
  return snapshotTransaction(db, async (q) => {
    const rows = await q(
      `SELECT r.snapshot_id FROM cimigraph_retired_indexes r
       LEFT JOIN cimigraph_snapshot_claims c ON c.snapshot_id=r.snapshot_id
       WHERE c.snapshot_id IS NOT NULL OR r.retired<${beforeGrace}
       ORDER BY r.retired, r.snapshot_id LIMIT 50`,
    );
    const claimed = [];
    // Retirement age picks the batch; lock it in global ID order so two
    // overlapping batches cannot wait on each other in opposite orders.
    for (const snapshot of rows.map((row) => row.snapshot_id).sort()) {
      await lockSnapshot(db, q, snapshot);
      // Recheck retirement as well as leases after locking. A competing
      // reclaimer may have completed deletion since the candidate scan.
      const [eligible] = await q(
        `SELECT c.snapshot_id AS already FROM cimigraph_retired_indexes r
         LEFT JOIN cimigraph_snapshot_claims c ON c.snapshot_id=r.snapshot_id
         WHERE r.snapshot_id=? AND (c.snapshot_id IS NOT NULL OR (
           r.retired<${beforeGrace} AND NOT EXISTS (
             SELECT 1 FROM cimigraph_snapshot_reads s
             WHERE s.snapshot_id=r.snapshot_id AND s.expires>${now}
           )
         ))`,
        [snapshot],
      );
      if (!eligible) continue;
      if (eligible.already == null)
        await q(`INSERT INTO cimigraph_snapshot_claims VALUES (?,${now})`, [snapshot]);
      claimed.push({ snapshot_id: snapshot });
    }
    return claimed;
  });
}

// Called by the reclaimer once the directory is gone. Safe to repeat.
export async function reclaimed(db, snapshot) {
  await snapshotTransaction(db, async (q) => {
    await lockSnapshot(db, q, snapshot);
    for (const table of ['snapshot_claims', 'snapshot_reads', 'retired_indexes'])
      await q('DELETE FROM cimigraph_' + table + ' WHERE snapshot_id=?', [snapshot]);
  });
}
