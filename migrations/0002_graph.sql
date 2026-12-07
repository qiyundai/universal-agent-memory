ALTER TABLE records ADD COLUMN linked_paths TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(linked_paths));

CREATE TABLE note_links (
    space_id TEXT NOT NULL REFERENCES spaces(id),
    source_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
    target_path TEXT NOT NULL COLLATE NOCASE,
    target_id TEXT REFERENCES records(id) ON DELETE SET NULL,
    PRIMARY KEY (source_id, target_path)
) STRICT;

CREATE INDEX note_links_target ON note_links(space_id, target_id, source_id);
CREATE INDEX note_links_missing ON note_links(space_id, target_path) WHERE target_id IS NULL;

CREATE TABLE relationships (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id),
    source_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
    target_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('cites', 'relates_to', 'supersedes')),
    status TEXT NOT NULL CHECK (status IN ('proposed', 'accepted', 'dismissed')),
    source_revision INTEGER NOT NULL,
    target_revision INTEGER NOT NULL,
    evidence TEXT NOT NULL,
    proposed_by TEXT NOT NULL REFERENCES connections(id),
    proposed_at TEXT NOT NULL,
    reviewed_by TEXT REFERENCES connections(id),
    reviewed_at TEXT,
    CHECK (source_id <> target_id),
    UNIQUE (source_id, target_id, kind, source_revision, target_revision)
) STRICT;

CREATE INDEX relationships_source ON relationships(space_id, source_id, status, target_id);
CREATE INDEX relationships_target ON relationships(space_id, target_id, status, source_id);

CREATE TRIGGER refresh_record_links AFTER INSERT ON revisions BEGIN
    DELETE FROM note_links
    WHERE source_id = NEW.record_id AND target_path NOT IN (
        SELECT p.value FROM records r JOIN json_each(r.linked_paths) p WHERE r.id = NEW.record_id
    );
    INSERT INTO note_links (space_id, source_id, target_path, target_id)
    SELECT r.space_id, r.id, p.value, target.id
    FROM records r
    JOIN json_each(r.linked_paths) p
    LEFT JOIN records target ON target.space_id = r.space_id AND target.path = p.value AND target.id <> r.id
    WHERE r.id = NEW.record_id
    ON CONFLICT (source_id, target_path) DO NOTHING;
    UPDATE note_links
    SET target_id = NEW.record_id
    WHERE target_id IS NULL AND target_path = NEW.path AND source_id <> NEW.record_id
      AND space_id = (SELECT space_id FROM records WHERE id = NEW.record_id);
END;
