"""Hybrid code-search endpoint: snapshot reads, lane fusion, degradation."""

import psycopg
import pytest

import search as search_module
from common import Problem

KB = "test"
ENDPOINT = f"/api/v1/knowledge-bases/{KB}/code/search"
PROFILE = "prof-search-test"
PART = "pt-search-test"
MANIFEST = "mf-search-test"


def auth(token):
    return {"Authorization": "Bearer " + token}


def seed(db, kb=KB, profile=PROFILE):
    db.execute(
        "INSERT INTO cimigraph_search_settings(kb_id,enabled,profile_id,updated)"
        " VALUES (%s,1,%s,1) ON CONFLICT (kb_id) DO UPDATE SET enabled=1,"
        " profile_id=EXCLUDED.profile_id, updated=1",
        (kb, profile),
    )
    db.execute(
        "INSERT INTO cimigraph_search_profiles(profile_id,kb_id,model_digest,dims,"
        " metric,tokenizer,prompt_ver,chunk_ver,analyzer_ver,policy_ver,targets,created)"
        " VALUES (%s,%s,'md',4,'cosine','std','v1','v1','v1','v1','[]',1)"
        " ON CONFLICT (profile_id) DO NOTHING",
        (profile, kb),
    )
    # sg1: ready graph (storage + graph row r1 + sealed manifest + active head).
    db.execute(
        "INSERT INTO cimigraph_versions(storage_id,backend) VALUES ('st-sg1','sql')"
        " ON CONFLICT DO NOTHING"
    )
    db.execute(
        "INSERT INTO cimigraph_graphs(graph_id,kb_id,revision,metadata,storage_id)"
        " VALUES ('sg1',%s,'r1','{}','st-sg1')"
        " ON CONFLICT (graph_id) DO UPDATE SET revision='r1'",
        (kb,),
    )
    db.execute(
        "INSERT INTO cimigraph_search_manifests(manifest_id,kb_id,graph_id,revision,"
        " profile_id,state,created) VALUES (%s,%s,'sg1','r1',%s,'sealed',1)"
        " ON CONFLICT DO NOTHING",
        (MANIFEST, kb, profile),
    )
    db.execute(
        "INSERT INTO cimigraph_search_parts(part_id,kb_id,graph_id,profile_id,"
        " bucket_no,digest,target_refs,state,doc_count)"
        " VALUES (%s,%s,'sg1',%s,0,'dig','[]','active',2)"
        " ON CONFLICT (part_id) DO NOTHING",
        (PART, kb, profile),
    )
    db.execute(
        "INSERT INTO cimigraph_search_manifest_parts(manifest_id,bucket_no,part_id)"
        " VALUES (%s,0,%s) ON CONFLICT DO NOTHING",
        (MANIFEST, PART),
    )
    db.execute(
        "INSERT INTO cimigraph_search_heads(kb_id,graph_id,profile_id,revision,"
        " manifest_id,state,updated) VALUES (%s,'sg1',%s,'r1',%s,'active',1)"
        " ON CONFLICT (kb_id,graph_id,profile_id) DO UPDATE SET revision='r1',"
        " manifest_id=EXCLUDED.manifest_id, state='active'",
        (kb, profile, MANIFEST),
    )
    # sg2: published graph with no search head yet.
    db.execute(
        "INSERT INTO cimigraph_versions(storage_id,backend) VALUES ('st-sg2','sql')"
        " ON CONFLICT DO NOTHING"
    )
    db.execute(
        "INSERT INTO cimigraph_graphs(graph_id,kb_id,revision,metadata,storage_id)"
        " VALUES ('sg2',%s,'r1','{}','st-sg2')"
        " ON CONFLICT (graph_id) DO UPDATE SET revision='r1'",
        (kb,),
    )
    db.execute(
        "DELETE FROM cimigraph_search_heads WHERE kb_id=%s AND graph_id='sg2'", (kb,)
    )
    db.commit()


@pytest.fixture
def ready(backend_env):
    url = backend_env["DATABASE_URL"]
    with psycopg.connect(url, autocommit=False) as db:
        seed(db)
    yield


def hit(node, name, line):
    return {
        "_id": node,
        "_score": 1.0,
        "_source": {
            "graph_id": "sg1",
            "node_uid": node,
            "name": name,
            "kind": "Function",
            "language": "python",
            "file_path": name + ".py",
            "start_line": line,
            "end_line": line + 1,
        },
    }


