CREATE TABLE IF NOT EXISTS cimigraph_schema (version INTEGER PRIMARY KEY);

CREATE TABLE IF NOT EXISTS cimigraph_versions (
    storage_id TEXT PRIMARY KEY, expires BIGINT, backend TEXT NOT NULL DEFAULT 'neo4j');

CREATE TABLE IF NOT EXISTS cimigraph_graphs (
    graph_id TEXT COLLATE "C" PRIMARY KEY,
    kb_id TEXT COLLATE "C" NOT NULL,
    revision TEXT NOT NULL,
    metadata TEXT NOT NULL,
    storage_id TEXT NOT NULL REFERENCES cimigraph_versions(storage_id));

CREATE INDEX IF NOT EXISTS cimigraph_expiry ON cimigraph_versions(expires);

CREATE TABLE IF NOT EXISTS cimigraph_pages (
    graph_id TEXT COLLATE "C" NOT NULL REFERENCES cimigraph_versions(storage_id) ON DELETE CASCADE,
    page INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(graph_id,page));

CREATE INDEX IF NOT EXISTS cimigraph_kb_graph ON cimigraph_graphs(kb_id,graph_id);

CREATE TABLE IF NOT EXISTS cimigraph_nodes (
    graph_id TEXT NOT NULL REFERENCES cimigraph_versions(storage_id) ON DELETE CASCADE,
    nid TEXT NOT NULL, search_name TEXT NOT NULL, path_key TEXT NOT NULL, owner_key TEXT NOT NULL, term TEXT NOT NULL, kind TEXT NOT NULL, is_test INTEGER NOT NULL,
    data TEXT NOT NULL, PRIMARY KEY(graph_id,nid));

CREATE INDEX IF NOT EXISTS cimigraph_term ON cimigraph_nodes(term,graph_id);

CREATE TABLE IF NOT EXISTS cimigraph_edges (
    graph_id TEXT NOT NULL REFERENCES cimigraph_versions(storage_id) ON DELETE CASCADE,
    src TEXT NOT NULL, dst TEXT NOT NULL, rel TEXT NOT NULL, confidence REAL);

CREATE TABLE IF NOT EXISTS cimigraph_links (
    consumer TEXT NOT NULL REFERENCES cimigraph_graphs(graph_id) ON DELETE CASCADE,
    provider TEXT NOT NULL REFERENCES cimigraph_graphs(graph_id) ON DELETE CASCADE,
    consumer_revision TEXT NOT NULL, provider_revision TEXT NOT NULL,
    src TEXT NOT NULL, dst TEXT NOT NULL, contract TEXT NOT NULL,
    PRIMARY KEY(consumer,src,provider,dst));

CREATE INDEX IF NOT EXISTS cimigraph_provider ON cimigraph_links(provider,dst);

CREATE TABLE IF NOT EXISTS cimigraph_index_limits (
    id INTEGER PRIMARY KEY CHECK(id=1), max_running INTEGER NOT NULL CHECK(max_running BETWEEN 1 AND 256),
    max_queued INTEGER NOT NULL CHECK(max_queued BETWEEN 1 AND 100000),
    max_per_kb INTEGER NOT NULL DEFAULT 1 CHECK(max_per_kb BETWEEN 1 AND 256));

INSERT INTO cimigraph_index_limits(id,max_running,max_queued) VALUES (1,2,100) ON CONFLICT(id) DO NOTHING;

CREATE TABLE IF NOT EXISTS cimigraph_sources (
    graph_id TEXT PRIMARY KEY, kb_id TEXT NOT NULL, source_id TEXT NOT NULL UNIQUE,
    git_url TEXT NOT NULL, branch TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS cimigraph_index_jobs (
    job_id TEXT PRIMARY KEY, kb_id TEXT NOT NULL, graph_id TEXT NOT NULL, source_id TEXT NOT NULL,
    request_id TEXT NOT NULL, reason TEXT NOT NULL, force_full INTEGER NOT NULL, fingerprint TEXT NOT NULL,
    state TEXT NOT NULL, phase TEXT NOT NULL, progress INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    created BIGINT NOT NULL, started BIGINT, finished BIGINT, lease_until BIGINT, owner TEXT,
    commit_sha TEXT, revision TEXT, strategy TEXT, failure TEXT, cancel_requested INTEGER NOT NULL DEFAULT 0,
    retry_of TEXT,
    UNIQUE(kb_id,request_id));

CREATE INDEX IF NOT EXISTS cimigraph_pending ON cimigraph_index_jobs(state,created,job_id);

CREATE INDEX IF NOT EXISTS cimigraph_job_history ON cimigraph_index_jobs(kb_id,created,job_id);

CREATE UNIQUE INDEX IF NOT EXISTS cimigraph_retry_parent ON cimigraph_index_jobs(kb_id,retry_of) WHERE retry_of IS NOT NULL;

CREATE TABLE IF NOT EXISTS cimigraph_reports (
    job_id TEXT PRIMARY KEY, kb_id TEXT NOT NULL, requester TEXT NOT NULL,
    state TEXT NOT NULL, options TEXT NOT NULL, progress TEXT NOT NULL,
    updated BIGINT NOT NULL, expires BIGINT NOT NULL);

CREATE INDEX IF NOT EXISTS cimigraph_reports_pending ON cimigraph_reports(state,updated);

CREATE TABLE IF NOT EXISTS cimigraph_results (
    job_id TEXT NOT NULL REFERENCES cimigraph_reports(job_id) ON DELETE CASCADE,
    seq BIGINT NOT NULL, node_key TEXT NOT NULL, file_key TEXT, data TEXT NOT NULL,
    PRIMARY KEY(job_id,seq), UNIQUE(job_id,node_key));

CREATE INDEX IF NOT EXISTS cimigraph_edges_src ON cimigraph_edges(graph_id,src,rel);
CREATE INDEX IF NOT EXISTS cimigraph_edges_dst ON cimigraph_edges(graph_id,dst,rel);
CREATE UNIQUE INDEX IF NOT EXISTS cimigraph_active ON cimigraph_graphs(storage_id);
INSERT INTO cimigraph_schema(version) SELECT generate_series(1,7) ON CONFLICT DO NOTHING;
