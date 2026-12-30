import { randomUUID } from 'node:crypto';
import { ApiError, identifier } from './api-error.js';
import { validateSource } from './git-source-validation.js';
import { dbTime } from './db-time.js';
import { claimRetired, reclaimed } from './snapshots.js';

export async function migrateQueue(q) {
  await q(`CREATE TABLE IF NOT EXISTS cimigraph_index_limits (
    id INTEGER PRIMARY KEY CHECK(id=1), max_running INTEGER NOT NULL CHECK(max_running BETWEEN 1 AND 256),
    max_queued INTEGER NOT NULL CHECK(max_queued BETWEEN 1 AND 100000),
    max_per_kb INTEGER NOT NULL DEFAULT 1 CHECK(max_per_kb BETWEEN 1 AND 256))`);
  await q(
    'INSERT INTO cimigraph_index_limits(id,max_running,max_queued) VALUES (1,2,100) ON CONFLICT(id) DO NOTHING',
  );
  await q(`CREATE TABLE IF NOT EXISTS cimigraph_sources (
    graph_id TEXT PRIMARY KEY, kb_id TEXT NOT NULL, source_id TEXT NOT NULL UNIQUE,
    git_url TEXT NOT NULL, branch TEXT NOT NULL)`);
  await q(`CREATE TABLE IF NOT EXISTS cimigraph_index_jobs (
    job_id TEXT PRIMARY KEY, kb_id TEXT NOT NULL, graph_id TEXT NOT NULL, source_id TEXT NOT NULL,
    request_id TEXT NOT NULL, reason TEXT NOT NULL, force_full INTEGER NOT NULL, fingerprint TEXT NOT NULL,
    state TEXT NOT NULL, phase TEXT NOT NULL, progress INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    created BIGINT NOT NULL, started BIGINT, finished BIGINT, lease_until BIGINT, owner TEXT,
    commit_sha TEXT, revision TEXT, strategy TEXT, failure TEXT, cancel_requested INTEGER NOT NULL DEFAULT 0,
    UNIQUE(kb_id,request_id))`);
  await q(
    'CREATE INDEX IF NOT EXISTS cimigraph_pending ON cimigraph_index_jobs(state,created,job_id)',
  );
  await q(
    'CREATE INDEX IF NOT EXISTS cimigraph_job_history ON cimigraph_index_jobs(kb_id,created,job_id)',
  );
  await q(
    `CREATE UNIQUE INDEX IF NOT EXISTS cimigraph_one_running ON cimigraph_index_jobs(graph_id) WHERE state='running'`,
  );
  await q(
    `CREATE TABLE IF NOT EXISTS cimigraph_retired_indexes (snapshot_id TEXT PRIMARY KEY, retired BIGINT NOT NULL)`,
  );
}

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
export async function retireSnapshot(db, q, snapshot) {
  await q(
    `INSERT INTO cimigraph_retired_indexes VALUES (?,${dbTime(db)}) ON CONFLICT(snapshot_id) DO NOTHING`,
    [snapshot],
  );
}

// Upgrade pre-v3 databases: the cancel flag column. SQLite has no
// "ADD COLUMN IF NOT EXISTS", so probe the table info first.
export async function migrateQueueV3(db, q) {
  const columns =
    db.driver === 'postgres'
      ? await q(
          "SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='cimigraph_index_jobs' AND column_name='cancel_requested'",
        )
      : await q(
          "SELECT 1 FROM pragma_table_info('cimigraph_index_jobs') WHERE name='cancel_requested'",
        );
  if (!columns.length)
    await q(
      'ALTER TABLE cimigraph_index_jobs ADD COLUMN cancel_requested INTEGER NOT NULL DEFAULT 0',
    );
}

