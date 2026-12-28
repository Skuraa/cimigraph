import { openDatabase } from './database.js';
import { createApi, parseTokens } from './http.js';

const tokens = parseTokens(process.env.CIMIGRAPH_TOKENS);
const db = await openDatabase();
const server = createApi(db, tokens);
server.listen(Number(process.env.PORT || 8080), process.env.HOST || '127.0.0.1', () => {
  console.log('cimigraph listening on port', server.address().port);
});
function shutdown() {
  const timeout = setTimeout(() => process.exit(1), 25000).unref();
  server.close(async () => {
    await db.close();
    clearTimeout(timeout);
  });
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
