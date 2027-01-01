"""Projection reader. All lookups are restricted to pinned physical graph versions."""

import json
from collections import Counter, defaultdict

from common import digest, encode, identifier, one, require, string, uid
from graphs import cypher, pin


def ref(node):
    return node["graphId"], node["id"]


class View:
    def __init__(self, db, kb, body):
        self.db, self.kb = db, kb
        self.gid = body.get("graphId")
        self.wide = not self.gid or body.get("crossRepository")
        self.graphs = pin(db, kb, None if self.wide else self.gid)
        self.neo = any(g["backend"] == "neo4j" for g in self.graphs.values())
        self.pins = [
            dict(id=i, storage=g["storage_id"], revision=g["revision"])
            for i, g in self.graphs.items()
        ]
        if self.gid:
            self.verify(self.gid, body.get("revision"))
        self.snapshot = (
            digest(
                encode(
                    [
                        [
                            i,
                            g["revision"],
                            json.loads(g["metadata"]).get("linkRevision"),
                        ]
                        for i, g in self.graphs.items()
                    ]
                )
            )
            if self.wide
            else self.graphs[self.gid]["revision"]
        )
        if "snapshot" in body:
            require(
                body["snapshot"] == self.snapshot,
                "Knowledge base changed. Restart query.",
                409,
            )

    def verify(self, gid, rev=None):
        graph = self.graphs.get(gid)
        require(graph, "Graph not found", 404)
        require(
            not rev or graph["revision"] == rev, "Graph changed. Refresh metadata.", 409
        )
        return graph

    def version(self, gid):
        return self.verify(gid)["storage_id"]

    def node(self, gid, data):
        return dict(
            json.loads(data), graphId=gid, revision=self.graphs[gid]["revision"]
        )

    def find(self, criteria, limit, offset=0):
        gid = criteria.get("graphId")
        scope = [g for g in self.pins if not gid or g["id"] == gid]
        params = {"scope": scope, "limit": limit + 1, "offset": offset}
        # Keep label, file, class and test filters inside the indexed lookup before paging.
        sql, cy, values = [], [], []

        def predicate(sql_expr, neo_expr, key, val):
            sql.append(sql_expr)
            cy.append(neo_expr)
            params[key] = val
            values.append(val)

        for field, sql_name, prop in (
            ("uid", "nid", "nid"),
            ("filePath", "path_key", "path"),
            ("className", "owner_key", "owner"),
        ):
            if criteria.get(field):
                predicate(
                    "n." + sql_name + "=%s",
                    "n." + prop + "=$" + prop,
                    prop,
                    digest(criteria[field]),
                )
        if criteria.get("kind"):
            predicate("n.kind=%s", "n.kind=$kind", "kind", criteria["kind"])
        if criteria.get("name"):
            term = criteria["name"].lower()
            if criteria.get("exact"):
                predicate("n.term=%s", "n.term=$term", "term", digest(term))
            else:
                predicate(
                    "strpos(n.search_name,%s)>0", "n.name CONTAINS $name", "name", term
                )
        if criteria.get("excludeTests"):
            sql.append("n.is_test=0")
            cy.append("NOT n.test")
        if self.neo:
            rows = cypher(
                """UNWIND $scope AS g MATCH (n:CimiNode {storage:g.storage})
                WHERE """
                + (" AND ".join(cy) or "true")
                + """
                RETURN g.id AS graph_id,n.data AS data ORDER BY n.name,g.id,n.nid SKIP $offset LIMIT $limit""",
                **params,
            )
        else:
            rows = self.db.execute(
                """SELECT g.graph_id,n.data FROM cimigraph_graphs g JOIN cimigraph_nodes n ON n.graph_id=g.storage_id
                WHERE n.graph_id=ANY(%s) AND """
                + (" AND ".join(sql) or "true")
                + """
                ORDER BY n.search_name,g.graph_id,n.nid LIMIT %s OFFSET %s""",
                ([g["storage"] for g in scope], *values, limit + 1, offset),
            ).fetchall()
        return dict(
            items=[self.node(r["graph_id"], r["data"]) for r in rows[:limit]],
            hasMore=len(rows) > limit,
        )

    def resolve(self, **criteria):
        require(criteria.get("name") or criteria.get("uid"), "Specify a name or UID")
        result = self.find(dict(criteria, exact=True), 30)
        require(result["items"], "Symbol not found", 404)
        if len(result["items"]) > 1:
            return dict(
                status="ambiguous",
                candidates=result["items"],
                hasMore=result["hasMore"],
            )
        return result["items"][0]

    def summary(self):
        labels, relations = Counter(), Counter()
        graphs = []
        for g in self.pins:
            if self.gid and g["id"] != self.gid:
                continue
            if self.neo:
                nodes = cypher(
                    "MATCH (n:CimiNode {storage:$s}) RETURN n.kind AS kind,count(n) AS total",
                    s=g["storage"],
                )
                edges = cypher(
                    "MATCH ()-[e:CIMI_EDGE {storage:$s}]->() RETURN e.rel AS rel,count(e) AS total",
                    s=g["storage"],
                )
            else:
                nodes = self.db.execute(
                    "SELECT kind,count(*) AS total FROM cimigraph_nodes WHERE graph_id=%s GROUP BY kind",
                    (g["storage"],),
                ).fetchall()
                edges = self.db.execute(
                    "SELECT rel,count(*) AS total FROM cimigraph_edges WHERE graph_id=%s GROUP BY rel",
                    (g["storage"],),
                ).fetchall()
            labels.update({r["kind"]: r["total"] for r in nodes})
            relations.update({r["rel"]: r["total"] for r in edges})
            graphs.append(
                dict(
                    graphId=g["id"],
                    revision=g["revision"],
                    nodes=sum(r["total"] for r in nodes),
                    edges=sum(r["total"] for r in edges),
                )
            )
        return dict(graphs=graphs, labels=labels, relations=relations)

    def adjacent(self, gid, ids, way, types, tests, confidence, budget, offset=0):
        """Keep all relationship expansion inside one physical storage namespace."""
        storage = self.version(gid)
        incoming = way == "upstream"
        near, far = ("dst", "src") if incoming else ("src", "dst")
        if self.neo:
            pattern = {
                "upstream": "<-[e:CIMI_EDGE]-",
                "downstream": "-[e:CIMI_EDGE]->",
                "both": "-[e:CIMI_EDGE]-",
            }[way]
            return cypher(
                """UNWIND $ids AS parent
                MATCH (p:CimiNode {storage:$s,nid:parent})"""
                + pattern
                + """(n:CimiNode {storage:$s})
                WHERE e.storage=$s AND ($types IS NULL OR e.rel IN $types)
                    AND coalesce(e.confidence,1.0)>=$minimum AND ($tests OR NOT n.test)
                RETURN p.nid AS parent,n.nid AS nid,n.data AS data,e.rel AS rel,e.confidence AS confidence,
                    CASE WHEN startNode(e)=p THEN 'out' ELSE 'in' END AS direction
                ORDER BY nid,rel,parent,confidence DESC SKIP $offset LIMIT $limit""",
                ids=ids,
                s=storage,
                types=types,
                minimum=confidence,
                tests=tests,
                offset=offset,
                limit=budget + 1,
            )
        if way == "both":
            condition = "(e.src=ANY(%s) OR e.dst=ANY(%s))"
            join = "CASE WHEN e.src=%s THEN e.dst ELSE e.src END"
            parent = "CASE WHEN e.src=%s THEN e.src ELSE e.dst END"
            args = [ids[0], ids[0], ids[0], storage, ids, ids]
        else:
            condition = f"e.{near}=ANY(%s)"
            join = "e." + far
            parent = "e." + near
            args = [ids[0], storage, ids]
        return self.db.execute(
            f"""SELECT {parent} AS parent,n.nid,n.data,e.rel,e.confidence,
            CASE WHEN e.src=%s THEN 'out' ELSE 'in' END AS direction FROM cimigraph_edges e
            JOIN cimigraph_nodes n ON n.graph_id=e.graph_id AND n.nid={join}
            WHERE e.graph_id=%s AND {condition} AND (%s::text[] IS NULL OR e.rel=ANY(%s))
            AND coalesce(e.confidence,1)>=%s AND (%s OR n.is_test=0)
            ORDER BY n.nid,e.rel,parent,e.confidence DESC LIMIT %s OFFSET %s""",
            (*args, types, types, confidence, tests, budget + 1, offset),
        ).fetchall()

    def endpoints(self, gid, nids, tests=True):
        storage = self.version(gid)
        if self.neo:
            rows = cypher(
                """UNWIND $ids AS id MATCH (n:CimiNode {storage:$s,nid:id})
                WHERE $tests OR NOT n.test RETURN n.nid AS nid,n.data AS data""",
                s=storage,
                ids=nids,
                tests=tests,
            )
        else:
            rows = self.db.execute(
                "SELECT nid,data FROM cimigraph_nodes WHERE graph_id=%s AND nid=ANY(%s) AND (%s OR is_test=0)",
                (storage, nids, tests),
            )
        return {r["nid"]: self.node(gid, r["data"]) for r in rows}

    def contracts(self, gid, ids, up, tests, limit):
        near, far, local, remote = (
            ("dst", "src", "provider", "consumer")
            if up
            else ("src", "dst", "consumer", "provider")
        )
        rows = self.db.execute(
            f"""SELECT {near} AS parent,{far} AS endpoint,contract,{remote} AS other,
            {local}_revision AS local_revision,{remote}_revision AS remote_revision FROM cimigraph_links
            WHERE {local}=%s AND {near}=ANY(%s) ORDER BY {remote},{near},{far} LIMIT %s""",
            (gid, ids, limit + 1),
        ).fetchall()
        stale = False
        groups = defaultdict(list)
        for r in rows[:limit]:
            other = self.graphs.get(r["other"])
            if (
                not other
                or other["revision"] != r["remote_revision"]
                or self.graphs[gid]["revision"] != r["local_revision"]
            ):
                stale = True
                continue
            groups[r["other"]].append(r)
        for target, links in groups.items():
            nodes = self.endpoints(target, [r["endpoint"] for r in links], tests)
            for r in links:
                if r["endpoint"] in nodes:
                    yield dict(
                        r, peer=nodes[r["endpoint"]], rel="CONTRACT", confidence=1
                    )
        yield dict(stale=stale, truncated=len(rows) > limit)


