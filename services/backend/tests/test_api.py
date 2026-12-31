import os
import subprocess
import threading

from conftest import SERVICES
from waitress import create_server

BASE = "/api/v1/knowledge-bases/test/graphs"
GRAPH = BASE + "/orders"
DATA = dict(
    name="orders",
    nodes=[
        dict(id=name, label="Method", name=name, filePath=name + ".ts")
        for name in ("pay", "send", "extra")
    ],
    relationships=[
        dict(type="CALLS", sourceId="send", targetId="pay"),
        dict(type="CALLS", sourceId="extra", targetId="send"),
    ],
)


def auth(token):
    return {"Authorization": "Bearer " + token}


def test_permissions_and_publication(backend):
    app, writer, reader = backend
    client = app.test_client()
    path = BASE + "/publication"
    assert client.get(path).status_code == 401
    assert (
        client.get(BASE.replace("/test/", "/other/"), headers=auth(reader)).status_code
        == 403
    )
    assert client.put(path, headers=auth(reader), json=DATA).status_code == 403
    invalid = dict(
        DATA, relationships=[dict(type="CALLS", sourceId="pay", targetId="missing")]
    )
    assert client.put(path, headers=auth(writer), json=invalid).status_code == 400
    assert client.get(path, headers=auth(reader)).status_code == 404
    result = client.put(path, headers=auth(writer), json=DATA)
    assert result.status_code == 201, result.data
    headers = {**auth(writer), "If-Match": result.headers["ETag"]}
    assert client.put(path, headers=headers, json=DATA).status_code == 200
    assert client.put(path, headers=headers, json=DATA).status_code == 412
    assert (
        client.get(path, headers=auth(reader)).json["revision"]
        != result.json["revision"]
    )


def test_mcp_adapter(backend):
    app, writer, reader = backend
    result = app.test_client().put(GRAPH, json=DATA, headers=auth(writer))
    assert result.status_code == 201, result.data
    server = create_server(app, host="127.0.0.1", port=0)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        subprocess.run(
            ["node", "--test", "test/adapter.test.js"],
            cwd=SERVICES.parent / "mcp-adapter",
            env=dict(
                os.environ,
                TEST_API_URL=f"http://127.0.0.1:{server.effective_port}",
                TEST_API_TOKEN=reader,
            ),
            check=True,
            timeout=90,
        )
    finally:
        server.close()
        thread.join(5)
