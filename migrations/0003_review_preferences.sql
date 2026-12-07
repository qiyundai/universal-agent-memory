CREATE TABLE review_preferences (
    space_id TEXT PRIMARY KEY REFERENCES spaces(id),
    weekly INTEGER NOT NULL CHECK (weekly IN (0, 1)),
    change_threshold INTEGER NOT NULL CHECK (change_threshold BETWEEN 0 AND 10000),
    configured_at TEXT NOT NULL
) STRICT;
