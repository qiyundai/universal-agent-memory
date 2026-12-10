CREATE TABLE hosted_usage (
    resource TEXT NOT NULL,
    period TEXT NOT NULL,
    used INTEGER NOT NULL CHECK (used >= 0),
    PRIMARY KEY (resource, period)
) STRICT;

ALTER TABLE evidence_passages ADD COLUMN reserved_at INTEGER;
