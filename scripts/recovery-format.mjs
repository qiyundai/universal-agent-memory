import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { constants, DatabaseSync } from 'node:sqlite'

export const recoveryTables = [
  'vaults', 'spaces', 'connections', 'connection_spaces', 'owner_invites', 'note_sources',
  'records', 'revisions', 'changes', 'record_removals', 'profile_revisions', 'note_links', 'relationships',
  'issues', 'issue_record_revisions', 'review_preferences', 'checkup_reminders', 'checkups',
  'reviewed_changes', 'checkup_outcomes', 'vault_usage',
]

const migrationsPath = new URL('../migrations/', import.meta.url)
const migrations = readdirSync(migrationsPath).filter((name) => name.endsWith('.sql')).sort().map((name) => ({
  name, sql: readFileSync(new URL(name, migrationsPath), 'utf8').replaceAll('\r\n', '\n'),
}))
const firstRecoveryMigration = migrations.findIndex(({ name }) => name === '0012_record_removals.sql')
if (firstRecoveryMigration < 0) throw new Error('The recovery migration baseline is missing.')
const versions = migrations.slice(firstRecoveryMigration).map(({ name }, offset) => {
  const count = firstRecoveryMigration + offset + 1
  const hash = createHash('sha256').update(JSON.stringify(migrations.slice(0, count))).digest('hex')
  return { name, count, hash }
})
const currentVersion = versions.at(-1)
const tableNames = new Set(recoveryTables)
const magic = Buffer.from('UAMREC1\n')
const nonceLength = 12
const tagLength = 16
export const maxRecoveryDumpBytes = 64 * 1024 * 1024
const rebuildSearch = 'INSERT INTO memory_fts (rowid, space_id, title, path, markdown) SELECT rowid, space_id, title, path, markdown FROM records;'

export function identifier(value) {
  return '"' + value.replaceAll('"', '""') + '"'
}

export function sqlLiteral(value) {
  if (value === null) return 'NULL'
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  if (typeof value !== 'string') throw new Error('A recovery row contains an unsupported value.')
  return value.split('\0').map((part) => "'" + part.replaceAll("'", "''") + "'").join(' || char(0) || ')
}

export function rowStatements(table, rows) {
  return rows.map((row) => {
    const columns = Object.keys(row)
    return `INSERT INTO ${identifier(table)} (${columns.map(identifier).join(',')}) VALUES (${columns.map((key) => sqlLiteral(row[key])).join(',')});`
  })
}

export function recoveryTriggers(db) {
  return db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' ORDER BY name").all()
}

function databaseTables(db) {
  return db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all().map(({ name }) => name)
}

function requireRecoveryTables(db, version) {
  const tables = databaseTables(db)
  if (tables.some((name) => !tableNames.has(name)) || (version === currentVersion && tables.length !== tableNames.size)) {
    throw new Error('The recovery table list must match the migration schema.')
  }
}

export function createRecoveryDatabase(migrationName = currentVersion.name) {
  const version = versions.find(({ name }) => name === migrationName)
  if (!version) throw new Error('Use a migration from the recovery history in this checkout.')
  const db = new DatabaseSync(':memory:', { allowExtension: false })
  try {
    for (const { sql } of migrations.slice(0, version.count)) db.exec(sql)
    requireRecoveryTables(db, version)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function importAuthorizer(action, target, value, database) {
  if (action === constants.SQLITE_SELECT) return constants.SQLITE_OK
  if ((action === constants.SQLITE_INSERT || action === constants.SQLITE_READ) && database === 'main' && tableNames.has(target)) {
    return constants.SQLITE_OK
  }
  if (action === constants.SQLITE_PRAGMA && target === 'defer_foreign_keys' && /^(true|on|1)$/i.test(value ?? '')) {
    return constants.SQLITE_OK
  }
  if (action === constants.SQLITE_FUNCTION && ['char', 'replace', 'json_valid'].includes(value)) {
    return constants.SQLITE_OK
  }
  return constants.SQLITE_DENY
}

export function loadRecoveryDump(sql, migrationName = currentVersion.name) {
  const db = createRecoveryDatabase(migrationName)
  try {
    const triggers = recoveryTriggers(db)
    db.exec('BEGIN; PRAGMA defer_foreign_keys = TRUE;')
    for (const { name } of triggers) db.exec('DROP TRIGGER ' + identifier(name))
    db.setAuthorizer(importAuthorizer)
    try {
      db.exec(sql)
    } finally {
      db.setAuthorizer(null)
    }
    db.exec('COMMIT')
    return { db, triggers }
  } catch {
    db.close()
    throw new Error('Expected a complete, data-only export using the recovery table list and matching schema.')
  }
}

function upgradeRecoveryDump(snapshot, version) {
  if (version === currentVersion) return snapshot
  const { db, triggers } = snapshot
  try {
    db.exec('BEGIN; PRAGMA defer_foreign_keys = TRUE;')
    db.exec(rebuildSearch)
    for (const { sql } of triggers) db.exec(sql)
    for (const { sql } of migrations.slice(version.count)) db.exec(sql)
    requireRecoveryTables(db, currentVersion)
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
    throw new Error('Set UAM_RECOVERY_KEY to a randomly generated 32-byte key encoded as 64 hexadecimal characters.')
  }
  return Buffer.from(hex, 'hex')
}

function recoveryMetadata(databaseId, capturedAt, schemaHash) {
  if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(databaseId ?? '')) {
    throw new Error('Supply the source D1 database UUID.')
  }
  const time = new Date(capturedAt)
  if (!Number.isFinite(time.getTime())) throw new Error('Supply an ISO timestamp for the export.')
  return { databaseId: databaseId.toLowerCase(), capturedAt: time.toISOString(), schemaHash }
}

export function sealRecoveryDump(sql, key, databaseId, capturedAt, migrationName = currentVersion.name) {
  if (Buffer.byteLength(sql) > maxRecoveryDumpBytes) throw new Error('The export exceeds the 64 MiB recovery limit.')
  const { db } = loadRecoveryDump(sql, migrationName)
  db.close()
  const metadata = recoveryMetadata(databaseId, capturedAt, versions.find(({ name }) => name === migrationName).hash)
  const header = Buffer.from(JSON.stringify(metadata) + '\n')
  const nonce = randomBytes(nonceLength)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: tagLength })
  cipher.setAAD(Buffer.concat([magic, header]))
  const encrypted = Buffer.concat([cipher.update(sql, 'utf8'), cipher.final()])
  return { metadata, envelope: Buffer.concat([magic, header, nonce, cipher.getAuthTag(), encrypted]) }
}

