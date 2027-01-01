"""Online hybrid code search (design §6.2/§6.3, repair plan batch C).

One POST endpoint per knowledge base. The client never sees Elasticsearch:
it sends a plain query plus scoping knobs, the API reads a short PG
snapshot (settings, generation, active heads, the visible part set with
full ownership), then runs the lexical and semantic lanes against ES with
authorization filters decided BEFORE candidate generation, folds each
lane's chunks per node to the best rank, and fuses the lanes with RRF
(k=60). Tie-breaks prefer exact identifier hits, then stable
(graph_id, node_uid) order.

Read-side double check (repair plan C): every ES hit is validated against
the snapshot's part ownership map (kb, graph, source, profile, part state)
before fusion — a wrong-ownership hit rejects the query with 503, bumps the
visibility generation, and leaves reconciliation to the collector. Items
never carry an empty revision: a hit whose graph is not in the ready set is
an ownership violation, not a silently-degraded result. After the lanes,
the scope is re-verified (settings, generation, heads, revisions); a
changed scope is re-read once inside the request budget, and a fixed
client snapshot turns that into a 409.

Degradation rules: an embedding failure downgrades hybrid to lexical and
marks the response partial; semantic mode never fakes success (503). ES
lane failures honour allowPartial. A search-specific semaphore bounds
concurrency (429). Snapshot conflicts are 409 so clients can refresh.
"""

import hashlib
import http.client
import json
import re
import threading
import unicodedata
from urllib.parse import urlsplit

from common import Problem, ROOT, document, identifier, integer, require, string
from flask import Blueprint, current_app, jsonify

bp = Blueprint("search", __name__)

MODES = ("lexical", "semantic", "hybrid")
LANE_SIZE = 80
KNN_CANDIDATES = 320
RRF_K = 60
# Keep in sync with services/indexer/enterprise/src/search-index-builder.js lexicalTerms.
ASCII_TERM = re.compile(r"[a-z][a-z0-9_$]*|[0-9]+")
CJK_RUN = re.compile(r"[\u4e00-\u9fff]+")
SNAPSHOT_SALT = "code-search-v2"

_local = threading.local()
_lock = threading.Lock()
# Parsed ES endpoint cache: url -> (scheme, host, port, path prefix)
_endpoints = {}


def _es_endpoint(url):
    with _lock:
        parsed = _endpoints.get(url)
        if parsed:
            return parsed
    parts = urlsplit(url)
    require(parts.scheme in ("http", "https") and parts.hostname, "Invalid search engine URL")
    parsed = (parts.scheme, parts.hostname, parts.port or (443 if parts.scheme == "https" else 80), parts.path.rstrip("/"))
    with _lock:
        _endpoints[url] = parsed
    return parsed


def _es_call(app, method, path, payload, timeout_ms):
    """One ES REST call over a thread-local keep-alive connection."""
    url = app.config["SEARCH_ES_URL"]
    scheme, host, port, prefix = _es_endpoint(url)
    key = (scheme, host, port)
    conn = getattr(_local, "es", None)
    if conn and getattr(_local, "es_key", None) != key:
        try:
            conn.close()
        except OSError:
            pass
        conn = None
    if conn is None:
        cls = http.client.HTTPSConnection if scheme == "https" else http.client.HTTPConnection
        conn = cls(host, port, timeout=timeout_ms / 1000.0)
        _local.es, _local.es_key = conn, key
    headers = {"content-type": "application/json", "accept": "application/json"}
    api_key = app.config["SEARCH_ES_API_KEY"]
    if api_key:
        headers["authorization"] = "ApiKey " + api_key
    body = json.dumps(payload, separators=(",", ":")) if payload is not None else None
    conn.request(method, prefix + path, body=body, headers=headers)
    response = conn.getresponse()
    raw = response.read()
    if response.status >= 500 or response.status == 429:
        raise Problem(503, "Search engine unavailable")
    if response.status != 200:
        raise Problem(502, "Search engine rejected the query")
    try:
        return json.loads(raw or b"{}")
    except ValueError:
        raise Problem(502, "Search engine returned an unparseable response")


