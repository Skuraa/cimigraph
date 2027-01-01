// Public graph IDs never identify a staging area. Pre-upgrade IDs remain valid
// physical keys, new keys start with '@' (forbidden in public identifiers).
import { dbTime } from './graph-index-queue.js';
import { ApiError } from './api-error.js';
import { searchProtection, missingSearchRegistry } from './search-index-versions.js';


// A crash leaves only expiring data. Holding this row while flushing prevents
// collection from racing an active publisher, even after a long pause.
export async function touchGraphVersion(db, q, storage, activate = false) {
  const rows = await q(
    `UPDATE cimigraph_versions SET expires=${activate ? 'NULL' : dbTime(db) + '+3600000'}
    WHERE storage_id=? AND expires>${dbTime(db)} RETURNING storage_id`,
    [storage],
  );
  if (!rows.length) throw new ApiError(409, 'Publication expired');
}
export async function retireGraphVersion(db, q, storage) {
  await q(`UPDATE cimigraph_versions SET expires=${dbTime(db)} WHERE storage_id=?`, [storage]);
}

export async function collectGraphVersions(db) {
  // A storage version with an in-flight search build stays pinned (§2.3).
  // Probe outside the collector's transaction: a failed statement inside it
  // would abort the whole transaction on PostgreSQL, and a pre-migration
  // database reclaims exactly as before.
  let guard = '';
  try {
    await db.query('SELECT 1 FROM cimigraph_search_settings LIMIT 1');
    guard = searchProtection(db);
  } catch (error) {
    if (!missingSearchRegistry(error)) throw error;
  }
  return db.transaction(async (q) => {
    const candidate = `SELECT storage_id,backend FROM cimigraph_versions WHERE expires<=${dbTime(db)} AND (backend<>'neo4j' OR expires<=${dbTime(db)}-60000)${guard ? ` AND NOT ${guard}` : ''}
      ORDER BY expires LIMIT 1` + (db.driver === 'postgres' ? ' FOR UPDATE SKIP LOCKED' : '');
    const [row] = await q(candidate);
    if (!row) return false;
    if (row.backend === 'neo4j') {
      if (!db.neo4j) throw new Error('Neo4j backend required to reclaim graph');
      if (await db.neo4j.collect(row.storage_id)) return true;
    }
    // Bound each transaction, including rollback cost, for very large graphs.
    const rid = db.driver === 'postgres' ? 'ctid' : 'rowid';
    for (const name of ['edges', 'nodes', 'pages']) {
      const table = 'cimigraph_' + name;
      const candidates = `SELECT ${rid} FROM ${table} WHERE graph_id=? LIMIT ${name === 'pages' ? 32 : 5000}`;
      // Materialize only the bounded tuple IDs. A semi-join may rescan the
      // entire relation on every batch in PostgreSQL.
      const predicate =
        db.driver === 'postgres' ? `ctid=ANY(ARRAY(${candidates}))` : `rowid IN (${candidates})`;
      const deleted = await q(`DELETE FROM ${table} WHERE ${predicate} RETURNING 1`, [
        row.storage_id,
      ]);
      if (deleted.length) return true;
    }
    await q('DELETE FROM cimigraph_versions WHERE storage_id=?', [row.storage_id]);
    return true;
  });
}
