import { impactJobs } from './impact-jobs.js';
import { collectVersions } from './versions.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { openDatabase } from './database.js';
import { createApi, parseTokens } from './http.js';

const tokens = parseTokens(process.env.CIMIGRAPH_TOKENS);
const db = await openDatabase();
const server = createApi(db, tokens);
server.listen(Number(process.env.PORT || 8080), process.env.HOST || '127.0.0.1', () => {
  console.log('cimigraph listening on port', server.address().port);
});
const reports = impactJobs(db);
const controller = new AbortController();
async function background() {
  let cleanup = 0;
  while (!controller.signal.aborted) {
    let delay = 500;
    try {
      if (Date.now() >= cleanup) {
        await reports.prune();
        cleanup = Date.now() + 60000;
      }
      const busy = await reports.advance();
      const retired = await collectVersions(db);
      if (busy || retired) delay = 15;
    } catch (e) {
      if (e.code !== '40001') console.error('Background batch unavailable', e.code ?? e.name);
    }
    await sleep(delay, undefined, { signal: controller.signal }).catch(() => {});
  }
}
const pending = background();
function shutdown() {
  controller.abort();
  const timeout = setTimeout(() => process.exit(1), 25000).unref();
  server.close(async () => {
    await pending;
    await db.close();
    clearTimeout(timeout);
  });
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
