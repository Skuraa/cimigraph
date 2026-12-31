import { openNeo4j } from './neo4j.js';
import { migrateImpact } from './impact-jobs.js';
import { migrateQueue, migrateQueueV3, migrateQueueV4, migrateQueueV5 } from './index-queue.js';
import { migrateSnapshots } from './snapshots.js';
import { migrateVersions } from './versions.js';
// The catalogue only needs parameterized statements and one transactional writer.
// Both drivers return arrays of rows and use '?' for bound values.
export async function openDatabase(env = process.env) {
  const driver = env.CIMIGRAPH_DRIVER || 'postgres';
  if (driver === 'sqlite') {
    if (env.CIMIGRAPH_GRAPH_BACKEND === 'neo4j') throw new Error('Neo4j requires PostgreSQL');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(env.CIMIGRAPH_SQLITE || 'cimigraph.sqlite');
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL');
    const run = async (sql, params = []) => db.prepare(sql).all(...params);
    // A single connection must not see another request's uncommitted pages.
    let next = Promise.resolve();
    function enqueue(fn) {
      const result = next.then(fn);
      next = result.catch(() => {});
      return result;
    }
    return {
      driver,
      query: (...args) => enqueue(() => run(...args)),
      read: (fn) => enqueue(() => transaction(run, fn, 'BEGIN')),
      transaction: (fn) => enqueue(() => transaction(run, fn, 'BEGIN IMMEDIATE')),
      close: () => enqueue(() => db.close()),
    };
  }
  if (driver !== 'postgres' || !env.DATABASE_URL) {
    throw new Error(
      'Set DATABASE_URL for postgres or choose CIMIGRAPH_DRIVER=sqlite for local use.',
    );
  }
  const neo4j = await openNeo4j(env);
  const { Pool } = await import('pg');
  const pool = new Pool({
    connectionString: env.DATABASE_URL,
    max: 10,
    connectionTimeoutMillis: 4000,
    statement_timeout: 30000,
    idle_in_transaction_session_timeout: 60000,
    application_name: 'cimigraph',
  });
  pool.on('error', (err) => console.error('Idle database connection failed', err.code));
  const bind = (client) =>
    Object.assign(
      async (sql, params = []) => {
        let i = 0;
        return (
          await client.query(
            sql.replaceAll('?', () => '$' + ++i),
            params,
          )
        ).rows;
      },
      { neo4j },
    );
  return {
    driver,
    query: bind(pool),
    neo4j,
    read(fn) {
      return this.transaction(
        fn,
        neo4j
          ? 'BEGIN ISOLATION LEVEL REPEATABLE READ'
          : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
      );
    },
    async transaction(fn, begin = 'BEGIN') {
      const client = await pool.connect();
      try {
        return await transaction(bind(client), fn, begin);
      } finally {
        client.release();
      }
    },
    close: () => Promise.all([pool.end(), neo4j?.close()]),
  };
}

async function transaction(query, fn, begin) {
  await query(begin);
  try {
    const result = await fn(query);
    await query('COMMIT');
    return result;
  } catch (error) {
    await query('ROLLBACK').catch(() => {});
    throw error;
  }
}

export async function migrate(db) {
  await db.transaction(async (query) => {
    if (db.driver === 'postgres') await query('SELECT pg_advisory_xact_lock(139796711)');
    // Reissuing CREATE INDEX IF NOT EXISTS still takes a ShareLock on
    // PostgreSQL. Avoid conflicting with another replica publishing data.
    await query('CREATE TABLE IF NOT EXISTS cimigraph_schema (version INTEGER PRIMARY KEY)');
    const has = async (v) =>
      (await query('SELECT version FROM cimigraph_schema WHERE version=?', [v])).length;
    if (!(await has(2))) {
      const collation = db.driver === 'postgres' ? 'COLLATE "C"' : 'COLLATE BINARY';
      await query(`CREATE TABLE IF NOT EXISTS cimigraph_graphs (
        graph_id TEXT ${collation} PRIMARY KEY,
        kb_id TEXT ${collation} NOT NULL,
        revision TEXT NOT NULL,
        metadata TEXT NOT NULL
      )`);
      await query(
        'CREATE INDEX IF NOT EXISTS cimigraph_kb_graph ON cimigraph_graphs(kb_id,graph_id)',
      );
      await migrateVersions(db, query, collation);
      await migrateQueue(query);
      await migrateImpact(query);
      await query('INSERT INTO cimigraph_schema VALUES (2)');
    }
    // v3: task cancellation flag. Idempotent — safe to re-run on any replica.
    if (!(await has(3))) {
      await migrateQueueV3(db, query);
      await query('INSERT INTO cimigraph_schema VALUES (3)');
    }
    // v4: per-knowledge-base concurrency quota. Same idempotent pattern.
    if (!(await has(4))) {
      await migrateQueueV4(db, query);
      await query('INSERT INTO cimigraph_schema VALUES (4)');
    }
    // v5: one replayable retry per original task, without changing legacy rows.
    if (!(await has(5))) {
      await migrateQueueV5(query);
      await query('INSERT INTO cimigraph_schema VALUES (5)');
    }
    // v6: snapshot read leases and reclamation claims. Additive only.
    if (!(await has(6))) {
      await migrateSnapshots(query);
      await query('INSERT INTO cimigraph_schema VALUES (6)');
    }
    if (!(await has(7))) {
      await query("ALTER TABLE cimigraph_versions ADD COLUMN backend TEXT NOT NULL DEFAULT 'sql'");
      await query('INSERT INTO cimigraph_schema VALUES (7)');
    }
  });
  await db.neo4j?.migrate();
}