def _embed_query(app, text):
    """Embed one query string against the OpenAI-compatible endpoint."""
    url = app.config["EMBEDDING_URL"]
    require(url, "Embedding endpoint unavailable", 503)
    model = app.config["EMBEDDING_MODEL"]
    scheme, host, port, prefix = _es_endpoint(url)
    cls = http.client.HTTPSConnection if scheme == "https" else http.client.HTTPConnection
    conn = cls(host, port, timeout=app.config["SEARCH_TIMEOUT_MS"] / 1000.0)
    try:
        conn.request(
            "POST",
            prefix + "/embeddings",
            body=json.dumps({"model": model, "input": [text]}, separators=(",", ":")),
            headers={"content-type": "application/json"},
        )
        response = conn.getresponse()
        raw = response.read()
    finally:
        conn.close()
    if response.status != 200:
        raise Problem(503, "Embedding endpoint unavailable")
    try:
        items = json.loads(raw)["data"]
        vector = items[0]["embedding"]
    except (ValueError, TypeError, KeyError, IndexError):
        raise Problem(502, "Embedding endpoint returned an unexpected response")
    if not isinstance(vector, list) or not vector:
        raise Problem(502, "Embedding endpoint returned an unexpected response")
    return vector


def lexical_terms(text):
    """Mirror of the search indexer's pre-tokenization (§6.1): NFKC + lowercase,
    ASCII identifier/number runs, CJK <=3 unigrams else bigrams, cap 512."""
    norm = unicodedata.normalize("NFKC", str(text or "")).lower()
    out = []
    seen = set()
    for token in ASCII_TERM.findall(norm):
        if token not in seen:
            seen.add(token)
            out.append(token)
    for run in CJK_RUN.findall(norm):
        grams = list(run) if len(run) <= 3 else [run[i : i + 2] for i in range(len(run) - 1)]
        for gram in grams:
            if gram not in seen:
                seen.add(gram)
                out.append(gram)
    return out[:512]


def _snapshot(kb, profile_id, generation, ready, unavailable):
    material = json.dumps(
        [
            SNAPSHOT_SALT,
            kb,
            profile_id,
            generation,
            sorted((g, h["revision"], h["manifest_id"]) for g, h in ready.items()),
            sorted(unavailable),
        ],
        separators=(",", ":"),
        ensure_ascii=False,
    )
    return hashlib.sha256(material.encode("utf-8")).hexdigest()[:32]


def _generation(db, kb):
    row = db.execute(
        "SELECT generation FROM cimigraph_search_epochs WHERE kb_id=%s", (kb,)
    ).fetchone()
    return int(row["generation"]) if row else 0


def _bump_generation(db, kb):
    """Signal in-flight readers and the collector that the visible scope is
    no longer trustworthy (repair plan C read-side double check)."""
    db.execute(
        """INSERT INTO cimigraph_search_epochs(kb_id,generation) VALUES (%s,1)
        ON CONFLICT(kb_id) DO UPDATE SET generation=cimigraph_search_epochs.generation+1""",
        (kb,),
    )


def _read_snapshot(db, kb, graph_ids):
    """Short PG transaction: settings, generation, requested graphs, active
    heads and the visible part set WITH ownership. Returns
    (settings, revisions, ready heads, unavailable ids, part ownership map,
    dims, generation). The ownership map is part_id -> {graph, revision,
    source} for every active part of every ready published manifest."""
    settings = db.execute(
        "SELECT * FROM cimigraph_search_settings WHERE kb_id=%s", (kb,)
    ).fetchone()
    require(settings and settings["enabled"], "Search is not configured for this knowledge base", 503)
    rows = db.execute(
        "SELECT graph_id,revision FROM cimigraph_graphs WHERE kb_id=%s"
        + (" AND graph_id = ANY(%s)" if graph_ids else ""),
        (kb, graph_ids) if graph_ids else (kb,),
    ).fetchall()
    revisions = {r["graph_id"]: r["revision"] for r in rows}
    if graph_ids:
        missing = sorted(set(graph_ids) - set(revisions))
        require(not missing, "Graph not found: " + ",".join(missing), 404)
    heads = db.execute(
        """SELECT h.graph_id,h.revision,h.manifest_id FROM cimigraph_search_heads h
        WHERE h.kb_id=%s AND h.state='active' AND h.profile_id=%s
        AND h.graph_id = ANY(%s)""",
        (kb, settings["profile_id"], sorted(revisions)),
    ).fetchall()
    ready = {h["graph_id"]: h for h in heads if h["revision"] == revisions[h["graph_id"]]}
    unavailable = sorted(set(revisions) - set(ready))
    ownership = {}
    if ready:
        for r in db.execute(
            """SELECT mp.part_id, p.graph_id, m.revision, s.source_id
            FROM cimigraph_search_manifest_parts mp
            JOIN cimigraph_search_manifests m ON m.manifest_id=mp.manifest_id AND m.state='published'
            JOIN cimigraph_search_parts p ON p.part_id=mp.part_id AND p.state='active'
            LEFT JOIN cimigraph_sources s ON s.graph_id=p.graph_id
            WHERE mp.manifest_id = ANY(%s)
            ORDER BY mp.part_id""",
            (sorted(h["manifest_id"] for h in ready.values()),),
        ).fetchall():
            ownership[r["part_id"]] = {
                "graph": r["graph_id"],
                "revision": r["revision"],
                "source": r["source_id"],
            }
    profile = db.execute(
        "SELECT dims FROM cimigraph_search_profiles WHERE profile_id=%s",
        (settings["profile_id"],),
    ).fetchone()
    require(profile, "Search profile not found", 503)
    return (
        settings,
        revisions,
        ready,
        unavailable,
        ownership,
        profile["dims"],
        _generation(db, kb),
    )


