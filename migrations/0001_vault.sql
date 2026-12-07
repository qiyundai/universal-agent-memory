CREATE TABLE vaults (
    id TEXT PRIMARY KEY,
    owner_email TEXT UNIQUE
) STRICT;

CREATE TABLE spaces (
    id TEXT PRIMARY KEY,
    vault_id TEXT NOT NULL REFERENCES vaults(id),
    title TEXT NOT NULL,
    UNIQUE (vault_id, id)
) STRICT;

CREATE TABLE connections (
    id TEXT PRIMARY KEY,
    vault_id TEXT NOT NULL REFERENCES vaults(id),
    label TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('agent', 'owner')),
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    UNIQUE (vault_id, id)
) STRICT;

CREATE TABLE connection_spaces (
    vault_id TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    space_id TEXT NOT NULL,
    access TEXT NOT NULL CHECK (access IN ('read', 'write')),
    PRIMARY KEY (connection_id, space_id),
    FOREIGN KEY (vault_id, connection_id) REFERENCES connections(vault_id, id),
    FOREIGN KEY (vault_id, space_id) REFERENCES spaces(vault_id, id)
) STRICT;

CREATE TABLE records (
    id TEXT NOT NULL,
    space_id TEXT NOT NULL REFERENCES spaces(id),
    path TEXT NOT NULL COLLATE NOCASE,
    title TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('note', 'decision', 'state', 'lesson', 'topic')),
    status TEXT NOT NULL CHECK (status IN ('active', 'proposed', 'approved', 'superseded', 'archived')),
    markdown TEXT NOT NULL,
    sources TEXT NOT NULL CHECK (json_valid(sources)),
    revision INTEGER NOT NULL CHECK (revision >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    writer_id TEXT NOT NULL REFERENCES connections(id),
    PRIMARY KEY (id),
    UNIQUE (space_id, path)
) STRICT;

CREATE INDEX records_space_updated ON records(space_id, updated_at DESC, id);

CREATE TABLE revisions (
    record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    path TEXT NOT NULL,
    title TEXT NOT NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL,
    markdown TEXT NOT NULL,
    sources TEXT NOT NULL CHECK (json_valid(sources)),
    committed_at TEXT NOT NULL,
    writer_id TEXT NOT NULL REFERENCES connections(id),
    PRIMARY KEY (record_id, revision)
) STRICT;

CREATE TABLE changes (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    space_id TEXT NOT NULL REFERENCES spaces(id),
    record_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('created', 'updated', 'deleted')),
    committed_at TEXT NOT NULL,
    writer_id TEXT NOT NULL REFERENCES connections(id)
) STRICT;

CREATE INDEX changes_space_sequence ON changes(space_id, sequence);

CREATE VIRTUAL TABLE memory_fts USING fts5(space_id, title, path, markdown, tokenize = 'unicode61');

CREATE TRIGGER records_insert AFTER INSERT ON records BEGIN
    INSERT INTO revisions VALUES (
        NEW.id, NEW.revision, NEW.path, NEW.title, NEW.type, NEW.status,
        NEW.markdown, NEW.sources, NEW.updated_at, NEW.writer_id
    );
    INSERT INTO changes (space_id, record_id, revision, kind, committed_at, writer_id)
    VALUES (NEW.space_id, NEW.id, NEW.revision, 'created', NEW.updated_at, NEW.writer_id);
    INSERT INTO memory_fts (rowid, space_id, title, path, markdown)
    VALUES (NEW.rowid, NEW.space_id, NEW.title, NEW.path, NEW.markdown);
END;

CREATE TRIGGER records_update AFTER UPDATE ON records BEGIN
    INSERT INTO revisions VALUES (
        NEW.id, NEW.revision, NEW.path, NEW.title, NEW.type, NEW.status,
        NEW.markdown, NEW.sources, NEW.updated_at, NEW.writer_id
    );
    INSERT INTO changes (space_id, record_id, revision, kind, committed_at, writer_id)
    VALUES (NEW.space_id, NEW.id, NEW.revision, 'updated', NEW.updated_at, NEW.writer_id);
    DELETE FROM memory_fts WHERE rowid = OLD.rowid;
    INSERT INTO memory_fts (rowid, space_id, title, path, markdown)
    VALUES (NEW.rowid, NEW.space_id, NEW.title, NEW.path, NEW.markdown);
END;

CREATE TRIGGER records_remove_search AFTER DELETE ON records BEGIN
    DELETE FROM memory_fts WHERE rowid = OLD.rowid;
END;

CREATE TABLE issues (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id),
    kind TEXT NOT NULL CHECK (kind IN ('ambiguous', 'stale', 'duplicate', 'revision_conflict', 'broken_link')),
    record_ids TEXT NOT NULL CHECK (json_valid(record_ids)),
    reason TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'dismissed', 'deferred')),
    reported_at TEXT NOT NULL,
    reporter_id TEXT NOT NULL REFERENCES connections(id),
    closed_at TEXT,
    closed_by TEXT REFERENCES connections(id)
) STRICT;

CREATE INDEX issues_space_status ON issues(space_id, status, reported_at DESC, id);
CREATE UNIQUE INDEX issues_pending_identity ON issues(space_id, kind, record_ids, reason)
WHERE status IN ('open', 'deferred');

CREATE TABLE checkups (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id),
    delegate_id TEXT NOT NULL REFERENCES connections(id),
    through_sequence INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    completed_at TEXT
) STRICT;

CREATE TABLE reviewed_changes (
    sequence INTEGER PRIMARY KEY REFERENCES changes(sequence),
    checkup_id TEXT NOT NULL REFERENCES checkups(id),
    reviewed_at TEXT NOT NULL
) STRICT;

CREATE TABLE checkup_outcomes (
    id TEXT PRIMARY KEY,
    checkup_id TEXT NOT NULL REFERENCES checkups(id),
    completed_at TEXT NOT NULL,
    examined_sequences TEXT NOT NULL CHECK (json_valid(examined_sequences)),
    summary TEXT NOT NULL
) STRICT;
