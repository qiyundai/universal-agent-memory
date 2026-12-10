CREATE TABLE free_vault_storage (
    vault_id TEXT PRIMARY KEY REFERENCES vaults(id) ON DELETE CASCADE,
    content_bytes INTEGER NOT NULL DEFAULT 0 CHECK (content_bytes >= 0),
    change_bytes INTEGER NOT NULL DEFAULT 0 CHECK (change_bytes >= 0),
    retained_records INTEGER NOT NULL DEFAULT 0 CHECK (retained_records >= 0),
    retained_revisions INTEGER NOT NULL DEFAULT 0 CHECK (retained_revisions >= 0),
    active_records INTEGER NOT NULL DEFAULT 0 CHECK (active_records BETWEEN 0 AND retained_records),
    byte_limit INTEGER NOT NULL DEFAULT 67108864 CHECK (byte_limit BETWEEN 0 AND 67108864),
    record_limit INTEGER NOT NULL DEFAULT 7500 CHECK (record_limit BETWEEN 0 AND 7500),
    revision_limit INTEGER NOT NULL DEFAULT 25000 CHECK (revision_limit BETWEEN 0 AND 25000)
) STRICT;

CREATE VIEW retained_record_storage AS
SELECT id, space_id, status NOT IN ('archived', 'superseded') AS active_record,
    256 + length(CAST(path || title || markdown || sources || linked_paths ||
    coalesce(import_origin, '') || coalesce(seed_origin, '') AS BLOB)) AS bytes
FROM records;

CREATE VIEW retained_revision_storage AS
SELECT record_id, revision, 256 + length(CAST(path || title || markdown || sources AS BLOB)) AS bytes
FROM revisions;

CREATE VIEW staged_entry_storage AS
SELECT import_id, id, 256 + length(CAST(source_path || path || title || markdown || fingerprint || linked_paths AS BLOB)) AS bytes
FROM portability_import_entries;

CREATE VIEW recomputed_vault_storage AS
SELECT v.id AS vault_id,
    coalesce(current.bytes, 0) + coalesce(history.bytes, 0) + coalesce(staged.bytes, 0) AS content_bytes,
    coalesce(log.bytes, 0) AS change_bytes, coalesce(current.records, 0) AS retained_records,
    coalesce(history.revisions, 0) AS retained_revisions, coalesce(current.active_records, 0) AS active_records
FROM vaults v
LEFT JOIN (
    SELECT s.vault_id, sum(r.bytes) AS bytes, count(*) AS records, sum(r.active_record) AS active_records
    FROM spaces s JOIN retained_record_storage r ON r.space_id = s.id GROUP BY s.vault_id
) current ON current.vault_id = v.id
LEFT JOIN (
    SELECT s.vault_id, sum(h.bytes) AS bytes, count(*) AS revisions
    FROM spaces s JOIN records r ON r.space_id = s.id JOIN retained_revision_storage h ON h.record_id = r.id
    GROUP BY s.vault_id
) history ON history.vault_id = v.id
LEFT JOIN (
    SELECT s.vault_id, sum(e.bytes) AS bytes
    FROM spaces s JOIN portability_imports i ON i.space_id = s.id JOIN staged_entry_storage e ON e.import_id = i.id
    GROUP BY s.vault_id
) staged ON staged.vault_id = v.id
LEFT JOIN (
    SELECT s.vault_id, count(*) * 256 AS bytes
    FROM spaces s JOIN changes c ON c.space_id = s.id GROUP BY s.vault_id
) log ON log.vault_id = v.id;

INSERT INTO free_vault_storage (vault_id, content_bytes, change_bytes, retained_records, retained_revisions, active_records)
SELECT vault_id, content_bytes, change_bytes, retained_records, retained_revisions, active_records FROM recomputed_vault_storage;

CREATE TRIGGER initialize_vault_storage AFTER INSERT ON vaults BEGIN
    INSERT INTO free_vault_storage (vault_id) VALUES (NEW.id);
END;

CREATE TRIGGER enforce_free_storage BEFORE UPDATE ON free_vault_storage
WHEN EXISTS (SELECT 1 FROM vault_entitlements WHERE vault_id = NEW.vault_id AND plan = 'free') AND (
    ((NEW.content_bytes > OLD.content_bytes OR NEW.retained_revisions > OLD.retained_revisions)
        AND NEW.content_bytes + NEW.change_bytes > OLD.content_bytes + OLD.change_bytes
        AND NEW.content_bytes + NEW.change_bytes > NEW.byte_limit) OR
    (NEW.retained_records > OLD.retained_records AND NEW.retained_records > NEW.record_limit) OR
    (NEW.retained_revisions > OLD.retained_revisions AND NEW.retained_revisions > NEW.revision_limit)
)
BEGIN
    SELECT RAISE(ABORT, 'uam_storage_quota');
END;

DROP TRIGGER enforce_new_note_quota;

DROP TRIGGER enforce_restored_note_quota;

CREATE TRIGGER enforce_active_note_quota BEFORE UPDATE OF active_records ON free_vault_storage
WHEN NEW.active_records > OLD.active_records AND NEW.active_records > (
    SELECT indexed_notes FROM vault_entitlements WHERE vault_id = NEW.vault_id
)
BEGIN
    SELECT RAISE(ABORT, 'uam_note_quota');
END;

DROP TRIGGER records_insert;