def _filters(kb, scope, include_tests):
    """Authorization filters applied BEFORE candidate generation: kb, the
    visible part ids, the ready graphs, the pinned profile, the graph
    sources, and the test-file switch. Every lane carries the same scope."""
    clauses = [
        {"term": {"kb_id": kb}},
        {"terms": {"part_id": sorted(scope["parts"])}},
        {"terms": {"graph_id": sorted(scope["graphs"]) or ["-"]}},
        {"term": {"profile_id": scope["profile"]}},
    ]
    if scope["sources"]:
        clauses.append({"terms": {"source_id": sorted(scope["sources"]) or ["-"]}})
    if not include_tests:
        clauses.append({"term": {"is_test": False}})
    return clauses


def _inconsistent(detail):
    problem = Problem(503, "Search index is inconsistent; reconciliation triggered")
    problem.search_inconsistent = True
    problem.detail = detail
    return problem


def _validate_hit(source, kb, scope, ownership):
    """Repair plan C per-hit ownership check: the ES row must belong to this
    kb, a visible part, that part's graph, the pinned profile and (when the
    graph is bound) that graph's source. Violations are never silently
    dropped — they poison the whole query."""
    part = ownership.get(source.get("part_id"))
    if not part:
        return "part not visible: %r" % (source.get("part_id"),)
    if source.get("kb_id") != kb:
        return "kb mismatch on part %s" % (source.get("part_id"),)
    if source.get("graph_id") != part["graph"]:
        return "graph mismatch on part %s" % source.get("part_id")
    if source.get("profile_id") != scope["profile"]:
        return "profile mismatch on part %s" % source.get("part_id")
    if part["source"] is not None and source.get("source_id") != part["source"]:
        return "source mismatch on part %s" % source.get("part_id")
    if part["revision"] != scope["revisions"].get(part["graph"]):
        return "revision mismatch on part %s" % source.get("part_id")
    return None


def _lane_nodes(es_response, kb, scope, ownership):
    """Fold one lane's ES hits per (graph, node) keeping the best rank.
    Every hit is ownership-validated first (repair plan C)."""
    hits = ((es_response or {}).get("hits") or {}).get("hits") or []
    if not isinstance(hits, list):
        raise Problem(502, "Search engine returned an unexpected response")
    best = {}
    ordered = []
    for hit in hits:
        source = (hit or {}).get("_source")
        if not isinstance(source, dict):
            raise Problem(502, "Search engine returned an unexpected response")
        violation = _validate_hit(source, kb, scope, ownership)
        if violation:
            raise _inconsistent(violation)
        key = (source.get("graph_id"), source.get("node_uid"))
        if key not in best:
            best[key] = (len(ordered) + 1, source)
            ordered.append(key)
    return [(key, best[key][0], best[key][1]) for key in ordered]


