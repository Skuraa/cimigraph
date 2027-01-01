"""Graph operations over an immutable, revision-pinned projection."""

import json
import re
from collections import defaultdict

from common import (
    GRAPH,
    ROOT,
    digest,
    document,
    encode,
    identifier,
    require,
    string,
)
from flask import Blueprint, current_app
from reads import View, ref
from redis.exceptions import RedisError

bp = Blueprint("analysis", __name__)
DEFAULT = [
    "CALLS",
    "IMPORTS",
    "EXTENDS",
    "IMPLEMENTS",
    "METHOD_OVERRIDES",
    "METHOD_IMPLEMENTS",
    "INJECTS",
    "ADVISED_BY",
]
BASIC = set("graphId revision snapshot includeTests limit offset".split())
IDENTITY = set("target targetUid target_uid filePath file_path className kind".split())
OPTIONS = set("direction maxDepth crossRepository relationTypes minConfidence".split())
TRACE = set("from fromUid fromFile to toUid toFile toGraphId".split())
FIELDS = {
    "symbols/search": {"query", "kind", "filePath", "exact"},
    "summary": set(),
    "communities": set(),
    "neighbors": {"uid", "relationTypes"},
    "impact": IDENTITY | OPTIONS,
    "context": IDENTITY | {"relationTypes", "crossRepository"},
    "callers": IDENTITY | {"crossRepository"},
    "callees": IDENTITY | {"crossRepository"},
    "trace": TRACE | OPTIONS,
}


def validate(op, b):
    require(op in FIELDS, "Route not found", 404)
    extra = b.keys() - (BASIC | FIELDS[op])
    require(not extra, "Unknown parameter " + next(iter(extra), ""))
    for k in ("includeTests", "crossRepository", "exact"):
        if k in b:
            require(type(b[k]) is bool, "Invalid " + k)
    for k in b.keys() & (IDENTITY | TRACE | {"query", "uid"}):
        string(b[k], k)
    for k in b.keys() & {"graphId", "revision", "snapshot", "toGraphId"}:
        identifier(b[k])
    require("revision" not in b or "graphId" in b, "revision requires graphId")
    require(
        b.get("direction", "upstream") in ("upstream", "downstream"),
        "Invalid direction",
    )
    for k, low, high in (("maxDepth", 1, 8), ("offset", 0, 100000), ("limit", 1, 200)):
        if k in b:
            require(type(b[k]) is int and low <= b[k] <= high, "Invalid " + k)
    confidence = b.get("minConfidence", 0)
    require(
        type(confidence) in (int, float) and 0 <= confidence <= 1,
        "Invalid minConfidence",
    )
    if "relationTypes" in b:
        types = b["relationTypes"]
        require(
            isinstance(types, list)
            and 0 < len(types) <= 32
            and all(
                isinstance(t, str) and re.fullmatch("[A-Z_]{1,64}", t) for t in types
            ),
            "Invalid relationTypes",
        )
    for key in ("targetUid", "filePath"):
        require(
            not (
                key in b
                and {"targetUid": "target_uid", "filePath": "file_path"}[key] in b
            ),
            "Duplicate argument",
        )
    if op == "neighbors":
        string(b.get("uid"), "uid")
        require(
            not b.get("offset") or b.get("revision") or b.get("snapshot"),
            "Neighbor pages require a revision or snapshot",
        )
    if op == "trace":
        require(not b.get("offset"), "Trace does not accept offset")
        require(b.get("from") or b.get("fromUid"), "Missing source")
        require(b.get("to") or b.get("toUid"), "Missing destination")
    if op == "symbols/search":
        string(b.get("query"), "query")


