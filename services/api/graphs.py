"""Graph catalogue, paged records and atomic publication of API uploads.

PostgreSQL is the publication authority. A Neo4j staging version is invisible
until the graph pointer switches. The indexer reclaims expired storage IDs.
"""

import json
import math
import re
from datetime import datetime, timezone
from itertools import islice

from common import (
    GRAPH,
    NOW,
    ROOT,
    condition,
    digest,
    document,
    encode,
    identifier,
    lock_graph,
    metadata,
    number,
    one,
    require,
    search_ensure_job,
    search_revoke_graph,
    search_stage,
    string,
    uid,
)
from flask import Blueprint, Response, current_app, jsonify, request
from neo4j import Query

bp = Blueprint("graphs", __name__)


def graph(db, kb, gid):
    return one(
        db,
        "SELECT * FROM cimigraph_graphs WHERE kb_id=%s AND graph_id=%s",
        (kb, gid),
        "Graph not found",
    )


def check_revision(row, rev):
    require(row["revision"] == rev, "Graph changed. Refresh metadata.", 409)


def cypher(statement, **params):
    with current_app.neo.session(database=current_app.config["GRAPH_DB"]) as session:
        return session.run(Query(statement, timeout=30), params).data()


def pin(db, kb, gid=None):
    # Pin the physical versions in the same transaction that performs the reads.
    rows = db.execute(
        """SELECT g.*,v.backend FROM cimigraph_graphs g
        JOIN cimigraph_versions v ON v.storage_id=g.storage_id
        WHERE g.kb_id=%s AND (%s::text IS NULL OR g.graph_id=%s)
        ORDER BY g.graph_id FOR KEY SHARE OF v""",
        (kb, gid, gid),
    ).fetchall()
    if gid:
        require(rows, "Graph not found", 404)
    require(
        all(r["backend"] == current_app.config["GRAPH_BACKEND"] for r in rows),
        "Graph backend mismatch",
        409,
    )
    return {r["graph_id"]: r for r in rows}


def page_data(db, row, page):
    if row["backend"] == "neo4j":
        hits = cypher(
            "MATCH (p:CimiPage {storage:$storage,page:$page}) RETURN p.payload AS payload",
            storage=row["storage_id"],
            page=page,
        )
    else:
        hits = db.execute(
            "SELECT payload FROM cimigraph_pages WHERE graph_id=%s AND page=%s",
            (row["storage_id"], page),
        ).fetchall()
    require(hits, "Page not found", 404)
    return hits[0]["payload"]


@bp.get(ROOT + "/graphs")
def listing(kb):
    limit = number("limit", 50, 1, 200)
    cursor = identifier(request.args["cursor"]) if "cursor" in request.args else ""
    with current_app.db.connection() as db:
        rows = db.execute(
            "SELECT * FROM cimigraph_graphs WHERE kb_id=%s AND graph_id>%s ORDER BY graph_id LIMIT %s",
            (kb, cursor, limit + 1),
        ).fetchall()
        return dict(
            knowledgeBaseId=kb,
            items=[metadata(r) for r in rows[:limit]],
            nextCursor=rows[limit - 1]["graph_id"] if len(rows) > limit else None,
        )


@bp.get(GRAPH)
def get(kb, gid):
    with current_app.db.connection() as db:
        row = graph(db, kb, gid)
        out = metadata(row)
        out["search"] = search_stage(db, kb, gid, row["revision"])
        r = jsonify(out)
        r.set_etag(row["revision"])
        return r


@bp.get(GRAPH + "/pages/<int:page>")
def read_page(kb, gid, page):
    require(page <= 2147483647, "Invalid page")
    with current_app.db.connection() as db:
        row = pin(db, kb, gid)[gid]
        check_revision(row, identifier(request.args.get("revision")))
        return Response(page_data(db, row, page), mimetype="application/json")


@bp.get(GRAPH + "/tree")
def tree(kb, gid):
    revision = identifier(request.args.get("revision"))
    path = request.args.get("path", "")
    search = request.args.get("search", "").strip().lower()
    offset, limit = number("offset", 0, 0, 2**53 - 1), number("limit", 100, 1, 200)
    require(
        len(search) <= 256
        and len(path) <= 4096
        and "\0" not in path
        and (not path or all(t not in ("", ".", "..") for t in path.split("/"))),
        "Invalid tree query",
    )
    with current_app.db.connection() as db:
        row = graph(db, kb, gid)
        check_revision(row, revision)
        manifest = json.loads(row["metadata"])["fileManifest"]
    entries = {}
    prefix = path + "/" if path else ""
    for file in manifest["paths"]:
        if search:
            if search in file.lower():
                entries[file] = "file"
        elif file.startswith(prefix):
            name, sep, _ = file[len(prefix) :].partition("/")
            if name:
                entries[prefix + name] = "directory" if sep else "file"
    return dict(
        revision=revision,
        complete=manifest["complete"],
        items=[
            dict(path=k, type=entries[k])
            for k in sorted(entries)[offset : offset + limit]
        ],
        nextOffset=offset + limit if offset + limit < len(entries) else None,
    )


