CREATE CONSTRAINT cimi_node IF NOT EXISTS FOR (n:CimiNode) REQUIRE (n.storage,n.nid) IS UNIQUE;
CREATE CONSTRAINT cimi_page IF NOT EXISTS FOR (p:CimiPage) REQUIRE (p.storage,p.page) IS UNIQUE;
CREATE INDEX cimi_term IF NOT EXISTS FOR (n:CimiNode) ON (n.storage,n.term);
CREATE INDEX cimi_edge_version IF NOT EXISTS FOR ()-[e:CIMI_EDGE]-() ON (e.storage);
CREATE TEXT INDEX cimi_name IF NOT EXISTS FOR (n:CimiNode) ON (n.name);
CALL db.awaitIndexes(30);
