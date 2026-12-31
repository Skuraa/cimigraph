"""Repair plan A.2/A.3 on the Python side: task filing in the publication
transaction, the managed-source gate, the retry view and revocation on
unbind/delete — mirrors the Node lifecycle tests against the same Postgres.
"""

import psycopg
import pytest

from common import search_ensure_job, search_revoke_graph, search_stage

KB = "test"


@pytest.fixture
def db(backend_env):
    url = backend_env["DATABASE_URL"]
    with psycopg.connect(
        url, autocommit=False, row_factory=psycopg.rows.dict_row
    ) as conn:
        yield conn


def seed_graph(db, kb, gid, rev, storage, managed=True):
    db.execute(
        "INSERT INTO cimigraph_versions(storage_id,expires,backend)"
        " VALUES (%s,NULL,'postgres') ON CONFLICT DO NOTHING",
        (storage,),
    )
    db.execute(
        "INSERT INTO cimigraph_graphs(kb_id,graph_id,revision,metadata,storage_id)"
        " VALUES (%s,%s,%s,'{\"name\":\"g\"}',%s)",
        (kb, gid, rev, storage),
    )
    if managed:
        db.execute(
            "INSERT INTO cimigraph_sources(graph_id,kb_id,source_id,git_url,branch)"
            " VALUES (%s,%s,%s,'https://example.com/r.git','main')",
            (gid, kb, f"src-{gid}"),
        )
    db.execute(
        "INSERT INTO cimigraph_search_settings(kb_id,enabled,profile_id,updated)"
        " VALUES (%s,1,%s,1) ON CONFLICT (kb_id) DO UPDATE SET enabled=1,"
        " profile_id=EXCLUDED.profile_id",
        (kb, f"prof-{gid}"),
    )


def job_row(db, job_id):
    return db.execute(
        "SELECT state,failure,next_run,attempt,cancel_requested FROM"
        " cimigraph_search_jobs WHERE job_id=%s",
        (job_id,),
    ).fetchone()


def test_managed_publish_files_a_queued_task(db):
    kb, gid = KB, "filing-1"
    seed_graph(db, kb, gid, "r1", "@f1")
    search_ensure_job(db, kb, gid, "r1", f"src-{gid}", "c1")
    row = db.execute(
        "SELECT state,attempt,next_run,failure FROM cimigraph_search_jobs"
        " WHERE kb_id=%s AND graph_id=%s",
        (kb, gid),
    ).fetchone()
    assert row["state"] == "queued"
    assert row["attempt"] == 0
    assert row["next_run"] is None
    # Filing is idempotent per (graph, revision, profile).
    search_ensure_job(db, kb, gid, "r1", f"src-{gid}", "c1")
    total = db.execute(
        "SELECT count(*) FROM cimigraph_search_jobs WHERE kb_id=%s AND graph_id=%s",
        (kb, gid),
    ).fetchone()["count"]
    assert total == 1


def test_manual_publish_without_a_binding_goes_terminal_unsupported(db):
    kb, gid = KB, "filing-2"
    seed_graph(db, kb, gid, "r1", "@f2", managed=False)
    search_ensure_job(db, kb, gid, "r1", "api-publish")
    row = db.execute(
        "SELECT state,failure,next_run FROM cimigraph_search_jobs"
        " WHERE kb_id=%s AND graph_id=%s",
        (kb, gid),
    ).fetchone()
    assert row["state"] == "failed"
    assert row["failure"] == "unsupported_source"
    assert row["next_run"] is None


