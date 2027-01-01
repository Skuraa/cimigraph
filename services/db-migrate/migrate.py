"""Initialize PostgreSQL and Neo4j. Safe for simultaneous Kubernetes init containers."""

import os
from pathlib import Path

import psycopg
from neo4j import GraphDatabase

HERE = Path(__file__).resolve().parent


def migrate():
    backend = os.environ.get("CIMIGRAPH_GRAPH_BACKEND", "sql")
    if backend not in ("neo4j", "sql"):
        raise ValueError("Unknown graph backend")
    with psycopg.connect(os.environ["DATABASE_URL"], connect_timeout=8) as conn:
        conn.execute("SELECT pg_advisory_xact_lock(139796711)")
        if backend == "neo4j":
            with GraphDatabase.driver(
                os.environ["CIMIGRAPH_NEO4J_URL"],
                auth=("neo4j", os.environ["CIMIGRAPH_NEO4J_PASSWORD"]),
                connection_timeout=5,
            ) as driver:
                with driver.session(
                    database=os.getenv("CIMIGRAPH_NEO4J_DATABASE", "neo4j")
                ) as session:
                    for statement in (HERE / "schema.cypher").read_text().split(";"):
                        if statement.strip():
                            session.run(statement).consume()

        conn.execute((HERE / "schema.sql").read_text(), prepare=False)
    print("Database initialization completed", flush=True)


if __name__ == "__main__":
    migrate()
