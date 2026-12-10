import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { constants, DatabaseSync } from 'node:sqlite'

const durableTables = [
  'vaults', 'spaces', 'connections', 'connection_spaces', 'records', 'revisions', 'changes',
  'issues', 'checkups', 'reviewed_changes', 'checkup_outcomes', 'note_links', 'relationships',
  'review_preferences', 'record_review_dates', 'issue_record_revisions', 'seed_batches', 'seed_entries',
  'teams', 'team_memberships', 'team_space_grants', 'team_agent_bindings',
  'portability_imports', 'portability_import_entries', 'portability_assets',
  'vault_entitlements', 'search_quota_months', 'billing_customers', 'billing_events',
  'knowledge_entities', 'entity_claims',
  'free_vault_storage', 'hosted_usage',
]
const temporaryTables = ['signup_invites', 'email_login_challenges', 'email_login_sessions', 'team_invites',
  'evidence_index_spaces', 'evidence_index_jobs', 'evidence_passages']
const knownTables = new Set([...durableTables, ...temporaryTables])
const migrationsPath = new URL('../migrations/', import.meta.url)
const migrations = readdirSync(migrationsPath).filter((name) => name.endsWith('.sql')).sort().map((name) => ({
  name, sql: readFileSync(new URL(name, migrationsPath), 'utf8').replaceAll('\r\n', '\n'),
}))
const firstVersion = migrations.findIndex(({ name }) => name === '0004_email_sign_in.sql')
if (firstVersion < 0) throw new Error('The email sign-in recovery baseline is missing.')
const versions = migrations.slice(firstVersion).map(({ name }, index) => {
  const count = firstVersion + index + 1
  const hash = createHash('sha256').update(JSON.stringify(migrations.slice(0, count))).digest('hex')
  return { name, count, hash }
})
const latest = versions.at(-1)
const magic = Buffer.from('UAMREC1\n')
const nonceLength = 12
const tagLength = 16
const maxHeaderBytes = 512
const rebuildSearch = `INSERT INTO memory_fts (rowid, space_id, title, path, markdown)
  SELECT rowid, space_id, title, path, markdown FROM records;`
export const maxRecoveryDumpBytes = 64 * 1024 * 1024
export const recoveryArchivePrefixBytes = maxHeaderBytes + nonceLength + tagLength + 1
export const maxRecoveryArchiveBytes = maxRecoveryDumpBytes + recoveryArchivePrefixBytes

export function identifier(value) {
  return '"' + value.replaceAll('"', '""') + '"'
}

function sqlLiteral(value) {
  if (value === null) return 'NULL'
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  if (typeof value !== 'string') throw new Error('A recovery row contains an unsupported value.')
  return value.split('\0').map((part) => "'" + part.replaceAll("'", "''") + "'").join(' || char(0) || ')
}

function rowStatements(table, rows) {
  return rows.map((row) => {
    const columns = Object.keys(row)
    return `INSERT INTO ${identifier(table)} (${columns.map(identifier).join(', ')}) VALUES (${columns.map((key) => sqlLiteral(row[key])).join(', ')});`
  })
}

function recoveryTriggers(db) {
  return db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' ORDER BY name").all()
}

function databaseTables(db) {
  const names = db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all().map(({ name }) => name)
  if (names.some((name) => !knownTables.has(name))) throw new Error('The recovery table list must match the migration schema.')
  return new Set(names)
}

