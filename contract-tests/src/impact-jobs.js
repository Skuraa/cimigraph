import { randomUUID } from 'node:crypto';
import { ApiError } from './api-error.js';
import { dbTime } from './index-queue.js';
import { key } from './projection.js';
import { defaultTypes, graphQuery, queryScope, step } from './query.js';

export async function migrateImpact(q) {
  await q(`CREATE TABLE IF NOT EXISTS cimigraph_reports (
    job_id TEXT PRIMARY KEY, kb_id TEXT NOT NULL, requester TEXT NOT NULL,
    state TEXT NOT NULL, options TEXT NOT NULL, progress TEXT NOT NULL,
    updated BIGINT NOT NULL, expires BIGINT NOT NULL)`);
  await q(
    'CREATE INDEX IF NOT EXISTS cimigraph_reports_pending ON cimigraph_reports(state,updated)',
  );
  await q(`CREATE TABLE IF NOT EXISTS cimigraph_results (
    job_id TEXT NOT NULL REFERENCES cimigraph_reports(job_id) ON DELETE CASCADE,
    seq BIGINT NOT NULL, node_key TEXT NOT NULL, file_key TEXT, data TEXT NOT NULL,
    PRIMARY KEY(job_id,seq), UNIQUE(job_id,node_key))`);
}

const pageSize = 500;
const ttl = 86400000;
function describe(row) {
  const { snapshot, maxDepth, direction, crossRepository } = JSON.parse(row.options);
  const { counts, target, stale, reason, fileCount } = JSON.parse(row.progress);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  return {
    knowledgeBaseId: row.kb_id,
    jobId: row.job_id,
    status: row.state,
    snapshot,
    target,
    direction,
    maxDepth,
    crossRepository: crossRepository ? 'explicit-contracts' : 'off',
    impactedCount: total,
    directCount: counts[1] ?? 0,
    indirectCount: total - (counts[1] ?? 0),
    fileCount,
    byDepthCounts: counts,
    staleLinks: stale,
    partial: row.state !== 'succeeded' || stale,
    reason,
    expiresAt: new Date(Number(row.expires)).toISOString(),
  };
}

// seq is a stable keyset cursor, not a result count. Gaps are intentional
// when a cycle or multiple parents lead to an already visited node.
async function append(q, id, seq, nodes) {
  if (!nodes.length) return 0;
  const rows = await q(
    'INSERT INTO cimigraph_results VALUES ' +
      nodes.map(() => '(?,?,?,?,?)').join(',') +
      ' ON CONFLICT(job_id,node_key) DO NOTHING RETURNING seq',
    nodes.flatMap((node, i) => [
      id,
      seq + i,
      key(JSON.stringify([node.graphId, node.id])),
      node.depth && node.filePath ? key(JSON.stringify([node.graphId, node.filePath])) : null,
      JSON.stringify(node),
    ]),
  );
  return rows.length;
}

