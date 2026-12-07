ALTER TABLE spaces ADD COLUMN kind TEXT NOT NULL DEFAULT 'project' CHECK (kind IN ('personal', 'project'));

CREATE UNIQUE INDEX spaces_one_personal_per_vault ON spaces (vault_id) WHERE kind = 'personal';

CREATE TABLE owner_invites (
    email TEXT PRIMARY KEY CHECK (email = lower(trim(email))),
    expires_at TEXT NOT NULL
) STRICT;
