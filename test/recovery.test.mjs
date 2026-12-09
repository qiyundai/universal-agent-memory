import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { makeFixture, fixtureSql } from '../scripts/fixture.mjs'
import {
  createRecoveryDatabase, openRecoveryDump, sealRecoveryDump, serializeRecoveryDatabase, snapshotTables,
} from '../scripts/recovery-format.mjs'
import { prepareRecovery } from '../scripts/recovery-plan.mjs'

const baseline = '0004_email_sign_in.sql'
const before = '2026-12-08T10:00:00.000Z'
const after = '2026-12-08T11:00:00.000Z'
const restored = '2026-12-08T12:00:00.000Z'
const archiveKey = () => randomBytes(32)

function fixtureDatabase(db, fixture) {
  db.exec(fixtureSql(fixture))
  db.prepare('UPDATE vaults SET owner_email = ? WHERE id = ?').run('first@example.invalid', fixture.vault)
  db.prepare('UPDATE vaults SET owner_email = ? WHERE id = ?').run('second@example.invalid', fixture.otherVault)
  db.prepare(`INSERT INTO connection_spaces (vault_id, connection_id, space_id, access) VALUES (?, ?, ?, 'write')`)
    .run(fixture.vault, fixture.clients.owner.id, fixture.privateSpace)
  db.prepare('UPDATE connections SET token_hash = ? WHERE id = ?')
    .run('oauth:' + fixture.clients.claude.id, fixture.clients.claude.id)
}

function insertNote(db, fixture, id, path, markdown) {
  db.prepare(`
    INSERT INTO records (id, space_id, path, title, type, status, markdown, sources,
                         revision, created_at, updated_at, writer_id)
    VALUES (?, ?, ?, 'Fictional note', 'note', 'active', ?, '[]', 1, ?, ?, ?)
  `).run(id, fixture.space, path, markdown, before, before, fixture.clients.owner.id)
}

function snapshot(db, key, databaseId, capturedAt, options) {
  return sealRecoveryDump(serializeRecoveryDatabase(db).join('\n'), key, databaseId, capturedAt, options).envelope
}

function applyRecovery(db, statements) {
  db.exec('BEGIN;')
  try {
    db.exec(statements.join('\n'))
    db.exec('COMMIT;')
  } catch (error) {
    db.exec('ROLLBACK;')
    throw error
  }
}