LEXICAL = {"hits": {"hits": [hit("uA", "mergeWithRRF", 10), hit("uB", "mergeLanes", 20), hit("uA", "mergeWithRRF", 10)]}}
SEMANTIC = {"hits": {"hits": [hit("uB", "mergeLanes", 20), hit("uC", "rankFusion", 30)]}}


class FakeEs:
    def __init__(self, lexical=LEXICAL, semantic=SEMANTIC, fail=False):
        self.lexical, self.semantic, self.fail = lexical, semantic, fail
        self.payloads = []

    def __call__(self, app, method, path, payload, timeout_ms):
        self.payloads.append(payload)
        if self.fail:
            raise Problem(503, "Search engine unavailable")
        return self.semantic if "knn" in payload else self.lexical


def embed_ok(app, text):
    return [0.1, 0.2, 0.3, 0.4]


def embed_dead(app, text):
    raise Problem(503, "Embedding endpoint unavailable")


def test_hybrid_merge_and_ranks(backend, ready, monkeypatch):
    app, writer, reader = backend
    es = FakeEs()
    monkeypatch.setattr(search_module, "_es_call", es)
    monkeypatch.setattr(search_module, "_embed_query", embed_ok)
    result = app.test_client().post(
        ENDPOINT,
        headers=auth(reader),
        json={"query": "mergeWithRRF", "graphIds": ["sg1"]},
    )
    assert result.status_code == 200, result.data
    body = result.json
    assert body["effectiveMode"] == "hybrid" and body["partial"] is False
    assert body["coverage"] == {"requested": 1, "ready": 1} and body["unavailable"] == []
    assert len(body["snapshot"]) == 32
    # B appears in both lanes (lexical rank 2 + semantic rank 1) and wins RRF.
    assert [i["uid"] for i in body["items"]] == ["uB", "uA", "uC"]
    top = body["items"][0]
    assert top["sources"] == ["lexical", "semantic"]
    assert top["ranks"] == {"lexical": 2, "semantic": 1}
    assert top["revision"] == "r1" and top["filePath"] == "mergeLanes.py"
    # Both lanes were filtered to the visible part and non-test docs.
    for payload in es.payloads:
        filters = payload["knn"]["filter"] if "knn" in payload else payload["query"]["bool"]["filter"]
        assert {"term": {"kb_id": KB}} in filters
        assert {"terms": {"part_id": [PART]}} in filters
        assert {"term": {"is_test": False}} in filters


def test_unready_graph_needs_allow_partial(backend, ready, monkeypatch):
    app, writer, reader = backend
    monkeypatch.setattr(search_module, "_es_call", FakeEs())
    monkeypatch.setattr(search_module, "_embed_query", embed_ok)
    client = app.test_client()
    assert (
        client.post(
            ENDPOINT,
            headers=auth(reader),
            json={"query": "x", "graphIds": ["sg1", "sg2"]},
        ).status_code
        == 503
    )
    ok = client.post(
        ENDPOINT,
        headers=auth(reader),
        json={"query": "x", "graphIds": ["sg1", "sg2"], "allowPartial": True},
    )
    assert ok.status_code == 200, ok.data
    assert ok.json["coverage"] == {"requested": 2, "ready": 1}
    assert ok.json["unavailable"] == [{"graphId": "sg2", "reason": "index_pending"}]


def test_all_requested_unready_stays_503(backend, ready, monkeypatch):
    app, writer, reader = backend
    monkeypatch.setattr(search_module, "_es_call", FakeEs())
    monkeypatch.setattr(search_module, "_embed_query", embed_ok)
    result = app.test_client().post(
        ENDPOINT,
        headers=auth(reader),
        json={"query": "x", "graphIds": ["sg2"], "allowPartial": True},
    )
    assert result.status_code == 503


def test_unknown_graph_and_validation(backend, ready, monkeypatch):
    app, writer, reader = backend
    monkeypatch.setattr(search_module, "_es_call", FakeEs())
    monkeypatch.setattr(search_module, "_embed_query", embed_ok)
    client = app.test_client()
    assert (
        client.post(
            ENDPOINT, headers=auth(reader), json={"query": "x", "graphIds": ["nope"]}
        ).status_code
        == 404
    )
    assert client.post(
        ENDPOINT, headers=auth(reader), json={"query": "x", "snapshot": "stale"}
    ).status_code == 409
    assert client.post(
        ENDPOINT, headers=auth(reader), json={"query": "x", "mode": "vector"}
    ).status_code == 400
    assert client.post(ENDPOINT, headers=auth(reader), json={"query": "  "}).status_code == 400
    assert client.post(
        ENDPOINT, headers=auth(reader), json={"query": "x", "limit": 51}
    ).status_code == 400
    assert client.post(
        ENDPOINT, headers=auth(reader), json={"query": "x", "dsl": {"match_all": {}}}
    ).status_code == 400


