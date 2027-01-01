// Resident search indexer (repair plan D): node src/search-indexer.js [--once]
//
// The parent loop reconciles and claims ONE task per iteration, then forks
// src/search-index-attempt.js to execute it. Claiming and execution are split on
// purpose: the parent owns the lease (renewing it on its own cadence while
// the child reports progress separately) and the child owns inference and ES
// writes — neither can claim a second task while one is in flight.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { openDatabase } from './database.js';
import {
  missingSearchRegistry,
  reconcileSearch,
  searchIndexQueue,
  SEARCH_MAX_ATTEMPTS,
  SEARCH_RETRY_DELAYS_MS,
} from './search-index-versions.js';
import { resolveEmbeddingConfig } from './search-index-builder.js';

const intEnv = (name, fallback) => {
  const raw = process.env[name];
  const parsed = raw === undefined || raw === '' ? NaN : Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};
const RENEW_MS = intEnv('CIMIGRAPH_SEARCH_RENEW_MS', 15000);
const JOB_TIMEOUT_MS = intEnv('CIMIGRAPH_SEARCH_JOB_TIMEOUT_MS', 3600000);
const IDLE_MS = intEnv('CIMIGRAPH_SEARCH_IDLE_MS', 2000);

const defaultSpawn = (job) => {
  const child = fork(new URL('./search-index-attempt.js', import.meta.url), {
    detached: true,
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  return {
    send: () => child.send(job),
    exited: once(child, 'exit').then(([code]) => code),
    kill: () => {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          if (process.platform === 'win32') child.kill('SIGKILL');
          else process.kill(-child.pid, 'SIGKILL');
        } catch (e) {
          if (e.code !== 'ESRCH') throw e;
        }
      }
    },
  };
};

// Supervise one claimed task (repair plan D). The spawn contract lets tests
// drive the parent logic without real forks: { send(), kill(), exited }.
// The parent renews the lease with queue.renew (lease column only) while the
// child reports progress through its own heartbeats, so a renewal can never
// clobber a concurrent progress write. onTerminate registers this task's
// kill hook with the process-level signal handler.
export async function superviseSearchIndexJob(db, job, opts = {}) {
  const {
    spawn = defaultSpawn,
    renewMs = RENEW_MS,
    timeoutMs = JOB_TIMEOUT_MS,
    queue = searchIndexQueue(db),
    onTerminate = null,
  } = opts;
  const child = spawn(job);
  let failure;
  const kill = (reason) => {
    failure ??= reason;
    child.kill();
  };
  onTerminate?.(kill);
  const timer = setTimeout(() => kill('timeout'), timeoutMs);
  const beat = setInterval(
    () =>
      queue.renew(job).catch((e) => {
        kill(e.message === 'Task cancelled' ? 'cancelled' : 'lease_lost');
      }),
    renewMs,
  );
  try {
    child.send(job);
    const code = await child.exited;
    if (code !== 0) {
      // A graceful stop leaves the row running: the lease expiry hands the
      // task to the next holder instead of failing it on a departing pod.
      if (failure === 'worker_stopped') return { outcome: 'stopped' };
      const [current] = await db
        .query('SELECT state FROM cimigraph_search_jobs WHERE job_id=?', [job.job_id])
        .catch(() => []);
      if (current && current.state === 'running') {
        // Mirror the builder's own backoff table (repair plan A2): a crashed
        // child is transient, so the failure keeps its scheduled retry.
        const attempt = Number(job.attempt) || 1;
        const backoff = SEARCH_RETRY_DELAYS_MS[attempt - 1];
        const retryDelayMs =
          failure === 'cancelled' || backoff == null || attempt >= SEARCH_MAX_ATTEMPTS
            ? null
            : backoff;
        try {
          const state = failure === 'cancelled' ? 'cancelled' : 'failed';
          const normalized =
            failure === 'cancelled'
              ? 'cancelled'
              : failure === 'timeout'
                ? 'job_timeout'
                : failure || 'worker_crashed';
          await db.transaction((q) =>
            queue.complete(q, job, state, { failure: normalized, retryDelayMs }),
          );
          return { outcome: state, failure: normalized };
        } catch {
          // The lease expired mid-write-back: reconciliation owns the
          // outcome now, exactly like the builder's own lost write-back.
          return { outcome: 'settled_externally', state: current.state };
        }
      }
      // Someone else already settled the row (reconcile, disable, revoke):
      // the platform owns the outcome.
      return { outcome: 'settled_externally', state: current ? current.state : 'gone' };
    }
    return { outcome: 'succeeded' };
  } finally {
    clearInterval(beat);
    clearTimeout(timer);
  }
}

async function main() {
  const db = await openDatabase();
  const queue = searchIndexQueue(db);
  let stopping = false;
  let terminate;
  const stop = () => {
    stopping = true;
    terminate?.();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    // Repair plan B.4: validate the embedding configuration before the loop
    // claims anything — misconfiguration is a process error, not a job error.
    await resolveEmbeddingConfig();
    do {
      try {
        // Reconciliation follows the active graph revision before each claim;
        // a pre-migration database simply skips the stage.
        try {
          await reconcileSearch(db);
        } catch (error) {
          if (!missingSearchRegistry(error)) throw error;
        }
        const job = await queue.claim();
        if (job) {
          // SIGTERM mid-build kills the child as a graceful stop: the task
          // stays running and is recovered by the next holder after lease
          // expiry instead of being failed by a departing replica.
          terminate = () => superviseTerminate('worker_stopped');
          let superviseTerminate = () => {};
          try {
            const result = await superviseSearchIndexJob(db, job, {
              onTerminate: (hook) => {
                superviseTerminate = hook;
              },
            });
            if (result.outcome === 'succeeded' || result.outcome === 'failed' || result.outcome === 'cancelled') {
              console.log(
                JSON.stringify({ searchJob: job.job_id, ...result, attempt: job.attempt }),
              );
            }
          } finally {
            terminate = undefined;
          }
        } else if (!process.argv.includes('--once')) {
          await sleep(IDLE_MS);
        }
      } catch (err) {
        console.error('Search indexer unavailable', err.code || err.name);
        if (process.argv.includes('--once')) throw err;
        await sleep(3000);
      }
    } while (!stopping && !process.argv.includes('--once'));
  } finally {
    await db.close();
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
