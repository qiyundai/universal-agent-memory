import hashlib
import http.client
import json
import sqlite3
import sys
import uuid
from contextlib import closing
from pathlib import Path
from urllib.parse import urlsplit


MAX_COMMAND_BYTES = 128 * 1024
MAX_REPLY_BYTES = 32 * 1024 * 1024
MAX_RECORD_IDS = 100
MAX_REVISION = 2**53 - 1
RECORD_FIELDS = ("id", "space_id", "path", "title", "markdown", "revision", "status")
SCRATCH = Path(__file__).resolve().parents[1] / ".generated"


def unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Repeated JSON property")
    return result


def reject_constant(_value):
    raise ValueError("Invalid JSON number")


def decode_json(text):
    return json.loads(text, object_pairs_hook=unique_object, parse_constant=reject_constant)


def valid_identifier(value):
    return isinstance(value, str) and 0 < len(value) <= 128 and "\0" not in value and bool(value.encode("utf-8"))


def requested_ids(command):
    ids = command.get("record_ids")
    if not isinstance(ids, list) or len(ids) > MAX_RECORD_IDS or not all(valid_identifier(value) for value in ids):
        raise ValueError("Invalid requested record IDs")
    return list(dict.fromkeys(ids))


def publisher_endpoint(value):
    if not isinstance(value, str) or not value.isascii() or any(ord(char) < 33 or ord(char) > 126 for char in value):
        raise ValueError("Invalid publisher endpoint")
    endpoint = urlsplit(value)
    if (endpoint.scheme != "http" or endpoint.hostname not in ("localhost", "127.0.0.1", "::1")
            or endpoint.username is not None or "?" in value or "#" in value or endpoint.port == 0):
        raise ValueError("Use a loopback HTTP publisher endpoint")
    return endpoint


def receiver_file(value):
    if not isinstance(value, str) or not value:
        raise ValueError("Invalid receiver file")
    path = Path(value).resolve()
    if path == SCRATCH or not path.is_relative_to(SCRATCH):
        raise ValueError("Use a workspace scratch file")
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


def read_event_response(response):
    data = []
    remaining = MAX_REPLY_BYTES
    first = True
    while True:
        line = response.readline(remaining + 1)
        remaining -= len(line)
        if remaining < 0:
            raise ValueError("Publisher reply is too large")
        text = line.decode("utf-8-sig" if first else "utf-8").rstrip("\r\n")
        first = False
        if text:
            key, _, value = text.partition(":")
            if key == "data":
                data.append(value.removeprefix(" "))
            continue
        if data:
            event = decode_json("\n".join(data))
            data.clear()
            if not isinstance(event, dict) or event.get("jsonrpc") != "2.0":
                raise ValueError("Invalid publisher event")
            if "id" in event:
                return event
            if not isinstance(event.get("method"), str) or "result" in event or "error" in event:
                raise ValueError("Invalid publisher notification")
        if not line:
            raise ValueError("Missing publisher result")


def revision_check(endpoint, bearer, request_id, space_id, record_ids, known):
    request = {"jsonrpc": "2.0", "id": request_id, "method": "tools/call", "params": {
        "name": "check_memory_revisions", "arguments": {
            "space_id": space_id, "record_ids": record_ids, "known_revisions": known,
        },
    }}
    host = "127.0.0.1" if endpoint.hostname == "localhost" else endpoint.hostname
    with closing(http.client.HTTPConnection(host, endpoint.port, timeout=10)) as client:
        client.request("POST", endpoint.path or "/", json.dumps(request).encode("utf-8"), {
            "Host": endpoint.netloc, "Authorization": f"Bearer {bearer}",
            "Content-Type": "application/json", "Accept": "application/json, text/event-stream",
        })
        with client.getresponse() as response:
            if response.status != 200:
                raise ValueError("Publisher request failed")
            kind = response.headers.get_content_type()
            if kind == "text/event-stream":
                message = read_event_response(response)
            elif kind == "application/json":
                raw = response.read(MAX_REPLY_BYTES + 1)
                if len(raw) > MAX_REPLY_BYTES:
                    raise ValueError("Publisher reply is too large")
                content_length = response.getheader("Content-Length")
                if content_length is not None and int(content_length) != len(raw):
                    raise ValueError("Incomplete publisher reply")
                message = decode_json(raw.decode("utf-8"))
            else:
                raise ValueError("Invalid publisher response type")

    if (not isinstance(message, dict) or message.get("jsonrpc") != "2.0"
            or message.get("id") != request_id or "error" in message):
        raise ValueError("Invalid publisher response envelope")
    result = message.get("result")
    if not isinstance(result, dict) or result.get("isError", False) is not False:
        raise ValueError("Publisher tool failed")
    content = result.get("structuredContent")
    rows = content.get("records") if isinstance(content, dict) else None
    if not isinstance(rows, list) or len(rows) != len(record_ids):
        raise ValueError("Incomplete publisher revision response")
    requested = set(record_ids)
    checked = {}
    for row in rows:
        record_id = row.get("record_id") if isinstance(row, dict) else None
        if not isinstance(record_id, str) or record_id not in requested or record_id in checked:
            raise ValueError("Invalid publisher record identity")
        checked[record_id] = row
    return checked


def bind_store(db, endpoint, space_id):
    authority = (hashlib.sha256(endpoint.encode("utf-8")).hexdigest(), space_id)
    with db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("""CREATE TABLE IF NOT EXISTS adapter_source (
            slot INTEGER PRIMARY KEY CHECK (slot = 1), endpoint_digest TEXT NOT NULL, space_id TEXT NOT NULL
        )""")
        db.execute("INSERT OR IGNORE INTO adapter_source VALUES (1, ?, ?)", authority)
        if db.execute("SELECT endpoint_digest, space_id FROM adapter_source").fetchone() != authority:
            raise ValueError("Receiver belongs to a different publisher scope")
        db.execute("""CREATE TABLE IF NOT EXISTS adapter_copies (
            record_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, revision INTEGER, digest TEXT, body TEXT
        )""")