CREATE TRIGGER records_insert AFTER INSERT ON records BEGIN
    INSERT INTO revisions VALUES (
        NEW.id, NEW.revision, NEW.path, NEW.title, NEW.type, NEW.status,
        NEW.markdown, NEW.sources, NEW.updated_at, NEW.writer_id
    );
    UPDATE free_vault_storage SET retained_records = retained_records + 1,
        retained_revisions = retained_revisions + 1,
        active_records = active_records + (NEW.status NOT IN ('archived', 'superseded')),
        change_bytes = change_bytes + 256,
        content_bytes = content_bytes + (SELECT bytes FROM retained_record_storage WHERE id = NEW.id)
            + (SELECT bytes FROM retained_revision_storage WHERE record_id = NEW.id AND revision = NEW.revision)
    WHERE vault_id = (SELECT vault_id FROM spaces WHERE id = NEW.space_id);
    INSERT INTO changes (space_id, record_id, revision, kind, committed_at, writer_id)
    VALUES (NEW.space_id, NEW.id, NEW.revision, 'created', NEW.updated_at, NEW.writer_id);
    INSERT INTO memory_fts (rowid, space_id, title, path, markdown)
    VALUES (NEW.rowid, NEW.space_id, NEW.title, NEW.path, NEW.markdown);
END;

DROP TRIGGER records_update;

CREATE TRIGGER records_update AFTER UPDATE ON records BEGIN
    INSERT INTO revisions VALUES (
        NEW.id, NEW.revision, NEW.path, NEW.title, NEW.type, NEW.status,
        NEW.markdown, NEW.sources, NEW.updated_at, NEW.writer_id
    );
    UPDATE free_vault_storage SET retained_revisions = retained_revisions + 1,
        active_records = active_records + (NEW.status NOT IN ('archived', 'superseded'))
            - (OLD.status NOT IN ('archived', 'superseded')),
        change_bytes = change_bytes + 256,
        content_bytes = content_bytes + (SELECT bytes FROM retained_record_storage WHERE id = NEW.id)
            + (SELECT bytes FROM retained_revision_storage WHERE record_id = NEW.id AND revision = NEW.revision)
            - 256 - length(CAST(OLD.path || OLD.title || OLD.markdown || OLD.sources || OLD.linked_paths ||
                coalesce(OLD.import_origin, '') || coalesce(OLD.seed_origin, '') AS BLOB))
    WHERE vault_id = (SELECT vault_id FROM spaces WHERE id = NEW.space_id);
    INSERT INTO changes (space_id, record_id, revision, kind, committed_at, writer_id)
    VALUES (NEW.space_id, NEW.id, NEW.revision, 'updated', NEW.updated_at, NEW.writer_id);
    DELETE FROM memory_fts WHERE rowid = OLD.rowid;
    INSERT INTO memory_fts (rowid, space_id, title, path, markdown)
    VALUES (NEW.rowid, NEW.space_id, NEW.title, NEW.path, NEW.markdown);
END;

CREATE TRIGGER release_record_storage BEFORE DELETE ON records BEGIN
    UPDATE free_vault_storage SET retained_records = retained_records - 1,
        retained_revisions = retained_revisions - (SELECT count(*) FROM revisions WHERE record_id = OLD.id),
        active_records = active_records - (OLD.status NOT IN ('archived', 'superseded')),
        content_bytes = content_bytes - (SELECT bytes FROM retained_record_storage WHERE id = OLD.id)
            - (SELECT coalesce(sum(bytes), 0) FROM retained_revision_storage WHERE record_id = OLD.id)
    WHERE vault_id = (SELECT vault_id FROM spaces WHERE id = OLD.space_id);
END;

CREATE TRIGGER release_revision_storage BEFORE DELETE ON revisions
WHEN EXISTS (SELECT 1 FROM records WHERE id = OLD.record_id)
BEGIN
    UPDATE free_vault_storage SET retained_revisions = retained_revisions - 1,
        content_bytes = content_bytes - (SELECT bytes FROM retained_revision_storage
            WHERE record_id = OLD.record_id AND revision = OLD.revision)
    WHERE vault_id = (SELECT s.vault_id FROM records r JOIN spaces s ON s.id = r.space_id WHERE r.id = OLD.record_id);
END;

CREATE TRIGGER track_deleted_record_change_storage AFTER INSERT ON changes WHEN NEW.kind = 'deleted' BEGIN
    UPDATE free_vault_storage SET change_bytes = change_bytes + 256
    WHERE vault_id = (SELECT vault_id FROM spaces WHERE id = NEW.space_id);
END;

CREATE TRIGGER release_change_storage AFTER DELETE ON changes BEGIN
    UPDATE free_vault_storage SET change_bytes = change_bytes - 256
    WHERE vault_id = (SELECT vault_id FROM spaces WHERE id = OLD.space_id);
END;

CREATE TRIGGER track_staged_entry_storage AFTER INSERT ON portability_import_entries BEGIN
    UPDATE free_vault_storage SET content_bytes = content_bytes
        + (SELECT bytes FROM staged_entry_storage WHERE id = NEW.id)
    WHERE vault_id = (SELECT s.vault_id FROM portability_imports i JOIN spaces s ON s.id = i.space_id WHERE i.id = NEW.import_id);
END;

CREATE TRIGGER release_staged_entry_storage BEFORE DELETE ON portability_import_entries BEGIN
    UPDATE free_vault_storage SET content_bytes = content_bytes
        - (SELECT bytes FROM staged_entry_storage WHERE id = OLD.id)
    WHERE vault_id = (SELECT s.vault_id FROM portability_imports i JOIN spaces s ON s.id = i.space_id WHERE i.id = OLD.import_id);
END;

CREATE TRIGGER release_staged_import_storage BEFORE DELETE ON portability_imports BEGIN
    UPDATE free_vault_storage SET content_bytes = content_bytes
        - (SELECT coalesce(sum(bytes), 0) FROM staged_entry_storage WHERE import_id = OLD.id)
    WHERE vault_id = (SELECT vault_id FROM spaces WHERE id = OLD.space_id);
END;