def replace_links(db, kb, gid, body):
    links = body.get("links")
    require(
        isinstance(links, list)
        and len(links) <= 500
        and not body.keys() - {"revision", "links", "graphId"},
        "Invalid links",
    )
    revision = identifier(body.get("revision"))
    row = one(
        db,
        "SELECT * FROM cimigraph_graphs WHERE kb_id=%s AND graph_id=%s FOR UPDATE",
        (kb, gid),
    )
    require(row["revision"] == revision, "Consumer revision changed", 409)
    view = View(db, kb, {"graphId": gid, "crossRepository": True})
    seen = set()
    values = []
    for link in links:
        require(isinstance(link, dict), "Invalid link")
        other = identifier(link.get("targetGraphId"))
        require(other != gid, "Expected a different graph")
        rev = identifier(link.get("targetRevision"))
        view.verify(other, rev)
        src = digest(string(link.get("sourceId"), "sourceId"))
        dst = digest(string(link.get("targetId"), "targetId"))
        require(
            src in view.endpoints(gid, [src]) and dst in view.endpoints(other, [dst]),
            "Unknown endpoint",
        )
        require((src, other, dst) not in seen, "Duplicate contract link")
        seen.add((src, other, dst))
        values.append(
            (
                gid,
                other,
                revision,
                rev,
                src,
                dst,
                string(link.get("contract"), "contract"),
            )
        )
    meta = json.loads(row["metadata"])
    meta["linkRevision"] = uid()
    db.execute(
        "UPDATE cimigraph_graphs SET metadata=%s WHERE graph_id=%s AND kb_id=%s",
        (encode(meta), gid, kb),
    )
    db.execute("DELETE FROM cimigraph_links WHERE consumer=%s", (gid,))
    with db.cursor() as cursor:
        cursor.executemany(
            "INSERT INTO cimigraph_links VALUES (%s,%s,%s,%s,%s,%s,%s)", values
        )
    return dict(graphId=gid, revision=revision, count=len(values))
