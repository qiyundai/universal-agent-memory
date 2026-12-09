ALTER TABLE evidence_index_jobs ADD COLUMN submitted_at INTEGER;
ALTER TABLE evidence_passages ADD COLUMN materialized_at INTEGER;

CREATE INDEX evidence_passages_unconfirmed ON evidence_passages(space_id, record_id, revision)
WHERE materialized_at IS NULL;

INSERT OR IGNORE INTO evidence_index_jobs (space_id, record_id, revision, available_at, submitted_at)
SELECT DISTINCT p.space_id, p.record_id, p.revision, unixepoch() * 1000, unixepoch() * 1000
FROM evidence_passages p
JOIN records r ON r.id = p.record_id AND r.space_id = p.space_id AND r.revision = p.revision
WHERE r.status NOT IN ('archived', 'superseded');

DROP TRIGGER queue_insert_evidence;
DROP TRIGGER queue_update_evidence;
DROP TRIGGER queue_delete_evidence;

CREATE TRIGGER queue_insert_evidence AFTER INSERT ON records
WHEN EXISTS (SELECT 1 FROM evidence_index_spaces WHERE space_id = NEW.space_id)
BEGIN
    INSERT INTO evidence_index_jobs (space_id, record_id, revision, available_at)
    VALUES (NEW.space_id, NEW.id, NEW.revision, unixepoch() * 1000)
    ON CONFLICT (space_id, record_id) DO UPDATE SET
        revision = excluded.revision, available_at = excluded.available_at,
        attempts = 0, lease = NULL, submitted_at = NULL;
END;

CREATE TRIGGER queue_update_evidence AFTER UPDATE ON records
WHEN EXISTS (SELECT 1 FROM evidence_index_spaces WHERE space_id = NEW.space_id)
BEGIN
    INSERT INTO evidence_index_jobs (space_id, record_id, revision, available_at)
    VALUES (NEW.space_id, NEW.id, NEW.revision, unixepoch() * 1000)
    ON CONFLICT (space_id, record_id) DO UPDATE SET
        revision = excluded.revision, available_at = excluded.available_at,
        attempts = 0, lease = NULL, submitted_at = NULL;
END;

CREATE TRIGGER queue_delete_evidence AFTER DELETE ON records
WHEN EXISTS (SELECT 1 FROM evidence_index_spaces WHERE space_id = OLD.space_id)
BEGIN
    INSERT INTO evidence_index_jobs (space_id, record_id, revision, available_at)
    VALUES (OLD.space_id, OLD.id, -OLD.revision, unixepoch() * 1000)
    ON CONFLICT (space_id, record_id) DO UPDATE SET
        revision = excluded.revision, available_at = excluded.available_at,
        attempts = 0, lease = NULL, submitted_at = NULL;
END;
