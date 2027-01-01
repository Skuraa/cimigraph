import { randomUUID } from 'node:crypto';
import { ApiError, identifier } from './api-error.js';
import { validateSource } from './git-source-validation.js';
import { dbTime } from './db-time.js';


// Lock the namespace even before a graph has its first published revision.
export async function lockGraph(db, q, id) {
  if (db.driver === 'postgres')
    await q('SELECT pg_advisory_xact_lock(hashtextextended(?,31))', [id]);
}

export function sourcePolicy(raw = '[]') {
  const rules = JSON.parse(raw);
  if (!Array.isArray(rules)) throw new Error('Invalid CIMIGRAPH_INDEX_SOURCES');
  for (const r of rules) {
    identifier(r.knowledgeBaseId);
    validateSource(r.gitUrl, r.branch);
  }
  return (kb, url, branch) => {
    validateSource(url, branch);
    if (!rules.some((r) => r.knowledgeBaseId === kb && r.gitUrl === url && r.branch === branch))
      throw new ApiError(403, 'Git source not approved for this knowledge base');
  };
}
const describe = (r) => ({
  jobId: r.job_id,
  knowledgeBaseId: r.kb_id,
  graphId: r.graph_id,
  requestId: r.request_id,
  full: !!r.force_full,
  status: r.state,
  stage: r.phase,
  progress: r.progress,
  attempts: r.attempts,
  createdAt: new Date(Number(r.created)).toISOString(),
  startedAt: r.started && new Date(Number(r.started)).toISOString(),
  finishedAt: r.finished && new Date(Number(r.finished)).toISOString(),
  commit: r.commit_sha,
  revision: r.revision,
  strategy: r.strategy,
  error: r.failure,
});
const lease = 90000;
export { dbTime };

