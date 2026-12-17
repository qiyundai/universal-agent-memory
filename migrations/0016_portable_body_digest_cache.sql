CREATE TABLE portable_body_digest_cache (
    record_id TEXT PRIMARY KEY NOT NULL REFERENCES records(id) ON UPDATE CASCADE ON DELETE CASCADE,
    generation TEXT NOT NULL CHECK (length(generation) = 32 AND generation NOT GLOB '*[^a-f0-9]*'),
    body_digest TEXT CHECK (body_digest IS NULL OR (length(body_digest) = 43 AND body_digest NOT GLOB '*[^A-Za-z0-9_-]*'))
) STRICT;

CREATE TRIGGER portable_body_digest_insert AFTER INSERT ON records BEGIN
    INSERT INTO portable_body_digest_cache (record_id, generation) VALUES (NEW.id, lower(hex(randomblob(16))))
    ON CONFLICT(record_id) DO UPDATE SET generation = excluded.generation, body_digest = NULL;
END;

CREATE TRIGGER portable_body_digest_update AFTER UPDATE OF id, space_id, path, title, markdown, revision, status ON records
WHEN OLD.id COLLATE BINARY IS NOT NEW.id OR OLD.space_id COLLATE BINARY IS NOT NEW.space_id
    OR OLD.path COLLATE BINARY IS NOT NEW.path OR OLD.title COLLATE BINARY IS NOT NEW.title
    OR OLD.markdown COLLATE BINARY IS NOT NEW.markdown OR OLD.revision IS NOT NEW.revision
    OR OLD.status COLLATE BINARY IS NOT NEW.status BEGIN
    INSERT INTO portable_body_digest_cache (record_id, generation) VALUES (NEW.id, lower(hex(randomblob(16))))
    ON CONFLICT(record_id) DO UPDATE SET generation = excluded.generation, body_digest = NULL;
END;
