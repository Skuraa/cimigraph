"""Value validation and persistence boundary for the public knowledge-base API."""

import hashlib
import json
import re
from datetime import datetime, timezone
from uuid import uuid4

from flask import request
from werkzeug.exceptions import BadRequest, UnsupportedMediaType

NOW = "(extract(epoch from clock_timestamp())*1000)::bigint"
ROOT = "/api/v1/knowledge-bases/<kb>"
GRAPH = ROOT + "/graphs/<gid>"
ID = re.compile(r"[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}")


class Problem(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def require(ok, message, status=400):
    if not ok:
        raise Problem(status, message)


def identifier(s):
    require(isinstance(s, str) and ID.fullmatch(s), "Invalid identifier")
    return s


def string(s, field, maximum=4096):
    require(
        isinstance(s, str) and s.strip() and len(s) <= maximum and "\0" not in s,
        "Invalid " + field,
    )
    return s


def integer(n, low, high, label):
    if isinstance(n, str) and re.fullmatch("[0-9]{1,12}", n):
        n = int(n)
    require(type(n) is int and low <= n <= high, "Invalid " + label)
    return n


def number(field, default, low=0, high=100000):
    return integer(request.args.get(field, default), low, high, field)


def document(limit=65536):
    require(request.mimetype == "application/json", "Expected application/json", 415)
    request.max_content_length = limit
    try:
        obj = request.get_json()
    except (BadRequest, UnsupportedMediaType):
        raise Problem(400, "Invalid JSON")
    require(isinstance(obj, dict), "Expected JSON object")
    return obj


def condition():
    v = request.headers.get("If-Match")
    if v is None:
        return None
    require(re.fullmatch(r'"[a-f0-9-]{36}"', v), "Invalid If-Match")
    return v[1:-1]


def stamp(ms):
    if ms is None:
        return None
    return (
        datetime.fromtimestamp(int(ms) / 1000, timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def uid():
    return str(uuid4())


def one(db, sql, args=(), message="Not found"):
    row = db.execute(sql, args).fetchone()
    require(row, message, 404)
    return row


def lock_graph(db, graph):
    # Same namespace and ordering as the Node publication transaction.
    db.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s,31))", (graph,))


SEARCH_DISABLED = {"enabled": False, "status": "disabled", "ready": False}

GRAPH_TERMINAL = frozenset({"succeeded", "failed", "skipped", "cancelled"})
OVERALL_TERMINAL = GRAPH_TERMINAL | {"superseded"}

# Fixed user-facing phrases for known search lifecycle codes (repair plan
# E); anything free-form is replaced, machine codes pass through.
SEARCH_REASONS = {
    "unsupported_source": "Search is not supported for this graph's source",
    "revoked": "Search work was revoked for this graph",
    "cancelled": "Search was cancelled",
    "job_timeout": "Search task timed out",
    "worker_crashed": "Search worker exited before finishing",
    "storage_missing": "Graph storage is no longer available",
    "lease_lost": "Search task lease was lost",
    "schema_mismatch": "Search index schema is no longer compatible",
}


def search_reason(failure):
    """Redacted failure reason for the external view (repair plan E): the
    search queue records worker and transport details that must not reach
    the public job view, so only known lifecycle codes and short machine
    codes are surfaced verbatim; anything else becomes a generic phrase."""
    if not failure:
        return None
    code = str(failure)
    if code in SEARCH_REASONS:
        return SEARCH_REASONS[code]
    if re.fullmatch(r"[a-z0-9_]{1,64}", code):
        return code
    return "search_failed"


def search_wait_reason(job):
    if not job:
        return "not_filed"
    if job["state"] == "queued":
        return "queued"
    if job["state"] == "failed":
        return "retry_backoff"
    return "building"


def search_registry(db):
    """True when the v8 search tables exist; a pre-migration database reads
    the whole hybrid-search stage as disabled instead of erroring."""
    return bool(
        db.execute("SELECT to_regclass('cimigraph_search_settings') AS t").fetchone()["t"]
    )


def search_stage(db, kb, gid, revision, job_id=None):
    """Read-model view of the search stage for one graph revision (§2.2),
    aggregated from the request's link and its recorded outcome (repair
    plan E): a terminal link outcome keeps the request's own history —
    "succeeded once" stays succeeded even after a newer revision or a
    profile switch moves the serving head — while ready only reports the
    current head. Graph views (no job_id) resolve purely against the
    current profile's active head."""
    if not search_registry(db):
        return dict(SEARCH_DISABLED)
    settings = db.execute(
        "SELECT enabled,profile_id FROM cimigraph_search_settings WHERE kb_id=%s", (kb,)
    ).fetchone()
    if not settings or not settings["enabled"] or not settings["profile_id"]:
        return dict(SEARCH_DISABLED)
    status, stage, progress, error, coverage = "pending", "queued", 0, None, None
    link = (
        db.execute(
            "SELECT * FROM cimigraph_search_job_links"
            " WHERE index_job_id=%s AND profile_id=%s",
            (job_id, settings["profile_id"]),
        ).fetchone()
        if job_id
        else None
    )
    if job_id and not link:
        # Profile switch (repair plan E): the request's own history stays
        # traceable through the link it actually filed, even though the
        # knowledge base now serves another profile.
        link = db.execute(
            "SELECT * FROM cimigraph_search_job_links WHERE index_job_id=%s"
            " ORDER BY profile_id DESC LIMIT 1",
            (job_id,),
        ).fetchone()
    profile = link["profile_id"] if link else settings["profile_id"]
    wait = None
    if link:
        job = db.execute(
            "SELECT state,checkpoint,failure,next_run FROM cimigraph_search_jobs WHERE job_id=%s",
            (link["search_job_id"],),
        ).fetchone()
        if link["outcome"]:
            # The request-scoped terminal outcome (repair plan E): a retry
            # may have re-armed the shared task for a newer request, but
            # this link's history stays closed at its recorded outcome.
            status = link["outcome"]
            progress = 100 if status == "succeeded" else progress
            error = search_reason(job["failure"]) if job else None
        elif job:
            try:
                mark = json.loads(job["checkpoint"] or "{}")
            except ValueError:
                mark = {}
            # A failure waiting out its retry backoff is still "in progress"
            # for the user (repair plan A2); only a failure without a
            # scheduled retry is a terminal outcome.
            waiting_retry = job["state"] == "failed" and job["next_run"] is not None
            if job["state"] == "queued":
                status = "pending"
            elif waiting_retry:
                status = "running"
            else:
                status = job["state"]
            wait = search_wait_reason(job) if status in ("pending", "running") else None
            stage = "queued" if job["state"] == "queued" else mark.get("stage")
            progress = 100 if job["state"] == "succeeded" else int(mark.get("progress") or 0)
            total = mark.get("chunksTotal") or 0
            if total > 0:
                coverage = min(1.0, (mark.get("chunksDone") or 0) / total)
            error = search_reason(job["failure"])
        else:
            # The linked task row was pruned by the retention GC: resolve
            # against the serving head below.
            status, wait = "pending", "not_filed"
    head = db.execute(
        "SELECT state,revision FROM cimigraph_search_heads"
        " WHERE kb_id=%s AND graph_id=%s AND profile_id=%s",
        (kb, gid, settings["profile_id"]),
    ).fetchone()
    if not link:
        if head and head["state"] == "active" and head["revision"] == revision:
            # The revision's search is published and serving under the
            # current profile (repair plan E): the graph view and pruned
            # request history read as succeeded.
            status, wait, progress = "succeeded", None, 100
        elif head and head["state"] == "active" and str(head["revision"]) > str(revision):
            status, wait = "superseded", None
    return dict(
        enabled=True,
        profileId=profile,
        status=status,
        stage=stage,
        progress=progress,
        coverage=coverage,
        error=error,
        waitReason=wait,
        revision=revision,
        ready=status == "succeeded"
        and bool(head)
        and head["state"] == "active"
        and head["revision"] == revision,
    )


def overall_state(graph_state, search):
    """Overall status of an indexing request (repair plan E): the graph
    outcome leads — a graph still queued, running, failed or cancelled never
    waits on search — and once the graph is usable the required search stage
    decides: work in flight reads running with a wait reason, a verified
    publication succeeds, and a terminal search outcome fails, cancels or
    supersedes the request while keeping the graph usable."""
    if graph_state not in ("succeeded", "skipped"):
        return graph_state, None
    if not search or not search.get("enabled"):
        return graph_state, None
    status = search.get("status")
    if status in ("pending", "running"):
        return "running", search.get("waitReason") or "not_filed"
    if status == "succeeded":
        return "succeeded", None
    return status, search.get("error")


def release_search_wait(db, row):
    """Cancel semantics for a request whose graph is already usable but
    whose required search is still in flight (repair plan E): only this
    request's link is closed; the shared search task is terminated only
    when no other request still waits on it and its work is not published."""
    if not search_registry(db):
        return
    settings = db.execute(
        "SELECT enabled,profile_id FROM cimigraph_search_settings WHERE kb_id=%s",
        (row["kb_id"],),
    ).fetchone()
    if not settings or not settings["enabled"] or not settings["profile_id"]:
        return
    link = db.execute(
        "SELECT * FROM cimigraph_search_job_links"
        " WHERE index_job_id=%s AND profile_id=%s",
        (row["job_id"], settings["profile_id"]),
    ).fetchone()
    if not link or link["outcome"]:
        return
    db.execute(
        "UPDATE cimigraph_search_job_links SET outcome='cancelled'"
        " WHERE index_job_id=%s AND profile_id=%s AND outcome IS NULL",
        (row["job_id"], settings["profile_id"]),
    )
    waiting = db.execute(
        "SELECT count(*) AS n FROM cimigraph_search_job_links"
        " WHERE search_job_id=%s AND outcome IS NULL",
        (link["search_job_id"],),
    ).fetchone()["n"]
    if waiting:
        return
    task = db.execute(
        "SELECT state FROM cimigraph_search_jobs WHERE job_id=%s",
        (link["search_job_id"],),
    ).fetchone()
    if not task or task["state"] not in ("queued", "running", "failed"):
        return
    if task["state"] == "running":
        db.execute(
            "UPDATE cimigraph_search_jobs SET cancel_requested=1 WHERE job_id=%s"
            " AND state='running'",
            (link["search_job_id"],),
        )
    else:
        # queued, or a failure waiting out its backoff: no one is left
        # waiting on this task, so it closes instead of retrying.
        db.execute(
            f"UPDATE cimigraph_search_jobs SET state='cancelled',failure='cancelled',"
            f"finished={NOW},owner=NULL,lease_until=NULL,next_run=NULL"
            f" WHERE job_id=%s AND state IN ('queued','failed')",
            (link["search_job_id"],),
        )


def search_revoke_graph(db, kb, gid):
    """Unbind, delete and manual-publish-over-managed all revoke search
    visibility in the caller's transaction (repair plan A.3): related work is
    withdrawn — including failures waiting out their retry backoff — the
    current head stops serving, and the visibility epoch moves so in-flight
    readers re-check. No cascade may erase the clues the collector needs, so
    rows are state-flipped, never dropped here."""
    if not search_registry(db):
        return
    db.execute(
        """INSERT INTO cimigraph_search_epochs(kb_id,generation) VALUES (%s,1)
        ON CONFLICT(kb_id) DO UPDATE SET generation=cimigraph_search_epochs.generation+1""",
        (kb,),
    )
    revoked = db.execute(
        f"""UPDATE cimigraph_search_jobs SET state='cancelled',failure='revoked',finished={NOW},
        owner=NULL,lease_until=NULL,next_run=NULL
        WHERE kb_id=%s AND graph_id=%s AND
        (state IN ('queued','running') OR (state='failed' AND next_run IS NOT NULL))
        RETURNING job_id""",
        (kb, gid),
    ).fetchall()
    if revoked:
        db.execute(
            "UPDATE cimigraph_search_job_links SET outcome='cancelled'"
            " WHERE outcome IS NULL AND search_job_id = ANY(%s)",
            ([row["job_id"] for row in revoked],),
        )
    db.execute(
        f"UPDATE cimigraph_search_manifests SET state='retired',retire_after={NOW}+600000"
        " WHERE kb_id=%s AND graph_id=%s AND state='published'",
        (kb, gid),
    )
    db.execute(
        f"UPDATE cimigraph_search_heads SET state='retired',updated={NOW}"
        " WHERE kb_id=%s AND graph_id=%s AND state<>'retired'",
        (kb, gid),
    )


def search_ensure_job(db, kb, gid, revision, source_id, commit_sha=None):
    """File the search task inside the publication transaction of the direct
    PUT /graphs path (design §4.2 step 1), mirroring ensureSearchIndexJob in
    search-index-versions.js: bump the epoch, stale old heads, supersede stale
    builds — including failures waiting out their retry backoff — then
    enqueue one task per (graph,revision,profile). A manual publish (no
    matching managed source) records the terminal unsupported_source outcome
    instead of queueing work no worker may claim (repair plan A.3)."""
    if not search_registry(db):
        return
    db.execute(
        """INSERT INTO cimigraph_search_epochs(kb_id,generation) VALUES (%s,1)
        ON CONFLICT(kb_id) DO UPDATE SET generation=cimigraph_search_epochs.generation+1""",
        (kb,),
    )
    settings = db.execute(
        "SELECT enabled,profile_id FROM cimigraph_search_settings WHERE kb_id=%s", (kb,)
    ).fetchone()
    db.execute(
        f"UPDATE cimigraph_search_heads SET state='stale',updated={NOW}"
        " WHERE kb_id=%s AND graph_id=%s AND state='active' AND revision<>%s",
        (kb, gid, revision),
    )
    superseded = db.execute(
        f"""UPDATE cimigraph_search_jobs SET state='superseded',finished={NOW},owner=NULL,
        lease_until=NULL,next_run=NULL
        WHERE kb_id=%s AND graph_id=%s AND revision<>%s AND
        (state IN ('queued','running') OR (state='failed' AND next_run IS NOT NULL))
        RETURNING job_id""",
        (kb, gid, revision),
    ).fetchall()
    if superseded:
        db.execute(
            "UPDATE cimigraph_search_job_links SET outcome='superseded'"
            " WHERE outcome IS NULL AND search_job_id = ANY(%s)",
            ([row["job_id"] for row in superseded],),
        )
    if not settings or not settings["enabled"] or not settings["profile_id"]:
        return
    graph = db.execute(
        "SELECT storage_id FROM cimigraph_graphs WHERE kb_id=%s AND graph_id=%s AND revision=%s",
        (kb, gid, revision),
    ).fetchone()
    if not graph:
        return
    binding = db.execute(
        "SELECT source_id FROM cimigraph_sources WHERE graph_id=%s", (gid,)
    ).fetchone()
    managed = bool(binding) and binding["source_id"] == source_id
    job = one(
        db,
        f"""INSERT INTO cimigraph_search_jobs
        (job_id,kb_id,graph_id,source_id,revision,storage_id,commit_sha,profile_id,
        state,attempt,cancel_requested,checkpoint,created)
        VALUES (%s,%s,%s,%s,%s,%s,%s,%s,'queued',0,0,'{{"stage":"queued","progress":0}}',{NOW})
        ON CONFLICT(kb_id,graph_id,revision,profile_id) DO UPDATE SET
          source_id=EXCLUDED.source_id,commit_sha=EXCLUDED.commit_sha,
          state=CASE WHEN cimigraph_search_jobs.state IN ('failed','cancelled') THEN 'queued'
            ELSE cimigraph_search_jobs.state END,
          failure=NULL,next_run=NULL,cancel_requested=0,attempt=0,started=NULL,
          checkpoint=CASE WHEN cimigraph_search_jobs.state IN ('failed','cancelled')
            THEN EXCLUDED.checkpoint ELSE cimigraph_search_jobs.checkpoint END
        RETURNING job_id""",
        (
            str(uuid4()),
            kb,
            gid,
            source_id,
            revision,
            graph["storage_id"],
            commit_sha,
            settings["profile_id"],
        ),
    )
    if not managed:
        # Terminal, no scheduled retry: failed + next_run IS NULL (repair
        # plan A2). A manual publish over a previously managed graph also
        # withdraws its serving head even for the same revision string
        # (repair plan A3): the old manifest's chunks describe the replaced
        # graph, not this one.
        db.execute(
            f"UPDATE cimigraph_search_heads SET state='stale',updated={NOW}"
            " WHERE kb_id=%s AND graph_id=%s AND state='active'",
            (kb, gid),
        )
        db.execute(
            f"""UPDATE cimigraph_search_jobs SET state='failed',failure='unsupported_source',
            finished={NOW},owner=NULL,lease_until=NULL,next_run=NULL WHERE job_id=%s""",
            (job["job_id"],),
        )


def metadata(row):
    data = json.loads(row["metadata"])
    data.pop("fileManifest", None)
    data.pop("snapshotId", None)
    data.pop("indexSettings", None)
    return dict(
        data,
        knowledgeBaseId=row["kb_id"],
        graphId=row["graph_id"],
        revision=row["revision"],
    )