def resolve(view, b, which="target"):
    if which == "target":
        uid = b.get("targetUid") or b.get("target_uid")
        return view.resolve(
            graphId=b.get("graphId"),
            uid=uid,
            name=b.get("target"),
            filePath=b.get("filePath") or b.get("file_path"),
            className=b.get("className"),
            kind=b.get("kind"),
            excludeTests=not uid and not b.get("includeTests"),
        )
    gid = b.get("graphId")
    if which == "to":
        dest = b.get("toGraphId", gid)
        require(dest == gid or b.get("crossRepository"), "Enable crossRepository")
        gid = dest
    uid = b.get(which + "Uid")
    return view.resolve(
        graphId=gid,
        uid=uid,
        name=b.get(which),
        filePath=b.get(which + "File"),
        excludeTests=not uid and not b.get("includeTests"),
    )


def expand(view, b, parents, direction, types, budget):
    groups = defaultdict(dict)
    for p in parents:
        groups[p["graphId"]][digest(p["id"])] = p
    stale = False
    hits = []
    truncated = False
    for i, (gid, by_id) in enumerate(groups.items()):
        if i >= 32 or len(hits) >= budget:
            truncated = True
            break
        ids = list(by_id)
        tests = b.get("includeTests", False)
        edges = view.adjacent(
            gid,
            ids,
            direction,
            types,
            tests,
            b.get("minConfidence", 0),
            budget - len(hits),
        )
        for r in edges:
            if len(hits) >= budget:
                return hits, stale, True
            node = view.node(gid, r["data"])
            hits.append(
                dict(
                    node,
                    relationType=r["rel"],
                    confidence=r["confidence"],
                    via=dict(graphId=gid, id=by_id[r["parent"]]["id"]),
                )
            )
        if b.get("crossRepository"):
            for r in view.contracts(
                gid, ids, direction == "upstream", tests, budget - len(hits)
            ):
                if "stale" in r:
                    stale |= r["stale"]
                    truncated |= r["truncated"]
                    break
                hits.append(
                    dict(
                        r["peer"],
                        relationType="CONTRACT",
                        confidence=1,
                        contract=r["contract"],
                        via=dict(graphId=gid, id=by_id[r["parent"]]["id"]),
                    )
                )
    return hits, stale, truncated


def walk(view, b, target, direction, types, depth_limit, end=None, cap=2000):
    seen = {ref(target): target}
    depth_items, counts, files = {}, {}, {}
    frontier = [target]
    offset = b.get("offset", 0)
    limit = b.get("limit", 30)
    truncated = stale = more = False
    for depth in range(1, depth_limit + 1):
        if not frontier:
            break
        hits, outdated, cut = expand(
            view, b, frontier, direction, types, cap - len(seen) + 1
        )
        stale |= outdated
        truncated |= cut
        frontier = []
        for n in hits:
            if ref(n) in seen:
                continue
            n["depth"] = depth
            seen[ref(n)] = n
            frontier.append(n)
            if n.get("filePath"):
                files[n["graphId"], n["filePath"]] = dict(
                    graphId=n["graphId"], filePath=n["filePath"]
                )
        if frontier:
            counts[depth] = len(frontier)
            depth_items[depth] = frontier[offset : offset + limit]
            more |= len(frontier) > offset + limit
        if (end and ref(end) in seen) or truncated or len(seen) > cap:
            truncated |= len(seen) > cap
            break
    result = dict(
        direction=direction,
        maxDepth=depth_limit,
        truncated=truncated,
        partial=truncated or stale,
        staleLinks=stale,
        crossRepository="explicit-contracts" if b.get("crossRepository") else "off",
    )
    if end:
        path = []
        cur = seen.get(ref(end))
        while cur:
            path.append(cur)
            cur = seen.get(ref(cur["via"])) if cur.get("via") else None
        return dict(result, found=bool(path), path=path[::-1])
    direct = counts.get(1, 0)
    return dict(
        result,
        target=target,
        impactedCount=len(seen) - 1,
        directCount=direct,
        indirectCount=len(seen) - 1 - direct,
        byDepth=depth_items,
        byDepthCounts=counts,
        hasMore=more,
        hasMoreFiles=len(files) > offset + limit,
        impactedFiles=list(files.values())[offset : offset + limit],
        fileCount=len(files),
    )