export function createRecoveryDatabase(migrationName = latest.name, path = ':memory:') {
  const version = versions.find(({ name }) => name === migrationName)
  if (!version) throw new Error('Use a migration from the recovery history in this checkout.')
  const db = new DatabaseSync(path, { allowExtension: false })
  try {
    for (const { sql } of migrations.slice(0, version.count)) db.exec(sql)
    databaseTables(db)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function snapshotTables() {
  const db = createRecoveryDatabase()
  try {
    const available = databaseTables(db)
    return durableTables.filter((name) => available.has(name))
  } finally {
    db.close()
  }
}

function importAuthorizer(tables, available) {
  return (action, target, value, database) => {
    if (action === constants.SQLITE_SELECT) return constants.SQLITE_OK
    if (database === 'main' && ((action === constants.SQLITE_INSERT && tables.has(target))
      || (action === constants.SQLITE_READ && available.has(target)))) {
      return constants.SQLITE_OK
    }
    if (action === constants.SQLITE_PRAGMA && target === 'defer_foreign_keys' && /^(true|on|1)$/i.test(value ?? '')) {
      return constants.SQLITE_OK
    }
    if (action === constants.SQLITE_FUNCTION && ['char', 'date', 'length', 'replace', 'json_valid', 'json_type'].includes(value)) {
      return constants.SQLITE_OK
    }
    return constants.SQLITE_DENY
  }
}

function beginRecoveryLoad(version, path) {
  const db = createRecoveryDatabase(version.name, path)
  try {
    if (path && path !== ':memory:') db.exec('PRAGMA temp_store = MEMORY;')
    const available = databaseTables(db)
    const tables = new Set(durableTables.filter((name) => available.has(name)))
    const triggers = recoveryTriggers(db)
    db.exec('BEGIN; PRAGMA defer_foreign_keys = TRUE;')
    for (const { name } of triggers) db.exec('DROP TRIGGER ' + identifier(name))
    db.setAuthorizer(importAuthorizer(tables, available))
    return { db, triggers }
  } catch {
    db.close()
    throw new Error('Expected a complete data-only export using the recovery table list and matching schema.')
  }
}

function finishRecoveryLoad(state) {
  state.db.setAuthorizer(null)
  state.db.exec('COMMIT')
  return state
}

function loadRecoveryDump(sql, version) {
  const state = beginRecoveryLoad(version)
  try {
    state.db.exec(sql)
    return finishRecoveryLoad(state)
  } catch {
    state.db.close()
    throw new Error('Expected a complete data-only export using the recovery table list and matching schema.')
  }
}

export async function loadRecoveryStatements(statements, path, schemaHash = latest.hash) {
  const version = recoveryVersion(schemaHash)
  const state = beginRecoveryLoad(version, path)
  try {
    for await (const statement of statements) state.db.exec(statement)
    finishRecoveryLoad(state)
  } catch (cause) {
    state.db.close()
    throw new Error('The data-only export could not be loaded using the recovery schema.', { cause })
  }
  return { ...upgradeRecoveryDump(state, version), migration: version.name }
}

function upgradeRecoveryDump(snapshot, version) {
  if (version === latest) return snapshot
  const { db, triggers } = snapshot
  try {
    db.exec('BEGIN; PRAGMA defer_foreign_keys = TRUE;')
    db.exec(rebuildSearch)
    for (const { sql } of triggers) db.exec(sql)
    for (const { sql } of migrations.slice(version.count)) db.exec(sql)
    databaseTables(db)
    const upgradedTriggers = recoveryTriggers(db)
    for (const { name } of upgradedTriggers) db.exec('DROP TRIGGER ' + identifier(name))
    db.exec('COMMIT')
    return { db, triggers: upgradedTriggers }
  } catch {
    db.close()
    throw new Error('The archived data could not migrate to the current recovery schema.')
  }
}

export function recoveryKey(hex) {
  if (!hex || !/^[a-f0-9]{64}$/i.test(hex)) {
    throw new Error('Set UAM_RECOVERY_KEY to a random 32-byte key encoded as 64 hexadecimal characters.')
  }
  return Buffer.from(hex, 'hex')
}

export function recoveryDatabaseId(value) {
  if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value ?? '')) {
    throw new Error('Supply a D1 database UUID.')
  }
  return value.toLowerCase()
}

function recoveryMetadata(databaseId, capturedAt, schemaHash, sourceMode) {
  const time = new Date(capturedAt)
  if (typeof capturedAt !== 'string' || !Number.isFinite(time.getTime())) throw new Error('Supply an ISO timestamp for the export.')
  if (!['local', 'remote'].includes(sourceMode)) throw new Error('Specify whether the source database is local or remote.')
  return { databaseId: recoveryDatabaseId(databaseId), capturedAt: time.toISOString(), schemaHash, sourceMode }
}

export function recoveryEncryption(key, databaseId, capturedAt, { migrationName = latest.name, sourceMode = 'local' } = {}) {
  const version = versions.find(({ name }) => name === migrationName)
  if (!version) throw new Error('Use a migration from the recovery history in this checkout.')
  const metadata = recoveryMetadata(databaseId, capturedAt, version.hash, sourceMode)
  const aad = Buffer.concat([magic, Buffer.from(JSON.stringify(metadata) + '\n')])
  const nonce = randomBytes(nonceLength)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: tagLength })
  cipher.setAAD(aad)
  return { cipher, metadata, version, prefix: Buffer.concat([aad, nonce]), tagLength }
}

