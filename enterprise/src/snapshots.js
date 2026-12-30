import { randomUUID } from 'node:crypto';
import { dbTime } from './db-time.js';
import { ApiError } from './api-error.js';

// D05: snapshot read leases. A native query holds a lease on the snapshot it
// runs against, and reclamation claims a retired snapshot only when no live
// lease exists. Both sides serialize on the same per-snapshot lock, so the
// check and the act are atomic on either driver: a reader never joins a
// snapshot that is being reclaimed, and a reclaimer never takes one that is
// being read.

// A reader process is killed after 30 seconds. The lease outlives that limit
// fourfold, so a live reader never has to renew; a crashed reader simply expires.
export const SNAPSHOT_READ_LEASE_MS = 120000;
const RECLAIM_GRACE_MS = 86400000;

// Purely additive: writers and reclaimers of the previous schema keep working
// while replicas are replaced in either order.
export async function migrateSnapshots(q) {
  await q(`CREATE TABLE IF NOT EXISTS cimigraph_snapshot_reads (
    snapshot_id TEXT NOT NULL, reader TEXT NOT NULL, expires BIGINT NOT NULL,
    PRIMARY KEY (snapshot_id, reader))`);
  await q(`CREATE TABLE IF NOT EXISTS cimigraph_snapshot_claims (
    snapshot_id TEXT PRIMARY KEY, claimed BIGINT NOT NULL)`);
}

export async function lockSnapshot(db, q, snapshot) {
  // Advisory transaction lock in its own key space; lockGraph uses 31.
  if (db.driver === 'postgres')
    await q('SELECT pg_advisory_xact_lock(hashtextextended(?, 37))', [snapshot]);
}

export function snapshotReads(db) {
  const expires = `${dbTime(db)}+${SNAPSHOT_READ_LEASE_MS}`;
  return {
    // `verify` runs under the same lock, so a pointer switch made since the
    // caller resolved this snapshot is reported there instead of being read through.
    async acquire(snapshot, verify) {
      const reader = randomUUID();
      await db.transaction(async (q) => {
        await lockSnapshot(db, q, snapshot);
        const [claimed] = await q('SELECT 1 FROM cimigraph_snapshot_claims WHERE snapshot_id=?', [
          snapshot,
        ]);
        if (claimed) throw new ApiError(409, 'Snapshot reclaimed');
        if (verify) await verify(q);
        // The database clock is inlined: as a bound parameter it would be
        // stored as text and never compare against a numeric expiry.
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
  return db.transaction(async (q) => {
    const now = dbTime(db);
    await q(`DELETE FROM cimigraph_snapshot_reads WHERE expires<${now}-${RECLAIM_GRACE_MS}`);
    const rows = await q(
      `SELECT r.snapshot_id, c.snapshot_id AS already FROM cimigraph_retired_indexes r
       LEFT JOIN cimigraph_snapshot_claims c ON c.snapshot_id=r.snapshot_id
       WHERE c.snapshot_id IS NOT NULL OR r.retired<${now}-${RECLAIM_GRACE_MS}
       ORDER BY r.retired LIMIT 50`,
    );
    const claimed = [];
    for (const { snapshot_id: snapshot, already } of rows) {
      if (already == null) {
        await lockSnapshot(db, q, snapshot);
        // A fresh statement under the lock sees every lease committed so far.
        const done = await q(
          `INSERT INTO cimigraph_snapshot_claims (snapshot_id,claimed)
           SELECT ?,${now} WHERE NOT EXISTS (
             SELECT 1 FROM cimigraph_snapshot_reads r WHERE r.snapshot_id=? AND r.expires>${now})
           ON CONFLICT(snapshot_id) DO NOTHING RETURNING snapshot_id`,
          [snapshot, snapshot],
        );
        if (!done.length) continue;
      }
      claimed.push({ snapshot_id: snapshot });
    }
    return claimed;
  });
}

// Called by the reclaimer once the directory is gone. Safe to repeat.
export async function reclaimed(db, snapshot) {
  await db.transaction(async (q) => {
    for (const table of ['snapshot_claims', 'snapshot_reads', 'retired_indexes'])
      await q('DELETE FROM cimigraph_' + table + ' WHERE snapshot_id=?', [snapshot]);
  });
}