def test_revoke_cancels_work_retires_heads_and_bumps_the_epoch(db):
    kb, gid = KB, "filing-3"
    seed_graph(db, kb, gid, "r1", "@f3")
    search_ensure_job(db, kb, gid, "r1", f"src-{gid}")
    job = db.execute(
        "SELECT job_id FROM cimigraph_search_jobs WHERE kb_id=%s AND graph_id=%s",
        (kb, gid),
    ).fetchone()["job_id"]
    # A failure waiting out its retry backoff plus an active head: unbind (or
    # delete) must revoke both in the caller's transaction.
    db.execute(
        "UPDATE cimigraph_search_jobs SET state='failed',failure='embedding_failure',"
        " next_run=9999999999999 WHERE job_id=%s",
        (job,),
    )
    db.execute(
        "INSERT INTO cimigraph_search_heads(kb_id,graph_id,profile_id,revision,"
        " manifest_id,state,updated) VALUES (%s,%s,%s,'r1','mf-x','active',1)",
        (kb, gid, f"prof-{gid}"),
    )
    db.execute(
        "INSERT INTO cimigraph_search_manifests(manifest_id,kb_id,graph_id,revision,"
        " profile_id,state,expected_chunks,verified_chunks,created)"
        " VALUES ('mf-x',%s,%s,'r1',%s,'published',0,0,1)",
        (kb, gid, f"prof-{gid}"),
    )
    search_revoke_graph(db, kb, gid)
    row = job_row(db, job)
    assert row["state"] == "cancelled"
    assert row["failure"] == "revoked"
    assert row["next_run"] is None
    head = db.execute(
        "SELECT state FROM cimigraph_search_heads WHERE kb_id=%s AND graph_id=%s",
        (kb, gid),
    ).fetchone()
    assert head["state"] == "retired"
    manifest = db.execute(
        "SELECT state,retire_after FROM cimigraph_search_manifests WHERE manifest_id='mf-x'"
    ).fetchone()
    assert manifest["state"] == "retired"
    assert manifest["retire_after"] is not None
    generation = db.execute(
        "SELECT generation FROM cimigraph_search_epochs WHERE kb_id=%s", (kb,)
    ).fetchone()["generation"]
    assert generation >= 2


def test_waiting_retry_reads_as_running_for_the_view(db):
    kb, gid = KB, "filing-4"
    seed_graph(db, kb, gid, "r1", "@f4")
    search_ensure_job(db, kb, gid, "r1", f"src-{gid}")
    job = db.execute(
        "SELECT job_id FROM cimigraph_search_jobs WHERE kb_id=%s AND graph_id=%s",
        (kb, gid),
    ).fetchone()["job_id"]
    db.execute(
        "INSERT INTO cimigraph_search_job_links(index_job_id,profile_id,search_job_id,"
        " revision,required,outcome) VALUES ('ij-filing',%s,%s,'r1',1,NULL)",
        (f"prof-{gid}", job),
    )
    db.execute(
        "UPDATE cimigraph_search_jobs SET state='failed',failure='embedding_failure',"
        " next_run=9999999999999 WHERE job_id=%s",
        (job,),
    )
    stage = search_stage(db, kb, gid, "r1", "ij-filing")
    assert stage["status"] == "running"
    assert stage["error"] == "embedding_failure"
    assert stage["ready"] is False
    # Terminal failure (no next_run) is the only visible failure state.
    db.execute("UPDATE cimigraph_search_jobs SET next_run=NULL WHERE job_id=%s", (job,))
    stage = search_stage(db, kb, gid, "r1", "ij-filing")
    assert stage["status"] == "failed"


def test_rearm_resets_attempt_and_cancel_bit(db):
    kb, gid = KB, "filing-5"
    seed_graph(db, kb, gid, "r1", "@f5")
    search_ensure_job(db, kb, gid, "r1", f"src-{gid}")
    job = db.execute(
        "SELECT job_id FROM cimigraph_search_jobs WHERE kb_id=%s AND graph_id=%s",
        (kb, gid),
    ).fetchone()["job_id"]
    db.execute(
        "UPDATE cimigraph_search_jobs SET state='failed',failure='boom',"
        " next_run=NULL,attempt=3,cancel_requested=1,checkpoint="
        "'{\"stage\":\"embedding\",\"progress\":80}' WHERE job_id=%s",
        (job,),
    )
    search_ensure_job(db, kb, gid, "r1", f"src-{gid}")
    row = job_row(db, job)
    assert row["state"] == "queued"
    assert row["attempt"] == 0
    assert row["cancel_requested"] == 0
    assert row["failure"] is None
    checkpoint = db.execute(
        "SELECT checkpoint FROM cimigraph_search_jobs WHERE job_id=%s", (job,)
    ).fetchone()["checkpoint"]
    assert '"stage":"queued"' in checkpoint
