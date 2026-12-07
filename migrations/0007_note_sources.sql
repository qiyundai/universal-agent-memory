CREATE TABLE note_sources (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id),
    kind TEXT NOT NULL CHECK (kind IN ('notion', 'obsidian')),
    label TEXT NOT NULL,
    selected_pages TEXT NOT NULL CHECK (json_valid(selected_pages)),
    writer_id TEXT NOT NULL REFERENCES connections(id),
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0,
    attempt_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'partial', 'error', 'revoked', 'disconnected')),
    error_code TEXT,
    last_attempt_at TEXT,
    last_refreshed_at TEXT,
    folder_identity TEXT,
    UNIQUE (space_id, id)
) STRICT;

CREATE INDEX note_sources_space ON note_sources(space_id, label, id);

ALTER TABLE records ADD COLUMN connected_source_id TEXT REFERENCES note_sources(id);
ALTER TABLE records ADD COLUMN connected_note_id TEXT;
ALTER TABLE records ADD COLUMN connected_origin TEXT CHECK (json_valid(connected_origin));
ALTER TABLE revisions ADD COLUMN connected_origin TEXT CHECK (json_valid(connected_origin));

CREATE UNIQUE INDEX records_connected_identity ON records(connected_source_id, connected_note_id)
WHERE connected_source_id IS NOT NULL;

DROP TRIGGER records_insert;
CREATE TRIGGER records_insert AFTER INSERT ON records BEGIN
    INSERT INTO revisions VALUES (
        NEW.id, NEW.revision, NEW.path, NEW.title, NEW.type, NEW.status,
        NEW.markdown, NEW.sources, NEW.updated_at, NEW.writer_id, NEW.connected_origin
    );
    INSERT INTO changes (space_id, record_id, revision, kind, committed_at, writer_id)
    VALUES (NEW.space_id, NEW.id, NEW.revision, 'created', NEW.updated_at, NEW.writer_id);
    INSERT INTO memory_fts (rowid, space_id, title, path, markdown)
    VALUES (NEW.rowid, NEW.space_id, NEW.title, NEW.path, NEW.markdown);
END;

DROP TRIGGER records_update;
CREATE TRIGGER records_update AFTER UPDATE ON records WHEN NEW.revision <> OLD.revision BEGIN
    INSERT INTO revisions VALUES (
        NEW.id, NEW.revision, NEW.path, NEW.title, NEW.type, NEW.status,
        NEW.markdown, NEW.sources, NEW.updated_at, NEW.writer_id, NEW.connected_origin
    );
    INSERT INTO changes (space_id, record_id, revision, kind, committed_at, writer_id)
    VALUES (NEW.space_id, NEW.id, NEW.revision, 'updated', NEW.updated_at, NEW.writer_id);
    DELETE FROM memory_fts WHERE rowid = OLD.rowid;
    INSERT INTO memory_fts (rowid, space_id, title, path, markdown)
    VALUES (NEW.rowid, NEW.space_id, NEW.title, NEW.path, NEW.markdown);
END;

CREATE TRIGGER remove_connected_review_data BEFORE DELETE ON records
WHEN OLD.connected_source_id IS NOT NULL BEGIN
    DELETE FROM issues WHERE space_id = OLD.space_id AND OLD.id IN (SELECT value FROM json_each(record_ids));
    DELETE FROM checkup_outcomes
    WHERE checkup_id IN (SELECT id FROM checkups WHERE space_id = OLD.space_id)
      AND EXISTS (
        SELECT 1 FROM json_each(checkup_outcomes.examined_sequences) e JOIN changes j ON j.sequence = e.value
        WHERE j.space_id = OLD.space_id AND j.record_id = OLD.id
      );
    DELETE FROM reviewed_changes
    WHERE sequence IN (SELECT sequence FROM changes WHERE space_id = OLD.space_id AND record_id = OLD.id);
    DELETE FROM changes WHERE space_id = OLD.space_id AND record_id = OLD.id;
END;

CREATE INDEX changes_record ON changes(space_id, record_id);
