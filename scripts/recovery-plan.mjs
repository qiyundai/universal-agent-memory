import { identifier, openRecoveryDump, recoveryDatabaseId, recoveryImportStatements } from './recovery-format.mjs'

const controlQueries = {
  vaults: ['id', 'owner_email'],
  spaces: ['id', 'vault_id', 'title'],
  connections: ['id', 'vault_id', 'role', 'revoked_at'],
  connection_spaces: ['connection_id', 'space_id', 'vault_id', 'access'],
  records: ['id', 'space_id'],
  teams: ['id', 'title'],
  team_memberships: ['id', 'team_id', 'owner_id', 'actor_id', 'role', 'revoked_at'],
  team_space_grants: ['team_id', 'membership_id', 'space_id', 'role'],
  portability_assets: ['import_id', 'space_id', 'path', 'object_key', 'content_hash', 'byte_size', 'published'],
  vault_entitlements: ['vault_id', 'plan', 'attachment_bytes', 'indexed_notes', 'space_limit', 'history_days', 'monthly_searches'],
  search_quota_months: ['vault_id', 'month', 'used'],
  billing_customers: ['vault_id', 'customer_id', 'subscription_id', 'check_version'],
  free_vault_storage: ['vault_id', 'byte_limit', 'record_limit', 'revision_limit'],
  hosted_usage: ['resource', 'period', 'used'],
}

function copyControls(target, current) {
  for (const [name, columns] of Object.entries(controlQueries)) {
    const source = current.prepare(`SELECT ${columns.join(', ')} FROM ${identifier(name)}`)
    const table = identifier('current_' + name)
    target.exec(`CREATE TEMP TABLE ${table} (${columns.join(', ')})`)
    const insert = target.prepare(`INSERT INTO ${table} VALUES (${columns.map(() => '?').join(', ')})`)
    for (const row of source.iterate()) insert.run(...columns.map((column) => row[column]))
  }
  target.exec(`
    CREATE UNIQUE INDEX current_vault_id ON current_vaults(id);
    CREATE UNIQUE INDEX current_space_id ON current_spaces(id);
    CREATE UNIQUE INDEX current_connection_id ON current_connections(id);
    CREATE UNIQUE INDEX current_grant_id ON current_connection_spaces(connection_id, space_id);
    CREATE UNIQUE INDEX current_record_id ON current_records(id);
    CREATE UNIQUE INDEX current_team_id ON current_teams(id);
    CREATE UNIQUE INDEX current_team_member_id ON current_team_memberships(id);
    CREATE UNIQUE INDEX current_team_grant_id ON current_team_space_grants(membership_id, space_id);
    CREATE UNIQUE INDEX current_asset_id ON current_portability_assets(import_id, path);
  `)
}