// v4: per-knowledge-base concurrency quota on the limits row.
export async function migrateQueueV4(db, q) {
  const columns =
    db.driver === 'postgres'
      ? await q(
          "SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='cimigraph_index_limits' AND column_name='max_per_kb'",
        )
      : await q(
          "SELECT 1 FROM pragma_table_info('cimigraph_index_limits') WHERE name='max_per_kb'",
        );
  if (!columns.length)
    await q('ALTER TABLE cimigraph_index_limits ADD COLUMN max_per_kb INTEGER NOT NULL DEFAULT 1');
}

// v5: retry idempotency is independent of client-controlled request IDs.
export async function migrateQueueV5(q) {
  await q('ALTER TABLE cimigraph_index_jobs ADD COLUMN retry_of TEXT');
  await q(
    'CREATE UNIQUE INDEX cimigraph_retry_parent ON cimigraph_index_jobs(kb_id,retry_of) WHERE retry_of IS NOT NULL',
  );
}

export function indexQueue(db, policy = sourcePolicy(process.env.CIMIGRAPH_INDEX_SOURCES)) {
  // Use the database clock for all leases. No synchronized clocks required across pods.
  const now = dbTime(db);
  const limits = async (q) =>
    (
      await q(
        'SELECT * FROM cimigraph_index_limits WHERE id=1' +
          (db.driver === 'postgres' ? ' FOR UPDATE' : ''),
      )
    )[0];
  const source = async (q, kb, id) => {
    const [s] = await q('SELECT * FROM cimigraph_sources WHERE kb_id=? AND graph_id=?', [kb, id]);
    if (!s) throw new ApiError(404, 'Index binding not found');
    return s;
  };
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
    async capacity(body) {
      return db.transaction(async (q) => {
        if (body !== undefined) {
          const { maxRunning, maxQueued, maxPerKb } = body;
          if (
            Object.keys(body).length !== 3 ||
            !Number.isInteger(maxRunning) ||
            maxRunning < 1 ||
            maxRunning > 256 ||
            !Number.isInteger(maxQueued) ||
            maxQueued < 1 ||
            maxQueued > 100000 ||
            !Number.isInteger(maxPerKb) ||
            maxPerKb < 1 ||
            maxPerKb > 256
          )
            throw new ApiError(400, 'Invalid index limits');
          await q(
            'UPDATE cimigraph_index_limits SET max_running=?,max_queued=?,max_per_kb=? WHERE id=1',
            [maxRunning, maxQueued, maxPerKb],
          );
        }
        const config = await limits(q);
        const counts = await q(
          "SELECT state,COUNT(*) AS n FROM cimigraph_index_jobs WHERE state IN ('running','queued') GROUP BY state",
        );
        return {
          maxRunning: config.max_running,
          maxQueued: config.max_queued,
          maxPerKb: config.max_per_kb,
          running: 0,
          queued: 0,
          ...Object.fromEntries(counts.map((row) => [row.state, Number(row.n)])),
        };
      });
    },
    async submit(kb, id, b, expectedSourceId) {
      identifier(kb);
      identifier(id);
      const { requestId, gitUrl, branch, full = false } = b;
      identifier(requestId);
      if (
        typeof full !== 'boolean' ||
        typeof gitUrl !== 'string' ||
        typeof branch !== 'string' ||
        Object.keys(b).some((k) => !['requestId', 'gitUrl', 'branch', 'full'].includes(k))
      )
        throw new ApiError(400, 'Invalid indexing request');
      // Every request names the authorized repository and branch. Whether it
      // binds the graph for the first time or refreshes an existing binding is
      // decided here from the stored source, never by the caller.
      policy(kb, gitUrl, branch);
      const fingerprint = JSON.stringify([id, gitUrl, branch, full]);
      return db.transaction(async (q) => {
        const config = await limits(q);
        const [prior] = await q(
          'SELECT * FROM cimigraph_index_jobs WHERE kb_id=? AND request_id=?',
          [kb, requestId],
        );
        if (prior) {
          if (prior.fingerprint !== fingerprint) throw new ApiError(409, 'Request ID already used');
          return describe(prior);
        }
        await lockGraph(db, q, id);
        const [bound] = await q('SELECT * FROM cimigraph_sources WHERE graph_id=?', [id]);
        // An optional source ETag turns this into a refresh-only request. Check
        // under the same graph lock as unbind, before creating either row.
        if (
          expectedSourceId !== undefined &&
          (bound?.kb_id !== kb || bound.source_id !== expectedSourceId)
        )
          throw new ApiError(412, 'Source changed. Reload the current binding.');
        if (bound) {
          // A graph never silently changes repository; the platform allocates
          // a new graphId (or explicitly unbinds first).
          if (bound.kb_id !== kb) throw new ApiError(409, 'Graph ID already reserved');
          if (bound.git_url !== gitUrl || bound.branch !== branch)
            throw new ApiError(409, 'Graph already bound to a different repository or branch');
        } else {
          if (
            (
              await q('SELECT graph_id FROM cimigraph_graphs WHERE graph_id=? AND kb_id<>?', [
                id,
                kb,
              ])
            ).length
          )
            throw new ApiError(409, 'Graph ID already reserved');
          await q(
            'INSERT INTO cimigraph_sources(graph_id,kb_id,source_id,git_url,branch) VALUES (?,?,?,?,?)',
            [id, kb, randomUUID(), gitUrl, branch],
          );
        }
        const s = await source(q, kb, id);
        const [pending] = await q(
          "SELECT COUNT(*) AS n FROM cimigraph_index_jobs WHERE state='queued'",
        );
        if (Number(pending.n) >= config.max_queued) throw new ApiError(429, 'Index queue full');
        const [row] = await q(
          `INSERT INTO cimigraph_index_jobs
          (job_id,kb_id,graph_id,source_id,request_id,reason,force_full,fingerprint,state,phase,progress,created)
          VALUES (?,?,?,?,?,'submit',?,?,'queued','queued',0,${now}) RETURNING *`,
          [randomUUID(), kb, id, s.source_id, requestId, full ? 1 : 0, fingerprint],
        );
        return describe(row);
      });
    },
    async binding(kb, id) {
      const s = await source(db.query, kb, id);
      return {
        knowledgeBaseId: kb,
        graphId: id,
        gitUrl: s.git_url,
        branch: s.branch,
        sourceId: s.source_id,
      };
    },
    async unbind(kb, id, sourceId) {
      await db.transaction(async (q) => {
        await limits(q);
        await lockGraph(db, q, id);
        const s = await source(q, kb, id);
        if (s.source_id !== sourceId) throw new ApiError(409, 'Source changed');
        if (
          (
            await q(
              "SELECT job_id FROM cimigraph_index_jobs WHERE graph_id=? AND state IN ('queued','running') LIMIT 1",
              [id],
            )
          ).length
        )
          throw new ApiError(409, 'Wait for indexing to finish');
        await q('DELETE FROM cimigraph_sources WHERE graph_id=? AND kb_id=?', [id, kb]);
      });
    },
    async get(kb, jobId) {
      const [r] = await db.query('SELECT * FROM cimigraph_index_jobs WHERE kb_id=? AND job_id=?', [
        kb,
        jobId,
      ]);
      if (!r) throw new ApiError(404, 'Job not found');
      return describe(r);
    },
    // Cancellation: queued tasks stop immediately; a running task is revoked —
    // the lease holder observes it on its next heartbeat and finishes as
    // cancelled, and the expiry path in claim() honours the request instead of
    // retrying, so a cancelled task never publishes.
    async cancel(kb, jobId) {
      return db.transaction(async (q) => {
        // Claim uses this same lock before selecting a queued row.
        await limits(q);
        const [job] = await q('SELECT * FROM cimigraph_index_jobs WHERE kb_id=? AND job_id=?', [
          kb,
          jobId,
        ]);
        if (!job) throw new ApiError(404, 'Job not found');
        if (['succeeded', 'skipped', 'failed', 'cancelled'].includes(job.state))
          return describe(job);
        if (job.state === 'queued')
          await q(
            `UPDATE cimigraph_index_jobs SET state='cancelled',phase='cancelled',finished=${now} WHERE job_id=?`,
            [jobId],
          );
        else
          await q(
            `UPDATE cimigraph_index_jobs SET cancel_requested=1 WHERE job_id=? AND state='running'`,
            [jobId],
          );
        const [row] = await q('SELECT * FROM cimigraph_index_jobs WHERE job_id=?', [jobId]);
        return describe(row);
      });
    },
    // One retry intent per parent. Retrying a failed child creates the next
    // attempt. The limits row serializes this lookup with submit and unbind.
    async retry(kb, jobId) {
      return db.transaction(async (q) => {
        const config = await limits(q);
        const [job] = await q('SELECT * FROM cimigraph_index_jobs WHERE kb_id=? AND job_id=?', [
          kb,
          jobId,
        ]);
        if (!job) throw new ApiError(404, 'Job not found');
        if (!['failed', 'cancelled'].includes(job.state))
          throw new ApiError(409, 'Only failed or cancelled tasks can be retried');
        const bound = await source(q, kb, job.graph_id);
        if (bound.source_id !== job.source_id) throw new ApiError(409, 'Source changed');
        policy(kb, bound.git_url, bound.branch);
        const [prior] = await q('SELECT * FROM cimigraph_index_jobs WHERE kb_id=? AND retry_of=?', [
          kb,
          job.job_id,
        ]);
        if (prior) return describe(prior);
        // Normalize the prefix of historical IDs as well as new ones. Keep
        // the public ID random; replay identity lives in retry_of instead.
        const prefix = job.request_id.slice(0, 84).replace(/[^A-Za-z0-9_.-]/g, '-');
        const requestId = `${prefix}-retry-${randomUUID()}`;
        const [pending] = await q(
          "SELECT COUNT(*) AS n FROM cimigraph_index_jobs WHERE state='queued'",
        );
        if (Number(pending.n) >= config.max_queued) throw new ApiError(429, 'Index queue full');
        const [row] = await q(
          `INSERT INTO cimigraph_index_jobs
          (job_id,kb_id,graph_id,source_id,request_id,reason,force_full,fingerprint,state,phase,progress,created,retry_of)
          VALUES (?,?,?,?,?,'retry',?,?,'queued','queued',0,${now},?) RETURNING *`,
          [
            randomUUID(),
            kb,
            job.graph_id,
            job.source_id,
            requestId,
            job.force_full,
            job.fingerprint,
            job.job_id,
          ],
        );
        return describe(row);
      });
    },
    async list(kb, graphId, limit) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 200)
        throw new ApiError(400, 'Invalid limit');
      const rows = await db.query(
        'SELECT * FROM cimigraph_index_jobs WHERE kb_id=?' +
          (graphId ? ' AND graph_id=?' : '') +
          ' ORDER BY created DESC,job_id DESC LIMIT ?',
        [kb, ...(graphId ? [identifier(graphId)] : []), limit],
      );
      const [config] = await db.query('SELECT * FROM cimigraph_index_limits WHERE id=1');
      return {
        maxRunning: config.max_running,
        maxQueued: config.max_queued,
        items: rows.map(describe),
      };
    },
    async claim() {
      return db.transaction(async (q) => {
        const config = await limits(q);
        const expired = await q(
          `SELECT owner,attempts,cancel_requested FROM cimigraph_index_jobs WHERE state='running' AND lease_until<=${now}` +
            (db.driver === 'postgres' ? ' FOR UPDATE' : ''),
        );
        for (const { owner, attempts, cancel_requested } of expired) {
          await retireSnapshot(db, q, owner);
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
      // Retired snapshots go through the read-lease protocol (D05): a snapshot
      // a native query is still reading is claimed only after the reader leaves.
      return claimRetired(db);
    },
    reclaimed: (snapshot) => reclaimed(db, snapshot),
    async retire(q, snapshot) {
      await retireSnapshot(db, q, snapshot);
    },
  };
}