def guard_publication(db, kb, gid, expected):
    lock_graph(db, gid)
    require(
        not db.execute(
            "SELECT 1 FROM cimigraph_sources WHERE graph_id=%s", (gid,)
        ).fetchone(),
        "Unbind the managed graph first",
        409,
    )
    old = db.execute(
        "SELECT * FROM cimigraph_graphs WHERE graph_id=%s FOR UPDATE", (gid,)
    ).fetchone()
    if expected:
        require(
            old and old["kb_id"] == kb and old["revision"] == expected,
            "Revision changed",
            412,
        )
    else:
        require(not old, "Graph ID already used", 409)
    return old


def retire(db, row):
    db.execute(
        f"UPDATE cimigraph_versions SET expires={NOW} WHERE storage_id=%s",
        (row["storage_id"],),
    )


@bp.delete(GRAPH)
def remove(kb, gid):
    expected = condition()
    require(expected, "If-Match required", 428)
    with current_app.db.connection() as db:
        old = guard_publication(db, kb, gid, expected)
        db.execute(
            "DELETE FROM cimigraph_graphs WHERE graph_id=%s AND kb_id=%s", (gid, kb)
        )
        retire(db, old)
        search_revoke_graph(db, kb, gid)
    return "", 204


def batches(values, n=500):
    it = iter(values)
    while batch := list(islice(it, n)):
        yield batch


def records(body):
    nodes, edges = body.get("nodes"), body.get("relationships")
    require(
        isinstance(nodes, list) and nodes and isinstance(edges, list),
        "Expected nodes and relationships",
    )
    seen = set()
    for node in nodes:
        require(isinstance(node, dict), "Invalid node")
        nid = string(node.get("id"), "node id", 8 * 1024 * 1024)
        require(nid not in seen, "Duplicate node")
        seen.add(nid)
        string(node.get("label"), "node label")
        props = node.get("properties", {})
        require(isinstance(props, dict), "Invalid node properties")
        for k in ("name", "filePath", "className"):
            v = props.get(k, node.get(k))
            if v is not None:
                require(isinstance(v, str) and "\0" not in v, "Invalid node property")
        yield {"type": "node", "data": node}
    for e in edges:
        require(
            isinstance(e, dict)
            and isinstance(e.get("sourceId"), str)
            and isinstance(e.get("targetId"), str)
            and e["sourceId"] in seen
            and e["targetId"] in seen,
            "Unknown endpoint",
        )
        string(e.get("type"), "relation type")
        yield {"type": "relationship", "data": e}


def project(n):
    p = n.get("properties", {})
    kind = n["label"]
    path = p.get("filePath", n.get("filePath", ""))
    name = (
        p.get("name")
        or n.get("name")
        or p.get("heuristicLabel")
        or n.get("heuristicLabel")
        or n["id"]
    )
    owner = p.get("className") or n.get("className")
    if not owner and kind == "Method":
        parts = n["id"].split(":")[-1].split(".")
        if len(parts) > 1:
            owner = parts[-2]
    info = dict(id=n["id"], kind=kind, name=name, filePath=path, className=owner)
    for k in ("startLine", "endLine", "heuristicLabel", "symbolCount", "cohesion"):
        if k in p or k in n:
            info[k] = p.get(k, n.get(k))
    test = bool(
        re.search(
            r"(^|/)(__tests__|__mocks__|tests?|testing|specs?|uitests)(/|$)|[._-](test|spec)\.|(^|/)(test_|conftest\.)",
            path.replace("\\", "/"),
            re.I,
        )
        or re.search(r"(Tests?|Spec)\.[^.]+$", path)
    )
    return dict(
        nid=digest(n["id"]),
        name=name.lower(),
        path=digest(path),
        owner=digest(owner or ""),
        term=digest(name.lower()),
        kind=kind,
        test=test,
        data=encode({k: v for k, v in info.items() if v is not None}),
    )


