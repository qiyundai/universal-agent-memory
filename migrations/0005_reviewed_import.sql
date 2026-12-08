ALTER TABLE records ADD COLUMN import_fingerprint TEXT
    CHECK (import_fingerprint IS NULL OR length(import_fingerprint) = 64);

ALTER TABLE records ADD COLUMN import_origin TEXT
    CHECK (import_origin IS NULL OR json_valid(import_origin));

CREATE UNIQUE INDEX records_one_import_per_origin ON records (space_id, import_fingerprint)
WHERE import_fingerprint IS NOT NULL;
