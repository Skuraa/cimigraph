// Only parser/query (and the compatibility process) load this dependency tree.
import { setTimeout as sleep } from 'node:timers/promises';
import { impactJobs } from './impact-jobs.js';
import { collectVersions } from './versions.js';
import { openDatabase } from './database.js';
import { closeCaches } from './cache.js';
import { createApi } from './service-http.js';

export async function createService(role, tokens, internal) {
  const db = await openDatabase();
  const query = role !== 'parser';
  const index = role !== 'query';
  const server = createApi(db, tokens, undefined, { query, index, native: query, internal });
  const controller = new AbortController();
  async function loop(drive, label, prune) {
    let cleanup = 0;
    while (!controller.signal.aborted) {
      let delay = 500;
      try {
        if (prune && Date.now() >= cleanup) {
          await prune();
          cleanup = Date.now() + 60000;
        }
        if (await drive()) delay = 15;
      } catch (e) {
        if (e.code !== '40001') console.error(label, 'unavailable', e.code ?? e.name);
      }
      await sleep(delay, undefined, { signal: controller.signal }).catch(() => {});
    }
  }
  const pending = [];
  if (query) {
    const reports = impactJobs(db);
    pending.push(
      loop(
        () => reports.advance(),
        'Report batch',
        () => reports.prune(),
      ),
    );
  }
  if (index) pending.push(loop(() => collectVersions(db), 'Version reclaim'));
  return {
    server,
    stop: () => controller.abort(),
    async close() {
      await Promise.all(pending);
      await closeCaches();
      await db.close();
    },
  };
}
