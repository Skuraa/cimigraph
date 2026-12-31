"""Repair plan E — the verifiable user flow: GET, listing, cancel, retry
and the event stream all render one shared job view whose status is the
overall state of graph build plus required search, with request-scoped
history that survives newer revisions and profile switches."""

import hashlib
import json
from uuid import uuid4

import psycopg
import pytest

from app import create_app

KB = "test"
GIT = "https://example.org/org/test.git"
BRANCH = "main"
JOBS = "/api/v1/knowledge-bases/test/index-jobs"
GRAPHS = "/api/v1/knowledge-bases/test/graphs"


@pytest.fixture
def index_backend(backend_env):
    token = uuid4().hex
    env = dict(
        backend_env,
        CIMIGRAPH_TOKENS=json.dumps(
            [dict(token=token, knowledgeBases=["test"], write=True, index=True)]
        ),
    )
    app = create_app(env)
    try:
        yield app, token
    finally:
        app.db.close()


@pytest.fixture
def db(backend_env):
    with psycopg.connect(
        backend_env["DATABASE_URL"], autocommit=False, row_factory=psycopg.rows.dict_row
    ) as conn:
        yield conn


def auth(token):
    return {"Authorization": "Bearer " + token}


def submit(client, token, gid):
    rid = "rq-" + uuid4().hex[:10]
    r = client.post(
        f"{GRAPHS}/{gid}/index-jobs",
        headers=auth(token),
        json=dict(requestId=rid, gitUrl=GIT, branch=BRANCH),
    )
    assert r.status_code == 202, r.data
    return r.json


def enable_search(db, profile="prof-e"):
    db.execute(
        "INSERT INTO cimigraph_search_settings(kb_id,enabled,profile_id,updated)"
        " VALUES (%s,1,%s,1) ON CONFLICT (kb_id) DO UPDATE SET enabled=1,"
        " profile_id=EXCLUDED.profile_id",
        (KB, profile),
    )
    db.commit()


def graph_terminal(db, jid, state="succeeded", revision="rev-1"):
    db.execute(
        "UPDATE cimigraph_index_jobs SET state=%s,phase=%s,progress=100,revision=%s"
        " WHERE job_id=%s",
        (state, "done" if state == "succeeded" else state, revision, jid),
    )
    db.commit()


def file_search(
    db,
    gid,
    revision,
    index_job_id,
    state,
    profile="prof-e",
    failure=None,
    next_run=None,
    outcome=None,
    stage="embedding",
    progress=40,
):
    job_id = "sj-" + hashlib.sha1(f"{gid}/{revision}/{profile}".encode()).hexdigest()[:12]
    db.execute(
        """INSERT INTO cimigraph_search_jobs(job_id,kb_id,graph_id,source_id,revision,
        storage_id,commit_sha,profile_id,state,attempt,cancel_requested,checkpoint,failure,next_run,created)
        VALUES (%s,%s,%s,'src-e',%s,'@s','c1',%s,%s,0,0,%s,%s,%s,1)
        ON CONFLICT (kb_id,graph_id,revision,profile_id) DO UPDATE SET
          state=EXCLUDED.state,attempt=0,cancel_requested=0,checkpoint=EXCLUDED.checkpoint,
          failure=EXCLUDED.failure,next_run=EXCLUDED.next_run,owner=NULL,lease_until=NULL""",
        (
            job_id,
            KB,
            gid,
            revision,
            profile,
            state,
            json.dumps({"stage": stage, "progress": progress, "chunksTotal": 10, "chunksDone": 4}),
            failure,
            next_run,
        ),
    )
    db.execute(
        "INSERT INTO cimigraph_search_job_links(index_job_id,profile_id,search_job_id,"
        " revision,required,outcome) VALUES (%s,%s,%s,%s,1,%s)"
        " ON CONFLICT (index_job_id,profile_id) DO UPDATE SET"
        " search_job_id=EXCLUDED.search_job_id,revision=EXCLUDED.revision,outcome=EXCLUDED.outcome",
        (index_job_id, profile, job_id, revision, outcome),
    )
    db.commit()
    return job_id


def serve_head(db, gid, revision, profile="prof-e"):
    db.execute(
        "INSERT INTO cimigraph_search_heads(kb_id,graph_id,profile_id,revision,"
        " manifest_id,state,updated) VALUES (%s,%s,%s,%s,'mf-e','active',1)"
        " ON CONFLICT (kb_id,graph_id,profile_id) DO UPDATE SET revision=EXCLUDED.revision,"
        " state='active',updated=1",
        (KB, gid, profile, revision),
    )
    db.commit()


def view(client, token, jid):
    r = client.get(f"{JOBS}/{jid}", headers=auth(token))
    assert r.status_code == 200, r.data
    return r.json


