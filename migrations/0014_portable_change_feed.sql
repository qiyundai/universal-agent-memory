ALTER TABLE changes ADD COLUMN portable_cursor TEXT;

UPDATE changes SET portable_cursor = lower(hex(randomblob(16)));

CREATE UNIQUE INDEX changes_portable_cursor ON changes(portable_cursor);

CREATE TRIGGER changes_assign_portable_cursor AFTER INSERT ON changes
WHEN NEW.portable_cursor IS NULL BEGIN
    UPDATE changes SET portable_cursor = lower(hex(randomblob(16))) WHERE sequence = NEW.sequence;
END;
