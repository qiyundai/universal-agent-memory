CREATE TABLE evidence_index_spaces (
    space_id TEXT PRIMARY KEY REFERENCES spaces(id) ON DELETE CASCADE,
    cursor TEXT,
    backfill_done INTEGER NOT NULL DEFAULT 0 CHECK (backfill_done IN (0, 1))
) STRICT;

CREATE TABLE evidence_index_jobs (
    space_id TEXT NOT NULL REFERENCES evidence_index_spaces(space_id) ON DELETE CASCADE,
    record_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    available_at INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    lease TEXT,
    PRIMARY KEY (space_id, record_id)
) STRICT;

CREATE INDEX evidence_index_jobs_available ON evidence_index_jobs(available_at, space_id, record_id);

CREATE TABLE evidence_passages (
    id TEXT PRIMARY KEY,
    record_id TEXT NOT NULL,
    space_id TEXT NOT NULL REFERENCES evidence_index_spaces(space_id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    start_offset INTEGER NOT NULL,
    end_offset INTEGER NOT NULL
) STRICT;

CREATE INDEX evidence_passages_record ON evidence_passages(space_id, record_id);
CREATE VIRTUAL TABLE evidence_fts USING fts5(space_id, title, body, tokenize = 'unicode61');

CREATE TRIGGER remove_evidence_fts AFTER DELETE ON evidence_passages BEGIN
    DELETE FROM evidence_fts WHERE rowid = OLD.rowid;
END;

CREATE TRIGGER queue_insert_evidence AFTER INSERT ON records
WHEN EXISTS (SELECT 1 FROM evidence_index_spaces WHERE space_id = NEW.space_id)
BEGIN
    INSERT INTO evidence_index_jobs (space_id, record_id, revision)
    VALUES (NEW.space_id, NEW.id, NEW.revision)
    ON CONFLICT (space_id, record_id) DO UPDATE SET
        revision = excluded.revision, available_at = 0, attempts = 0, lease = NULL;
END;

CREATE TRIGGER queue_update_evidence AFTER UPDATE ON records
WHEN EXISTS (SELECT 1 FROM evidence_index_spaces WHERE space_id = NEW.space_id)
BEGIN
    INSERT INTO evidence_index_jobs (space_id, record_id, revision)
    VALUES (NEW.space_id, NEW.id, NEW.revision)
    ON CONFLICT (space_id, record_id) DO UPDATE SET
        revision = excluded.revision, available_at = 0, attempts = 0, lease = NULL;
END;

CREATE TRIGGER queue_delete_evidence AFTER DELETE ON records
WHEN EXISTS (SELECT 1 FROM evidence_index_spaces WHERE space_id = OLD.space_id)
BEGIN
    INSERT INTO evidence_index_jobs (space_id, record_id, revision)
    VALUES (OLD.space_id, OLD.id, -OLD.revision)
    ON CONFLICT (space_id, record_id) DO UPDATE SET
        revision = excluded.revision, available_at = 0, attempts = 0, lease = NULL;
END;

CREATE TABLE knowledge_entities (
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    entity_key TEXT NOT NULL,
    label TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('person', 'project', 'decision', 'concept')),
    PRIMARY KEY (space_id, entity_key)
) STRICT;

CREATE TABLE entity_claims (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    entity_key TEXT NOT NULL,
    entity_label TEXT NOT NULL,
    entity_kind TEXT NOT NULL CHECK (entity_kind IN ('person', 'project', 'decision', 'concept')),
    predicate TEXT NOT NULL CHECK (predicate IN ('about', 'alias', 'depends_on', 'supports', 'supersedes')),
    object_key TEXT NOT NULL DEFAULT '',
    object_label TEXT NOT NULL DEFAULT '',
    object_kind TEXT NOT NULL DEFAULT 'concept' CHECK (object_kind IN ('person', 'project', 'decision', 'concept')),
    record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK (revision > 0),
    quote TEXT NOT NULL,
    valid_from TEXT NOT NULL DEFAULT '',
    valid_until TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'accepted', 'dismissed')),
    proposer_id TEXT NOT NULL REFERENCES connections(id),
    proposed_at TEXT NOT NULL,
    reviewer_id TEXT REFERENCES connections(id),
    reviewed_at TEXT,
    UNIQUE (space_id, entity_key, predicate, object_key, record_id, revision, quote, valid_from, valid_until)
) STRICT;

CREATE INDEX entity_claims_scope_subject ON entity_claims(space_id, status, entity_key, record_id);
CREATE INDEX entity_claims_scope_object ON entity_claims(space_id, status, object_key, record_id);
