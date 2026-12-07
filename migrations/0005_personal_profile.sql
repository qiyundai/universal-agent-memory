ALTER TABLE connections ADD COLUMN scope TEXT NOT NULL DEFAULT 'memory'
    CHECK (scope IN ('memory', 'profile') AND (scope = 'memory' OR role = 'agent'));

CREATE TABLE profile_revisions (
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    field_key TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    label TEXT NOT NULL,
    value_text TEXT NOT NULL,
    sources TEXT NOT NULL CHECK (json_valid(sources)),
    verified_at TEXT,
    committed_at TEXT NOT NULL,
    writer_id TEXT NOT NULL REFERENCES connections(id),
    PRIMARY KEY (space_id, field_key, revision)
) STRICT;

CREATE VIEW current_profile_fields AS
SELECT field.* FROM profile_revisions AS field
WHERE field.revision = (
    SELECT MAX(candidate.revision) FROM profile_revisions AS candidate
    WHERE candidate.space_id = field.space_id AND candidate.field_key = field.field_key
);