test('restores an older current-lineage archive with the latest authorized scope and no usable credentials', () => {
  const fixture = makeFixture()
  const deletedNote = randomUUID()
  const checkup = randomUUID()
  const issue = randomUUID()
  const source = randomUUID()
  const targetId = randomUUID()
  const key = archiveKey()
  const backup = createRecoveryDatabase(baseline)
  const current = createRecoveryDatabase()
  const target = createRecoveryDatabase()

  try {
    for (const db of [backup, current]) {
      fixtureDatabase(db, fixture)
      insertNote(db, fixture, deletedNote, 'removed.md', 'fictional-deletion-marker')
      db.prepare('UPDATE records SET markdown = ?, updated_at = ?, revision = 2 WHERE id = ?')
        .run('archive-version-marker', before, fixture.stateId)
      db.prepare(`INSERT INTO issues (id, space_id, kind, record_ids, reason, status, reported_at, reporter_id)
        VALUES (?, ?, 'stale', ?, 'fictional reason', 'open', ?, ?)`)
        .run(issue, fixture.space, JSON.stringify([deletedNote]), before, fixture.clients.owner.id)
      const { sequence } = db.prepare('SELECT sequence FROM changes WHERE record_id = ?').get(deletedNote)
      db.prepare('INSERT INTO checkups (id, space_id, delegate_id, through_sequence, created_at, completed_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(checkup, fixture.space, fixture.clients.codex.id, sequence, before, before)
      db.prepare('INSERT INTO reviewed_changes (sequence, checkup_id, reviewed_at) VALUES (?, ?, ?)')
        .run(sequence, checkup, before)
      db.prepare('INSERT INTO checkup_outcomes (id, checkup_id, completed_at, examined_sequences, summary) VALUES (?, ?, ?, ?, ?)')
        .run(randomUUID(), checkup, before, JSON.stringify([sequence]), 'Fictional checkup outcome')
      db.prepare('INSERT INTO signup_invites (email, expires_at) VALUES (?, ?)').run('invite@example.invalid', '2099-01-01')
      db.prepare('INSERT INTO email_login_sessions (token_digest, email, expires_at, created_at) VALUES (?, ?, ?, ?)')
        .run('fictional-session-digest', 'first@example.invalid', '2099-01-01', before)
    }
    current.prepare('DELETE FROM records WHERE id = ?').run(deletedNote)
    current.prepare('UPDATE records SET markdown = ?, updated_at = ?, revision = 3 WHERE id = ?')
      .run('post-backup-update', after, fixture.stateId)
    current.prepare('DELETE FROM connection_spaces WHERE connection_id = ? AND space_id = ?')
      .run(fixture.clients.owner.id, fixture.privateSpace)
    current.prepare("UPDATE connection_spaces SET access = 'read' WHERE connection_id = ? AND space_id = ?")
      .run(fixture.clients.owner.id, fixture.space)
    current.prepare('UPDATE connections SET revoked_at = ? WHERE id = ?').run(after, fixture.clients.claude.id)
    current.prepare('UPDATE spaces SET title = ? WHERE id = ?').run('Current project name', fixture.space)
    current.prepare('UPDATE vaults SET owner_email = ? WHERE id = ?').run('new-owner@example.invalid', fixture.otherVault)

    const archive = snapshot(backup, key, source, before, { migrationName: baseline })
    const controls = snapshot(current, key, source, after)
    const { statements, report } = prepareRecovery(archive, controls, key, targetId, restored)
    const originalDump = serializeRecoveryDatabase(backup).join('\n')
    assert.doesNotMatch(originalDump, /fictional-session-digest|invite@example\.invalid/)
    assert.equal(report.backupMigration, baseline)
    assert.equal(report.targetDatabaseId, targetId)
    assert.equal(report.omittedVaults, 1)
    assert.equal(report.omittedSpaces, 2)
    assert.equal(report.omittedRecords, 3)
    assert.equal(report.retainedRecords, 1)
    assert.ok(report.newerRecordedChanges > 0)
    applyRecovery(target, statements)

    const owner = target.prepare(`SELECT c.id, g.access FROM vaults v JOIN connections c ON c.vault_id = v.id
      JOIN connection_spaces g ON g.connection_id = c.id WHERE v.owner_email = ? AND c.role = 'owner' AND c.revoked_at IS NULL`).get('first@example.invalid')
    assert.equal(owner.id, fixture.clients.owner.id)
    assert.equal(owner.access, 'read')
    assert.equal(target.prepare('SELECT title FROM spaces WHERE id = ?').get(fixture.space).title, 'Current project name')
    assert.equal(target.prepare('SELECT count(*) AS count FROM connection_spaces').get().count, 1)
    assert.equal(target.prepare('SELECT count(*) AS count FROM connections WHERE token_hash LIKE ?').get('oauth:%').count, 0)
    assert.equal(target.prepare('SELECT revoked_at FROM connections WHERE id = ?').get(fixture.clients.claude.id).revoked_at, after)
    assert.equal(target.prepare(`SELECT count(*) AS count FROM connections WHERE role = 'agent' AND revoked_at IS NULL`).get().count, 0)
    assert.equal(target.prepare('SELECT count(*) AS count FROM signup_invites').get().count, 0)
    assert.equal(target.prepare('SELECT count(*) AS count FROM email_login_sessions').get().count, 0)
    assert.equal(target.prepare('SELECT markdown FROM records WHERE id = ?').get(fixture.stateId).markdown, 'archive-version-marker')
    assert.equal(target.prepare('SELECT count(*) AS count FROM revisions WHERE record_id = ?').get(fixture.stateId).count, 2)
    assert.equal(target.prepare(`SELECT count(*) AS count FROM memory_fts WHERE memory_fts MATCH 'archive'`).get().count, 1)
    assert.equal(target.prepare('SELECT count(*) AS count FROM issues').get().count, 0)
    assert.equal(target.prepare('SELECT count(*) AS count FROM checkup_outcomes').get().count, 0)
    assert.equal(target.prepare('PRAGMA foreign_key_check').get(), undefined)
    assert.throws(() => applyRecovery(target, statements), /CHECK constraint failed/)
    const currentSequence = current.prepare('SELECT max(sequence) AS high FROM changes').get().high
    target.prepare('UPDATE records SET revision = 3 WHERE id = ?').run(fixture.stateId)
    assert.ok(target.prepare('SELECT max(sequence) AS high FROM changes').get().high > currentSequence)
  } finally {
    backup.close()
    current.close()
    target.close()
  }
})

test('authenticates the archive, rejects unrelated controls, and requires a distinct target', () => {
  const key = archiveKey()
  const source = randomUUID()
  const target = randomUUID()
  const db = createRecoveryDatabase()
  try {
    const backup = snapshot(db, key, source, before)
    const matching = snapshot(db, key, source, after)
    const differentDatabase = snapshot(db, key, target, after)
    const differentMode = snapshot(db, key, source, after, { sourceMode: 'remote' })
    const tampered = Buffer.from(backup)
    tampered[tampered.length - 1] ^= 1
    assert.throws(() => openRecoveryDump(tampered, key), /failed authentication/)
    assert.throws(() => openRecoveryDump(backup, archiveKey()), /failed authentication/)
    assert.throws(() => prepareRecovery(backup, differentDatabase, key, target), /same source database and mode/)
    assert.throws(() => prepareRecovery(backup, differentMode, key, target), /same source database and mode/)
    assert.throws(() => prepareRecovery(backup, backup, key, target), /newer recovery controls/)
    assert.throws(() => prepareRecovery(backup, matching, key, source), /distinct, empty target database/)
    assert.throws(() => sealRecoveryDump('CREATE TABLE unexpected (unused TEXT);', key, source, before), /data-only export/)
    assert.throws(() => sealRecoveryDump("INSERT INTO signup_invites VALUES ('ignored@example.invalid', '2099-01-01', NULL);",
      key, source, before), /data-only export/)
  } finally {
    db.close()
  }
})

test('captures current import provenance and revision-linked review data', () => {
  const fixture = makeFixture()
  const key = archiveKey()
  const db = createRecoveryDatabase()
  try {
    fixtureDatabase(db, fixture)
    db.prepare('UPDATE records SET import_fingerprint = ?, import_origin = ?, revision = 2 WHERE id = ?')
      .run('f'.repeat(64), JSON.stringify({ name: 'fixture.txt', format: 'text', entry: 1, imported_at: before }), fixture.stateId)
    db.prepare('INSERT INTO record_review_dates (record_id, review_on) VALUES (?, ?)').run(fixture.stateId, '2026-12-08')
    const issue = randomUUID()
    db.prepare(`INSERT INTO issues (id, space_id, kind, record_ids, reason, status, reported_at, reporter_id)
      VALUES (?, ?, 'stale', ?, 'Fictional review', 'open', ?, ?)`)
      .run(issue, fixture.space, JSON.stringify([fixture.stateId]), before, fixture.clients.owner.id)
    assert.ok(snapshotTables().includes('issue_record_revisions'))
    const archive = snapshot(db, key, randomUUID(), before)
    const { db: captured } = openRecoveryDump(archive, key)
    try {
      const record = captured.prepare('SELECT import_origin FROM records WHERE id = ?').get(fixture.stateId)
      assert.equal(JSON.parse(record.import_origin).name, 'fixture.txt')
      assert.equal(captured.prepare('SELECT review_on FROM record_review_dates WHERE record_id = ?').get(fixture.stateId).review_on, '2026-12-08')
      assert.equal(captured.prepare('SELECT revision FROM issue_record_revisions WHERE issue_id = ?').get(issue).revision, 2)
    } finally {
      captured.close()
    }
  } finally {
    db.close()
  }
})

test('restores seed receipts within retained scope and redacts records deleted since the backup', () => {
  const fixture = makeFixture()
  const key = archiveKey()
  const source = randomUUID()
  const deleted = randomUUID()
  const backup = createRecoveryDatabase()
  const current = createRecoveryDatabase()
  const target = createRecoveryDatabase()
  try {
    for (const db of [backup, current]) {
      fixtureDatabase(db, fixture)
      insertNote(db, fixture, deleted, 'seeded-marker.md', 'An old seed claim.')
      for (const [space, recordIds] of [[fixture.space, [fixture.stateId, deleted]], [fixture.privateSpace, [fixture.privateId]]]) {
        const entryIds = recordIds.map((_, index) => String(index))
        db.prepare(`INSERT INTO seed_batches (id, space_id, run_id, batch_id, source_hash, request_hash, entry_ids, created_at, writer_id)
          VALUES (?, ?, 'run', 'first', ?, ?, ?, ?, ?)`)
          .run(randomUUID(), space, '1'.repeat(64), '2'.repeat(64), JSON.stringify(entryIds), before, fixture.clients.owner.id)
        for (const [index, record] of recordIds.entries()) {
          db.prepare(`INSERT INTO seed_entries (space_id, run_id, entry_id, batch_id, request_hash, title, source, sources,
            record_id, revision, status, created)
            VALUES (?, 'run', ?, 'first', ?, 'Seeded fixture', 'Codex', ?, ?, 1, 'created', 1)`)
            .run(space, entryIds[index], '3'.repeat(64), JSON.stringify([{ label: 'Fixture', url: 'https://example.invalid' }]), record)
        }
      }
    }
    current.prepare('DELETE FROM records WHERE id = ?').run(deleted)
    current.prepare('DELETE FROM connection_spaces WHERE connection_id = ? AND space_id = ?')
      .run(fixture.clients.owner.id, fixture.privateSpace)

    const { statements } = prepareRecovery(snapshot(backup, key, source, before),
      snapshot(current, key, source, after), key, randomUUID(), restored)
    applyRecovery(target, statements)
    const batches = target.prepare('SELECT space_id FROM seed_batches').all()
    assert.deepEqual(batches.map(({ space_id }) => space_id), [fixture.space])
    const receipts = target.prepare('SELECT title, source, sources, redacted FROM seed_entries ORDER BY entry_id').all()
    assert.equal(receipts.length, 2)
    assert.equal(receipts[0].source, 'Codex')
    assert.equal(receipts[0].redacted, 0)
    assert.equal(receipts[1].title, '')
    assert.equal(receipts[1].source, '')
    assert.equal(receipts[1].sources, '[]')
    assert.equal(receipts[1].redacted, 1)
    assert.equal(target.prepare('PRAGMA foreign_key_check').get(), undefined)
  } finally {
    backup.close()
    current.close()
    target.close()
  }
})
