ALTER TABLE records ADD COLUMN tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags));
ALTER TABLE revisions ADD COLUMN tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags));

DROP TRIGGER records_insert;
CREATE TRIGGER records_insert AFTER INSERT ON records BEGIN
    INSERT INTO revisions VALUES (
        NEW.id, NEW.revision, NEW.path, NEW.title, NEW.type, NEW.status,
        NEW.markdown, NEW.sources, NEW.updated_at, NEW.writer_id, NEW.connected_origin, NEW.tags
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
        NEW.markdown, NEW.sources, NEW.updated_at, NEW.writer_id, NEW.connected_origin, NEW.tags
    );
    INSERT INTO changes (space_id, record_id, revision, kind, committed_at, writer_id)
    VALUES (NEW.space_id, NEW.id, NEW.revision, 'updated', NEW.updated_at, NEW.writer_id);
    DELETE FROM memory_fts WHERE rowid = OLD.rowid;
    INSERT INTO memory_fts (rowid, space_id, title, path, markdown)
    VALUES (NEW.rowid, NEW.space_id, NEW.title, NEW.path, NEW.markdown);
END;

CREATE TABLE issue_record_revisions (
    issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
    record_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    PRIMARY KEY (issue_id, record_id),
    FOREIGN KEY (record_id, revision) REFERENCES revisions(record_id, revision) ON DELETE CASCADE
) STRICT;

CREATE INDEX issues_affected_record ON issue_record_revisions(record_id, issue_id);

CREATE TRIGGER capture_issue_revisions AFTER INSERT ON issues BEGIN
    INSERT INTO issue_record_revisions (issue_id, record_id, revision)
    SELECT NEW.id, r.id, r.revision FROM records r
    WHERE r.space_id = NEW.space_id AND r.id IN (SELECT value FROM json_each(NEW.record_ids));
END;

INSERT INTO issue_record_revisions (issue_id, record_id, revision)
SELECT e.id, r.id, v.revision
FROM issues e JOIN json_each(e.record_ids) ids
JOIN records r ON r.id = ids.value AND r.space_id = e.space_id
JOIN revisions v ON v.record_id = r.id AND v.revision = (
    SELECT MAX(older.revision) FROM revisions older
    WHERE older.record_id = r.id AND older.committed_at <= e.reported_at
);