def run(view, op, b):
    limit = b.get("limit", 30)
    offset = b.get("offset", 0)
    gid = b.get("graphId")
    if op == "summary":
        return view.summary()
    if op in ("communities", "symbols/search"):
        result = view.find(
            dict(
                graphId=gid,
                name=b.get("query"),
                exact=b.get("exact"),
                filePath=b.get("filePath"),
                kind="Community" if op == "communities" else b.get("kind"),
                excludeTests=op != "communities" and not b.get("includeTests"),
            ),
            limit,
            offset,
        )
        if op == "communities":
            for n in result["items"]:
                n["name"] = n.get("heuristicLabel") or n.get("name") or n["id"]
        return result
    if op == "neighbors":
        anchors = view.find(dict(graphId=gid, uid=b["uid"]), 1)
        require(not anchors["hasMore"], "UID is ambiguous. Specify graphId.", 409)
        require(anchors["items"], "Symbol not found", 404)
        anchor = anchors["items"][0]
        limit = b.get("limit", 50)
        rows = view.adjacent(
            anchor["graphId"],
            [digest(anchor["id"])],
            "both",
            b.get("relationTypes"),
            b.get("includeTests", False),
            0,
            limit,
            offset,
        )
        cut = len(rows) > limit
        return dict(
            anchor=anchor,
            edges=[
                dict(
                    type=r["rel"],
                    direction=r["direction"],
                    node=view.node(anchor["graphId"], r["data"]),
                    confidence=r["confidence"],
                )
                for r in rows[:limit]
            ],
            truncated=cut,
            nextOffset=offset + limit if cut and offset + limit <= 100000 else None,
        )
    trace = op == "trace"
    field = "from" if trace else "target"
    target = resolve(view, b, field)
    if target.get("status"):
        return dict(target, field=field)
    types = b.get("relationTypes", ["CALLS"] if trace else DEFAULT)
    if trace:
        dest = resolve(view, dict(b, graphId=target["graphId"]), "to")
        if dest.get("status"):
            return dict(dest, field="to")
        return {
            "from": target,
            "to": dest,
            **walk(
                view,
                b,
                target,
                b.get("direction", "downstream"),
                types,
                b.get("maxDepth", 5),
                dest,
            ),
        }
    if op == "context":
        return dict(
            target=target,
            upstream=walk(view, b, target, "upstream", types, 1),
            downstream=walk(view, b, target, "downstream", types, 1),
        )
    if op == "impact":
        return walk(
            view, b, target, b.get("direction", "upstream"), types, b.get("maxDepth", 3)
        )
    return walk(
        view, b, target, "upstream" if op == "callers" else "downstream", ["CALLS"], 1
    )


def execute(db, kb, op, b):
    validate(op, b)
    view = View(db, kb, b)
    cache = current_app.cache
    if cache is not None:
        key = "cimigraph:py1:" + digest(encode([kb, op, view.snapshot, b]))
        try:
            entry = cache.get(key)
            if entry:
                record = json.loads(entry)
                if (
                    isinstance(record, dict)
                    and record.get("snapshot") == view.snapshot
                    and record.get("knowledgeBaseId") == kb
                ):
                    return record
        except (RedisError, ValueError, TypeError):
            pass
    result = dict(
        knowledgeBaseId=kb,
        engine="projection",
        snapshot=view.snapshot,
        **run(view, op, b),
    )
    if cache is not None:
        try:
            raw = encode(result).encode()
            if len(raw) <= 262144:
                cache.setex(key, 30, raw)
        except RedisError:
            pass
    return result


@bp.post(ROOT + "/<path:op>")
@bp.post(GRAPH + "/<path:op>")
def dispatch(kb, op, gid=None):
    require(op in FIELDS, "Route not found", 404)
    b = document()
    if gid:
        require(b.get("graphId", gid) == gid, "Conflicting graphId")
        b["graphId"] = gid
    require(current_app.slots.acquire(blocking=False), "Query capacity reached", 503)
    try:
        with current_app.db.connection() as db:
            db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
            return execute(db, kb, op, b)
    finally:
        current_app.slots.release()
