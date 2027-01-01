import json
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from app import create_app
from conftest import SERVICES
from reports import advance


def test_graph_indexer_contract(api_env):
    env = dict(api_env)
    source = json.loads(env["CIMIGRAPH_INDEX_SOURCES"])[0]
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
                ["node", "src/graph-indexer.js", "--once"],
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
