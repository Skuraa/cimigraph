"""Authenticate at the HTTP boundary, before reading a request body or opening a database connection."""

import hmac
import json
import re

from common import Problem, digest, identifier, require
from flask import g, request


def load_tokens(raw):
    rows = json.loads(raw)
    require(isinstance(rows, list) and rows, "Missing business tokens")
    seen = set()
    for row in rows:
        require(isinstance(row, dict), "Invalid token entry")
        token = row.get("token")
        require(
            isinstance(token, str)
            and re.fullmatch(r"[!-~]{32,256}", token)
            and token not in seen,
            "Invalid or duplicate token",
        )
        seen.add(token)
        scope = row.get("knowledgeBases")
        require(
            scope == "*"
            or (isinstance(scope, list) and all(identifier(item) for item in scope)),
            "Invalid knowledge base scope",
        )
        for key in ("write", "index", "indexAdmin"):
            require(type(row.get(key, False)) is bool, "Invalid permission")
        require("write" in row, "Missing write permission")
    return rows


def authenticate(tokens):
    if request.path in ("/livez", "/readyz"):
        return
    auth = request.headers.get("Authorization", "")
    token = next(
        (
            row
            for row in tokens
            if hmac.compare_digest(auth.encode(), ("Bearer " + row["token"]).encode())
        ),
        None,
    )
    require(token, "Authentication required", 401)
    g.requester = digest(auth)
    if request.path == "/api/v1/index-limits":
        require(token.get("indexAdmin"), "Index administrator required", 403)
        return
    args = request.view_args or {}
    kb = args.get("kb")
    if not kb:
        raise Problem(404, "Route not found")
    for k in ("kb", "gid", "jid"):
        if args.get(k) is not None:
            identifier(args[k])
    require(
        token["knowledgeBases"] == "*" or kb in token["knowledgeBases"],
        "Forbidden",
        403,
    )
    if request.blueprint == "jobs":
        require(token.get("index"), "Index access required", 403)
    if request.endpoint in ("graphs.publish", "graphs.remove", "graphs.links"):
        require(token["write"], "Read-only token", 403)
