CREATE TABLE vault_entitlements (
    vault_id TEXT PRIMARY KEY REFERENCES vaults(id),
    plan TEXT NOT NULL CHECK (plan IN ('free', 'personal', 'organization')),
    attachment_bytes INTEGER NOT NULL CHECK (attachment_bytes >= 0),
    indexed_notes INTEGER NOT NULL CHECK (indexed_notes >= 0),
    space_limit INTEGER NOT NULL CHECK (space_limit >= 0),
    history_days INTEGER NOT NULL CHECK (history_days >= 0),
    monthly_searches INTEGER NOT NULL CHECK (monthly_searches >= 0)
) STRICT;

CREATE TABLE search_quota_months (
    vault_id TEXT NOT NULL REFERENCES vaults(id),
    month TEXT NOT NULL,
    used INTEGER NOT NULL CHECK (used >= 0),
    PRIMARY KEY (vault_id, month)
) STRICT;

CREATE TABLE billing_customers (
    vault_id TEXT PRIMARY KEY REFERENCES vaults(id),
    customer_id TEXT NOT NULL UNIQUE,
    subscription_id TEXT,
    check_version INTEGER NOT NULL DEFAULT 0,
    checkout_key TEXT,
    checkout_price TEXT,
    checkout_expires INTEGER
) STRICT;

CREATE TABLE billing_events (
    id TEXT PRIMARY KEY,
    received_at TEXT NOT NULL
) STRICT;

CREATE TRIGGER enforce_space_quota BEFORE INSERT ON spaces
WHEN EXISTS (
    SELECT 1 FROM vault_entitlements e WHERE e.vault_id = NEW.vault_id
    AND (SELECT count(*) FROM spaces s WHERE s.vault_id = NEW.vault_id) >= e.space_limit
)
BEGIN
    SELECT RAISE(ABORT, 'uam_space_quota');
END;

CREATE TRIGGER enforce_new_note_quota BEFORE INSERT ON records
WHEN NEW.status NOT IN ('archived', 'superseded') AND EXISTS (
    SELECT 1 FROM spaces s JOIN vault_entitlements e ON e.vault_id = s.vault_id
    WHERE s.id = NEW.space_id
    AND (SELECT count(*) FROM records r JOIN spaces home ON home.id = r.space_id
        WHERE home.vault_id = s.vault_id AND r.status NOT IN ('archived', 'superseded')) >= e.indexed_notes
    AND NOT EXISTS (SELECT 1 FROM records r WHERE r.space_id = NEW.space_id AND r.path = NEW.path)
)
BEGIN
    SELECT RAISE(ABORT, 'uam_note_quota');
END;

CREATE TRIGGER enforce_restored_note_quota BEFORE UPDATE OF status ON records
WHEN OLD.status IN ('archived', 'superseded') AND NEW.status NOT IN ('archived', 'superseded') AND EXISTS (
    SELECT 1 FROM spaces s JOIN vault_entitlements e ON e.vault_id = s.vault_id
    WHERE s.id = NEW.space_id
    AND (SELECT count(*) FROM records r JOIN spaces home ON home.id = r.space_id
        WHERE home.vault_id = s.vault_id AND r.status NOT IN ('archived', 'superseded')) >= e.indexed_notes
)
BEGIN
    SELECT RAISE(ABORT, 'uam_note_quota');
END;
