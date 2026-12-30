import { backfill } from './projection.js';
import { openDatabase, migrate } from './database.js';

const db = await openDatabase();
try {
  await migrate(db);
  if (!db.neo4j && process.argv.includes('--backfill')) await backfill(db);
  console.log('cimigraph schema ready');
} finally {
  await db.close();
}