def test_lexical_mode_never_embeds(backend, ready, monkeypatch):
    app, writer, reader = backend

    def no_embed(app_, text):
        raise AssertionError("lexical mode must not embed")

    monkeypatch.setattr(search_module, "_es_call", FakeEs())
    monkeypatch.setattr(search_module, "_embed_query", no_embed)
    result = app.test_client().post(
        ENDPOINT,
        headers=auth(reader),
        json={"query": "fuser", "graphIds": ["sg1"], "mode": "lexical"},
    )
    assert result.status_code == 200, result.data
    assert result.json["effectiveMode"] == "lexical"
    assert [i["uid"] for i in result.json["items"]] == ["uA", "uB"]


def test_semantic_failure_is_503_hybrid_degrades(backend, ready, monkeypatch):
    app, writer, reader = backend
    monkeypatch.setattr(search_module, "_es_call", FakeEs())
    monkeypatch.setattr(search_module, "_embed_query", embed_dead)
    client = app.test_client()
    gone = client.post(
        ENDPOINT,
        headers=auth(reader),
        json={"query": "x", "graphIds": ["sg1"], "mode": "semantic"},
    )
    assert gone.status_code == 503
    downgraded = client.post(
        ENDPOINT,
        headers=auth(reader),
        json={"query": "x", "graphIds": ["sg1"], "mode": "hybrid"},
    )
    assert downgraded.status_code == 200, downgraded.data
    body = downgraded.json
    assert body["effectiveMode"] == "lexical" and body["partial"] is True
    assert [i["uid"] for i in body["items"]] == ["uA", "uB"]


def test_engine_outage_is_503_even_with_allow_partial(backend, ready, monkeypatch):
    app, writer, reader = backend
    monkeypatch.setattr(search_module, "_es_call", FakeEs(fail=True))
    monkeypatch.setattr(search_module, "_embed_query", embed_ok)
    result = app.test_client().post(
        ENDPOINT,
        headers=auth(reader),
        json={"query": "x", "graphIds": ["sg1"], "allowPartial": True},
    )
    assert result.status_code == 503


def test_query_terms_mirror_indexer(backend, ready, monkeypatch):
    app, writer, reader = backend
    es = FakeEs()
    monkeypatch.setattr(search_module, "_es_call", es)
    monkeypatch.setattr(search_module, "_embed_query", embed_ok)
    result = app.test_client().post(
        ENDPOINT,
        headers=auth(reader),
        json={"query": "合并搜索 mergeWithRRF", "graphIds": ["sg1"], "mode": "lexical"},
    )
    assert result.status_code == 200, result.data
    should = es.payloads[0]["query"]["bool"]["should"]
    exact = next(c for c in should if "term" in c)
    assert exact["term"]["name_exact"]["value"] == "合并搜索 mergeWithRRF"
    body = next(c["terms"] for c in should if "body_terms" in c.get("terms", {}))
    for gram in ("合并", "并搜", "搜索", "mergewithrrf"):
        assert gram in body["body_terms"]
    # <=3-char CJK runs emit unigrams: 无穷大 -> 无,穷,大
    terms = search_module.lexical_terms("无穷大")
    assert terms == ["无", "穷", "大"]


def test_limit_caps_items(backend, ready, monkeypatch):
    app, writer, reader = backend
    monkeypatch.setattr(search_module, "_es_call", FakeEs())
    monkeypatch.setattr(search_module, "_embed_query", embed_ok)
    result = app.test_client().post(
        ENDPOINT,
        headers=auth(reader),
        json={"query": "x", "graphIds": ["sg1"], "limit": 2},
    )
    assert result.status_code == 200
    assert len(result.json["items"]) == 2


def test_search_disabled_for_kb(backend, backend_env, monkeypatch):
    app, writer, reader = backend
    with psycopg.connect(backend_env["DATABASE_URL"]) as db:
        db.execute(
            "UPDATE cimigraph_search_settings SET enabled=0 WHERE kb_id=%s", (KB,)
        )
        db.commit()
    monkeypatch.setattr(search_module, "_es_call", FakeEs())
    result = app.test_client().post(
        ENDPOINT, headers=auth(reader), json={"query": "x"}
    )
    assert result.status_code == 503
