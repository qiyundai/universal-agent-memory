CREATE TABLE record_removals (
    space_id TEXT NOT NULL,
    record_id TEXT NOT NULL,
    removed_at TEXT NOT NULL,
    PRIMARY KEY (space_id, record_id)
) STRICT;

INSERT INTO record_removals (space_id, record_id, removed_at)
SELECT space_id, record_id, max(committed_at) FROM changes
WHERE kind = 'deleted' GROUP BY space_id, record_id;

CREATE TRIGGER remember_record_removal AFTER INSERT ON changes
WHEN NEW.kind = 'deleted' BEGIN
    INSERT INTO record_removals (space_id, record_id, removed_at)
    VALUES (NEW.space_id, NEW.record_id, NEW.committed_at)
    ON CONFLICT (space_id, record_id) DO UPDATE SET removed_at = max(record_removals.removed_at, excluded.removed_at);
END;
