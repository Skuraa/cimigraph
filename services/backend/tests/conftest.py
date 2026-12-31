import json
import os
import subprocess
import sys
from pathlib import Path
from uuid import uuid4

import psycopg
import pytest

SERVICES = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(SERVICES / "backend"))
from app import create_app


@pytest.fixture(scope="session")
def backend_env():
    if not os.getenv("TEST_DATABASE_URL"):
        pytest.skip("Set TEST_DATABASE_URL to a disposable empty PostgreSQL database")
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
    return env


@pytest.fixture
def backend(backend_env):
    token = uuid4().hex
    reader = uuid4().hex
    env = dict(
        backend_env,
        CIMIGRAPH_TOKENS=json.dumps(
            [
                dict(token=token, knowledgeBases=["test"], write=True),
                dict(token=reader, knowledgeBases=["test"], write=False),
            ]
        ),
    )
    app = create_app(env)
    try:
        yield app, token, reader
    finally:
        app.db.close()
