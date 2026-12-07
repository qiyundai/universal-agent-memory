ALTER TABLE records ADD COLUMN review_metadata TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(review_metadata));

ALTER TABLE revisions ADD COLUMN review_metadata TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(review_metadata));

DROP TRIGGER records_insert;
CREATE TRIGGER records_insert AFTER INSERT ON records BEGIN
    INSERT INTO revisions (
        record_id, revision, path, title, type, status, markdown, sources,
        committed_at, writer_id, connected_origin, tags, review_metadata
    ) VALUES (
        NEW.id, NEW.revision, NEW.path, NEW.title, NEW.type, NEW.status,
        NEW.markdown, NEW.sources, NEW.updated_at, NEW.writer_id, NEW.connected_origin, NEW.tags, NEW.review_metadata
    );
    INSERT INTO changes (space_id, record_id, revision, kind, committed_at, writer_id)
    VALUES (NEW.space_id, NEW.id, NEW.revision, 'created', NEW.updated_at, NEW.writer_id);
    INSERT INTO memory_fts (rowid, space_id, title, path, markdown)
    VALUES (NEW.rowid, NEW.space_id, NEW.title, NEW.path, NEW.markdown);
END;

DROP TRIGGER records_update;
CREATE TRIGGER records_update AFTER UPDATE ON records WHEN NEW.revision <> OLD.revision BEGIN
    INSERT INTO revisions (
        record_id, revision, path, title, type, status, markdown, sources,
        committed_at, writer_id, connected_origin, tags, review_metadata
    ) VALUES (
        NEW.id, NEW.revision, NEW.path, NEW.title, NEW.type, NEW.status,
        NEW.markdown, NEW.sources, NEW.updated_at, NEW.writer_id, NEW.connected_origin, NEW.tags, NEW.review_metadata
    );
    INSERT INTO changes (space_id, record_id, revision, kind, committed_at, writer_id)
    VALUES (NEW.space_id, NEW.id, NEW.revision, 'updated', NEW.updated_at, NEW.writer_id);
    DELETE FROM memory_fts WHERE rowid = OLD.rowid;
    INSERT INTO memory_fts (rowid, space_id, title, path, markdown)
    VALUES (NEW.rowid, NEW.space_id, NEW.title, NEW.path, NEW.markdown);
END;

ALTER TABLE issues ADD COLUMN origin TEXT NOT NULL DEFAULT 'reported'
CHECK (origin IN ('reported', 'exact_duplicate', 'rejected_revision', 'subject_collision', 'overdue_review'));

ALTER TABLE issues ADD COLUMN finding_key TEXT;

ALTER TABLE issues ADD COLUMN expected_revision INTEGER;

CREATE UNIQUE INDEX issues_finding_identity ON issues(space_id, finding_key) WHERE finding_key IS NOT NULL;

ALTER TABLE checkup_outcomes ADD COLUMN issue_outcomes TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(issue_outcomes));

DROP TRIGGER remove_connected_review_data;
CREATE TRIGGER remove_connected_review_data BEFORE DELETE ON records
WHEN OLD.connected_source_id IS NOT NULL BEGIN
    DELETE FROM checkup_outcomes
    WHERE checkup_id IN (SELECT id FROM checkups WHERE space_id = OLD.space_id)
      AND (
        EXISTS (
          SELECT 1 FROM json_each(checkup_outcomes.examined_sequences) e JOIN changes j ON j.sequence = e.value
          WHERE j.space_id = OLD.space_id AND j.record_id = OLD.id
        ) OR EXISTS (
          SELECT 1 FROM json_each(checkup_outcomes.issue_outcomes) e JOIN issue_record_revisions affected
            ON affected.issue_id = json_extract(e.value, '$.issue_id') AND affected.record_id = OLD.id
        )
      );
    DELETE FROM issues WHERE space_id = OLD.space_id AND OLD.id IN (SELECT value FROM json_each(record_ids));
    DELETE FROM reviewed_changes
    WHERE sequence IN (SELECT sequence FROM changes WHERE space_id = OLD.space_id AND record_id = OLD.id);
    DELETE FROM changes WHERE space_id = OLD.space_id AND record_id = OLD.id;
END;

CREATE VIEW records_for_review AS
SELECT r.* FROM records r WHERE r.status IN ('active', 'approved', 'proposed')
  AND NOT EXISTS (
    SELECT 1 FROM relationships e JOIN records replacement ON replacement.id = e.source_id AND replacement.space_id = e.space_id
    WHERE e.space_id = r.space_id AND e.target_id = r.id AND e.kind = 'supersedes' AND e.status = 'accepted'
      AND replacement.status IN ('active', 'approved')
  );