function markOmissions(db) {
  db.exec(`
    CREATE TEMP TABLE retained_owners AS
      SELECT old.id, old.vault_id
      FROM connections old JOIN current_connections c ON c.id = old.id AND c.vault_id = old.vault_id
      JOIN vaults v ON v.id = old.vault_id JOIN current_vaults cv ON cv.id = v.id AND cv.owner_email = v.owner_email
      WHERE old.role = 'owner' AND c.role = 'owner' AND old.revoked_at IS NULL AND c.revoked_at IS NULL;
    CREATE UNIQUE INDEX retained_owner_id ON retained_owners(id);
    CREATE INDEX retained_owner_vault ON retained_owners(vault_id);
    CREATE TEMP TABLE retained_grants AS
      SELECT old.connection_id, old.space_id, old.vault_id,
        CASE WHEN old.access = 'write' AND c.access = 'write' THEN 'write' ELSE 'read' END AS access
      FROM connection_spaces old JOIN current_connection_spaces c ON c.connection_id = old.connection_id
        AND c.space_id = old.space_id AND c.vault_id = old.vault_id
      JOIN retained_owners o ON o.id = old.connection_id AND o.vault_id = old.vault_id
      JOIN current_spaces s ON s.id = old.space_id AND s.vault_id = old.vault_id;
    CREATE UNIQUE INDEX retained_grant_id ON retained_grants(connection_id, space_id);
    CREATE INDEX retained_grant_space ON retained_grants(space_id);
    CREATE TEMP TABLE retained_team_members AS
      SELECT old.id, old.team_id, CASE
        WHEN old.role = 'member' OR c.role = 'member' THEN 'member'
        WHEN old.role = 'admin' OR c.role = 'admin' THEN 'admin'
        ELSE 'owner' END AS role
      FROM team_memberships old JOIN current_team_memberships c
        ON c.id = old.id AND c.team_id = old.team_id AND c.owner_id = old.owner_id AND c.actor_id = old.actor_id
      JOIN current_teams t ON t.id = old.team_id
      JOIN retained_owners owner ON owner.id = old.owner_id
      WHERE old.revoked_at IS NULL AND c.revoked_at IS NULL;
    CREATE UNIQUE INDEX retained_team_member_id ON retained_team_members(id);
    CREATE INDEX retained_team_members_by_team ON retained_team_members(team_id, role);
    CREATE TEMP TABLE retained_team_grants AS
      SELECT old.team_id, old.membership_id, old.space_id, CASE
        WHEN old.role = 'reader' OR c.role = 'reader' THEN 'reader'
        WHEN old.role = 'editor' OR c.role = 'editor' THEN 'editor'
        ELSE 'manager' END AS role
      FROM team_space_grants old JOIN current_team_space_grants c
        ON c.team_id = old.team_id AND c.membership_id = old.membership_id AND c.space_id = old.space_id
      JOIN retained_team_members m ON m.id = old.membership_id AND m.team_id = old.team_id
      JOIN current_spaces s ON s.id = old.space_id AND s.vault_id = old.team_id;
    CREATE TEMP TABLE excluded_vaults AS
      SELECT v.id FROM vaults v WHERE NOT EXISTS (SELECT 1 FROM retained_owners o WHERE o.vault_id = v.id)
        AND NOT EXISTS (SELECT 1 FROM retained_team_members m WHERE m.team_id = v.id AND m.role = 'owner');
    CREATE UNIQUE INDEX excluded_vault_id ON excluded_vaults(id);
    CREATE TEMP TABLE excluded_spaces AS
      SELECT s.id FROM spaces s WHERE NOT EXISTS (SELECT 1 FROM retained_grants g WHERE g.space_id = s.id)
        AND NOT EXISTS (
          SELECT 1 FROM teams t JOIN current_teams ct ON ct.id = t.id
          JOIN current_spaces cs ON cs.vault_id = t.id AND cs.id = s.id
          WHERE t.id = s.vault_id AND NOT EXISTS (SELECT 1 FROM excluded_vaults e WHERE e.id = t.id)
        );
    CREATE UNIQUE INDEX excluded_space_id ON excluded_spaces(id);
    CREATE TEMP TABLE excluded_records AS
      SELECT r.id FROM records r WHERE r.space_id IN (SELECT id FROM excluded_spaces)
        OR NOT EXISTS (SELECT 1 FROM current_records c WHERE c.id = r.id AND c.space_id = r.space_id);
    CREATE UNIQUE INDEX excluded_record_id ON excluded_records(id);
    CREATE TEMP TABLE excluded_issues AS
      SELECT e.id FROM issues e WHERE e.space_id IN (SELECT id FROM excluded_spaces)
        OR EXISTS (SELECT 1 FROM json_each(e.record_ids) ids JOIN excluded_records r ON r.id = ids.value);
    CREATE UNIQUE INDEX excluded_issue_id ON excluded_issues(id);
    CREATE TEMP TABLE excluded_changes AS
      SELECT sequence FROM changes WHERE space_id IN (SELECT id FROM excluded_spaces)
        OR record_id IN (SELECT id FROM excluded_records);
    CREATE UNIQUE INDEX excluded_change_sequence ON excluded_changes(sequence);
  `)
  if (db.prepare(`
    SELECT 1 FROM teams t JOIN current_teams c ON c.id = t.id JOIN excluded_vaults e ON e.id = t.id
  `).get()) throw new Error('A current team has no recoverable owner. Use a newer backup with a retained owner.')
  return db.prepare(`
    SELECT (SELECT COUNT(*) FROM excluded_vaults) AS omittedVaults,
           (SELECT COUNT(*) FROM excluded_spaces) AS omittedSpaces,
           (SELECT COUNT(*) FROM excluded_records) AS omittedRecords
  `).get()
}