def _fuse(limit, query, lanes, revisions, kb, scope, ownership):
    """RRF fusion across lanes (§6.3): sum 1/(k+rank) per node, tie-break by
    exact-name match then (graph_id, node_uid). Per-hit validation happens
    in _lane_nodes, so fused items always resolve to a ready revision."""
    scores = {}
    ranks = {}
    nodes = {}
    for lane in lanes:
        for key, rank, source in _lane_nodes(lane["response"], kb, scope, ownership):
            if key not in scores:
                scores[key] = 0.0
                ranks[key] = {}
                nodes[key] = source
            scores[key] += 1.0 / (RRF_K + rank)
            name = lane["name"]
            if name not in ranks[key] or rank < ranks[key][name]:
                ranks[key][name] = rank
    exact = query.strip()
    ordered = sorted(
        scores,
        key=lambda k: (
            -scores[k],
            0 if nodes[k].get("name") == exact else 1,
            k[0] or "",
            k[1] or "",
        ),
    )[:limit]
    items = []
    for key in ordered:
        source = nodes[key]
        revision = revisions.get(source.get("graph_id"))
        if revision is None:
            # A fused node outside the ready set cannot happen after
            # validation; treat it as corruption rather than serving it.
            raise _inconsistent("fused node outside ready set: %r" % (source.get("graph_id"),))
        items.append(
            {
                "graphId": source.get("graph_id"),
                "revision": revision,
                "uid": source.get("node_uid"),
                "name": source.get("name"),
                "kind": source.get("kind"),
                "language": source.get("language"),
                "filePath": source.get("file_path"),
                "startLine": source.get("start_line"),
                "endLine": source.get("end_line"),
                "sources": sorted(ranks[key]),
                "ranks": ranks[key],
            }
        )
    return items


def _verify_scope(db, kb, profile_id, ready, generation, revisions):
    """Post-lane re-check (repair plan C): settings still enabled with the
    same profile, the visibility generation unchanged, every ready head
    still active with the same manifest, and the graph revisions unchanged.
    Returns True when the response may be served from this snapshot."""
    settings = db.execute(
        "SELECT enabled,profile_id FROM cimigraph_search_settings WHERE kb_id=%s", (kb,)
    ).fetchone()
    if not settings or not settings["enabled"] or settings["profile_id"] != profile_id:
        return False
    if _generation(db, kb) != generation:
        return False
    graphs = ready.keys() or ["-"]
    current = db.execute(
        "SELECT graph_id,revision FROM cimigraph_graphs WHERE kb_id=%s AND graph_id = ANY(%s)",
        (kb, sorted(graphs)),
    ).fetchall()
    if {r["graph_id"]: r["revision"] for r in current} != {g: revisions[g] for g in ready}:
        return False
    heads = db.execute(
        """SELECT graph_id,manifest_id FROM cimigraph_search_heads
        WHERE kb_id=%s AND state='active' AND profile_id=%s AND graph_id = ANY(%s)""",
        (kb, profile_id, sorted(graphs)),
    ).fetchall()
    by_graph = {h["graph_id"]: h["manifest_id"] for h in heads}
    return all(by_graph.get(g) == ready[g]["manifest_id"] for g in ready)


def _run_lanes(app, mode, query, allow_partial, scope, filters, dims):
    """Run the lexical and semantic lanes against one physical target with
    the shared authorization filters. Returns (lanes, effective, partial)."""
    effective = mode
    partial = False
    terms = lexical_terms(query)
    exact = query.strip()[:256] or None
    timeout = app.config["SEARCH_TIMEOUT_MS"]
    source_fields = [
        "kb_id", "graph_id", "source_id", "profile_id", "part_id",
        "node_uid", "name", "kind", "language",
        "file_path", "start_line", "end_line",
    ]

    lexical_lane = None
    if mode in ("lexical", "hybrid"):
        should = []
        if exact:
            should.append({"term": {"name_exact": {"value": exact, "boost": 12}}})
        if terms:
            should += [
                {"terms": {"name_terms": terms, "boost": 6}},
                {"terms": {"signature_terms": terms, "boost": 4}},
                {"terms": {"path_terms": terms, "boost": 2}},
                {"terms": {"body_terms": terms, "boost": 1}},
            ]
        if should:
            try:
                lexical_lane = _es_call(
                    app,
                    "POST",
                    "/" + app.config["SEARCH_ES_INDEX"] + "/_search",
                    {
                        "size": LANE_SIZE,
                        "query": {
                            "bool": {"should": should, "minimum_should_match": 1, "filter": filters}
                        },
                        "_source": source_fields,
                    },
                    timeout,
                )
            except Problem:
                if mode == "lexical" and not allow_partial:
                    raise
                partial = True

    semantic_lane = None
    embed_failed = False
    if mode in ("semantic", "hybrid"):
        try:
            vector = _embed_query(app, query)
            if len(vector) != dims:
                raise Problem(502, "Embedding dimension mismatch")
        except Problem:
            if mode == "semantic":
                raise
            embed_failed = True
            effective = "lexical"
            partial = True
        if not embed_failed:
            try:
                semantic_lane = _es_call(
                    app,
                    "POST",
                    "/" + app.config["SEARCH_ES_INDEX"] + "/_search",
                    {
                        "size": LANE_SIZE,
                        "knn": {
                            "field": "embedding",
                            "query_vector": vector,
                            "k": LANE_SIZE,
                            "num_candidates": KNN_CANDIDATES,
                            "filter": filters,
                        },
                        "_source": source_fields,
                    },
                    timeout,
                )
            except Problem:
                if mode == "semantic" and not allow_partial:
                    raise
                partial = True

    lanes = []
    for name, lane in (("lexical", lexical_lane), ("semantic", semantic_lane)):
        if lane is not None:
            lanes.append({"name": name, "response": lane})
    return lanes, effective, partial