def test_overall_running_and_search_outcomes(index_backend, db):
    app, token = index_backend
    client = app.test_client()
    gid = "flow-a"
    job = submit(client, token, gid)
    jid = job["jobId"]
    # Graph queued: overall follows the graph, no wait reason.
    assert job["status"] == "queued"
    assert job["waitReason"] is None
    graph_terminal(db, jid, "running")
    seen = view(client, token, jid)
    assert seen["graphStatus"] == "running"
    assert seen["status"] == "running"
    assert seen["waitReason"] is None
    # Graph done, search queued: overall running with a wait reason.
    graph_terminal(db, jid)
    enable_search(db)
    file_search(db, gid, "rev-1", jid, "queued")
    seen = view(client, token, jid)
    assert seen["graphStatus"] == "succeeded"
    assert seen["status"] == "running"
    assert seen["waitReason"] == "queued"
    assert seen["search"]["ready"] is False
    # Search building: stage, progress and coverage flow through.
    file_search(db, gid, "rev-1", jid, "running")
    seen = view(client, token, jid)
    assert seen["status"] == "running"
    assert seen["waitReason"] == "building"
    assert seen["search"]["stage"] == "embedding"
    assert seen["search"]["progress"] == 40
    assert seen["search"]["coverage"] == 0.4
    # Failure waiting out its backoff still reads as running (plan A2).
    file_search(
        db, gid, "rev-1", jid, "failed", failure="embedding_failure", next_run=9999999999999
    )
    seen = view(client, token, jid)
    assert seen["status"] == "running"
    assert seen["waitReason"] == "retry_backoff"
    # Verified publication: overall succeeded and ready.
    file_search(db, gid, "rev-1", jid, "succeeded", stage="done", progress=100)
    serve_head(db, gid, "rev-1")
    seen = view(client, token, jid)
    assert seen["status"] == "succeeded"
    assert seen["search"]["ready"] is True


def test_request_history_survives_newer_revision(index_backend, db):
    app, token = index_backend
    client = app.test_client()
    gid = "flow-b"
    job = submit(client, token, gid)
    jid = job["jobId"]
    graph_terminal(db, jid, revision="rev-1")
    enable_search(db)
    file_search(db, gid, "rev-1", jid, "succeeded", outcome="succeeded")
    # A newer revision moved the serving head: the request once succeeded
    # — that history stands — but it is no longer queryable.
    serve_head(db, gid, "rev-2")
    seen = view(client, token, jid)
    assert seen["status"] == "succeeded"
    assert seen["search"]["ready"] is False


def test_superseded_and_redacted_failure(index_backend, db):
    app, token = index_backend
    client = app.test_client()
    gid = "flow-c"
    job = submit(client, token, gid)
    jid = job["jobId"]
    graph_terminal(db, jid)
    enable_search(db)
    file_search(db, gid, "rev-1", jid, "superseded", outcome="superseded")
    assert view(client, token, jid)["status"] == "superseded"
    # Free-form transport text is redacted; machine codes pass through.
    file_search(db, gid, "rev-1", jid, "failed", failure="embedding_failure")
    assert view(client, token, jid)["search"]["error"] == "embedding_failure"
    file_search(
        db,
        gid,
        "rev-1",
        jid,
        "failed",
        failure="connect ECONNREFUSED 127.0.0.1:9200 http://es:9200/_bulk",
    )
    seen = view(client, token, jid)
    assert seen["status"] == "failed"
    assert seen["search"]["error"] == "search_failed"


def test_profile_switch_keeps_history_traceable(index_backend, db):
    app, token = index_backend
    client = app.test_client()
    gid = "flow-d"
    job = submit(client, token, gid)
    jid = job["jobId"]
    graph_terminal(db, jid)
    enable_search(db, profile="prof-old")
    file_search(db, gid, "rev-1", jid, "succeeded", profile="prof-old", outcome="succeeded")
    enable_search(db, profile="prof-new")
    seen = view(client, token, jid)
    assert seen["search"]["status"] == "succeeded"
    assert seen["search"]["profileId"] == "prof-old"
    assert seen["search"]["ready"] is False


def test_cancel_releases_only_this_request(index_backend, db):
    app, token = index_backend
    client = app.test_client()
    gid = "flow-e"
    first = submit(client, token, gid)
    second = submit(client, token, gid)
    graph_terminal(db, first["jobId"])
    graph_terminal(db, second["jobId"])
    enable_search(db)
    shared = file_search(db, gid, "rev-1", first["jobId"], "running")
    db.execute(
        "INSERT INTO cimigraph_search_job_links(index_job_id,profile_id,search_job_id,"
        " revision,required,outcome) VALUES (%s,'prof-e',%s,'rev-1',1,NULL)",
        (second["jobId"], shared),
    )
    db.commit()
    r = client.post(f"{JOBS}/{first['jobId']}/cancel", headers=auth(token))
    assert r.status_code == 200, r.data
    assert r.json["status"] == "cancelled"
    # This request's search wait is closed; the shared build itself keeps
    # running for the other request (checked directly below).
    assert r.json["search"]["status"] == "cancelled"
    task = db.execute(
        "SELECT state,cancel_requested FROM cimigraph_search_jobs WHERE job_id=%s",
        (shared,),
    ).fetchone()
    assert task["state"] == "running" and task["cancel_requested"] == 0
    assert view(client, token, second["jobId"])["status"] == "running"
    # Last waiter gone: the shared build stops.
    client.post(f"{JOBS}/{second['jobId']}/cancel", headers=auth(token))
    task = db.execute(
        "SELECT state,cancel_requested FROM cimigraph_search_jobs WHERE job_id=%s",
        (shared,),
    ).fetchone()
    assert task["cancel_requested"] == 1
    assert view(client, token, second["jobId"])["status"] == "cancelled"


