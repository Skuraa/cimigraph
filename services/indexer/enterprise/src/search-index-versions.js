import { randomUUID } from 'node:crypto';
import { ApiError, identifier } from './api-error.js';
import { dbTime } from './db-time.js';

// Hybrid-search tasks and the index version registry (design §4.1). The
// logical tables carry no cross-table foreign keys on purpose: deleting a
// graph must not cascade away the clues the collector needs to eventually
// reclaim the search shards behind it.
export const SEARCH_JOB_STATES = [
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'superseded',
];

// Reclaim grace must exceed the longest request timeout (design §4.3).
export const SEARCH_GRACE_MS = 600000;
// Finished-task history, aligned with index-job pruning.
export const SEARCH_RETENTION_MS = 2592000000;
// First-release retry policy (repair plan A2): three claims total, with the
// backoff between the first (30s) and the second (120s) attempt. A failure
// with no scheduled retry is terminal.
export const SEARCH_MAX_ATTEMPTS = 3;
export const SEARCH_RETRY_DELAYS_MS = [30000, 120000];
const lease = 90000;

function markOf(raw) {
  try {
    const data = raw ? JSON.parse(raw) : null;
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

// Tolerates a pre-migration database (schema v7) everywhere: callers treat a
// missing search registry as "feature disabled", never as an error.
export const missingSearchRegistry = (error) =>
  !!error &&
  (error.code === '42P01' ||
    /cimigraph_search_(settings|jobs|heads|manifests|manifest_parts|parts|files|epochs|job_links|profiles)/.test(
      String(error.message),
    ));

async function readSettings(q, kb) {
  const [row] = await q('SELECT enabled,profile_id FROM cimigraph_search_settings WHERE kb_id=?', [
    kb,
  ]);
  return row ? { enabled: !!row.enabled, profileId: row.profile_id || null } : null;
}

async function setLinkOutcome(q, jobIds, outcome) {
  if (!jobIds.length) return 0;
  const holes = jobIds.map(() => '?').join(',');
  const rows = await q(
    `UPDATE cimigraph_search_job_links SET outcome=? WHERE outcome IS NULL AND search_job_id IN (${holes})`,
    [outcome, ...jobIds],
  );
  return rows.length;
}

// Search visibility epochs (design §4.1): graph publish, unbind, delete and
// switch toggles all bump the generation inside the caller's transaction.
async function bumpEpoch(q, kb, now) {
  const [row] = await q(
    `INSERT INTO cimigraph_search_epochs(kb_id,generation) VALUES (?,1)
    ON CONFLICT(kb_id) DO UPDATE SET generation=cimigraph_search_epochs.generation+1 RETURNING generation`,
    [kb],
  );
  return Number(row.generation);
}

export async function searchSettings(db, kb) {
  // A knowledge base that never opted in keeps its legacy behaviour: a missing
  // settings row (or a not-yet-migrated local database) reads as "disabled".
  try {
    return await readSettings(db.query, kb);
  } catch (error) {
    if (missingSearchRegistry(error)) return null;
    throw error;
  }
}

export async function setSearchEnabled(db, kb, enabled, profileId = null) {
  identifier(kb);
  if (profileId != null) identifier(profileId);
  const on = !!enabled;
  return db.transaction(async (q) => {
    const now = dbTime(db);
    const [prior] = await q('SELECT profile_id FROM cimigraph_search_settings WHERE kb_id=?', [kb]);
    const previous = prior ? prior.profile_id || null : null;
    await q(
      `INSERT INTO cimigraph_search_settings(kb_id,enabled,profile_id,updated) VALUES (?,?,?,${now})
      ON CONFLICT(kb_id) DO UPDATE SET enabled=EXCLUDED.enabled,profile_id=EXCLUDED.profile_id,updated=${now}`,
      [kb, on ? 1 : 0, profileId],
    );
    const generation = await bumpEpoch(q, kb, now);
    // Switching off (or moving to another profile) withdraws everything the
    // previous configuration had in flight: tasks, heads and manifests.
    const scope = !on || (profileId != null && previous != null && profileId !== previous) ? previous : null;
    if (scope) {
      // Switching off withdraws everything in flight, including tasks that
      // failed and are waiting out their retry backoff (repair plan A3).
      const cancelled = await q(
        `UPDATE cimigraph_search_jobs SET state='cancelled',failure='disabled',finished=${now},
        owner=NULL,lease_until=NULL,next_run=NULL
        WHERE kb_id=? AND profile_id=? AND
        (state IN ('queued','running') OR (state='failed' AND next_run IS NOT NULL)) RETURNING job_id`,
        [kb, scope],
      );
      await setLinkOutcome(q, cancelled.map((r) => r.job_id), 'cancelled');
      await q(
        `UPDATE cimigraph_search_heads SET state='retired',updated=${now} WHERE kb_id=? AND profile_id=? AND state<>'retired'`,
        [kb, scope],
      );
      await q(
        `UPDATE cimigraph_search_manifests SET state='retired',retire_after=${now}+${SEARCH_GRACE_MS}
        WHERE kb_id=? AND profile_id=? AND state='published'`,
        [kb, scope],
      );
    }
    return { knowledgeBaseId: kb, enabled: on, profileId: profileId ?? previous, generation };
  });
}

// Trigger a search task for one published graph revision, inside the same
// transaction that publishes the graph pointer (design §4.2 step 1). The
// switch-off dry run still maintains epoch and head visibility but creates
// no task; an unconfigured knowledge base is a pure no-op returning null.
export async function ensureSearchIndexJob(db, q, opts) {
  const { kb, graphId, revision, sourceId, indexJobId, commitSha = null, estimatedNodes = null } = opts;
  let settings;
  try {
    settings = await readSettings(q, kb);
  } catch (error) {
    if (missingSearchRegistry(error)) return null;
    throw error;
  }
  if (!settings) return null;
  const now = dbTime(db);
  // A configured knowledge base moves the epoch on every graph publish, even
  // while the switch is off: graph visibility must still change exactly once.
  await bumpEpoch(q, kb, now);
  await q(
    `UPDATE cimigraph_search_heads SET state='stale',updated=${now}
    WHERE kb_id=? AND graph_id=? AND state='active' AND revision<>?`,
    [kb, graphId, revision],
  );
  const superseded = await q(
    `UPDATE cimigraph_search_jobs SET state='superseded',finished=${now},owner=NULL,lease_until=NULL,next_run=NULL
    WHERE kb_id=? AND graph_id=? AND revision<>? AND
    (state IN ('queued','running') OR (state='failed' AND next_run IS NOT NULL)) RETURNING job_id`,
    [kb, graphId, revision],
  );
  await setLinkOutcome(q, superseded.map((r) => r.job_id), 'superseded');
  if (!settings.enabled || !settings.profileId) return null;
  const [graph] = await q(
    'SELECT storage_id,metadata FROM cimigraph_graphs WHERE kb_id=? AND graph_id=? AND revision=?',
    [kb, graphId, revision],
  );
  if (!graph) throw new ApiError(409, 'Graph revision is no longer active');
  // Repair plan A.3: only the currently managed source may build. A graph
  // with no cimigraph_sources binding, or one bound to another source, is a
  // manual publish: the task is recorded as terminally failed
  // 'unsupported_source' (design: manual graphs keep symbol-only capability
  // in the first release) instead of queueing work that no worker may run.
  const [binding] = await q('SELECT source_id FROM cimigraph_sources WHERE graph_id=?', [graphId]);
  const managed = !!binding && binding.source_id === sourceId;
  const commit = commitSha ?? (markOf(graph.metadata).lastCommit || null);
  const checkpoint = JSON.stringify({
    stage: 'queued',
    progress: 0,
    ...(estimatedNodes != null ? { estimatedNodes } : {}),
  });
  // One logical task per (kb,graph,revision,profile): a re-trigger re-arms a
  // failed or cancelled attempt instead of queueing a duplicate.
  const [job] = await q(
    `INSERT INTO cimigraph_search_jobs(job_id,kb_id,graph_id,source_id,revision,storage_id,commit_sha,profile_id,
    state,attempt,cancel_requested,checkpoint,created)
    VALUES (?,?,?,?,?,?,?,?, 'queued',0,0,?,${now})
    ON CONFLICT(kb_id,graph_id,revision,profile_id) DO UPDATE SET
      source_id=EXCLUDED.source_id,commit_sha=EXCLUDED.commit_sha,
      state=CASE WHEN cimigraph_search_jobs.state IN ('failed','cancelled') THEN 'queued' ELSE cimigraph_search_jobs.state END,
      failure=NULL,next_run=NULL,cancel_requested=0,attempt=0,started=NULL,
      checkpoint=CASE WHEN cimigraph_search_jobs.state IN ('failed','cancelled') THEN EXCLUDED.checkpoint
        ELSE cimigraph_search_jobs.checkpoint END
    RETURNING *`,
    [randomUUID(), kb, graphId, sourceId, revision, graph.storage_id, commit, settings.profileId, checkpoint],
  );
  if (indexJobId)
    await q(
      `INSERT INTO cimigraph_search_job_links(index_job_id,profile_id,search_job_id,revision,required)
      VALUES (?,?,?,?,1)
      ON CONFLICT(index_job_id,profile_id) DO UPDATE SET search_job_id=EXCLUDED.search_job_id,
      revision=EXCLUDED.revision,required=1,outcome=NULL`,
      [indexJobId, settings.profileId, job.job_id, revision],
    );
  if (!managed) {
    // Terminal, no scheduled retry: failed + next_run IS NULL (repair plan A2).
    // A manual publish over a previously managed graph also withdraws its
    // serving head even for the same revision string (repair plan A3): the
    // old manifest's chunks describe the replaced graph, not this one.
    const [unsupported] = await q(
      `UPDATE cimigraph_search_jobs SET state='failed',failure='unsupported_source',finished=${now},
      owner=NULL,lease_until=NULL,next_run=NULL WHERE job_id=? RETURNING *`,
      [job.job_id],
    );
    await q(
      `UPDATE cimigraph_search_heads SET state='stale',updated=${now}
      WHERE kb_id=? AND graph_id=? AND state='active'`,
      [kb, graphId],
    );
    await setLinkOutcome(q, [job.job_id], 'failed');
    return unsupported || job;
  }
  return job;
}

export async function searchHead(db, kb, graphId, profileId) {
  const [row] = await db.query(
    'SELECT * FROM cimigraph_search_heads WHERE kb_id=? AND graph_id=? AND profile_id=?',
    [kb, graphId, profileId],
  );
  return row || null;
}

// Read-model view of the search stage for one graph revision (design §2.2).
// Mirrors the API job view: status pending|running|succeeded|failed|
// cancelled|superseded|disabled, ready only when the active head serves the
// revision the graph pointer is on.
export async function searchStatus(db, kb, graphId, revision) {
  const settings = await searchSettings(db, kb);
  if (!settings || !settings.enabled || !settings.profileId)
    return { enabled: false, status: 'disabled', ready: false };
  const [head] = await db.query(
    'SELECT revision,state FROM cimigraph_search_heads WHERE kb_id=? AND graph_id=? AND profile_id=?',
    [kb, graphId, settings.profileId],
  );
  const serving = !!head && head.state === 'active' && head.revision === revision;
  const [job] = await db.query(
    'SELECT state,checkpoint,failure,next_run FROM cimigraph_search_jobs WHERE kb_id=? AND graph_id=? AND revision=? AND profile_id=?',
    [kb, graphId, revision, settings.profileId],
  );
  let status = 'pending';
  let stage = null;
  let progress = 0;
  let error = null;
  if (job) {
    const mark = markOf(job.checkpoint);
    // A failure waiting out its retry backoff is still "in progress" for the
    // user (repair plan A2); only a failure without a scheduled retry is a
    // terminal outcome.
    const waitingRetry = job.state === 'failed' && job.next_run != null;
    status = job.state === 'queued' ? 'pending' : waitingRetry ? 'running' : job.state;
    stage = job.state === 'queued' ? 'queued' : mark.stage ?? null;
    progress = job.state === 'succeeded' ? 100 : Number(mark.progress ?? 0);
    error = job.failure || null;
  }
  return {
    enabled: true,
    profileId: settings.profileId,
    status,
    stage,
    progress,
    ready: status === 'succeeded' && serving,
    revision,
    error,
  };
}

// Lock and validate one running search task for its final transaction
// (design §4.2 step 6): owner, lease, cancel bit and the still-active graph
// revision are all checked while the row is held.
export async function lockSearchIndexJob(db, q, job) {
  const now = dbTime(db);
  const [row] = await q(
    `SELECT * FROM cimigraph_search_jobs WHERE job_id=? AND owner=? AND state='running' AND lease_until>${now}` +
      (db.driver === 'postgres' ? ' FOR UPDATE' : ''),
    [job.job_id, job.owner],
  );
  if (!row) throw new ApiError(409, 'Task lease lost or cancelled');
  if (row.cancel_requested) throw new ApiError(409, 'Task cancelled');
  const [graph] = await q(
    'SELECT storage_id FROM cimigraph_graphs WHERE kb_id=? AND graph_id=? AND revision=?',
    [row.kb_id, row.graph_id, row.revision],
  );
  if (!graph || graph.storage_id !== row.storage_id)
    throw new ApiError(409, 'Graph revision is no longer active');
  return row;
}

// Publish a search manifest and switch the head inside the worker's final
// transaction. The previous published manifest of the same profile leaves the
// serving set immediately; its parts stay reclaimable only after the grace
// period, so an in-flight reader can still finish (design §4.2 step 6).
export async function publishSearchManifest(db, q, opts) {
  const {
    kb,
    graphId,
    revision,
    profileId,
    manifestId,
    attemptId = null,
    expectedChunks = 0,
    verifiedChunks = 0,
    parts = [],
    expectedHeadManifest = null,
  } = opts;
  const now = dbTime(db);
  const [graph] = await q(
    'SELECT storage_id FROM cimigraph_graphs WHERE kb_id=? AND graph_id=? AND revision=?',
    [kb, graphId, revision],
  );
  if (!graph) throw new ApiError(409, 'Graph revision is no longer active');
  const [current] = await q(
    'SELECT manifest_id FROM cimigraph_search_heads WHERE kb_id=? AND graph_id=? AND profile_id=?',
    [kb, graphId, profileId],
  );
  // Repair plan C: the expected-predecessor check is strict — null means
  // "no head existed yet", and a head that appeared or moved since
  // registration pre-empts this publisher entirely.
  const actualHead = current ? current.manifest_id : null;
  if (expectedHeadManifest !== null || actualHead !== null) {
    if (actualHead !== expectedHeadManifest) throw new ApiError(409, 'Search head changed unexpectedly');
  }
  await q(
    `INSERT INTO cimigraph_search_manifests(manifest_id,kb_id,graph_id,revision,profile_id,state,expected_chunks,verified_chunks,attempt_id,created)
    VALUES (?,?,?,?,?,'published',?,?,?,${now})`,
    [manifestId, kb, graphId, revision, profileId, expectedChunks, verifiedChunks, attemptId],
  );
  for (const { bucketNo, partId } of parts)
    await q('INSERT INTO cimigraph_search_manifest_parts(manifest_id,bucket_no,part_id) VALUES (?,?,?)', [
      manifestId,
      bucketNo,
      partId,
    ]);
  await q(
    `UPDATE cimigraph_search_manifests SET state='retired',retire_after=${now}+${SEARCH_GRACE_MS}
    WHERE kb_id=? AND graph_id=? AND profile_id=? AND state='published' AND manifest_id<>?`,
    [kb, graphId, profileId, manifestId],
  );
  await q(
    `INSERT INTO cimigraph_search_heads(kb_id,graph_id,profile_id,revision,manifest_id,state,updated)
    VALUES (?,?,?,?,?,'active',${now})
    ON CONFLICT(kb_id,graph_id,profile_id) DO UPDATE SET revision=EXCLUDED.revision,manifest_id=EXCLUDED.manifest_id,
    state='active',updated=${now}`,
    [kb, graphId, profileId, revision, manifestId],
  );
  const generation = await bumpEpoch(q, kb, now);
  return { manifestId, revision, generation };
}

export function searchIndexQueue(db) {
  // Use the database clock for all leases. No synchronized clocks required
  // across pods.
  const now = dbTime(db);
  const held = `job_id=? AND owner=? AND state='running' AND lease_until>${now}`;
  async function recoverLeases(q) {
    const expired = await q(
      `SELECT owner,attempt,cancel_requested FROM cimigraph_search_jobs WHERE state='running' AND lease_until<=${now}` +
        (db.driver === 'postgres' ? ' FOR UPDATE' : ''),
    );
    for (const { owner, attempt, cancel_requested } of expired) {
      if (cancel_requested)
        await q(
          `UPDATE cimigraph_search_jobs SET state='cancelled',failure='cancelled',finished=${now},owner=NULL,
          lease_until=NULL,next_run=NULL WHERE owner=?`,
          [owner],
        );
      else if (Number(attempt) >= SEARCH_MAX_ATTEMPTS)
        await q(
          `UPDATE cimigraph_search_jobs SET state='failed',failure='lease_expired',finished=${now},owner=NULL,
          lease_until=NULL,next_run=NULL WHERE owner=?`,
          [owner],
        );
      else
        await q(
          `UPDATE cimigraph_search_jobs SET state='queued',failure=NULL,owner=NULL,lease_until=NULL WHERE owner=?`,
          [owner],
        );
    }
    return expired.length;
  }
  async function claim() {
    return db.transaction(async (q) => {
      await recoverLeases(q);
      // Claimability (repair plan A2): only queued tasks, or failed tasks
      // whose scheduled retry (next_run) has expired — a failure without a
      // scheduled retry is terminal and must never be re-armed by the queue.
      // The configuration (enabled + pinned profile), the managed-source
      // binding, the active graph revision and the cancel bit are all
      // re-checked while the row is selected (repair plan A3).
      const [next] = await q(
        `SELECT j.job_id FROM cimigraph_search_jobs j
        JOIN cimigraph_graphs g ON g.kb_id=j.kb_id AND g.graph_id=j.graph_id AND g.revision=j.revision
        WHERE (j.state='queued' OR (j.state='failed' AND j.next_run IS NOT NULL AND j.next_run<=${now}))
        AND j.cancel_requested=0
        AND g.storage_id=j.storage_id
        AND EXISTS (SELECT 1 FROM cimigraph_search_settings st
          WHERE st.kb_id=j.kb_id AND st.enabled=1 AND st.profile_id=j.profile_id)
        AND EXISTS (SELECT 1 FROM cimigraph_sources s
          WHERE s.graph_id=j.graph_id AND s.source_id=j.source_id)
        ORDER BY j.created,j.job_id LIMIT 1` +
          (db.driver === 'postgres' ? ' FOR UPDATE OF j SKIP LOCKED' : ''),
      );
      if (!next) return;
      const [job] = await q(
        `UPDATE cimigraph_search_jobs SET state='running',attempt=attempt+1,started=${now},owner=?,
        lease_until=${now}+${lease},next_run=NULL,failure=NULL WHERE job_id=? RETURNING *`,
        [randomUUID(), next.job_id],
      );
      // The target storage row must stay present for the whole build; a
      // missing version fails the task instead of letting the worker 500.
      const [version] = await q(
        'SELECT storage_id FROM cimigraph_versions WHERE storage_id=?' +
          (db.driver === 'postgres' ? ' FOR UPDATE' : ''),
        [job.storage_id],
      );
      if (!version) {
        await q(
          `UPDATE cimigraph_search_jobs SET state='failed',failure='storage_missing',finished=${now},
          owner=NULL,lease_until=NULL WHERE job_id=?`,
          [job.job_id],
        );
        await setLinkOutcome(q, [job.job_id], 'failed');
        return;
      }
      return job;
    });
  }
  return {
    claim,
    async heartbeat(job, mark = null) {
      return db.transaction(async (q) => {
        const [row] = await q(
          `SELECT checkpoint,cancel_requested FROM cimigraph_search_jobs WHERE ${held}`,
          [job.job_id, job.owner],
        );
        if (!row) throw new ApiError(409, 'Task lease lost');
        if (row.cancel_requested) throw new ApiError(409, 'Task cancelled');
        const merged = { ...markOf(row.checkpoint), ...(mark || {}) };
        const rows = await q(
          `UPDATE cimigraph_search_jobs SET lease_until=${now}+${lease},checkpoint=? WHERE ${held} RETURNING job_id`,
          [JSON.stringify(merged), job.job_id, job.owner],
        );
        if (!rows.length) throw new ApiError(409, 'Task lease lost');
        return merged;
      });
    },
    // Lease renewal touches the lease column only (repair plan A4): a parent
    // process renews on its own cadence while the child reports progress
    // separately, so renewal can never clobber a concurrent progress write.
    async renew(job) {
      const rows = await db.query(
        `UPDATE cimigraph_search_jobs SET lease_until=${now}+${lease} WHERE ${held} RETURNING cancel_requested`,
        [job.job_id, job.owner],
      );
      if (!rows.length) throw new ApiError(409, 'Task lease lost');
      if (rows[0].cancel_requested) throw new ApiError(409, 'Task cancelled');
      return true;
    },
    // Progress reporting is owner-guarded and never touches the lease: a
    // supervisor that lost the lease cannot overwrite the new owner's state.
    async progress(job, mark = null) {
      return db.transaction(async (q) => {
        const [row] = await q(
          `SELECT checkpoint,cancel_requested FROM cimigraph_search_jobs WHERE ${held}`,
          [job.job_id, job.owner],
        );
        if (!row) throw new ApiError(409, 'Task lease lost');
        if (row.cancel_requested) throw new ApiError(409, 'Task cancelled');
        const merged = { ...markOf(row.checkpoint), ...(mark || {}) };
        const rows = await q(
          `UPDATE cimigraph_search_jobs SET checkpoint=? WHERE ${held} RETURNING job_id`,
          [JSON.stringify(merged), job.job_id, job.owner],
        );
        if (!rows.length) throw new ApiError(409, 'Task lease lost');
        return merged;
      });
    },
    complete(q, job, state, options = {}) {
      const { failure = null, nextRun = null, retryDelayMs = null } = options;
      return (async () => {
        // A cancelled build can never flip to success: the revoke flag lives
        // on the leased row, so the window between "worker decided success"
        // and "platform requested cancel" is closed atomically here.
        //
        // next_run binding (repair plan A1): the two former time placeholders
        // collapsed into one explicitly-cast BIGINT parameter. PostgreSQL
        // infers CASE-of-placeholders as text, which 42804s against the
        // BIGINT column; SQLite is dynamically typed and never caught it.
        // Success, cancellation and permanent failure all bind NULL.
        //
        // Backoff anchoring (repair plan A2): a relative retryDelayMs makes
        // the database clock compute next_run (${now}+delay), so replicas
        // with skewed system clocks cannot starve or accelerate each
        // other's retries; an absolute nextRun is still accepted for tests
        // and administrative scheduling.
        const revoked = state === 'succeeded' ? ' AND cancel_requested=0' : '';
        const backoff =
          retryDelayMs != null ? `${now}+CAST(? AS BIGINT)` : 'CAST(? AS BIGINT)';
        const rows = await q(
          `UPDATE cimigraph_search_jobs SET
          state=CASE WHEN cancel_requested<>0 THEN 'cancelled' ELSE ? END,
          finished=${now},
          failure=CASE WHEN cancel_requested<>0 THEN 'cancelled' ELSE ? END,
          next_run=CASE WHEN cancel_requested=0 AND ?='failed' THEN ${backoff} ELSE NULL END,
          owner=NULL,lease_until=NULL WHERE ${held}${revoked} RETURNING job_id,state,next_run`,
          [state, failure, state, retryDelayMs != null ? retryDelayMs : nextRun, job.job_id, job.owner],
        );
        if (!rows.length)
          throw new ApiError(409, 'Task lease lost' + (state === 'failed' ? '' : ' or cancelled'));
        // Only a terminal outcome closes the request link (repair plan A2):
        // a failure waiting for its scheduled retry keeps the link pending so
        // the user-facing view stays "in progress".
        const finalRow = rows[0];
        if (finalRow.state !== 'failed' || finalRow.next_run == null)
          await setLinkOutcome(q, rows.map((r) => r.job_id), finalRow.state);
        return finalRow;
      })();
    },
    async recover() {
      return db.transaction(async (q) => recoverLeases(q));
    },
  };
}

// PG-side reconciliation (design §4.3): the queue, heads, manifests and link
// outcomes follow the active graph revision; discrepancies close idempotently.
export async function reconcileSearch(db) {
  return db.transaction(async (q) => {
    const now = dbTime(db);
    const superseded = await q(
      `UPDATE cimigraph_search_jobs SET state='superseded',finished=${now},owner=NULL,lease_until=NULL,next_run=NULL
      WHERE (state IN ('queued','running') OR (state='failed' AND next_run IS NOT NULL)) AND NOT EXISTS (
        SELECT 1 FROM cimigraph_graphs g WHERE g.kb_id=cimigraph_search_jobs.kb_id
        AND g.graph_id=cimigraph_search_jobs.graph_id AND g.revision=cimigraph_search_jobs.revision)
      RETURNING job_id`,
    );
    let links = await setLinkOutcome(q, superseded.map((r) => r.job_id), 'superseded');
    const retired = await q(
      `UPDATE cimigraph_search_heads SET state='retired',updated=${now} WHERE state<>'retired' AND NOT EXISTS (
        SELECT 1 FROM cimigraph_graphs g WHERE g.kb_id=cimigraph_search_heads.kb_id
        AND g.graph_id=cimigraph_search_heads.graph_id) RETURNING graph_id`,
    );
    const staled = await q(
      `UPDATE cimigraph_search_heads SET state='stale',updated=${now} WHERE state='active' AND NOT EXISTS (
        SELECT 1 FROM cimigraph_graphs g WHERE g.kb_id=cimigraph_search_heads.kb_id
        AND g.graph_id=cimigraph_search_heads.graph_id AND g.revision=cimigraph_search_heads.revision)
      RETURNING graph_id`,
    );
    // A published manifest only serves while an active head references it:
    // graphs deleted without a worker present would otherwise pin their parts
    // forever. Retiring it here hands the parts to collectSearch's grace path.
    const orphaned = await q(
      `UPDATE cimigraph_search_manifests SET state='retired',retire_after=${now}+${SEARCH_GRACE_MS}
      WHERE state='published' AND NOT EXISTS (
        SELECT 1 FROM cimigraph_search_heads h WHERE h.manifest_id=cimigraph_search_manifests.manifest_id
        AND h.state='active') RETURNING manifest_id`,
    );
    const failedManifests = await q(
      `UPDATE cimigraph_search_manifests SET state='failed' WHERE state='building' AND NOT EXISTS (
        SELECT 1 FROM cimigraph_search_jobs j WHERE j.kb_id=cimigraph_search_manifests.kb_id
        AND j.graph_id=cimigraph_search_manifests.graph_id AND j.revision=cimigraph_search_manifests.revision
        AND j.profile_id=cimigraph_search_manifests.profile_id AND j.state='running')
       RETURNING manifest_id`,
    );
    // Only terminal states heal the link outcome (repair plan A2): a failure
    // waiting for its scheduled retry keeps the link pending so the view
    // stays "in progress"; it resolves when the task reaches a terminal
    // state (retry exhausted, cancelled or superseded).
    const healed = await q(
      `UPDATE cimigraph_search_job_links SET outcome=(SELECT j.state FROM cimigraph_search_jobs j
        WHERE j.job_id=cimigraph_search_job_links.search_job_id)
      WHERE outcome IS NULL AND EXISTS (SELECT 1 FROM cimigraph_search_jobs j
        WHERE j.job_id=cimigraph_search_job_links.search_job_id
        AND (j.state IN ('succeeded','cancelled','superseded')
          OR (j.state='failed' AND j.next_run IS NULL)))`,
    );
    links += healed.length;
    return {
      superseded: superseded.length,
      links,
      retired: retired.length,
      staled: staled.length,
      manifestsRetired: orphaned.length,
      failedManifests: failedManifests.length,
    };
  });
}

// One bounded garbage-collection unit (design §4.3). ES deletion is confirmed
// by search-index-gc through part state 'deleted'; PG only drops rows whose
// physical deletion is already confirmed. Returns whether any unit did work.
export async function collectSearch(db) {
  return db.transaction(async (q) => {
    const now = dbTime(db);
    let work = false;
    const pruned = await q(
      `DELETE FROM cimigraph_search_jobs WHERE finished IS NOT NULL AND finished<${now}-${SEARCH_RETENTION_MS}
      RETURNING job_id`,
    );
    if (pruned.length) {
      work = true;
      const holes = pruned.map(() => '?').join(',');
      await q(`DELETE FROM cimigraph_search_job_links WHERE search_job_id IN (${holes})`, pruned.map((r) => r.job_id));
    }
    // Retired manifests past their grace are pure PG state and need no ES
    // confirmation; their parts only become reclaimable once unreferenced.
    const expired = await q(
      `SELECT manifest_id FROM cimigraph_search_manifests
      WHERE state='retired' AND retire_after IS NOT NULL AND retire_after<=${now} LIMIT 256`,
    );
    for (const { manifest_id } of expired) {
      await q('DELETE FROM cimigraph_search_manifest_parts WHERE manifest_id=?', [manifest_id]);
      await q(`DELETE FROM cimigraph_search_manifests WHERE manifest_id=? AND state='retired'`, [
        manifest_id,
      ]);
      work = true;
    }
    // A pending_delete part referenced by a live manifest again (incremental
    // reuse) leaves the delete queue before it is reclaimed.
    const revived = await q(
      `UPDATE cimigraph_search_parts SET state='active',delete_after=NULL WHERE state='pending_delete' AND EXISTS (
        SELECT 1 FROM cimigraph_search_manifest_parts p WHERE p.part_id=cimigraph_search_parts.part_id)`,
    );
    if (revived.length) work = true;
    // Unreferenced parts with no running build enter the ES delete queue;
    // half-built attempts are retried with new part ids, so the old rows —
    // including unreferenced candidates and abandoned ones from failed or
    // superseded attempts — can be reclaimed after the grace period.
    const marked = await q(
      `UPDATE cimigraph_search_parts SET state='pending_delete',delete_after=${now}+${SEARCH_GRACE_MS}
      WHERE state IN ('active','candidate','abandoned') AND NOT EXISTS (
        SELECT 1 FROM cimigraph_search_manifest_parts p WHERE p.part_id=cimigraph_search_parts.part_id)
      AND NOT EXISTS (SELECT 1 FROM cimigraph_search_jobs j WHERE j.kb_id=cimigraph_search_parts.kb_id
        AND j.graph_id=cimigraph_search_parts.graph_id AND j.profile_id=cimigraph_search_parts.profile_id
        AND j.state='running')`,
    );
    if (marked.length) work = true;
    const gone = await q(
      `SELECT part_id FROM cimigraph_search_parts WHERE state='deleted' AND NOT EXISTS (
        SELECT 1 FROM cimigraph_search_manifest_parts p WHERE p.part_id=cimigraph_search_parts.part_id) LIMIT 256`,
    );
    for (const { part_id } of gone) {
      await q('DELETE FROM cimigraph_search_files WHERE part_id=?', [part_id]);
      await q(`DELETE FROM cimigraph_search_parts WHERE part_id=? AND state='deleted'`, [part_id]);
      work = true;
    }
    const heads = await q(
      `DELETE FROM cimigraph_search_heads WHERE state='retired' AND updated<${now}-${SEARCH_RETENTION_MS}`,
    );
    if (heads.length) work = true;
    return work;
  });
}

// Storage versions with an in-flight search build (valid lease) must not be
// reclaimed by the graph storage collector. The same predicate is embedded in
// every cleanup entry point (design §2.3).
export function searchProtection(db) {
  const now = dbTime(db);
  return `EXISTS (SELECT 1 FROM cimigraph_search_jobs j WHERE j.storage_id=cimigraph_versions.storage_id
  AND j.state='running' AND j.lease_until>${now})`;
}
