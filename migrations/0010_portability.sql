CREATE TABLE portability_imports (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id),
    actor_id TEXT NOT NULL REFERENCES connections(id),
    format TEXT NOT NULL CHECK (format IN ('notion', 'obsidian', 'markdown')),
    status TEXT NOT NULL CHECK (status IN ('staging', 'ready', 'complete', 'expired')),
    diagnostics TEXT NOT NULL CHECK (json_valid(diagnostics)),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
) STRICT;

CREATE INDEX portability_import_expiry ON portability_imports(status, expires_at);

CREATE TABLE portability_import_entries (
    import_id TEXT NOT NULL REFERENCES portability_imports(id) ON DELETE CASCADE,
    id TEXT NOT NULL UNIQUE,
    source_path TEXT NOT NULL,
    path TEXT NOT NULL COLLATE NOCASE,
    title TEXT NOT NULL,
    markdown TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    linked_paths TEXT NOT NULL CHECK (json_valid(linked_paths)),
    PRIMARY KEY (import_id, path)
) STRICT;

CREATE TABLE portability_assets (
    import_id TEXT NOT NULL REFERENCES portability_imports(id),
    space_id TEXT NOT NULL REFERENCES spaces(id),
    path TEXT NOT NULL COLLATE NOCASE,
    object_key TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
    published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1)),
    PRIMARY KEY (import_id, path)
) STRICT;

CREATE INDEX portability_asset_lookup ON portability_assets(space_id, path, import_id);
CREATE UNIQUE INDEX portability_one_asset_path ON portability_assets(space_id, path) WHERE published = 1;