function applyOmissions(db, restoredAt) {
  const hasIssueOutcomes = db.prepare("SELECT 1 FROM pragma_table_info('checkup_outcomes') WHERE name = 'issue_outcomes'").get()
  db.exec(`
    DELETE FROM checkup_outcomes
    WHERE checkup_id IN (SELECT id FROM checkups WHERE space_id IN (SELECT id FROM excluded_spaces))
      OR EXISTS (SELECT 1 FROM json_each(examined_sequences) e JOIN excluded_changes j ON j.sequence = e.value)
      ${hasIssueOutcomes ? `OR EXISTS (SELECT 1 FROM json_each(issue_outcomes) e
        JOIN excluded_issues i ON i.id = json_extract(e.value, '$.issue_id'))` : ''};
    DELETE FROM reviewed_changes
    WHERE sequence IN (SELECT sequence FROM excluded_changes)
      OR checkup_id IN (SELECT id FROM checkups WHERE space_id IN (SELECT id FROM excluded_spaces));
    DELETE FROM changes WHERE sequence IN (SELECT sequence FROM excluded_changes);
    DELETE FROM issues WHERE id IN (SELECT id FROM excluded_issues);
    DELETE FROM checkups WHERE space_id IN (SELECT id FROM excluded_spaces);
    DELETE FROM seed_entries WHERE space_id IN (SELECT id FROM excluded_spaces);
    DELETE FROM seed_batches WHERE space_id IN (SELECT id FROM excluded_spaces);
    UPDATE seed_entries SET title = '', source = '', sources = '[]', association = NULL, redacted = 1
    WHERE record_id IN (SELECT id FROM excluded_records)
      OR json_extract(association, '$.record_id') IN (SELECT id FROM excluded_records);
    UPDATE records SET seed_origin = json_remove(seed_origin, '$.conflict')
    WHERE json_extract(seed_origin, '$.conflict.record_id') IN (SELECT id FROM excluded_records);
    DELETE FROM records WHERE id IN (SELECT id FROM excluded_records);
    DELETE FROM review_preferences WHERE space_id IN (SELECT id FROM excluded_spaces);
    DELETE FROM portability_assets AS old WHERE old.published = 0 OR old.space_id IN (SELECT id FROM excluded_spaces)
      OR NOT EXISTS (
        SELECT 1 FROM current_portability_assets c
        WHERE c.import_id = old.import_id AND c.space_id = old.space_id AND c.path = old.path
          AND c.object_key = old.object_key AND c.content_hash = old.content_hash AND c.byte_size = old.byte_size AND c.published = 1
      );
    DELETE FROM portability_import_entries;
    DELETE FROM portability_imports WHERE id NOT IN (SELECT import_id FROM portability_assets);
    DELETE FROM team_agent_bindings;
    DELETE FROM team_space_grants;
    INSERT INTO team_space_grants (team_id, membership_id, space_id, role)
      SELECT team_id, membership_id, space_id, role FROM retained_team_grants;
    DELETE FROM team_memberships WHERE team_id IN (SELECT id FROM excluded_vaults)
      OR owner_id IN (SELECT c.id FROM connections c JOIN excluded_vaults e ON e.id = c.vault_id);
    DELETE FROM connection_spaces;
    INSERT INTO connection_spaces (vault_id, connection_id, space_id, access)
      SELECT vault_id, connection_id, space_id, access FROM retained_grants;
    DELETE FROM spaces WHERE id IN (SELECT id FROM excluded_spaces);
    DELETE FROM vault_entitlements;
    INSERT INTO vault_entitlements SELECT c.* FROM current_vault_entitlements c JOIN vaults v ON v.id = c.vault_id
      WHERE NOT EXISTS (SELECT 1 FROM excluded_vaults e WHERE e.id = v.id);
    DELETE FROM search_quota_months;
    INSERT INTO search_quota_months SELECT c.* FROM current_search_quota_months c JOIN vaults v ON v.id = c.vault_id
      WHERE NOT EXISTS (SELECT 1 FROM excluded_vaults e WHERE e.id = v.id);
    DELETE FROM hosted_usage;
    INSERT INTO hosted_usage SELECT resource, period, used FROM current_hosted_usage;
    DELETE FROM billing_customers;
    INSERT INTO billing_customers (vault_id, customer_id, subscription_id, check_version)
      SELECT c.* FROM current_billing_customers c JOIN vaults v ON v.id = c.vault_id
      WHERE NOT EXISTS (SELECT 1 FROM excluded_vaults e WHERE e.id = v.id);
    DELETE FROM connections WHERE vault_id IN (SELECT id FROM excluded_vaults);
    DELETE FROM vaults WHERE id IN (SELECT id FROM excluded_vaults);
    UPDATE spaces AS old SET title = c.title FROM current_spaces c WHERE c.id = old.id AND c.vault_id = old.vault_id;
    UPDATE teams AS old SET title = c.title FROM current_teams c WHERE c.id = old.id;
    UPDATE team_memberships AS old SET role = m.role FROM retained_team_members m WHERE m.id = old.id;
    INSERT INTO free_vault_storage
    SELECT r.vault_id, r.content_bytes, r.change_bytes, r.retained_records, r.retained_revisions, r.active_records,
      c.byte_limit, c.record_limit, c.revision_limit
    FROM recomputed_vault_storage r JOIN current_free_vault_storage c ON c.vault_id = r.vault_id WHERE true
    ON CONFLICT (vault_id) DO UPDATE SET
      content_bytes = excluded.content_bytes, change_bytes = excluded.change_bytes,
      retained_records = excluded.retained_records, retained_revisions = excluded.retained_revisions,
      active_records = excluded.active_records,
      byte_limit = excluded.byte_limit, record_limit = excluded.record_limit, revision_limit = excluded.revision_limit;
  `)
  db.prepare(`
    UPDATE team_memberships AS old SET revoked_at = coalesce(old.revoked_at,
      (SELECT c.revoked_at FROM current_team_memberships c WHERE c.id = old.id), ?)
    WHERE id NOT IN (SELECT id FROM retained_team_members)
  `).run(restoredAt)
}