@bp.post(ROOT + "/code/search")
def code_search(kb):
    body = document(16384)
    require(
        not body.keys()
        - {"query", "graphIds", "mode", "includeTests", "limit", "allowPartial", "snapshot"},
        "Unknown search field",
    )
    query = string(body.get("query"), "query", 2000)
    require(query.strip(), "Query must not be blank")
    mode = body.get("mode", "hybrid")
    require(mode in MODES, "Invalid mode")
    limit = integer(body.get("limit", 10), 1, 50, "limit")
    include_tests = body.get("includeTests", False)
    allow_partial = body.get("allowPartial", False)
    require(
        type(include_tests) is bool and type(allow_partial) is bool,
        "includeTests and allowPartial must be booleans",
    )
    raw_graphs = body.get("graphIds")
    graph_ids = None
    if raw_graphs is not None:
        require(
            isinstance(raw_graphs, list) and 1 <= len(raw_graphs) <= 64
            and all(g == identifier(g) for g in raw_graphs),
            "Invalid graphIds",
        )
        graph_ids = sorted(set(raw_graphs))
    client_snapshot = body.get("snapshot")
    if client_snapshot is not None:
        client_snapshot = string(client_snapshot, "snapshot", 128)

    app = current_app._get_current_object()
    if not app.search_slots.acquire(blocking=False):
        raise Problem(429, "Too many concurrent searches")
    try:
        # Repair plan C: one budgeted re-read. The scope is read, the lanes
        # run, then the scope is re-verified; a changed scope retries the
        # whole read once, and a second drift ends the request.
        attempts = 0
        while True:
            attempts += 1
            with app.db.connection() as db:
                (
                    settings,
                    revisions,
                    ready,
                    unavailable,
                    ownership,
                    dims,
                    generation,
                ) = _read_snapshot(db, kb, graph_ids)
            snapshot = _snapshot(kb, settings["profile_id"], generation, ready, unavailable)
            if client_snapshot is not None and client_snapshot != snapshot:
                raise Problem(409, "Snapshot mismatch. Refresh metadata.")
            require(ready, "Search index is not ready", 503)
            if unavailable and not allow_partial:
                raise Problem(503, "Search index is not ready for all requested graphs")

            scope = {
                "parts": sorted(ownership),
                "graphs": sorted(ready),
                "profile": settings["profile_id"],
                "sources": sorted({o["source"] for o in ownership.values() if o["source"]}),
                "revisions": {g: ready[g]["revision"] for g in ready},
            }
            filters = _filters(kb, scope, include_tests)
            try:
                lanes, effective, partial = _run_lanes(app, mode, query, allow_partial, scope, filters, dims)
                if not lanes:
                    raise Problem(503, "Search engine unavailable")
                items = _fuse(limit, query, lanes, {g: ready[g]["revision"] for g in ready}, kb, scope, ownership)
            except Problem as problem:
                if getattr(problem, "search_inconsistent", False):
                    with app.db.connection() as db:
                        _bump_generation(db, kb)
                    raise
                raise

            with app.db.connection() as db:
                stable = _verify_scope(db, kb, settings["profile_id"], ready, generation, revisions)
            if stable:
                return jsonify(
                    {
                        "knowledgeBaseId": kb,
                        "snapshot": snapshot,
                        "requestedMode": mode,
                        "effectiveMode": effective,
                        "partial": partial,
                        "coverage": {"requested": len(revisions), "ready": len(ready)},
                        "unavailable": [{"graphId": g, "reason": "index_pending"} for g in unavailable],
                        "items": items,
                    }
                )
            if client_snapshot is not None:
                raise Problem(409, "Snapshot mismatch. Refresh metadata.")
            if attempts >= 2:
                raise Problem(503, "Search scope changed during the query")
    finally:
        app.search_slots.release()
