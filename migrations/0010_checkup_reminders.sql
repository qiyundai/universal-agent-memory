ALTER TABLE review_preferences ADD COLUMN cadence_days INTEGER NOT NULL DEFAULT 0
CHECK (cadence_days IN (0, 1, 7, 30));

UPDATE review_preferences SET cadence_days = 7 WHERE weekly = 1;

ALTER TABLE review_preferences DROP COLUMN weekly;

CREATE TABLE checkup_reminders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    space_id TEXT NOT NULL UNIQUE REFERENCES spaces(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('due', 'deferred', 'dismissed', 'started')),
    reason TEXT NOT NULL CHECK (reason IN ('cadence', 'changes')),
    through_sequence INTEGER NOT NULL CHECK (through_sequence >= 0),
    invited_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deferred_until TEXT,
    CHECK ((status = 'deferred') = (deferred_until IS NOT NULL))
) STRICT;

ALTER TABLE checkups ADD COLUMN reminder_id INTEGER;

CREATE UNIQUE INDEX checkups_reminder ON checkups(reminder_id) WHERE reminder_id IS NOT NULL;

CREATE INDEX checkups_space_completed ON checkups(space_id, completed_at DESC) WHERE completed_at IS NOT NULL;

CREATE TRIGGER start_checkup_reminder AFTER INSERT ON checkups WHEN NEW.reminder_id IS NOT NULL BEGIN
    UPDATE checkup_reminders
    SET status = 'started', updated_at = NEW.created_at, through_sequence = NEW.through_sequence
    WHERE id = NEW.reminder_id AND space_id = NEW.space_id AND status = 'due';
END;
