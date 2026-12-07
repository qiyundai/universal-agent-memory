import { performance } from 'node:perf_hooks'
import { identifier, openRecoveryDump, recoveryImportStatements } from './recovery-format.mjs'

const controlQueries = {
  vaults: 'SELECT id, owner_email FROM vaults',
  vault_usage: 'SELECT vault_id, content_limit_bytes, request_limit, window_start, window_requests FROM vault_usage',
  spaces: 'SELECT id, vault_id FROM spaces',
  connections: 'SELECT id, vault_id, role, scope, revoked_at FROM connections',
  connection_spaces: 'SELECT vault_id, connection_id, space_id, access FROM connection_spaces',
  note_sources: 'SELECT id, space_id, kind, status, selected_pages, folder_identity FROM note_sources',
  connected_records: 'SELECT id, space_id, connected_source_id, connected_note_id FROM records WHERE connected_source_id IS NOT NULL',
  profile_fields: 'SELECT space_id, field_key, value_text, verified_at FROM current_profile_fields',
  record_removals: 'SELECT space_id, record_id, removed_at FROM record_removals',
}

function copyControls(target, current) {
  for (const [name, query] of Object.entries(controlQueries)) {
    const source = current.prepare(query)
    const columns = source.columns().map(({ name }) => name)
    const table = identifier('current_' + name)
    target.exec(`CREATE TEMP TABLE ${table} (${columns.map(identifier).join(',')})`)
    const insert = target.prepare(`INSERT INTO ${table} VALUES (${columns.map(() => '?').join(',')})`)
    for (const row of source.iterate()) insert.run(...columns.map((column) => row[column]))
  }
  target.exec(`
    CREATE UNIQUE INDEX current_vault_id ON current_vaults(id);
    CREATE UNIQUE INDEX current_usage_vault ON current_vault_usage(vault_id);
    CREATE UNIQUE INDEX current_space_id ON current_spaces(id);
    CREATE UNIQUE INDEX current_connection_id ON current_connections(id);
    CREATE UNIQUE INDEX current_grant_id ON current_connection_spaces(connection_id, space_id);
    CREATE UNIQUE INDEX current_source_id ON current_note_sources(id);
    CREATE UNIQUE INDEX current_connected_record_id ON current_connected_records(id);
    CREATE UNIQUE INDEX current_field_id ON current_profile_fields(space_id, field_key);
    CREATE UNIQUE INDEX current_removal_id ON current_record_removals(space_id, record_id);
  `)
}