export function sealRecoveryDump(sql, key, databaseId, capturedAt, options) {
  if (Buffer.byteLength(sql) > maxRecoveryDumpBytes) throw new Error('The export exceeds the 64 MiB recovery limit.')
  const { cipher, metadata, version, prefix } = recoveryEncryption(key, databaseId, capturedAt, options)
  const { db } = loadRecoveryDump(sql, version)
  db.close()
  const encrypted = Buffer.concat([cipher.update(sql, 'utf8'), cipher.final()])
  return { metadata, envelope: Buffer.concat([prefix, cipher.getAuthTag(), encrypted]) }
}

export function recoveryDecryption(prefix, bytes, key, maxDumpBytes, { currentOnly = false } = {}) {
  const lineEnd = prefix.indexOf(10, magic.length)
  if (!prefix.subarray(0, magic.length).equals(magic) || lineEnd < magic.length ||
      lineEnd > maxHeaderBytes || lineEnd + 1 + nonceLength + tagLength > prefix.length) {
    throw new Error('The recovery archive has an invalid header.')
  }
  const start = lineEnd + 1
  const nonceEnd = start + nonceLength
  const tagEnd = nonceEnd + tagLength
  if (bytes - tagEnd > maxDumpBytes) throw new Error('The archive exceeds the recovery limit.')
  const decipher = createDecipheriv('aes-256-gcm', key, prefix.subarray(start, nonceEnd), { authTagLength: tagLength })
  decipher.setAAD(prefix.subarray(0, start))
  decipher.setAuthTag(prefix.subarray(nonceEnd, tagEnd))
  function authenticatedMetadata() {
    let header
    try {
      header = JSON.parse(prefix.subarray(magic.length, lineEnd).toString('utf8'))
    } catch {
      throw new Error('The recovery archive has invalid authenticated metadata.')
    }
    if (!header || typeof header !== 'object') throw new Error('The recovery archive has invalid authenticated metadata.')
    const version = recoveryVersion(header.schemaHash)
    if (currentOnly && version !== latest) throw new Error('Capture current recovery controls with the latest migration schema.')
    return recoveryMetadata(header.databaseId, header.capturedAt, version.hash, header.sourceMode)
  }
  return { decipher, payloadStart: tagEnd, authenticatedMetadata }
}

function recoveryVersion(schemaHash) {
  const version = versions.find(({ hash }) => hash === schemaHash)
  if (!version) throw new Error('The archive requires a migration history available in the recovery checkout.')
  return version
}

export function openRecoveryDump(envelope, key, options) {
  const { decipher, payloadStart, authenticatedMetadata } = recoveryDecryption(envelope, envelope.length, key, maxRecoveryDumpBytes, options)
  let sql
  try {
    sql = Buffer.concat([decipher.update(envelope.subarray(payloadStart)), decipher.final()]).toString('utf8')
  } catch {
    throw new Error('The recovery archive failed authentication.')
  }
  const metadata = authenticatedMetadata()
  const version = recoveryVersion(metadata.schemaHash)
  return { metadata, migration: version.name, ...upgradeRecoveryDump(loadRecoveryDump(sql, version), version) }
}

function* recoveryDataStatements(db) {
  const available = databaseTables(db)
  for (const table of durableTables.filter((name) => available.has(name))) {
    for (const row of db.prepare(`SELECT * FROM ${identifier(table)}`).iterate()) yield* rowStatements(table, [row])
  }
}

export function serializeRecoveryDatabase(db) {
  return [...recoveryDataStatements(db)]
}

export function* recoveryImportStatements(db, triggers, changeSequence) {
  const virtualTables = db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'virtual'").all()
  const counts = [...databaseTables(db), ...virtualTables.map(({ name }) => name)]
    .map((table) => `EXISTS (SELECT 1 FROM ${identifier(table)})`).join(' OR ')
  const guard = 'uam_recovery_target_check'
  yield 'PRAGMA defer_foreign_keys = TRUE;'
  yield `CREATE TABLE ${guard} (occupied INTEGER NOT NULL CHECK (occupied = 0)) STRICT;`
  yield `INSERT INTO ${guard} SELECT ${counts};`
  yield `DROP TABLE ${guard};`
  yield* triggers.map(({ name }) => 'DROP TRIGGER ' + identifier(name) + ';')
  yield* recoveryDataStatements(db)
  yield "DELETE FROM sqlite_sequence WHERE name = 'changes';"
  yield* rowStatements('sqlite_sequence', [{ name: 'changes', seq: changeSequence }])
  yield rebuildSearch
  yield* triggers.map(({ sql }) => sql + ';')
}
