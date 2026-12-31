import json
import os
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

import psycopg
import pytest

SERVICES = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(SERVICES / "backend"))
from app import create_app
from reports import advance


@pytest.mark.skipif(
    not os.getenv("TEST_DATABASE_URL"),
    reason="Requires a disposable empty PostgreSQL database",
)
def test_worker_contract():
    url = os.environ["TEST_DATABASE_URL"]
    with psycopg.connect(url) as db:
        assert (
            db.execute("SELECT to_regclass('cimigraph_index_jobs')").fetchone()[0]
            is None
        )
    source = dict(
        knowledgeBaseId="test", gitUrl="https://example.org/org/test.git", branch="main"
    )
    env = dict(
        os.environ,
        DATABASE_URL=url,
        CIMIGRAPH_GRAPH_BACKEND="sql",
        CIMIGRAPH_TOKENS=json.dumps(
            [
                dict(
                    token="z" * 36,
                    knowledgeBases="*",
                    write=True,
                    index=True,
                    indexAdmin=True,
                )
            ]
        ),
        CIMIGRAPH_INDEX_SOURCES=json.dumps([source]),
    )
    for _ in range(2):
        subprocess.run(
            [sys.executable, "migrate.py"],
            cwd=SERVICES / "migrate",
            env=env,
            check=True,
        )
    app = create_app(env)
    client = app.test_client()
    graph = "/api/v1/knowledge-bases/test/graphs/demo"
    assert client.get(graph).status_code == 401
    client.environ_base["HTTP_AUTHORIZATION"] = "Bearer " + "z" * 36
    try:
        assert client.get("/readyz").status_code == 200
        with TemporaryDirectory() as folder:
            repo = Path(folder)
            (repo / "example.js").write_text(
                "export function exampleFunction() { return 42; }"
            )
            for args in [
                ["init", "-b", "main"],
                ["add", "example.js"],
                [
                    "-c",
                    "user.name=Tester",
                    "-c",
                    "user.email=test@example.org",
                    "commit",
                    "--no-gpg-sign",
                    "-m",
                    "fixture",
                ],
            ]:
                subprocess.run(["git", *args], cwd=repo, check=True)
            env["CIMIGRAPH_INDEX_MIRRORS"] = json.dumps({source["gitUrl"]: folder})
            body = dict(requestId=str(uuid4()), gitUrl=source["gitUrl"], branch="main")
            job = client.post(graph + "/index-jobs", json=body)
            assert job.status_code == 202, job.data
            repeated = client.post(graph + "/index-jobs", json=body)
            assert repeated.json["jobId"] == job.json["jobId"]
            subprocess.run(
                ["node", "src/index-worker.js", "--once"],
                env=env,
                cwd=SERVICES / "indexer" / "enterprise",
                check=True,
                timeout=150,
            )
        result = client.get(graph)
        assert result.status_code == 200, result.data
        hits = client.post(
            graph + "/symbols/search", json=dict(query="exampleFunction")
        )
        assert hits.status_code == 200 and b"exampleFunction" in hits.data, hits.data
        for op, payload in [
            ("summary", {}),
            ("context", {"target": "exampleFunction"}),
            ("impact", {"target": "exampleFunction"}),
        ]:
            response = client.post(graph + "/" + op, json=payload)
            assert response.status_code == 200, response.data
        reports = graph.rsplit("/graphs/", 1)[0] + "/impact-jobs"
        report = client.post(
            reports, json=dict(graphId="demo", target="exampleFunction")
        )
        assert report.status_code == 202, report.data
        with app.app_context():
            for _ in range(5):
                if not advance(app):
                    break
        status = client.get(report.headers["Location"])
        assert status.status_code == 200 and b"succeeded" in status.data, status.data
        assert (
            client.get(
                graph + "/pages/0", query_string={"revision": result.json["revision"]}
            ).status_code
            == 200
        )
        assert client.post(graph + "/read_file", json={}).status_code == 404
    finally:
        app.db.close()
