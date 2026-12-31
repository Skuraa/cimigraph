// The database's own clock in epoch milliseconds. Queue leases, version
// retention and snapshot leases all compare against it, so replicas with
// skewed system clocks cannot expire or reclaim each other's rows.
export function dbTime(db) {
  return db.driver === 'postgres'
    ? 'CAST(EXTRACT(EPOCH FROM clock_timestamp())*1000 AS BIGINT)'
    : "CAST(unixepoch('subsec')*1000 AS INTEGER)";
}
