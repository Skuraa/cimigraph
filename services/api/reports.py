"""Persistent impact reports. One transaction commits a bounded batch of a frontier."""

import json

from analysis import DEFAULT, expand, resolve, validate
from common import (
    NOW,
    ROOT,
    Problem,
    digest,
    document,
    encode,
    number,
    one,
    require,
    stamp,
    uid,
)
from flask import Blueprint, current_app, g, request
from reads import View, ref

bp = Blueprint("reports", __name__)
PATH = ROOT + "/impact-jobs"
BATCH = 500


def describe(r):
    b = json.loads(r["options"])
    p = json.loads(r["progress"])
    counts = p["counts"]
    total = sum(counts.values())
    direct = counts.get("1", 0)
    return dict(
        knowledgeBaseId=r["kb_id"],
        jobId=r["job_id"],
        status=r["state"],
        snapshot=b["snapshot"],
        target=p["target"],
        direction=b["direction"],
        maxDepth=b["maxDepth"],
        crossRepository="explicit-contracts" if b.get("crossRepository") else "off",
        impactedCount=total,
        directCount=direct,
        indirectCount=total - direct,
        fileCount=p["files"],
        byDepthCounts=counts,
        staleLinks=p["stale"],
        partial=r["state"] != "succeeded" or p["stale"],
        reason=p.get("reason"),
        expiresAt=stamp(r["expires"]),
    )


def append(db, jid, seq, node):
    file_key = (
        digest(encode([node["graphId"], node["filePath"]]))
        if node.get("filePath") and node["depth"]
        else None
    )
    return db.execute(
        """INSERT INTO cimigraph_results(job_id,seq,node_key,file_key,data)
        VALUES (%s,%s,%s,%s,%s) ON CONFLICT(job_id,node_key) DO NOTHING RETURNING seq""",
        (jid, seq, digest(encode(ref(node))), file_key, encode(node)),
    ).fetchone()


@bp.post(PATH)
def submit(kb):
    b = {"direction": "upstream", "maxDepth": 3, **document()}
    require("offset" not in b and "limit" not in b, "Page with cursor and limit")
    validate("impact", b)
    with current_app.db.connection() as db:
        db.execute("SELECT pg_advisory_xact_lock(139796715)")
        view = View(db, kb, b)
        target = resolve(view, b)
        if target.get("status"):
            return dict(
                target, snapshot=view.snapshot, knowledgeBaseId=kb, field="target"
            )
        b["snapshot"] = view.snapshot
        require(
            one(
                db,
                f"SELECT count(*) n FROM cimigraph_reports WHERE state IN ('queued','running') AND expires>{NOW}",
            )["n"]
            < 100,
            "Impact queue full",
            429,
        )
        jid = uid()
        progress = dict(
            counts={}, target=target, files=0, stale=False, depth=0, cursor=-1, seq=0
        )
        row = one(
            db,
            f"""INSERT INTO cimigraph_reports VALUES (%s,%s,%s,'queued',%s,%s,{NOW},{NOW}+86400000) RETURNING *""",
            (jid, kb, g.requester, encode(b), encode(progress)),
        )
        append(db, jid, 0, dict(target, depth=0))
        return describe(row), 202, {"Location": request.path + "/" + jid}


@bp.route(PATH + "/<jid>", methods=["GET", "DELETE"])
def report(kb, jid):
    cursor = number("cursor", 0, 0, 2**53 - 1)
    limit = number("limit", 50, 1, 200)
    with current_app.db.connection() as db:
        args = (kb, jid, g.requester)
        where = f"kb_id=%s AND job_id=%s AND requester=%s AND expires>{NOW}"
        if request.method == "DELETE":
            db.execute(
                f"UPDATE cimigraph_reports SET state='cancelled' WHERE {where} AND state IN ('queued','running')",
                args,
            )
        r = one(
            db,
            "SELECT * FROM cimigraph_reports WHERE " + where,
            args,
            "Impact job not found",
        )
        out = describe(r)
        if r["state"] == "succeeded" and request.method == "GET":
            page = db.execute(
                "SELECT seq,data FROM cimigraph_results WHERE job_id=%s AND seq>%s ORDER BY seq LIMIT %s",
                (jid, cursor, limit + 1),
            ).fetchall()
            out.update(
                items=[json.loads(item["data"]) for item in page[:limit]],
                nextCursor=page[limit - 1]["seq"] if len(page) > limit else None,
            )
        return out


def advance(app):
    jid = None
    try:
        with app.db.connection() as db:
            task = db.execute(f"""SELECT * FROM cimigraph_reports WHERE state IN ('queued','running') AND expires>{NOW}
                ORDER BY updated,job_id LIMIT 1 FOR UPDATE SKIP LOCKED""").fetchone()
            if not task:
                return False
            jid = task["job_id"]
            b = json.loads(task["options"])
            p = json.loads(task["progress"])
            view = View(db, task["kb_id"], b)
            depth = p["depth"]
            entries = db.execute(
                "SELECT seq,data FROM cimigraph_results WHERE job_id=%s AND seq>%s AND seq<=%s ORDER BY seq LIMIT 32",
                (jid, p["cursor"], p.get("boundary", 0)),
            ).fetchall()
            state = "running"
            if entries:
                frontier = [json.loads(row["data"]) for row in entries]
                hits, stale, clipped = expand(
                    view,
                    b,
                    frontier,
                    b["direction"],
                    b.get("relationTypes", DEFAULT),
                    20000,
                )
                require(not clipped, "Expansion limit", 413)
                p["stale"] |= stale
                for hit in hits:
                    hit["depth"] = depth + 1
                    if append(db, jid, p["seq"] + 1, hit):
                        p["seq"] += 1
                        k = str(depth + 1)
                        p["counts"][k] = p["counts"].get(k, 0) + 1
                p["cursor"] = entries[-1]["seq"]
            if p["cursor"] == p.get("boundary", 0):
                p["depth"] += 1
                p["boundary"] = p["seq"]
                if p["cursor"] == p["seq"] or p["depth"] >= b["maxDepth"]:
                    state = "succeeded"
            p["files"] = one(
                db,
                "SELECT count(DISTINCT file_key) AS count FROM cimigraph_results WHERE job_id=%s",
                (jid,),
            )["count"]
            db.execute(
                f"UPDATE cimigraph_reports SET state=%s,progress=%s,updated={NOW} WHERE job_id=%s",
                (state, encode(p), jid),
            )
        return True
    except Exception as e:
        if jid is None:
            raise
        # Never expose internal SQL, credentials, or exception text in a report.
        reason = (
            "snapshot_changed"
            if isinstance(e, Problem) and e.status in (404, 409)
            else "analysis_failed"
        )
        with app.db.connection() as db:
            db.execute(
                """UPDATE cimigraph_reports SET state='failed',
                progress=jsonb_set(progress::jsonb,'{reason}',to_jsonb(%s::text))::text
                WHERE job_id=%s AND state IN ('running','queued')""",
                (reason, jid),
            )
        return False