def stage(db, storage, body):
    pages = []
    paths = set()
    nodes = []
    edges = []
    page = []
    size = 0
    for record in records(body):
        data = record["data"]
        if record["type"] == "node":
            nodes.append(project(data))
            path = data.get("properties", {}).get("filePath") or data.get("filePath")
            if path and all(x not in ("", ".", "..") for x in path.split("/")):
                paths.add(path)
        else:
            weight = data.get("confidence")
            edges.append(
                dict(
                    src=digest(data["sourceId"]),
                    dst=digest(data["targetId"]),
                    rel=data["type"],
                    confidence=weight
                    if type(weight) in (int, float) and math.isfinite(weight)
                    else None,
                )
            )
        raw = encode(record)
        page.append(raw)
        size += len(raw.encode())
        if len(page) >= 500 or size >= 524288:
            pages.append("[" + ",".join(page) + "]")
            page = []
            size = 0
    if page:
        pages.append("[" + ",".join(page) + "]")
    stats = dict(nodes=len(nodes), edges=len(edges))
    require(isinstance(body.get("stats", {}), dict), "Invalid stats")
    for key, count in body.get("stats", {}).items():
        if key in stats:
            require(count == stats[key], "Record count mismatch")
        elif (
            key in ("files", "communities", "processes", "embeddings")
            and type(count) is int
            and count >= 0
        ):
            stats[key] = count
    if current_app.neo:
        # Staging IDs are never reused. Only switch the SQL pointer after all batches succeeded.
        for group in batches(nodes):
            cypher(
                "UNWIND $rows AS row CREATE (n:CimiNode) SET n=row,n.storage=$storage",
                rows=group,
                storage=storage,
            )
        for group in batches(edges):
            result = cypher(
                """UNWIND $rows AS r
                MATCH (a:CimiNode {storage:$storage,nid:r.src}),(b:CimiNode {storage:$storage,nid:r.dst})
                CREATE (a)-[e:CIMI_EDGE {storage:$storage,rel:r.rel}]->(b)
                SET e.confidence=r.confidence RETURN count(e) AS total""",
                rows=group,
                storage=storage,
            )
            require(result[0]["total"] == len(group), "Unknown relationship endpoint")
        for i, payload in enumerate(pages):
            cypher(
                "CREATE (:CimiPage {storage:$storage,page:$page,payload:$payload})",
                storage=storage,
                page=i,
                payload=payload,
            )
    else:
        with db.cursor() as c:
            c.executemany(
                "INSERT INTO cimigraph_nodes VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                [
                    (
                        storage,
                        n["nid"],
                        n["name"],
                        n["path"],
                        n["owner"],
                        n["term"],
                        n["kind"],
                        int(n["test"]),
                        n["data"],
                    )
                    for n in nodes
                ],
            )
            c.executemany(
                "INSERT INTO cimigraph_edges VALUES (%s,%s,%s,%s,%s)",
                [(storage, *e.values()) for e in edges],
            )
            c.executemany(
                "INSERT INTO cimigraph_pages VALUES (%s,%s,%s)",
                [(storage, i, p) for i, p in enumerate(pages)],
            )
    return dict(
        stats=stats,
        pages=len(pages),
        fileManifest=dict(complete=False, paths=sorted(paths)),
    )


@bp.put(GRAPH)
def publish(kb, gid):
    body = document(8 * 1024 * 1024)
    expected = condition()
    name = string(body.get("name"), "graph name", 256)
    commit = body.get("lastCommit", "")
    require(
        isinstance(commit, str) and re.fullmatch("[a-fA-F0-9]{0,64}", commit),
        "Invalid commit",
    )
    try:
        indexed = (
            datetime.fromisoformat(body["indexedAt"])
            if "indexedAt" in body
            else datetime.now(timezone.utc)
        )
    except (TypeError, ValueError):
        require(False, "Invalid indexedAt")
    storage = "@" + uid()
    revision = uid()
    dbpool = current_app.db
    backend = current_app.config["GRAPH_BACKEND"]
    with dbpool.connection() as db:
        guard_publication(db, kb, gid, expected)
        db.execute(
            f"INSERT INTO cimigraph_versions(storage_id,expires,backend) VALUES (%s,{NOW}+3600000,%s)",
            (storage, backend),
        )
    try:
        with dbpool.connection() as db:
            one(
                db,
                "SELECT storage_id FROM cimigraph_versions WHERE storage_id=%s FOR UPDATE",
                (storage,),
            )
            info = stage(db, storage, body)
            info.update(
                name=name,
                lastCommit=commit,
                indexedAt=indexed.astimezone(timezone.utc)
                .isoformat(timespec="milliseconds")
                .replace("+00:00", "Z"),
                indexVersion=1,
                lineBase=1,
            )
            old = guard_publication(db, kb, gid, expected)
            db.execute(
                "UPDATE cimigraph_versions SET expires=NULL WHERE storage_id=%s",
                (storage,),
            )
            if old:
                retire(db, old)
                db.execute(
                    "UPDATE cimigraph_graphs SET revision=%s,metadata=%s,storage_id=%s WHERE graph_id=%s AND kb_id=%s",
                    (revision, encode(info), storage, gid, kb),
                )
            else:
                db.execute(
                    "INSERT INTO cimigraph_graphs(graph_id,kb_id,revision,metadata,storage_id) VALUES (%s,%s,%s,%s,%s)",
                    (gid, kb, revision, encode(info), storage),
                )
            search_ensure_job(db, kb, gid, revision, "api-publish", commit)
            row = graph(db, kb, gid)
    except Exception:
        with dbpool.connection() as db:
            db.execute(
                f"UPDATE cimigraph_versions SET expires={NOW} WHERE storage_id=%s AND expires IS NOT NULL",
                (storage,),
            )
        raise
    out = jsonify(metadata(row))
    out.set_etag(revision)
    return out, 200 if expected else 201


@bp.put(ROOT + "/links")
@bp.put(GRAPH + "/links")
def links(kb, gid=None):
    from reads import replace_links

    body = document(1024 * 1024)
    gid = identifier(gid or body.get("graphId"))
    require(body.get("graphId", gid) == gid, "Conflicting graphId")
    with current_app.db.connection() as db:
        return replace_links(db, kb, gid, body)
