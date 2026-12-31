// One search build per process (repair plan D). The parent search-runner.js
// owns the lease and claims; this child only executes the task it receives
// over IPC, so the two processes can never each claim a job. The worker's
// own heartbeats keep the checkpoint fresh while the parent renews the lease
// on its independent cadence.
import { openDatabase } from './database.js';
import { executeSearchJob } from './search-worker.js';

process.once('message', async (job) => {
  if (!job || !job.job_id) {
    process.exitCode = 1;
    return;
  }
  const db = await openDatabase();
  try {
    const result = await executeSearchJob(db, job, {
      log: (...args) => console.error(...args),
    });
    // A child that lost the lease or was cancelled exits zero: the outcome
    // belongs to the platform, not to a crash.
    if (result && result.state && result.state !== 'succeeded' && result.state !== 'lost_lease' && result.state !== 'cancelled' && result.state !== 'superseded') {
      process.exitCode = 1;
    }
  } catch (e) {
    console.error('Search attempt failed', job.job_id, e.code || e.name);
    process.exitCode = 1;
  } finally {
    await db.close();
  }
});
