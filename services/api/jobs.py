"""Public side of the queue. Only the worker owns leases and publishes revisions."""

import base64
import hashlib
import json
import re
import time

from common import (
    GRAPH,
    GRAPH_TERMINAL,
    NOW,
    OVERALL_TERMINAL,
    ROOT,
    condition,
    document,
    encode,
    identifier,
    lock_graph,
    overall_state,
    release_search_wait,
    search_revoke_graph,
    search_stage,
    number,
    one,
    require,
    stamp,
    uid,
)
from flask import Blueprint, Response, current_app, jsonify, request

bp = Blueprint("jobs", __name__)
JOBS = ROOT + "/index-jobs"
LIMITS = "SELECT * FROM cimigraph_index_limits WHERE id=1 FOR UPDATE"


def public(r):
    return dict(
        jobId=r["job_id"],
        knowledgeBaseId=r["kb_id"],
        graphId=r["graph_id"],
        requestId=r["request_id"],
        full=bool(r["force_full"]),
        status=r["state"],
        stage=r["phase"],
        progress=r["progress"],
        attempts=r["attempts"],
        createdAt=stamp(r["created"]),
        startedAt=stamp(r["started"]),
        finishedAt=stamp(r["finished"]),
        commit=r["commit_sha"],
        revision=r["revision"],
        strategy=r["strategy"],
        error=r["failure"],
    )


def compose(db, row):
    """The one external job view (repair plan E): graph state, the
    aggregated search stage and the overall status. GET, listing, cancel,
    retry responses and the event stream all render this same shape, so
    every client of one request observes one state machine."""
    out = public(row)
    search = search_stage(
        db, row["kb_id"], row["graph_id"], row["revision"], row["job_id"]
    )
    out["graphStatus"] = row["state"]
    status, reason = overall_state(row["state"], search)
    out["status"] = status
    out["waitReason"] = reason
    out["search"] = search
    return out


def view(db, kb, jid):
    """Job view enriched with the search stage and overall status."""
    return compose(db, job(db, kb, jid))


def binding(db, kb, gid):
    return one(
        db,
        "SELECT * FROM cimigraph_sources WHERE kb_id=%s AND graph_id=%s",
        (kb, gid),
        "Index source not found",
    )


def job(db, kb, jid):
    return one(
        db,
        "SELECT * FROM cimigraph_index_jobs WHERE kb_id=%s AND job_id=%s",
        (kb, jid),
        "Job not found",
    )


def policy(raw):
    rules = json.loads(raw)
    require(isinstance(rules, list), "Expected source array")
    approved = set()
    for entry in rules:
        kb, url, branch = (
            identifier(entry["knowledgeBaseId"]),
            entry["gitUrl"],
            entry["branch"],
        )
        require(
            re.fullmatch(r"https://[A-Za-z0-9.-]+(?::[0-9]+)?/[a-zA-Z0-9._/-]+", url)
            and len(url) <= 1024
            and not any(p in ("", ".", "..") for p in url.split("/")[3:]),
            "Invalid Git source",
        )
        require(
            re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9._/-]{0,199}", branch)
            and ".." not in branch
            and branch != "HEAD"
            and all(
                p and not p.startswith(".") and not p.endswith((".", ".lock"))
                for p in branch.split("/")
            ),
            "Invalid branch",
        )
        approved.add((kb, url, branch))
    return approved


def approve(kb, url, branch):
    require(
        isinstance(url, str) and isinstance(branch, str), "Expected gitUrl and branch"
    )
    require(
        (kb, url, branch) in current_app.config["SOURCES"],
        "Git source not approved for this knowledge base",
        403,
    )


@bp.route("/api/v1/index-limits", methods=["GET", "PUT"])
def limits():
    with current_app.db.connection() as db:
        if request.method == "PUT":
            body = document(1024)
            require(
                set(body) == {"maxRunning", "maxQueued", "maxPerKb"}
                and all(
                    type(n) is int and 1 <= n <= (100000 if k == "maxQueued" else 256)
                    for k, n in body.items()
                ),
                "Invalid limits",
            )
            db.execute(
                "UPDATE cimigraph_index_limits SET max_running=%s,max_queued=%s,max_per_kb=%s WHERE id=1",
                (body["maxRunning"], body["maxQueued"], body["maxPerKb"]),
            )
        r = one(db, LIMITS)
        counts = {
            v["state"]: v["n"]
            for v in db.execute(
                "SELECT state,count(*) n FROM cimigraph_index_jobs WHERE state IN ('running','queued') GROUP BY state"
            )
        }
        return dict(
            maxRunning=r["max_running"],
            maxQueued=r["max_queued"],
            maxPerKb=r["max_per_kb"],
            running=counts.get("running", 0),
            queued=counts.get("queued", 0),
        )


