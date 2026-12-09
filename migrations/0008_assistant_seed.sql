ALTER TABLE records ADD COLUMN seed_origin TEXT
    CHECK (seed_origin IS NULL OR json_type(seed_origin) = 'object');

CREATE TABLE seed_batches (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id),
    run_id TEXT NOT NULL,
    batch_id TEXT NOT NULL,
    source_hash TEXT NOT NULL CHECK (length(source_hash) = 64),
    request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
    entry_ids TEXT NOT NULL CHECK (json_type(entry_ids) = 'array'),
    created_at TEXT NOT NULL,
    writer_id TEXT NOT NULL REFERENCES connections(id),
    UNIQUE (space_id, run_id, batch_id)
) STRICT;

CREATE TABLE seed_entries (
    space_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    entry_id TEXT NOT NULL,
    batch_id TEXT NOT NULL,
    request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
    title TEXT NOT NULL,
    source TEXT NOT NULL,
    sources TEXT NOT NULL CHECK (json_type(sources) = 'array'),
    association TEXT CHECK (association IS NULL OR json_type(association) = 'object'),
    record_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    status TEXT NOT NULL CHECK (status IN ('created', 'duplicate', 'conflict')),
    created INTEGER NOT NULL CHECK (created IN (0, 1)),
    issue_id TEXT,
    redacted INTEGER NOT NULL DEFAULT 0 CHECK (redacted IN (0, 1)),
    CHECK ((status = 'conflict') = (issue_id IS NOT NULL)),
    PRIMARY KEY (space_id, run_id, entry_id),
    FOREIGN KEY (space_id, run_id, batch_id) REFERENCES seed_batches(space_id, run_id, batch_id)
) STRICT;

CREATE TRIGGER redact_deleted_seed_records AFTER DELETE ON records BEGIN
    UPDATE seed_entries SET title = '', source = '', sources = '[]', association = NULL, redacted = 1
    WHERE space_id = OLD.space_id AND (record_id = OLD.id OR json_extract(association, '$.record_id') = OLD.id);
END;
