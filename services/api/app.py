"""Single public process. No internal HTTP hops or role flags."""

import logging
import os
import threading
import time

import analysis
import auth
import graphs
import jobs
import reports
import search
from common import Problem, require, uid
from flask import Flask, g, jsonify, request
from neo4j import GraphDatabase
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool
from redis import Redis
from waitress import serve
from werkzeug.exceptions import HTTPException

log = logging.getLogger(__name__)


def create_app(env=None, pool=None, driver=None, cache=None):
    env = os.environ if env is None else env
    app = Flask(__name__)
    app.json.sort_keys = False
    tokens = auth.load_tokens(env["CIMIGRAPH_TOKENS"])
    ceiling = int(env.get("CIMIGRAPH_MAX_ACTIVE_QUERIES", "32"))
    require(ceiling > 0, "Invalid query limit")
    app.config.update(
        SOURCES=jobs.policy(env.get("CIMIGRAPH_INDEX_SOURCES", "[]")),
        MAX_CONTENT_LENGTH=8 * 1024 * 1024,
        GRAPH_DB=env.get("CIMIGRAPH_NEO4J_DATABASE", "neo4j"),
        GRAPH_BACKEND=env.get("CIMIGRAPH_GRAPH_BACKEND", "sql"),
    )
    require(app.config["GRAPH_BACKEND"] in ("neo4j", "sql"), "Invalid graph backend")
    app.slots = threading.BoundedSemaphore(ceiling)
    app.stream_slots = threading.BoundedSemaphore(16)
    app.search_slots = threading.BoundedSemaphore(
        max(1, int(env.get("CIMIGRAPH_MAX_SEARCH_QUERIES", "16")))
    )
    app.config.update(
        SEARCH_ES_URL=env.get("CIMIGRAPH_SEARCH_ES_URL", "http://127.0.0.1:9200"),
        SEARCH_ES_INDEX=env.get("CIMIGRAPH_SEARCH_ES_INDEX", "cimigraph-code"),
        SEARCH_ES_API_KEY=env.get("CIMIGRAPH_SEARCH_ES_API_KEY", ""),
        SEARCH_TIMEOUT_MS=max(250, int(env.get("CIMIGRAPH_SEARCH_TIMEOUT_MS", "1500"))),
        EMBEDDING_URL=env.get("CIMIGRAPH_EMBEDDING_URL", ""),
        EMBEDDING_MODEL=env.get("CIMIGRAPH_EMBEDDING_MODEL", ""),
    )
    app.db = pool or ConnectionPool(
        env["DATABASE_URL"],
        open=True,
        min_size=1,
        max_size=min(ceiling + 5, 48),
        timeout=4,
        kwargs={
            "row_factory": dict_row,
            "connect_timeout": 4,
            "options": "-c statement_timeout=30000 -c idle_in_transaction_session_timeout=30000",
        },
    )
    app.neo = driver
    if app.config["GRAPH_BACKEND"] == "neo4j" and driver is None:
        app.neo = GraphDatabase.driver(
            env["CIMIGRAPH_NEO4J_URL"],
            auth=("neo4j", env["CIMIGRAPH_NEO4J_PASSWORD"]),
            connection_timeout=5,
            connection_acquisition_timeout=5,
            max_transaction_retry_time=0,
        )
    app.cache = cache
    if cache is None and env.get("CIMIGRAPH_REDIS_URL"):
        app.cache = Redis.from_url(
            env["CIMIGRAPH_REDIS_URL"],
            socket_connect_timeout=0.25,
            socket_timeout=0.15,
            retry_on_timeout=False,
        )
    for bp in (jobs.bp, graphs.bp, reports.bp, analysis.bp, search.bp):
        app.register_blueprint(bp)

    @app.before_request
    def guard():
        g.request_id = uid()
        auth.authenticate(tokens)
        length = request.content_length
        if length and request.method in ("GET", "DELETE", "HEAD"):
            raise Problem(400, "Unexpected request body")

    @app.after_request
    def finish(res):
        res.headers["X-Request-ID"] = g.get("request_id", "")
        res.headers["Cache-Control"] = "no-store"
        if res.status_code == 401:
            res.headers["WWW-Authenticate"] = "Bearer"
        if res.status_code in (429, 503):
            res.headers["Retry-After"] = "10"
        return res

    @app.errorhandler(Exception)
    def error(e):
        if isinstance(e, Problem):
            return jsonify(error=str(e)), e.status
        if isinstance(e, HTTPException):
            return jsonify(error=e.name), e.code
        log.error("Request %s failed: %s", g.get("request_id"), type(e).__name__)
        return jsonify(error="Service unavailable"), 503

    @app.get("/livez")
    def live():
        return {"ok": True}

    @app.get("/readyz")
    def ready():
        with app.db.connection() as db:
            db.execute(
                "SELECT g.storage_id,v.backend,j.cancel_requested,j.retry_of,l.max_per_kb,r.job_id FROM cimigraph_graphs g,cimigraph_versions v,cimigraph_index_jobs j,cimigraph_index_limits l,cimigraph_reports r LIMIT 0"
            )
            if app.neo:
                app.neo.verify_connectivity()
        return {"ok": True}

    return app


def maintenance(app, halt):
    """Replicas use database row leases, so only one advances a report at once."""
    next_gc = 0
    with app.app_context():
        while not halt.is_set():
            try:
                if time.monotonic() >= next_gc:
                    next_gc = time.monotonic() + 30
                    with app.db.connection() as db:
                        db.execute(
                            "DELETE FROM cimigraph_reports WHERE expires <= (extract(epoch from clock_timestamp())*1000)::bigint"
                        )
                if not reports.advance(app):
                    halt.wait(0.6)
            except Exception as err:
                log.warning("Report scheduler waiting: %s", type(err).__name__)
                halt.wait(3)


def main():
    app = create_app()
    stopping = threading.Event()
    worker = threading.Thread(target=maintenance, args=(app, stopping), daemon=True)
    worker.start()
    try:
        serve(
            app,
            host=os.getenv("HOST", "0.0.0.0"),
            port=int(os.getenv("PORT", "8080")),
            threads=int(os.getenv("CIMIGRAPH_MAX_ACTIVE_QUERIES", "32")) + 24,
            max_request_body_size=8 * 1024 * 1024,
            channel_timeout=3600,
            channel_request_lookahead=1,
        )
    finally:
        stopping.set()
        worker.join(10)
        app.db.close()
        if app.neo:
            app.neo.close()
        if app.cache:
            app.cache.close()


if __name__ == "__main__":
    main()