def test_cancel_closes_queued_search_when_last_waiter(index_backend, db):
    app, token = index_backend
    client = app.test_client()
    gid = "flow-f"
    job = submit(client, token, gid)
    graph_terminal(db, job["jobId"])
    enable_search(db)
    shared = file_search(db, gid, "rev-1", job["jobId"], "queued")
    client.post(f"{JOBS}/{job['jobId']}/cancel", headers=auth(token))
    task = db.execute(
        "SELECT state,failure FROM cimigraph_search_jobs WHERE job_id=%s", (shared,)
    ).fetchone()
    assert task["state"] == "cancelled"
    assert task["failure"] == "cancelled"


def test_retry_search_only_failure_skips_rebuild(index_backend, db):
    app, token = index_backend
    client = app.test_client()
    gid = "flow-g"
    job = submit(client, token, gid)
    jid = job["jobId"]
    graph_terminal(db, jid)
    enable_search(db)
    file_search(db, gid, "rev-1", jid, "failed", failure="embedding_failure")
    assert view(client, token, jid)["status"] == "failed"
    r = client.post(f"{JOBS}/{jid}/retry", headers=auth(token))
    assert r.status_code == 202, r.data
    retry = r.json
    row = db.execute(
        "SELECT retry_of,request_id,reason FROM cimigraph_index_jobs WHERE job_id=%s",
        (retry["jobId"],),
    ).fetchone()
    assert row["retry_of"] == jid
    assert row["reason"] == "retry"
    # The original request keeps its own closed history (old link stays
    # failed); the retry re-arms search through its own request link.
    old = view(client, token, jid)
    assert old["status"] == "failed"
    assert old["search"]["status"] == "failed"
    # Retry is idempotent per the retry_of relation.
    again = client.post(f"{JOBS}/{jid}/retry", headers=auth(token))
    assert again.status_code == 202
    assert again.json["jobId"] == retry["jobId"]
    # A healthy request is not retryable.
    healthy = submit(client, token, "flow-h")
    graph_terminal(db, healthy["jobId"])
    enable_search(db)
    file_search(db, healthy["graphId"], "rev-1", healthy["jobId"], "succeeded")
    serve_head(db, healthy["graphId"], "rev-1")
    r = client.post(f"{JOBS}/{healthy['jobId']}/retry", headers=auth(token))
    assert r.status_code == 409


def test_events_end_on_graph_terminal_by_default(index_backend, db):
    app, token = index_backend
    client = app.test_client()
    gid = "flow-i"
    job = submit(client, token, gid)
    jid = job["jobId"]
    graph_terminal(db, jid)
    enable_search(db)
    file_search(db, gid, "rev-1", jid, "queued")
    r = client.get(f"{JOBS}/{jid}/events", headers=auth(token))
    assert r.status_code == 200
    body = b"".join(r.response).decode()
    # Default scope closes on the graph terminal even though the overall
    # status is still running on the search stage.
    assert "data: " in body
    payload = json.loads(body.split("data: ", 1)[1].splitlines()[0])
    assert payload["graphStatus"] == "succeeded"
    assert payload["status"] == "running"
    assert body.count("data: ") == 1
    # Unknown scope is rejected outright.
    assert (
        client.get(f"{JOBS}/{jid}/events?scope=everything", headers=auth(token)).status_code
        == 400
    )


def test_events_overall_scope_ends_after_search(index_backend, db):
    app, token = index_backend
    client = app.test_client()
    gid = "flow-j"
    job = submit(client, token, gid)
    jid = job["jobId"]
    graph_terminal(db, jid)
    enable_search(db)
    file_search(db, gid, "rev-1", jid, "succeeded", outcome="succeeded")
    r = client.get(f"{JOBS}/{jid}/events?scope=overall", headers=auth(token))
    assert r.status_code == 200
    body = b"".join(r.response).decode()
    payload = json.loads(body.split("data: ", 1)[1].splitlines()[0])
    assert payload["status"] == "succeeded"


def test_listing_renders_the_same_view(index_backend, db):
    app, token = index_backend
    client = app.test_client()
    gid = "flow-k"
    job = submit(client, token, gid)
    graph_terminal(db, job["jobId"])
    enable_search(db)
    file_search(db, gid, "rev-1", job["jobId"], "running")
    r = client.get(f"{JOBS}?limit=10", headers=auth(token))
    assert r.status_code == 200
    item = next(i for i in r.json["items"] if i["jobId"] == job["jobId"])
    seen = view(client, token, job["jobId"])
    assert item == seen
    assert item["status"] == "running"
    assert item["waitReason"] == "building"
