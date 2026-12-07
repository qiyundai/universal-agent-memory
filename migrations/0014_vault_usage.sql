CREATE TABLE vault_usage (
    vault_id TEXT PRIMARY KEY REFERENCES vaults(id) ON DELETE CASCADE,
    content_bytes INTEGER NOT NULL DEFAULT 0 CHECK (content_bytes >= 0),
    content_limit_bytes INTEGER NOT NULL DEFAULT 8388608 CHECK (content_limit_bytes > 0),
    request_limit INTEGER NOT NULL DEFAULT 120 CHECK (request_limit > 0),
    window_start INTEGER NOT NULL DEFAULT 0,
    window_requests INTEGER NOT NULL DEFAULT 0,
    requests INTEGER NOT NULL DEFAULT 0,
    searches INTEGER NOT NULL DEFAULT 0,
    syncs INTEGER NOT NULL DEFAULT 0,
    checkups INTEGER NOT NULL DEFAULT 0,
    exports INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE VIEW record_revision_storage AS
SELECT s.vault_id, v.record_id, v.revision,
       length(CAST(v.markdown || v.path || v.title || v.sources || v.tags || v.review_metadata ||
                   coalesce(v.connected_origin, '') AS BLOB)) AS bytes
FROM revisions v JOIN records r ON r.id = v.record_id JOIN spaces s ON s.id = r.space_id;

CREATE VIEW profile_revision_storage AS
SELECT s.vault_id, p.space_id, p.field_key, p.revision,
       length(CAST(p.field_key || p.label || p.value_text || p.sources AS BLOB)) AS bytes
FROM profile_revisions p JOIN spaces s ON s.id = p.space_id;

CREATE VIEW vault_revision_storage AS
SELECT vault_id, sum(bytes) AS bytes, count(*) AS revisions
FROM (
    SELECT vault_id, bytes FROM record_revision_storage
    UNION ALL
    SELECT vault_id, bytes FROM profile_revision_storage
) GROUP BY vault_id;

INSERT INTO vault_usage (vault_id, content_bytes)
SELECT v.id, coalesce(s.bytes, 0) FROM vaults v LEFT JOIN vault_revision_storage s ON s.vault_id = v.id;

CREATE TRIGGER initialize_vault_usage AFTER INSERT ON vaults BEGIN
    INSERT INTO vault_usage (vault_id) VALUES (NEW.id);
END;

CREATE TRIGGER meter_record_revision AFTER INSERT ON revisions BEGIN
    UPDATE vault_usage SET content_bytes = content_bytes + r.bytes
    FROM record_revision_storage r
    WHERE r.record_id = NEW.record_id AND r.revision = NEW.revision AND r.vault_id = vault_usage.vault_id
      AND content_bytes + r.bytes <= content_limit_bytes;
    SELECT RAISE(ABORT, 'vault_storage_limit') WHERE changes() = 0;
END;

CREATE TRIGGER meter_profile_revision AFTER INSERT ON profile_revisions BEGIN
    UPDATE vault_usage SET content_bytes = content_bytes + p.bytes
    FROM profile_revision_storage p
    WHERE p.space_id = NEW.space_id AND p.field_key = NEW.field_key AND p.revision = NEW.revision
      AND p.vault_id = vault_usage.vault_id AND content_bytes + p.bytes <= content_limit_bytes;
    SELECT RAISE(ABORT, 'vault_storage_limit') WHERE changes() = 0;
END;

CREATE TRIGGER release_record_storage BEFORE DELETE ON records BEGIN
    UPDATE vault_usage SET content_bytes = content_bytes - (
        SELECT coalesce(sum(bytes), 0) FROM record_revision_storage WHERE record_id = OLD.id
    ) WHERE vault_id = (SELECT vault_id FROM spaces WHERE id = OLD.space_id);
END;

CREATE TRIGGER release_profile_storage BEFORE DELETE ON profile_revisions BEGIN
    UPDATE vault_usage SET content_bytes = content_bytes - p.bytes FROM profile_revision_storage p
    WHERE p.space_id = OLD.space_id AND p.field_key = OLD.field_key AND p.revision = OLD.revision
      AND p.vault_id = vault_usage.vault_id;
END;
