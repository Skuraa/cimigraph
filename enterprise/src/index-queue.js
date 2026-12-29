import { randomUUID } from 'node:crypto';
import { ApiError, identifier } from './api-error.js';

export async function migrateQueue(q) {
  await q(`CREATE TABLE IF NOT EXISTS cimigraph_index_limits (
    id INTEGER PRIMARY KEY CHECK(id=1), max_running INTEGER NOT NULL CHECK(max_running BETWEEN 1 AND 256),
    max_queued INTEGER NOT NULL CHECK(max_queued BETWEEN 1 AND 100000))`);
  await q('INSERT INTO cimigraph_index_limits VALUES (1,2,100) ON CONFLICT(id) DO NOTHING');
  await q(`CREATE TABLE IF NOT EXISTS cimigraph_sources (
    graph_id TEXT PRIMARY KEY, kb_id TEXT NOT NULL, source_id TEXT NOT NULL UNIQUE,
    git_url TEXT NOT NULL, branch TEXT NOT NULL)`);
  await q(`CREATE TABLE IF NOT EXISTS cimigraph_index_jobs (
    job_id TEXT PRIMARY KEY, kb_id TEXT NOT NULL, graph_id TEXT NOT NULL, source_id TEXT NOT NULL,
    request_id TEXT NOT NULL, reason TEXT NOT NULL, force_full INTEGER NOT NULL, fingerprint TEXT NOT NULL,
    state TEXT NOT NULL, phase TEXT NOT NULL, progress INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    created BIGINT NOT NULL, started BIGINT, finished BIGINT, lease_until BIGINT, owner TEXT,
    commit_sha TEXT, revision TEXT, strategy TEXT, failure TEXT,
    UNIQUE(kb_id,request_id))`);
  await q('CREATE INDEX IF NOT EXISTS cimigraph_pending ON cimigraph_index_jobs(state,created,job_id)');
  await q('CREATE INDEX IF NOT EXISTS cimigraph_job_history ON cimigraph_index_jobs(kb_id,created,job_id)');
  await q(
    `CREATE UNIQUE INDEX IF NOT EXISTS cimigraph_one_running ON cimigraph_index_jobs(graph_id) WHERE state='running'`,
  );
  await q(
    `CREATE TABLE IF NOT EXISTS cimigraph_retired_indexes (snapshot_id TEXT PRIMARY KEY, retired BIGINT NOT NULL)`,
  );
}

// Lock the namespace even before a graph has its first published revision.
export async function lockGraph(db, q, id) {
  if (db.driver === 'postgres') await q('SELECT pg_advisory_xact_lock(hashtextextended(?,31))', [id]);
}

