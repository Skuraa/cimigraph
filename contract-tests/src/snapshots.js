// Preserve the historical v6 schema for upgrades from earlier releases.
export async function migrateSnapshots(q) {
  await q(`CREATE TABLE IF NOT EXISTS cimigraph_snapshot_reads (
    snapshot_id TEXT NOT NULL, reader TEXT NOT NULL, expires BIGINT NOT NULL,
    PRIMARY KEY (snapshot_id, reader))`);
  await q(`CREATE TABLE IF NOT EXISTS cimigraph_snapshot_claims (
    snapshot_id TEXT PRIMARY KEY, claimed BIGINT NOT NULL)`);
}