export function impactJobs(db) {
  const now = dbTime(db);
  return {
    async submit(kb, requester, body) {
      if ('offset' in body || 'limit' in body)
        throw new ApiError(400, 'Page the results with cursor and limit');
      const { target, snapshot, ...resolution } = await graphQuery(db, kb, 'impact', body, true);
      if (!target) return { ...resolution, snapshot };
      const options = { direction: 'upstream', maxDepth: 3, ...body, snapshot };
      const id = randomUUID();
      return db.transaction(async (q) => {
        if (db.driver === 'postgres') await q('SELECT pg_advisory_xact_lock(139796715)');
        const [load] = await q(
          `SELECT count(*) AS n FROM cimigraph_reports WHERE state IN ('queued','running') AND expires>${now}`,
        );
        if (Number(load.n) >= 100) throw new ApiError(429, 'Impact queue full');
        const progress = { done: -1, seq: 1, counts: {}, target, stale: false };
        const [row] = await q(
          `INSERT INTO cimigraph_reports VALUES (?,?,?,'queued',?,?,${now},${now}+${ttl}) RETURNING *`,
          [id, kb, requester, JSON.stringify(options), JSON.stringify(progress)],
        );
        await append(q, id, 0, [{ ...target, depth: 0 }]);
        return describe(row);
      });
    },
    async read(kb, requester, id, cursor, limit, cancel = false) {
      if (
        !Number.isSafeInteger(cursor) ||
        cursor < 0 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 200
      )
        throw new ApiError(400, 'Invalid cursor or limit');
      const run = cancel ? db.transaction.bind(db) : db.read.bind(db);
      return run(async (q) => {
        const where = `kb_id=? AND requester=? AND job_id=? AND expires>${now}`;
        const values = [kb, requester, id];
        if (cancel)
          await q(
            `UPDATE cimigraph_reports SET state='cancelled' WHERE ${where} AND state IN ('queued','running')`,
            values,
          );
        const [row] = await q('SELECT * FROM cimigraph_reports WHERE ' + where, values);
        if (!row) throw new ApiError(404, 'Impact job not found');
        const result = describe(row);
        if (row.state !== 'succeeded' || cancel) return result;
        const rows = await q(
          'SELECT seq,data FROM cimigraph_results WHERE job_id=? AND seq>? ORDER BY seq LIMIT ?',
          [id, cursor, limit + 1],
        );
        const page = rows.slice(0, limit);
        return {
          ...result,
          items: page.map((r) => JSON.parse(r.data)),
          nextCursor: rows.length > limit ? Number(page.at(-1).seq) : null,
        };
      });
    },
    async advance() {
      let job;
      try {
        return await db.transaction(
          async (q) => {
            // One bounded transaction per batch across API replicas. Crash = rollback,
            // another replica picks up the last committed frontier.
            if (
              db.driver === 'postgres' &&
              !(await q('SELECT pg_try_advisory_xact_lock(139796716) AS acquired'))[0].acquired
            )
              return false;
            [job] = await q(
              `SELECT * FROM cimigraph_reports WHERE state IN ('queued','running') AND expires>${now}
            ORDER BY updated,job_id LIMIT 1` +
                (db.driver === 'postgres' ? ' FOR UPDATE SKIP LOCKED' : ''),
            );
            if (!job) return false;
            const opts = JSON.parse(job.options),
              p = JSON.parse(job.progress);
            await queryScope(q, job.kb_id, opts);
            const batch = await q(
              'SELECT seq,data FROM cimigraph_results WHERE job_id=? AND seq>? ORDER BY seq LIMIT 128',
              [job.job_id, p.done],
            );
            const parents = [];
            for (const row of batch) {
              const n = JSON.parse(row.data);
              if (
                n.depth >= opts.maxDepth ||
                (parents.length &&
                  (parents[0].depth !== n.depth || parents[0].graphId !== n.graphId))
              )
                break;
              parents.push(n);
            }
            if (parents.length) {
              const depth = parents[0].depth + 1;
              const { hits, stale, next } = await step(
                q,
                job.kb_id,
                opts,
                parents,
                opts.direction,
                opts.relationTypes ?? defaultTypes,
                pageSize,
                p.cursor ?? {},
              );
              p.stale ||= stale;
              const count = await append(
                q,
                job.job_id,
                p.seq,
                hits.map((n) => ({ ...n, depth })),
              );
              if (count) p.counts[depth] = (p.counts[depth] ?? 0) + count;
              p.seq += hits.length;
              p.cursor = next;
              if (!next) p.done = Number(batch[parents.length - 1].seq);
            } else {
              const [files] = await q(
                'SELECT COUNT(DISTINCT file_key) AS n FROM cimigraph_results WHERE job_id=?',
                [job.job_id],
              );
              p.fileCount = Number(files.n);
            }
            await q(
              `UPDATE cimigraph_reports SET state=?,progress=?,updated=${now},expires=${now}+${ttl} WHERE job_id=?`,
              [parents.length ? 'running' : 'succeeded', JSON.stringify(p), job.job_id],
            );
            return true;
          },
          db.driver === 'postgres' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : undefined,
        );
      } catch (e) {
        if (!job || ['40001', '40P01', 'GRAPH_STORAGE_UNAVAILABLE'].includes(e.code)) throw e;
        const p = JSON.parse(job.progress);
        p.reason =
          e instanceof ApiError && [404, 409].includes(e.status)
            ? 'snapshot_changed'
            : 'analysis_failed';
        await db.query(
          `UPDATE cimigraph_reports SET state='failed',progress=? WHERE job_id=? AND progress=? AND state IN ('queued','running')`,
          [JSON.stringify(p), job.job_id, job.progress],
        );
        return true;
      }
    },
    async prune() {
      await db.query(
        `DELETE FROM cimigraph_reports WHERE job_id IN (SELECT job_id FROM cimigraph_reports WHERE expires<=${now} LIMIT 5) AND expires<=${now}`,
      );
    },
  };
}
