CREATE TABLE record_review_dates (
    record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
    review_on TEXT NOT NULL CHECK (date(review_on, '+0 days') IS review_on)
) STRICT;

ALTER TABLE issues ADD COLUMN origin TEXT NOT NULL DEFAULT 'reported'
CHECK (origin IN ('reported', 'exact_duplicate', 'overdue_review'));

ALTER TABLE issues ADD COLUMN finding_key TEXT;

CREATE UNIQUE INDEX issues_finding_identity ON issues(space_id, finding_key) WHERE finding_key IS NOT NULL;

CREATE TABLE issue_record_revisions (
    issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
    record_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    PRIMARY KEY (issue_id, record_id),
    FOREIGN KEY (record_id, revision) REFERENCES revisions(record_id, revision) ON DELETE CASCADE
) STRICT;

CREATE INDEX issue_record_revisions_record ON issue_record_revisions(record_id, revision);

CREATE TRIGGER capture_issue_record_revisions AFTER INSERT ON issues BEGIN
    INSERT INTO issue_record_revisions (issue_id, record_id, revision)
    SELECT NEW.id, r.id, r.revision
    FROM records r JOIN json_each(NEW.record_ids) item ON item.value = r.id
    WHERE r.space_id = NEW.space_id;
END;

ALTER TABLE checkup_outcomes ADD COLUMN issue_outcomes TEXT NOT NULL DEFAULT '[]'
CHECK (json_type(issue_outcomes) = 'array');