function validateSource(gitUrl, branch) {
  if (
    typeof gitUrl !== 'string' ||
    gitUrl.length > 1024 ||
    !/^https:\/\/[a-zA-Z0-9.-]+(:[0-9]+)?\/[a-zA-Z0-9._/-]+$/.test(gitUrl) ||
    gitUrl
      .split('/')
      .slice(3)
      .some((p) => !p || p === '..' || p === '.')
  )
    throw new ApiError(400, 'Use an approved HTTPS Git URL without credentials');
  if (
    typeof branch !== 'string' ||
    branch.length > 200 ||
    !/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/.test(branch) ||
    branch.includes('..') ||
    branch === 'HEAD' ||
    branch.split('/').some((p) => !p || p.startsWith('.') || p.endsWith('.') || p.endsWith('.lock'))
  )
    throw new ApiError(400, 'Invalid branch');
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
  trigger: r.reason,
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
export function dbTime(db) {
  return db.driver === 'postgres'
    ? 'CAST(EXTRACT(EPOCH FROM clock_timestamp())*1000 AS BIGINT)'
    : "CAST(unixepoch('subsec')*1000 AS INTEGER)";
}
export async function retireSnapshot(db, q, snapshot) {
  await q(
    `INSERT INTO cimigraph_retired_indexes VALUES (?,${dbTime(db)}) ON CONFLICT(snapshot_id) DO NOTHING`,
    [snapshot],
  );
}

export function indexQueue(db, policy = sourcePolicy(process.env.CIMIGRAPH_INDEX_SOURCES)) {
  // Use the database clock for all leases. No synchronized clocks required across pods.
  const now = dbTime(db);
  const limits = async (q) =>
    (
      await q(
        'SELECT * FROM cimigraph_index_limits WHERE id=1' + (db.driver === 'postgres' ? ' FOR UPDATE' : ''),
      )
    )[0];
  const source = async (q, kb, id) => {
    const [s] = await q('SELECT * FROM cimigraph_sources WHERE kb_id=? AND graph_id=?', [kb, id]);
    if (!s) throw new ApiError(404, 'Index binding not found');
    return s;
  };
  const held = `job_id=? AND owner=? AND state='running' AND lease_until>${now}`;
  async function complete(q, job, state, revision, error = null) {
    const rows = await q(
      `UPDATE cimigraph_index_jobs SET state=?,phase=?,finished=${now},revision=?,failure=?,
      progress=CASE WHEN ?='failed' THEN progress ELSE 100 END,owner=NULL,lease_until=NULL
      WHERE ${held} RETURNING job_id`,
      [state, state, revision, error, state, job.job_id, job.owner],
    );
    if (!rows.length) throw new ApiError(409, 'Task lease lost');
  }
  return {
    async capacity(body) {
      return db.transaction(async (q) => {
        if (body !== undefined) {
          const { maxRunning, maxQueued } = body;
          if (
            Object.keys(body).length !== 2 ||
            !Number.isInteger(maxRunning) ||
            maxRunning < 1 ||
            maxRunning > 256 ||
            !Number.isInteger(maxQueued) ||
            maxQueued < 1 ||
            maxQueued > 100000
          )
            throw new ApiError(400, 'Invalid index limits');
          await q('UPDATE cimigraph_index_limits SET max_running=?,max_queued=? WHERE id=1', [
            maxRunning,
            maxQueued,
          ]);
        }
        const config = await limits(q);
        const counts = await q(
          "SELECT state,COUNT(*) AS n FROM cimigraph_index_jobs WHERE state IN ('running','queued') GROUP BY state",
        );
        return {
          maxRunning: config.max_running,
          maxQueued: config.max_queued,
          running: 0,
          queued: 0,
          ...Object.fromEntries(counts.map((row) => [row.state, Number(row.n)])),
        };
      });
    },
    async submit(kb, id, b) {
      identifier(kb);
      identifier(id);
      const { trigger, requestId, gitUrl, branch, full = false } = b;
      identifier(requestId);
      const bind = trigger === 'bind';
      if (
        !['bind', 'manual', 'scheduled', 'push'].includes(trigger) ||
        typeof full !== 'boolean' ||
        Object.keys(b).some(
          (k) => !['trigger', 'requestId', 'full', ...(bind ? ['gitUrl', 'branch'] : [])].includes(k),
        )
      )
        throw new ApiError(400, 'Invalid indexing request');
      if (bind) policy(kb, gitUrl, branch);
      const fingerprint = JSON.stringify([id, trigger, gitUrl, branch, full]);
      return db.transaction(async (q) => {
        const config = await limits(q);
        const [prior] = await q('SELECT * FROM cimigraph_index_jobs WHERE kb_id=? AND request_id=?', [
          kb,
          requestId,
        ]);
        if (prior) {
          if (prior.fingerprint !== fingerprint) throw new ApiError(409, 'Request ID already used');
          return describe(prior);
        }
        if (bind) {
          await lockGraph(db, q, id);
          if (
            (await q('SELECT graph_id FROM cimigraph_graphs WHERE graph_id=? AND kb_id<>?', [id, kb])).length
          )
            throw new ApiError(409, 'Graph ID already reserved');
          await q(
            `INSERT INTO cimigraph_sources(graph_id,kb_id,source_id,git_url,branch) VALUES (?,?,?,?,?)
            ON CONFLICT(graph_id) DO NOTHING`,
            [id, kb, randomUUID(), gitUrl, branch],
          );
        }
        const s = await source(q, kb, id);
        if (bind && (s.git_url !== gitUrl || s.branch !== branch))
          throw new ApiError(409, 'Source already bound');
        policy(kb, s.git_url, s.branch);
        const [pending] = await q("SELECT COUNT(*) AS n FROM cimigraph_index_jobs WHERE state='queued'");
        if (Number(pending.n) >= config.max_queued) throw new ApiError(429, 'Index queue full');
        const [row] = await q(
          `INSERT INTO cimigraph_index_jobs
          (job_id,kb_id,graph_id,source_id,request_id,reason,force_full,fingerprint,state,phase,progress,created)
          VALUES (?,?,?,?,?,?,?,?,'queued','queued',0,${now}) RETURNING *`,
          [randomUUID(), kb, id, s.source_id, requestId, trigger, full ? 1 : 0, fingerprint],
        );
        return describe(row);
      });
    },
    async binding(kb, id) {
      const s = await source(db.query, kb, id);
      return { knowledgeBaseId: kb, graphId: id, gitUrl: s.git_url, branch: s.branch, sourceId: s.source_id };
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
    async list(kb, graphId, limit) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new ApiError(400, 'Invalid limit');
      const rows = await db.query(
        'SELECT * FROM cimigraph_index_jobs WHERE kb_id=?' +
          (graphId ? ' AND graph_id=?' : '') +
          ' ORDER BY created DESC,job_id DESC LIMIT ?',
        [kb, ...(graphId ? [identifier(graphId)] : []), limit],
      );
      const [config] = await db.query('SELECT * FROM cimigraph_index_limits WHERE id=1');
      return { maxRunning: config.max_running, maxQueued: config.max_queued, items: rows.map(describe) };
    },
    async claim() {
      return db.transaction(async (q) => {
        const config = await limits(q);
        const expired = await q(
          `SELECT owner,attempts FROM cimigraph_index_jobs WHERE state='running' AND lease_until<=${now}` +
            (db.driver === 'postgres' ? ' FOR UPDATE' : ''),
        );
        for (const { owner, attempts } of expired) {
          await retireSnapshot(db, q, owner);
          if (attempts >= 3)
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
        const [busy] = await q("SELECT COUNT(*) AS n FROM cimigraph_index_jobs WHERE state='running'");
        if (Number(busy.n) >= config.max_running) return;
        const [next] = await q(`SELECT j.job_id FROM cimigraph_index_jobs j WHERE j.state='queued'
          AND NOT EXISTS(SELECT 1 FROM cimigraph_index_jobs a WHERE a.graph_id=j.graph_id AND a.state='running')
          ORDER BY j.created,j.job_id LIMIT 1`);
        if (!next) return;
        const [job] = await q(
          `UPDATE cimigraph_index_jobs SET state='running',phase='fetch',progress=5,attempts=attempts+1,
          started=${now},owner=?,lease_until=${now}+${lease},commit_sha=NULL,strategy=NULL WHERE job_id=? RETURNING *`,
          [randomUUID(), next.job_id],
        );
        const s = await source(q, job.kb_id, job.graph_id);
        return { ...job, git_url: s.git_url, branch: s.branch };
      });
    },
    async heartbeat(job, phase, progress, commit = null, strategy = null) {
      const rows = await db.query(
        `UPDATE cimigraph_index_jobs SET lease_until=${now}+${lease},
        phase=coalesce(?,phase),progress=coalesce(?,progress),commit_sha=coalesce(?,commit_sha),strategy=coalesce(?,strategy)
        WHERE ${held} RETURNING job_id`,
        [phase ?? null, progress ?? null, commit, strategy, job.job_id, job.owner],
      );
      if (!rows.length) throw new ApiError(409, 'Task lease lost');
    },
    complete,
    async prune() {
      await db.query(`DELETE FROM cimigraph_index_jobs WHERE finished<${now}-2592000000`);
      return db.query(
        `SELECT snapshot_id FROM cimigraph_retired_indexes WHERE retired<${now}-86400000 LIMIT 50`,
      );
    },
    async retire(q, snapshot) {
      await retireSnapshot(db, q, snapshot);
    },
  };
}