function markOmissions(db) {
  db.exec(`
    CREATE TEMP TABLE excluded_vaults AS
      SELECT v.id FROM vaults v WHERE NOT EXISTS (SELECT 1 FROM current_vaults c WHERE c.id = v.id);
    CREATE UNIQUE INDEX excluded_vault_id ON excluded_vaults(id);
    CREATE TEMP TABLE excluded_spaces AS
      SELECT s.id FROM spaces s WHERE s.vault_id IN (SELECT id FROM excluded_vaults)
        OR NOT EXISTS (SELECT 1 FROM current_spaces c WHERE c.id = s.id AND c.vault_id = s.vault_id);
    CREATE UNIQUE INDEX excluded_space_id ON excluded_spaces(id);
    CREATE TEMP TABLE excluded_records AS
      SELECT r.id FROM records r
      WHERE r.space_id IN (SELECT id FROM excluded_spaces)
        OR EXISTS (SELECT 1 FROM current_record_removals c WHERE c.space_id = r.space_id AND c.record_id = r.id)
        OR (r.connected_source_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM current_connected_records c JOIN current_note_sources s
            ON s.id = c.connected_source_id AND s.space_id = c.space_id
          WHERE c.id = r.id AND c.space_id = r.space_id AND c.connected_source_id = r.connected_source_id
            AND c.connected_note_id = r.connected_note_id AND s.status IN ('ready', 'partial', 'error')
        ));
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
  return db.prepare(`
    SELECT (SELECT COUNT(*) FROM excluded_vaults) AS omittedVaults,
           (SELECT COUNT(*) FROM excluded_spaces) AS omittedSpaces,
           (SELECT COUNT(*) FROM excluded_records) AS omittedRecords
  `).get()
}

function applyOmissions(db) {
  db.exec(`
    DELETE FROM checkup_outcomes
    WHERE checkup_id IN (SELECT id FROM checkups WHERE space_id IN (SELECT id FROM excluded_spaces))
      OR EXISTS (SELECT 1 FROM json_each(examined_sequences) e JOIN excluded_changes j ON j.sequence = e.value)
      OR EXISTS (SELECT 1 FROM json_each(issue_outcomes) e JOIN excluded_issues i ON i.id = json_extract(e.value, '$.issue_id'));
    DELETE FROM reviewed_changes
    WHERE sequence IN (SELECT sequence FROM excluded_changes)
      OR checkup_id IN (SELECT id FROM checkups WHERE space_id IN (SELECT id FROM excluded_spaces));
    DELETE FROM changes WHERE sequence IN (SELECT sequence FROM excluded_changes);
    DELETE FROM issues WHERE id IN (SELECT id FROM excluded_issues);
    DELETE FROM checkups WHERE space_id IN (SELECT id FROM excluded_spaces);
    DELETE FROM records WHERE id IN (SELECT id FROM excluded_records);
    DELETE FROM note_sources WHERE space_id IN (SELECT id FROM excluded_spaces);
    DELETE FROM profile_revisions WHERE space_id IN (SELECT id FROM excluded_spaces)
      OR NOT EXISTS (SELECT 1 FROM current_profile_fields c
        WHERE c.space_id = profile_revisions.space_id AND c.field_key = profile_revisions.field_key);
    DELETE FROM review_preferences WHERE space_id IN (SELECT id FROM excluded_spaces);
    DELETE FROM checkup_reminders WHERE space_id IN (SELECT id FROM excluded_spaces);
    DELETE FROM connection_spaces WHERE space_id IN (SELECT id FROM excluded_spaces);
    DELETE FROM spaces WHERE id IN (SELECT id FROM excluded_spaces);
    DELETE FROM connections WHERE vault_id IN (SELECT id FROM excluded_vaults);
    DELETE FROM vaults WHERE id IN (SELECT id FROM excluded_vaults);
    INSERT INTO record_removals (space_id, record_id, removed_at)
      SELECT space_id, record_id, removed_at FROM current_record_removals WHERE TRUE
      ON CONFLICT (space_id, record_id) DO UPDATE SET removed_at = max(record_removals.removed_at, excluded.removed_at);
  `)
}

function applyPermissions(db, restoredAt) {
  db.exec(`
    DELETE FROM owner_invites;
    UPDATE vaults SET owner_email = NULL;
    UPDATE vaults AS v SET owner_email = (SELECT c.owner_email FROM current_vaults c WHERE c.id = v.id);
    UPDATE vault_usage AS u
      SET content_limit_bytes = c.content_limit_bytes, request_limit = c.request_limit,
          window_start = c.window_start, window_requests = c.window_requests
      FROM current_vault_usage c WHERE c.vault_id = u.vault_id;
    UPDATE vault_usage AS u
      SET content_bytes = coalesce((SELECT bytes FROM vault_revision_storage s WHERE s.vault_id = u.vault_id), 0);
    DELETE FROM connection_spaces AS g WHERE NOT EXISTS (
      SELECT 1 FROM current_connection_spaces c WHERE c.vault_id = g.vault_id
        AND c.connection_id = g.connection_id AND c.space_id = g.space_id
    );
    UPDATE connection_spaces AS g SET access = 'read' WHERE EXISTS (
      SELECT 1 FROM current_connection_spaces c WHERE c.vault_id = g.vault_id
        AND c.connection_id = g.connection_id AND c.space_id = g.space_id AND c.access = 'read'
    );
    UPDATE profile_revisions AS old SET verified_at = NULL
      WHERE old.verified_at IS NOT NULL AND old.revision = (
        SELECT MAX(r.revision) FROM profile_revisions r WHERE r.space_id = old.space_id AND r.field_key = old.field_key
      ) AND NOT EXISTS (
        SELECT 1 FROM current_profile_fields c WHERE c.space_id = old.space_id AND c.field_key = old.field_key
          AND c.verified_at IS NOT NULL AND c.value_text = old.value_text
      );
  `)
  db.prepare(`
    UPDATE connections AS old SET token_hash = lower(hex(randomblob(32))), expires_at = ?1,
      revoked_at = coalesce(old.revoked_at, (
        SELECT c.revoked_at FROM current_connections c WHERE c.id = old.id AND c.vault_id = old.vault_id
      ), CASE WHEN NOT EXISTS (
        SELECT 1 FROM current_connections c WHERE c.id = old.id AND c.vault_id = old.vault_id
          AND c.role = old.role AND c.scope = old.scope
      ) THEN ?1 END)
  `).run(restoredAt)
  db.prepare(`
    UPDATE note_sources AS old SET token_hash = lower(hex(randomblob(32))), expires_at = ?1, attempt_id = NULL,
      status = coalesce((SELECT c.status FROM current_note_sources c
        WHERE c.id = old.id AND c.space_id = old.space_id AND c.kind = old.kind), 'disconnected'),
      selected_pages = coalesce((SELECT c.selected_pages FROM current_note_sources c
        WHERE c.id = old.id AND c.space_id = old.space_id AND c.kind = old.kind AND c.status <> 'disconnected'), '[]'),
      folder_identity = (SELECT c.folder_identity FROM current_note_sources c
        WHERE c.id = old.id AND c.space_id = old.space_id AND c.kind = old.kind AND c.status <> 'disconnected')
  `).run(restoredAt)
}

function sequenceFloors(backup, current) {
  return [
    { name: 'changes', seq: Math.max(
      ...[backup, current].flatMap((db) => [
        db.prepare("SELECT COALESCE(MAX(seq), 0) AS high FROM sqlite_sequence WHERE name = 'changes'").get().high,
        db.prepare('SELECT COALESCE(MAX(through_sequence), 0) AS high FROM checkups').get().high,
        db.prepare('SELECT COALESCE(MAX(through_sequence), 0) AS high FROM checkup_reminders').get().high,
      ]),
    ) },
    { name: 'checkup_reminders', seq: Math.max(
      ...[backup, current].flatMap((db) => [
        db.prepare("SELECT COALESCE(MAX(seq), 0) AS high FROM sqlite_sequence WHERE name = 'checkup_reminders'").get().high,
        db.prepare('SELECT COALESCE(MAX(reminder_id), 0) AS high FROM checkups').get().high,
      ]),
    ) },
  ]
}

export function prepareRecovery(backupEnvelope, currentEnvelope, key, restoredAt = new Date().toISOString()) {
  const started = performance.now()
  const backup = openRecoveryDump(backupEnvelope, key)
  let current
  try {
    current = openRecoveryDump(currentEnvelope, key, { currentOnly: true })
    const oldTime = Date.parse(backup.metadata.capturedAt)
    const currentTime = Date.parse(current.metadata.capturedAt)
    if (backup.metadata.databaseId !== current.metadata.databaseId || currentTime <= oldTime) {
      throw new Error('Use current recovery controls from the same D1 database, captured after the backup.')
    }
    const sourceHigh = backup.db.prepare('SELECT COALESCE(MAX(sequence), 0) AS high FROM changes').get().high
    const newerChanges = current.db.prepare('SELECT COUNT(*) AS count FROM changes WHERE sequence > ?').get(sourceHigh).count
    const sequences = sequenceFloors(backup.db, current.db)
    copyControls(backup.db, current.db)
    const omitted = markOmissions(backup.db)
    backup.db.exec('BEGIN; PRAGMA defer_foreign_keys = TRUE;')
    applyOmissions(backup.db)
    applyPermissions(backup.db, restoredAt)
    backup.db.exec('COMMIT;')
    if (backup.db.prepare('PRAGMA foreign_key_check').get()) {
      throw new Error('The recovered records did not pass the integrity check.')
    }
    const statements = recoveryImportStatements(backup.db, backup.triggers, sequences)
    return {
      statements,
      report: {
        sourceDatabaseId: backup.metadata.databaseId,
        backupMigration: backup.migration,
        targetMigration: current.migration,
        backupCapturedAt: backup.metadata.capturedAt,
        controlsCapturedAt: current.metadata.capturedAt,
        snapshotGapSeconds: (currentTime - oldTime) / 1000,
        newerRecordedChanges: newerChanges,
        ...omitted,
        retainedRecords: backup.db.prepare('SELECT COUNT(*) AS count FROM records').get().count,
        prepareMs: Math.round(performance.now() - started),
      },
    }
  } finally {
    current?.db.close()
    backup.db.close()
  }
}