def accepted(db, row):
    reply = jsonify(compose(db, row))
    reply.status_code = 202
    reply.headers["Location"] = (
        f"/api/v1/knowledge-bases/{row['kb_id']}/index-jobs/{row['job_id']}"
    )
    return reply


def enqueue(db, config, source, rid, full, fingerprint, retry=None):
    queued = one(
        db, "SELECT COUNT(*) AS n FROM cimigraph_index_jobs WHERE state='queued'"
    )["n"]
    require(queued < config["max_queued"], "Index queue full", 429)
    return accepted(
        db,
        one(
            db,
            f"""INSERT INTO cimigraph_index_jobs
        (job_id,kb_id,graph_id,source_id,request_id,reason,force_full,fingerprint,state,phase,progress,created,retry_of)
        VALUES (%s,%s,%s,%s,%s,%s,%s,%s,'queued','queued',0,{NOW},%s) RETURNING *""",
            (
                uid(),
                source["kb_id"],
                source["graph_id"],
                source["source_id"],
                rid,
                "retry" if retry else "submit",
                int(full),
                fingerprint,
                retry,
            ),
        )
    )


@bp.post(GRAPH + "/index-jobs")
def submit(kb, gid):
    body = document(8192)
    rid = identifier(body.get("requestId"))
    full = body.get("full", False)
    require(
        type(full) is bool
        and not body.keys() - {"requestId", "gitUrl", "branch", "full"},
        "Invalid indexing request",
    )
    url, branch = body.get("gitUrl"), body.get("branch")
    approve(kb, url, branch)
    expected = condition()
    fingerprint = encode([gid, url, branch, full])
    with current_app.db.connection() as db:
        config = one(db, LIMITS)
        prior = db.execute(
            "SELECT * FROM cimigraph_index_jobs WHERE kb_id=%s AND request_id=%s",
            (kb, rid),
        ).fetchone()
        if prior:
            require(prior["fingerprint"] == fingerprint, "Request ID already used", 409)
            return accepted(db, prior)
        lock_graph(db, gid)
        s = db.execute(
            "SELECT * FROM cimigraph_sources WHERE graph_id=%s", (gid,)
        ).fetchone()
        if expected:
            require(
                s and s["kb_id"] == kb and s["source_id"] == expected,
                "Source changed",
                412,
            )
        if s:
            require(
                s["kb_id"] == kb and s["git_url"] == url and s["branch"] == branch,
                "Graph already bound to another source",
                409,
            )
        else:
            require(
                not db.execute(
                    "SELECT 1 FROM cimigraph_graphs WHERE graph_id=%s AND kb_id<>%s",
                    (gid, kb),
                ).fetchone(),
                "Graph ID reserved",
                409,
            )
            s = one(
                db,
                "INSERT INTO cimigraph_sources(graph_id,kb_id,source_id,git_url,branch) VALUES (%s,%s,%s,%s,%s) RETURNING *",
                (gid, kb, uid(), url, branch),
            )
        return enqueue(db, config, s, rid, full, fingerprint)


@bp.route(GRAPH + "/index-source", methods=["GET", "DELETE"])
def source(kb, gid):
    with current_app.db.connection() as db:
        if request.method == "DELETE":
            one(db, LIMITS)
            lock_graph(db, gid)
            s = binding(db, kb, gid)
            require(
                identifier(request.args.get("sourceId")) == s["source_id"],
                "Source changed",
                409,
            )
            require(
                not db.execute(
                    "SELECT 1 FROM cimigraph_index_jobs WHERE graph_id=%s AND state IN ('queued','running') LIMIT 1",
                    (gid,),
                ).fetchone(),
                "Wait for indexing to finish",
                409,
            )
            # Unbinding withdraws the managed source: the search work it
            # owned — including failures waiting out their retry backoff — is
            # revoked, the head stops serving and the epoch moves, all in this
            # same transaction (repair plan A.3).
            search_revoke_graph(db, kb, gid)
            db.execute(
                "DELETE FROM cimigraph_sources WHERE graph_id=%s AND kb_id=%s",
                (gid, kb),
            )
            return "", 204
        s = binding(db, kb, gid)
        out = jsonify(
            knowledgeBaseId=kb,
            graphId=gid,
            gitUrl=s["git_url"],
            branch=s["branch"],
            sourceId=s["source_id"],
        )
        out.set_etag(s["source_id"])
        return out


