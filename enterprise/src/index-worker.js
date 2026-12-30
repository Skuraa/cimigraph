import { fork } from 'node:child_process';
import { once } from 'node:events';
import { realpath, rm } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openDatabase } from './database.js';
import { indexQueue } from './index-queue.js';

const root = await realpath(process.env.CIMIGRAPH_INDEX_ROOT || '');
if (!isAbsolute(process.env.CIMIGRAPH_INDEX_ROOT || ''))
  throw new Error('Set an absolute CIMIGRAPH_INDEX_ROOT');
const db = await openDatabase();
const queue = indexQueue(db);
let stopping = false;
let terminate;
function stop() {
  stopping = true;
  terminate?.();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
async function run(job) {
  // The attempt runs the engine in-process, so it needs the same heap
  // convention as the server-side launcher: the fork reserves the cap the
  // engine's resource budget will be told about (CIMIGRAPH_INDEX_ANALYZE_HEAP_MB).
  const heapMb = Number(process.env.CIMIGRAPH_INDEX_ANALYZE_HEAP_MB) || 4096;
  const child = fork(new URL('./index-attempt.js', import.meta.url), [], {
    detached: true,
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    execArgv: [`--max-old-space-size=${heapMb - 48}`],
  });
  const exited = once(child, 'exit');
  let failure;
  function kill(reason) {
    failure ??= reason;
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (e) {
        if (e.code !== 'ESRCH') throw e;
      }
    }
  }
  terminate = () => kill('worker_stopped');
  const timer = setTimeout(() => kill('timeout'), 3600000);
  const beat = setInterval(
    () =>
      queue
        .heartbeat(job)
        .catch((e) => kill(e.message === 'Task cancelled' ? 'cancelled' : 'lease_lost')),
    15000,
  );
  try {
    child.send(job);
    if (stopping) terminate();
    const [code] = await exited;
    if (code !== 0) {
      if (failure === 'worker_stopped') return; // recovered after lease expiry
      const current = await queue.get(job.kb_id, job.job_id);
      if (current.status === 'running') {
        await db.transaction(async (q) => {
          await queue.retire(q, job.owner);
          // A cancellation observed via heartbeat ends as cancelled, not failed.
          await queue.complete(
            q,
            job,
            failure === 'cancelled' ? 'cancelled' : 'failed',
            null,
            failure || current.stage + '_failed',
          );
        });
      }
    }
  } finally {
    terminate = undefined;
    clearInterval(beat);
    clearTimeout(timer);
  }
}
let nextCleanup = 0;
try {
  do {
    try {
      if (Date.now() >= nextCleanup) {
        nextCleanup = Date.now() + 3600000;
        for (const { snapshot_id: id } of await queue.prune()) {
          if (!/^[a-f0-9-]{36}$/.test(id)) continue;
          try {
            await rm(join(root, id), { recursive: true, force: true });
            await queue.reclaimed(id);
          } catch (error) {
            console.error('Snapshot cleanup failed', id, error.code || error.name);
          }
        }
      }
      const job = await queue.claim();
      if (job) await run(job);
      else if (!process.argv.includes('--once')) await sleep(2000);
    } catch (err) {
      console.error('Indexer unavailable', err.code || err.name);
      if (process.argv.includes('--once')) throw err;
      await sleep(3000);
    }
  } while (!stopping && !process.argv.includes('--once'));
} finally {
  await db.close();
}
