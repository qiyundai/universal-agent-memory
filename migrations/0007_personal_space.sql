ALTER TABLE spaces ADD COLUMN is_personal INTEGER NOT NULL DEFAULT 0 CHECK (is_personal IN (0, 1));

CREATE UNIQUE INDEX spaces_personal_per_vault ON spaces(vault_id) WHERE is_personal = 1;
