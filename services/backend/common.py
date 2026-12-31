"""Value validation and persistence boundary for the public knowledge-base API."""

import hashlib
import json
import re
from datetime import datetime, timezone
from uuid import uuid4

from flask import request
from werkzeug.exceptions import BadRequest, UnsupportedMediaType

NOW = "(extract(epoch from clock_timestamp())*1000)::bigint"
ROOT = "/api/v1/knowledge-bases/<kb>"
GRAPH = ROOT + "/graphs/<gid>"
ID = re.compile(r"[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}")


class Problem(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def require(ok, message, status=400):
    if not ok:
        raise Problem(status, message)


def identifier(s):
    require(isinstance(s, str) and ID.fullmatch(s), "Invalid identifier")
    return s


def string(s, field, maximum=4096):
    require(
        isinstance(s, str) and s.strip() and len(s) <= maximum and "\0" not in s,
        "Invalid " + field,
    )
    return s


def integer(n, low, high, label):
    if isinstance(n, str) and re.fullmatch("[0-9]{1,12}", n):
        n = int(n)
    require(type(n) is int and low <= n <= high, "Invalid " + label)
    return n


def number(field, default, low=0, high=100000):
    return integer(request.args.get(field, default), low, high, field)


def document(limit=65536):
    require(request.mimetype == "application/json", "Expected application/json", 415)
    request.max_content_length = limit
    try:
        obj = request.get_json()
    except (BadRequest, UnsupportedMediaType):
        raise Problem(400, "Invalid JSON")
    require(isinstance(obj, dict), "Expected JSON object")
    return obj


def condition():
    v = request.headers.get("If-Match")
    if v is None:
        return None
    require(re.fullmatch(r'"[a-f0-9-]{36}"', v), "Invalid If-Match")
    return v[1:-1]


def stamp(ms):
    if ms is None:
        return None
    return (
        datetime.fromtimestamp(int(ms) / 1000, timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def uid():
    return str(uuid4())


def one(db, sql, args=(), message="Not found"):
    row = db.execute(sql, args).fetchone()
    require(row, message, 404)
    return row


def lock_graph(db, graph):
    # Same namespace and ordering as the Node publication transaction.
    db.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s,31))", (graph,))


def metadata(row):
    data = json.loads(row["metadata"])
    data.pop("fileManifest", None)
    data.pop("snapshotId", None)
    data.pop("indexSettings", None)
    return dict(
        data,
        knowledgeBaseId=row["kb_id"],
        graphId=row["graph_id"],
        revision=row["revision"],
    )