export function graphIndexQueue(db, policy = sourcePolicy(process.env.CIMIGRAPH_INDEX_SOURCES)) {
  // Use the database clock for all leases. No synchronized clocks required across pods.
  const now = dbTime(db);
  const limits = async (q) =>
    (
      await q(
        'SELECT * FROM cimigraph_index_limits WHERE id=1' +
          (db.driver === 'postgres' ? ' FOR UPDATE' : ''),
      )
    )[0];
  const held = `job_id=? AND owner=? AND state='running' AND lease_until>${now}`;
  async function complete(q, job, state, revision = null, error = null) {
    // A cancelled task can never publish: the revoke flag is part of the same
    // row the lease is checked against, so the window between "worker decided
    // success" and "platform requested cancel" is closed atomically here.
    const revoked = state === 'succeeded' || state === 'skipped' ? ' AND cancel_requested=0' : '';
    // A child can exit before its parent's heartbeat observes cancellation.
    // Resolve that race on the leased row, not from the parent's exit reason.
    const rows = await q(
      `UPDATE cimigraph_index_jobs SET
      state=CASE WHEN cancel_requested<>0 THEN 'cancelled' ELSE ? END,
      phase=CASE WHEN cancel_requested<>0 THEN 'cancelled' ELSE ? END,
      finished=${now},revision=?,failure=CASE WHEN cancel_requested<>0 THEN 'cancelled' ELSE ? END,
      progress=CASE WHEN cancel_requested=0 AND ?='failed' THEN progress ELSE 100 END,
      owner=NULL,lease_until=NULL WHERE ${held}${revoked} RETURNING job_id`,
      [state, state, revision, error, state, job.job_id, job.owner],
    );
    if (!rows.length)
      throw new ApiError(409, 'Task lease lost' + (state === 'failed' ? '' : ' or cancelled'));
  }
  return {
    async get(kb, jobId) {
      const [r] = await db.query('SELECT * FROM cimigraph_index_jobs WHERE kb_id=? AND job_id=?', [
        kb,
        jobId,
      ]);
      if (!r) throw new ApiError(404, 'Job not found');
      return describe(r);
    },
    async claim() {
      return db.transaction(async (q) => {
        const config = await limits(q);
        const expired = await q(
          `SELECT owner,attempts,cancel_requested FROM cimigraph_index_jobs WHERE state='running' AND lease_until<=${now}` +
            (db.driver === 'postgres' ? ' FOR UPDATE' : ''),
        );
        for (const { owner, attempts, cancel_requested } of expired) {
          if (cancel_requested)
            await q(
              `UPDATE cimigraph_index_jobs SET state='cancelled',phase='cancelled',failure='cancelled',finished=${now},owner=NULL,
            lease_until=NULL WHERE owner=?`,
              [owner],
            );
          else if (attempts >= 3)
            await q(
              `UPDATE cimigraph_index_jobs SET state='failed',phase='failed',failure='lease_expired',finished=${now},owner=NULL,
            lease_until=NULL WHERE owner=?`,
              [owner],
            );
          else
            await q(
              `UPDATE cimigraph_index_jobs SET state='queued',phase='queued',progress=0,owner=NULL,lease_until=NULL WHERE owner=?`,
              [owner],
            );
        }
        const [busy] = await q(
          "SELECT COUNT(*) AS n FROM cimigraph_index_jobs WHERE state='running'",
        );
        if (Number(busy.n) >= config.max_running) return;
        // Repair stale rows in bounded batches so one claim never scans the
        // whole queue, while sustained invalid inflow still drains (cap 256
        // per claim). Selection uses an exact binding join, so any remaining
        // stale rows cannot prevent an eligible task from being leased.
        for (let repaired = 0; repaired < 256; ) {
          const batch = await q(
            `WITH head AS (
              SELECT job_id,graph_id,kb_id,source_id FROM cimigraph_index_jobs
              WHERE state='queued' ORDER BY created,job_id LIMIT 32
            ) UPDATE cimigraph_index_jobs SET state='failed',phase='failed',failure='source_changed',finished=${now}
            WHERE job_id IN (
              SELECT h.job_id FROM head h WHERE NOT EXISTS (
                SELECT 1 FROM cimigraph_sources s WHERE s.graph_id=h.graph_id
                AND s.kb_id=h.kb_id AND s.source_id=h.source_id
              )
            ) RETURNING job_id`,
          );
          repaired += batch.length;
          if (batch.length < 32) break;
        }
        // Per-knowledge-base running counts are computed once (bounded by
        // max_running rows) instead of once per queued candidate: a saturated
        // pool walks the queued index entries only, with no correlated probe.
        const [next] = await q(
          `WITH running_graphs AS (
             SELECT DISTINCT graph_id FROM cimigraph_index_jobs WHERE state='running'
           ), running_kb AS (
             SELECT kb_id,COUNT(*) AS n FROM cimigraph_index_jobs WHERE state='running' GROUP BY kb_id
           ), last_claim AS (
             SELECT kb_id,MAX(started) AS last_started FROM cimigraph_index_jobs
             WHERE started IS NOT NULL GROUP BY kb_id
           )
           SELECT j.job_id,s.git_url,s.branch FROM cimigraph_index_jobs j
           JOIN cimigraph_sources s ON s.graph_id=j.graph_id AND s.kb_id=j.kb_id AND s.source_id=j.source_id
           LEFT JOIN running_graphs g ON g.graph_id=j.graph_id
           LEFT JOIN running_kb r ON r.kb_id=j.kb_id
           LEFT JOIN last_claim c ON c.kb_id=j.kb_id
           WHERE j.state='queued' AND g.graph_id IS NULL AND coalesce(r.n,0) < ?
           ORDER BY coalesce(c.last_started,0),j.created,j.job_id LIMIT 1`,
          [config.max_per_kb],
        );
        if (!next) return;
        const [job] = await q(
          `UPDATE cimigraph_index_jobs SET state='running',phase='fetch',progress=5,attempts=attempts+1,
           started=${now},owner=?,lease_until=${now}+${lease},commit_sha=NULL,strategy=NULL WHERE job_id=? RETURNING *`,
          [randomUUID(), next.job_id],
        );
        return { ...job, git_url: next.git_url, branch: next.branch };
      });
    },
    async heartbeat(job, phase, progress, commit = null, strategy = null) {
      const rows = await db.query(
        `UPDATE cimigraph_index_jobs SET lease_until=${now}+${lease},
        phase=coalesce(?,phase),progress=coalesce(?,progress),commit_sha=coalesce(?,commit_sha),strategy=coalesce(?,strategy)
        WHERE ${held} RETURNING cancel_requested`,
        [phase ?? null, progress ?? null, commit, strategy, job.job_id, job.owner],
      );
      if (!rows.length) throw new ApiError(409, 'Task lease lost');
      if (rows[0].cancel_requested) throw new ApiError(409, 'Task cancelled');
    },
    complete,
    async prune() {
      await db.query(`DELETE FROM cimigraph_index_jobs WHERE finished<${now}-2592000000`);
    },
  };
}
