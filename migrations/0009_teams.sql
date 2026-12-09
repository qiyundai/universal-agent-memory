CREATE TABLE teams (
    id TEXT PRIMARY KEY REFERENCES vaults(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    created_at TEXT NOT NULL
) STRICT;

CREATE TABLE team_memberships (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES connections(id),
    actor_id TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
    joined_at TEXT NOT NULL,
    revoked_at TEXT,
    UNIQUE (team_id, id),
    FOREIGN KEY (team_id, actor_id) REFERENCES connections(vault_id, id)
) STRICT;

CREATE UNIQUE INDEX team_memberships_active_owner ON team_memberships(team_id, owner_id) WHERE revoked_at IS NULL;
CREATE INDEX team_memberships_by_owner ON team_memberships(owner_id, team_id);

CREATE TABLE team_space_grants (
    team_id TEXT NOT NULL,
    membership_id TEXT NOT NULL,
    space_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('reader', 'editor', 'manager')),
    PRIMARY KEY (membership_id, space_id),
    FOREIGN KEY (team_id, membership_id) REFERENCES team_memberships(team_id, id) ON DELETE CASCADE,
    FOREIGN KEY (team_id, space_id) REFERENCES spaces(vault_id, id) ON DELETE CASCADE
) STRICT;

CREATE TABLE team_agent_bindings (
    team_id TEXT NOT NULL,
    connection_id TEXT PRIMARY KEY,
    membership_id TEXT NOT NULL,
    space_id TEXT NOT NULL,
    FOREIGN KEY (team_id, membership_id) REFERENCES team_memberships(team_id, id),
    FOREIGN KEY (team_id, connection_id) REFERENCES connections(vault_id, id) ON DELETE CASCADE,
    FOREIGN KEY (team_id, space_id) REFERENCES spaces(vault_id, id) ON DELETE CASCADE
) STRICT;

CREATE INDEX team_agent_bindings_member ON team_agent_bindings(membership_id, space_id);

CREATE TABLE team_invites (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    space_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    redeemed_at TEXT,
    redeemed_by TEXT,
    revoked_at TEXT,
    FOREIGN KEY (team_id, space_id) REFERENCES spaces(vault_id, id) ON DELETE CASCADE,
    FOREIGN KEY (team_id, redeemed_by) REFERENCES team_memberships(team_id, id)
) STRICT;

CREATE INDEX team_invites_pending ON team_invites(team_id, email, expires_at)
    WHERE redeemed_at IS NULL AND revoked_at IS NULL;

CREATE VIEW effective_team_spaces AS
    SELECT m.id AS membership_id, m.owner_id, m.actor_id, m.team_id, m.role AS membership_role,
           t.title AS team_title, u.owner_email AS email, s.id AS space_id, s.title, g.role
    FROM team_memberships m
    JOIN teams t ON t.id = m.team_id
    JOIN connections c ON c.id = m.owner_id AND c.role = 'owner' AND c.revoked_at IS NULL
    JOIN vaults u ON u.id = c.vault_id AND u.owner_email IS NOT NULL
    JOIN team_space_grants g ON g.team_id = m.team_id AND g.membership_id = m.id
    JOIN spaces s ON s.vault_id = g.team_id AND s.id = g.space_id AND s.is_personal = 0
    WHERE m.revoked_at IS NULL;

CREATE VIEW effective_team_writers AS
    SELECT team_id, space_id, actor_id FROM effective_team_spaces WHERE role <> 'reader'
    UNION ALL
    SELECT a.team_id, a.space_id, a.connection_id
    FROM team_agent_bindings a
    JOIN effective_team_spaces g ON g.team_id = a.team_id AND g.membership_id = a.membership_id AND g.space_id = a.space_id
    JOIN connections c ON c.id = a.connection_id AND c.revoked_at IS NULL AND julianday(c.expires_at) > julianday('now')
    JOIN connection_spaces cs ON cs.vault_id = a.team_id AND cs.connection_id = c.id AND cs.space_id = a.space_id
    WHERE g.role <> 'reader' AND cs.access = 'write';

CREATE TRIGGER team_record_insert BEFORE INSERT ON records
WHEN EXISTS (SELECT 1 FROM teams t JOIN spaces s ON s.vault_id = t.id WHERE s.id = NEW.space_id)
  AND NOT EXISTS (SELECT 1 FROM effective_team_writers w WHERE w.space_id = NEW.space_id AND w.actor_id = NEW.writer_id)