@bp.get(JOBS)
@bp.get(GRAPH + "/index-jobs")
def listing(kb, gid=None):
    limit = number("limit", 50, 1, 200)
    with current_app.db.connection() as db:
        cfg = one(db, "SELECT * FROM cimigraph_index_limits WHERE id=1")
        rows = db.execute(
            "SELECT * FROM cimigraph_index_jobs WHERE kb_id=%s AND (%s::text IS NULL OR graph_id=%s) ORDER BY created DESC,job_id DESC LIMIT %s",
            (kb, gid, gid, limit),
        )
        return dict(
            maxRunning=cfg["max_running"],
            maxQueued=cfg["max_queued"],
            items=[compose(db, row) for row in rows],
        )


@bp.get(JOBS + "/<jid>")
def get_job(kb, jid):
    with current_app.db.connection() as db:
        return view(db, kb, jid)


@bp.post(JOBS + "/<jid>/cancel")
def cancel(kb, jid):
    with current_app.db.connection() as db:
        one(db, LIMITS)
        j = job(db, kb, jid)
        if j["state"] == "queued":
            db.execute(
                f"UPDATE cimigraph_index_jobs SET state='cancelled',phase='cancelled',finished={NOW} WHERE job_id=%s AND state='queued'",
                (jid,),
            )
        elif j["state"] == "running":
            db.execute(
                "UPDATE cimigraph_index_jobs SET cancel_requested=1 WHERE job_id=%s AND state='running'",
                (jid,),
            )
        else:
            # The graph is already usable (repair plan E): cancelling only
            # releases this request's wait on the search stage — the shared
            # search task survives while any other request still needs it.
            release_search_wait(db, j)
        return view(db, kb, jid)


@bp.post(JOBS + "/<jid>/retry")
def retry(kb, jid):
    with current_app.db.connection() as db:
        cfg = one(db, LIMITS)
        j = job(db, kb, jid)
        # Only search-only failures retry with the graph kept (repair plan
        # E): the worker detects the unchanged commit, skips the rebuild and
        # re-arms the search stage for this request's revision.
        search = search_stage(db, kb, j["graph_id"], j["revision"], j["job_id"])
        retryable = j["state"] in ("failed", "cancelled") or (
            j["state"] in ("succeeded", "skipped")
            and search.get("status") in ("failed", "cancelled")
        )
        require(retryable, "Task cannot be retried", 409)
        s = binding(db, kb, j["graph_id"])
        require(s["source_id"] == j["source_id"], "Source changed", 409)
        approve(kb, s["git_url"], s["branch"])
        prior = db.execute(
            "SELECT * FROM cimigraph_index_jobs WHERE kb_id=%s AND retry_of=%s",
            (kb, jid),
        ).fetchone()
        if prior:
            return accepted(db, prior)
        rid = j["request_id"][:84] + "-retry-" + uid()
        return enqueue(db, cfg, s, rid, j["force_full"], j["fingerprint"], jid)


@bp.get(JOBS + "/<jid>/events")
def events(kb, jid):
    app = current_app._get_current_object()
    current = get_job(kb, jid)
    previous = request.headers.get("Last-Event-ID")
    # The stream closes on the graph's terminal state by default, so
    # readers that only need the graph stop early; scope=overall (repair
    # plan E) holds the stream open until the required search stage also
    # reaches a terminal outcome.
    scope = request.args.get("scope", "graph")
    require(scope in ("graph", "overall"), "Invalid scope", 400)
    terminal_key = "graphStatus" if scope == "graph" else "status"
    terminal_states = OVERALL_TERMINAL if scope == "overall" else GRAPH_TERMINAL

    def stream():
        nonlocal previous
        item = current
        while True:
            data = encode(item)
            cursor = "v2." + base64.urlsafe_b64encode(
                hashlib.sha256(data.encode()).digest()
            ).decode().rstrip("=")
            terminal = item[terminal_key] in terminal_states
            yield (
                f"id: {cursor}\ndata: {data}\n\n"
                if terminal or previous != cursor
                else ": unchanged\n\n"
            )
            if terminal:
                break
            previous = cursor
            time.sleep(1.5)
            with app.db.connection() as db:
                item = view(db, kb, jid)

    response = Response(
        stream(), mimetype="text/event-stream", headers={"X-Accel-Buffering": "no"}
    )
    require(app.stream_slots.acquire(blocking=False), "Too many event streams", 503)
    response.call_on_close(app.stream_slots.release)
    return response
