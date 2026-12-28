import { openDatabase, migrate } from './database.js';

const db = await openDatabase();
try {
  await migrate(db);
  console.log('cimigraph schema ready');
} finally {
  await db.close();
}