function invalidateCredentials(db, restoredAt) {
  db.prepare(`
    UPDATE connections AS old SET token_hash = lower(hex(randomblob(32))), expires_at = ?1,
      revoked_at = CASE WHEN old.id IN (SELECT id FROM retained_owners) THEN NULL
        ELSE coalesce(old.revoked_at, (SELECT c.revoked_at FROM current_connections c WHERE c.id = old.id), ?1) END
  `).run(restoredAt)
}

function lastChange(db) {
  return db.prepare(`SELECT max(
    coalesce((SELECT max(sequence) FROM changes), 0),
    coalesce((SELECT max(through_sequence) FROM checkups), 0)
  ) AS sequence`).get().sequence
}

export function prepareRecoveryState(backup, current, targetDatabaseId, restoredAt = new Date().toISOString()) {
  const targetId = recoveryDatabaseId(targetDatabaseId)
  const backupTime = Date.parse(backup.metadata.capturedAt)
  const currentTime = Date.parse(current.metadata.capturedAt)
  if (backup.metadata.databaseId !== current.metadata.databaseId ||
      backup.metadata.sourceMode !== current.metadata.sourceMode || !(backupTime < currentTime)) {
    throw new Error('Use newer recovery controls from the same source database and mode as the backup.')
  }
  if (targetId === backup.metadata.databaseId) throw new Error('Recover into a distinct, empty target database.')
  const changeSequence = Math.max(lastChange(backup.db), lastChange(current.db))
  const backupSequence = backup.db.prepare('SELECT coalesce(max(sequence), 0) AS sequence FROM changes').get().sequence
  const newerChanges = current.db.prepare('SELECT count(*) AS count FROM changes WHERE sequence > ?').get(backupSequence).count
  copyControls(backup.db, current.db)
  const omitted = markOmissions(backup.db)
  backup.db.exec('BEGIN; PRAGMA defer_foreign_keys = TRUE;')
  applyOmissions(backup.db, restoredAt)
  invalidateCredentials(backup.db, restoredAt)
  backup.db.exec('COMMIT;')
  if (backup.db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Recovered data did not pass the integrity check.')
  const statements = recoveryImportStatements(backup.db, backup.triggers, changeSequence)
  const attachments = backup.db.prepare(`
    SELECT space_id, path, object_key, content_hash, byte_size FROM portability_assets
    WHERE published = 1 ORDER BY space_id, path
  `).all()
  return {
    statements,
    attachments,
    report: {
      sourceDatabaseId: backup.metadata.databaseId,
      sourceMode: backup.metadata.sourceMode,
      targetDatabaseId: targetId,
      backupMigration: backup.migration,
      targetMigration: current.migration,
      backupCapturedAt: backup.metadata.capturedAt,
      controlsCapturedAt: current.metadata.capturedAt,
      newerRecordedChanges: newerChanges,
      ...omitted,
      retainedRecords: backup.db.prepare('SELECT count(*) AS count FROM records').get().count,
      retainedAttachments: attachments.length,
    },
  }
}

export function prepareRecovery(backupEnvelope, currentEnvelope, key, targetDatabaseId, restoredAt) {
  const backup = openRecoveryDump(backupEnvelope, key)
  let current
  try {
    current = openRecoveryDump(currentEnvelope, key, { currentOnly: true })
    const result = prepareRecoveryState(backup, current, targetDatabaseId, restoredAt)
    return { ...result, statements: [...result.statements] }
  } finally {
    current?.db.close()
    backup.db.close()
  }
}