def reserve(db, ids, request_id, importing):
    snapshots = {}
    with db:
        db.execute("BEGIN IMMEDIATE")
        for record_id in ids:
            saved = db.execute("SELECT revision, digest, body FROM adapter_copies WHERE record_id = ?", (record_id,)).fetchone()
            if not importing and (saved is None or saved[0] is None):
                continue
            db.execute("""INSERT INTO adapter_copies (record_id, request_id) VALUES (?, ?)
                ON CONFLICT (record_id) DO UPDATE SET request_id = excluded.request_id
            """, (record_id, request_id))
            snapshots[record_id] = saved or (None, None, None)
    return snapshots


def contains_bearer(record, bearer):
    return bool(bearer and any(isinstance(value, str) and bearer in value for value in record.values()))


def verified_copy(row, record_id, space_id, cached, allow_cached, bearer):
    old_revision, old_digest, old_body = cached
    revision = row.get("revision")
    if type(revision) is not int or not 1 <= revision <= MAX_REVISION or (old_revision is not None and revision < old_revision):
        return None
    if "record" in row:
        record = row["record"]
    elif allow_cached and old_body is not None and revision == old_revision:
        record = decode_json(old_body)
    else:
        return None
    if (not isinstance(record, dict) or record.get("id") != record_id or record.get("space_id") != space_id
            or record.get("status") not in ("active", "approved") or type(record.get("revision")) is not int
            or record["revision"] != revision or any(not isinstance(record.get(field), str) for field in ("path", "title", "markdown"))):
        return None
    copy = {field: record[field] for field in RECORD_FIELDS}
    if contains_bearer(copy, bearer):
        return None
    body = json.dumps(copy, ensure_ascii=False, separators=(",", ":"))
    digest = hashlib.sha256(body.encode("utf-8")).hexdigest()
    return None if revision == old_revision and digest != old_digest else (revision, digest, body, copy)


def commit(db, checked, snapshots, request_id, space_id, known_ids, bearer):
    records = []
    with db:
        db.execute("BEGIN IMMEDIATE")
        for record_id, cached in snapshots.items():
            current = db.execute("SELECT request_id FROM adapter_copies WHERE record_id = ?", (record_id,)).fetchone()
            if current != (request_id,):
                continue
            row = checked[record_id]
            if row.get("status") == "unavailable" and "revision" not in row and "record" not in row:
                db.execute("UPDATE adapter_copies SET body = NULL WHERE record_id = ?", (record_id,))
            if row.get("status") != "available":
                continue
            version = verified_copy(row, record_id, space_id, cached, record_id in known_ids, bearer)
            if version is None:
                continue
            revision, digest, body, copy = version
            db.execute("UPDATE adapter_copies SET revision = ?, digest = ?, body = ? WHERE record_id = ?",
                       (revision, digest, body, record_id))
            records.append(copy)
    return records


def execute(command, ids, publisher, bearer):
    operation = command.get("operation")
    if type(command.get("api_version")) is not int or command["api_version"] != 1 or operation not in ("import", "recall"):
        raise ValueError("Invalid adapter operation")
    if not isinstance(bearer, str) or not bearer or any(ord(char) < 33 or ord(char) > 126 for char in bearer):
        raise ValueError("Invalid publisher credential")
    space_id = publisher.get("space_id")
    endpoint_value = publisher.get("endpoint")
    endpoint = publisher_endpoint(endpoint_value)
    if not valid_identifier(space_id) or any(bearer in value for value in (space_id, endpoint_value, *ids)):
        raise ValueError("Invalid publisher scope")
    file = receiver_file(command.get("file"))
    request_id = str(uuid.uuid4())
    importing = operation == "import"
    with closing(sqlite3.connect(file, timeout=10)) as db:
        bind_store(db, endpoint_value, space_id)
        snapshots = reserve(db, ids, request_id, importing)
        if not snapshots:
            return []
        known = [{"record_id": key, "revision": revision} for key, (revision, _, body) in snapshots.items()
                 if not importing and body is not None]
        checked = revision_check(endpoint, bearer, request_id, space_id, list(snapshots), known)
        return commit(db, checked, snapshots, request_id, space_id, {row["record_id"] for row in known}, bearer)


def main():
    ids = []
    records = []
    bearer = None
    try:
        raw = sys.stdin.buffer.read(MAX_COMMAND_BYTES + 1)
        if len(raw) > MAX_COMMAND_BYTES:
            raise ValueError("Adapter command is too large")
        command = decode_json(raw.decode("utf-8"))
        if not isinstance(command, dict):
            raise ValueError("Invalid adapter command")
        publisher = command.get("publisher")
        bearer = publisher.get("bearer") if isinstance(publisher, dict) else None
        ids = requested_ids(command)
        if not isinstance(publisher, dict):
            raise ValueError("Invalid publisher configuration")
        records = execute(command, ids, publisher, bearer)
    except (OSError, ValueError, TypeError, OverflowError, RuntimeError, sqlite3.Error, http.client.HTTPException):
        pass
    returned = {record["id"] for record in records}
    unavailable = [value for value in ids if value not in returned and not (isinstance(bearer, str) and bearer and bearer in value)]
    print(json.dumps({"records": records, "unavailable": unavailable}, separators=(",", ":")))


if __name__ == "__main__":
    main()