export function openRecoveryDump(envelope, key, { currentOnly = false } = {}) {
  const lineEnd = envelope.indexOf(10, magic.length)
  if (!envelope.subarray(0, magic.length).equals(magic) || lineEnd < magic.length ||
      lineEnd > 512 || lineEnd + 1 + nonceLength + tagLength >= envelope.length) {
    throw new Error('The recovery archive has an invalid header.')
  }
  const start = lineEnd + 1
  const nonceEnd = start + nonceLength
  const tagEnd = nonceEnd + tagLength
  if (envelope.length - tagEnd > maxRecoveryDumpBytes) throw new Error('The archive exceeds the recovery limit.')
  let sql
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, envelope.subarray(start, nonceEnd), { authTagLength: tagLength })
    decipher.setAAD(envelope.subarray(0, start))
    decipher.setAuthTag(envelope.subarray(nonceEnd, tagEnd))
    sql = Buffer.concat([decipher.update(envelope.subarray(tagEnd)), decipher.final()]).toString('utf8')
  } catch {
    throw new Error('The recovery archive failed authentication.')
  }
  const header = JSON.parse(envelope.subarray(magic.length, lineEnd).toString('utf8'))
  const version = versions.find(({ hash }) => hash === header.schemaHash)
  if (!version) throw new Error('The archive requires a migration history available in the recovery checkout.')
  if (currentOnly && version !== currentVersion) throw new Error('Capture current recovery controls with the latest migration schema.')
  const metadata = recoveryMetadata(header.databaseId, header.capturedAt, version.hash)
  return { metadata, migration: version.name, ...upgradeRecoveryDump(loadRecoveryDump(sql, version.name), version) }
}

export function serializeRecoveryDatabase(db) {
  const available = new Set(databaseTables(db))
  return recoveryTables.filter((table) => available.has(table))
    .flatMap((table) => rowStatements(table, db.prepare(`SELECT * FROM ${identifier(table)}`).all()))
}

export function recoveryImportStatements(db, triggers, sequences) {
  const counts = recoveryTables.map((table) => `EXISTS (SELECT 1 FROM ${identifier(table)})`).join(' OR ')
  const guard = 'uam_recovery_target_check'
  return [
    'PRAGMA defer_foreign_keys = TRUE;',
    `CREATE TABLE ${guard} (occupied INTEGER NOT NULL CHECK (occupied = 0)) STRICT;`,
    `INSERT INTO ${guard} SELECT ${counts};`,
    `DROP TABLE ${guard};`,
    ...triggers.map(({ name }) => 'DROP TRIGGER ' + identifier(name) + ';'),
    ...serializeRecoveryDatabase(db),
    "DELETE FROM sqlite_sequence WHERE name IN ('changes', 'checkup_reminders');",
    ...rowStatements('sqlite_sequence', sequences),
    rebuildSearch,
    ...triggers.map(({ sql }) => sql + ';'),
  ]
}
