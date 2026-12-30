// Public graph IDs never identify a staging area. Pre-upgrade IDs remain valid
// physical keys, new keys start with '@' (forbidden in public identifiers).
import { dbTime } from './index-queue.js';
import { createProjection } from './projection.js';
import { ApiError } from './api-error.js';

export async function migrateVersions(db, q, collation) {
  // Match the existing nodes/edges graph_id default collation exactly.
  // Copying the public graph_id collation prevents indexed joins on PostgreSQL.
  const pg = db.driver === 'postgres';
  const [upgraded] = await q(
    pg
      ? "SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='cimigraph_graphs' AND column_name='storage_id'"
      : "SELECT 1 FROM pragma_table_info('cimigraph_graphs') WHERE name='storage_id'",
  );
  await q(`CREATE TABLE IF NOT EXISTS cimigraph_versions (
    storage_id TEXT PRIMARY KEY, expires BIGINT)`);
  await q('CREATE INDEX IF NOT EXISTS cimigraph_expiry ON cimigraph_versions(expires)');
  const copy = [];
  if (!upgraded) {
    await q(
      'ALTER TABLE cimigraph_graphs ADD COLUMN storage_id TEXT REFERENCES cimigraph_versions(storage_id)',
    );
    await q('INSERT INTO cimigraph_versions(storage_id) SELECT graph_id FROM cimigraph_graphs');
    await q('UPDATE cimigraph_graphs SET storage_id=graph_id');
    for (const name of ['nodes', 'edges', 'pages']) {
      const table = 'cimigraph_' + name;
      if (pg) {
        const [row] = await q('SELECT to_regclass(?) AS existing', [table]);
        if (!row.existing) continue;
        await q(`ALTER TABLE ${table} DROP CONSTRAINT ${table}_graph_id_fkey,
          ADD FOREIGN KEY(graph_id) REFERENCES cimigraph_versions(storage_id) ON DELETE CASCADE`);
      } else if (
        (await q("SELECT name FROM sqlite_master WHERE type='table' AND name=?", [table])).length
      ) {
        await q('ALTER TABLE ' + table + ' RENAME TO ' + table + '_old');
        copy.push(table);
      }
    }
  }
  await q('CREATE UNIQUE INDEX IF NOT EXISTS cimigraph_active ON cimigraph_graphs(storage_id)');
  await createProjection(q);
  await q(`CREATE TABLE IF NOT EXISTS cimigraph_pages (
    graph_id TEXT ${collation} NOT NULL REFERENCES cimigraph_versions(storage_id) ON DELETE CASCADE,
    page INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(graph_id,page))`);
  for (const table of copy) {
    await q('INSERT INTO ' + table + ' SELECT * FROM ' + table + '_old');
    await q('DROP TABLE ' + table + '_old');
  }
  if (copy.length) await createProjection(q); // recreate SQLite indexes owned by dropped tables
}

// A crash leaves only expiring data. Holding this row while flushing prevents
// collection from racing an active publisher, even after a long pause.
export async function touchVersion(db, q, storage, activate = false) {
  const rows = await q(
    `UPDATE cimigraph_versions SET expires=${activate ? 'NULL' : dbTime(db) + '+3600000'}
    WHERE storage_id=? AND expires>${dbTime(db)} RETURNING storage_id`,
    [storage],
  );
  if (!rows.length) throw new ApiError(409, 'Publication expired');
}
export async function retireVersion(db, q, storage) {
  await q(`UPDATE cimigraph_versions SET expires=${dbTime(db)} WHERE storage_id=?`, [storage]);
}

export async function collectVersions(db) {
  return db.transaction(async (q) => {
    const [row] = await q(
      `SELECT storage_id,backend FROM cimigraph_versions WHERE expires<=${dbTime(db)} AND (backend<>'neo4j' OR expires<=${dbTime(db)}-60000)
      ORDER BY expires LIMIT 1` + (db.driver === 'postgres' ? ' FOR UPDATE SKIP LOCKED' : ''),
    );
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