BEGIN
    SELECT RAISE(ABORT, 'team_access_revoked');
END;

CREATE TRIGGER team_record_update BEFORE UPDATE OF revision ON records
WHEN EXISTS (SELECT 1 FROM teams t JOIN spaces s ON s.vault_id = t.id WHERE s.id = NEW.space_id)
  AND (
    NOT EXISTS (SELECT 1 FROM effective_team_writers w WHERE w.space_id = NEW.space_id AND w.actor_id = NEW.writer_id)
    OR ((OLD.status NOT IN ('active', 'proposed') OR NEW.status NOT IN ('active', 'proposed'))
      AND NOT EXISTS (
        SELECT 1 FROM effective_team_spaces g WHERE g.space_id = NEW.space_id AND g.actor_id = NEW.writer_id AND g.role = 'manager'
      ))
  )
BEGIN
    SELECT RAISE(ABORT, 'team_access_revoked');
END;

CREATE TRIGGER team_record_delete BEFORE INSERT ON changes
WHEN NEW.kind = 'deleted' AND EXISTS (SELECT 1 FROM teams t JOIN spaces s ON s.vault_id = t.id WHERE s.id = NEW.space_id)
  AND NOT EXISTS (
    SELECT 1 FROM effective_team_spaces g WHERE g.space_id = NEW.space_id AND g.actor_id = NEW.writer_id AND g.role = 'manager'
  )
BEGIN
    SELECT RAISE(ABORT, 'team_access_revoked');
END;

CREATE TRIGGER team_relationship_propose BEFORE INSERT ON relationships
WHEN EXISTS (SELECT 1 FROM teams t JOIN spaces s ON s.vault_id = t.id WHERE s.id = NEW.space_id)
  AND NOT EXISTS (
    SELECT 1 FROM effective_team_writers w WHERE w.space_id = NEW.space_id AND w.actor_id = NEW.proposed_by
  )
BEGIN
    SELECT RAISE(ABORT, 'team_access_revoked');
END;

CREATE TRIGGER team_relationship_review BEFORE UPDATE OF status ON relationships
WHEN EXISTS (SELECT 1 FROM teams t JOIN spaces s ON s.vault_id = t.id WHERE s.id = NEW.space_id)
  AND NOT EXISTS (
    SELECT 1 FROM effective_team_spaces g WHERE g.space_id = NEW.space_id AND g.actor_id = NEW.reviewed_by AND g.role = 'manager'
  )
BEGIN
    SELECT RAISE(ABORT, 'team_access_revoked');
END;

CREATE TRIGGER team_last_owner_update BEFORE UPDATE OF role, revoked_at ON team_memberships
WHEN OLD.role = 'owner' AND OLD.revoked_at IS NULL AND (NEW.role <> 'owner' OR NEW.revoked_at IS NOT NULL)
  AND NOT EXISTS (
    SELECT 1 FROM team_memberships m WHERE m.team_id = OLD.team_id AND m.id <> OLD.id
      AND m.role = 'owner' AND m.revoked_at IS NULL
  )
BEGIN
    SELECT RAISE(ABORT, 'team_last_owner');
END;

CREATE TRIGGER team_revoke_member_connections AFTER UPDATE OF revoked_at ON team_memberships
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
    UPDATE connections SET revoked_at = NEW.revoked_at
    WHERE revoked_at IS NULL AND id IN (
        SELECT connection_id FROM team_agent_bindings WHERE membership_id = NEW.id
    );
END;

CREATE TRIGGER team_revoke_removed_space_connections AFTER DELETE ON team_space_grants
BEGIN
    UPDATE connections SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE revoked_at IS NULL AND id IN (
        SELECT connection_id FROM team_agent_bindings
        WHERE membership_id = OLD.membership_id AND space_id = OLD.space_id
    );
END;

CREATE TRIGGER team_revoke_downgraded_space_connections AFTER UPDATE OF role ON team_space_grants
WHEN OLD.role <> 'reader' AND NEW.role = 'reader'
BEGIN
    UPDATE connections SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE revoked_at IS NULL AND id IN (
        SELECT a.connection_id FROM team_agent_bindings a JOIN connection_spaces cs ON cs.connection_id = a.connection_id
        WHERE a.membership_id = NEW.membership_id AND a.space_id = NEW.space_id
          AND cs.space_id = a.space_id AND cs.access = 'write'
    );
END;
