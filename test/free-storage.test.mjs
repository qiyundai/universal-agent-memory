import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { fixtureSql, makeFixture } from '../scripts/fixture.mjs'
import { createRecoveryDatabase } from '../scripts/recovery-format.mjs'

const storageMigration = '0014_free_storage.sql'
const timestamp = '2026-12-09T11:00:00.000Z'

function setup(migration = storageMigration) {
  const db = createRecoveryDatabase(migration)
  const fixture = makeFixture()
  db.exec(fixtureSql(fixture))
  db.prepare("INSERT INTO vault_entitlements VALUES (?, 'free', 1500000000, 5000, 3, 30, 3000)").run(fixture.vault)
  return { db, fixture }
}

function usage(db, vault) {
  return db.prepare(`SELECT vault_id, content_bytes, change_bytes, retained_records, retained_revisions, active_records
    FROM free_vault_storage WHERE vault_id = ?`).get(vault)
}

function checkUsage(db, vault) {
  const measured = db.prepare('SELECT * FROM recomputed_vault_storage WHERE vault_id = ?').get(vault)
  assert.deepEqual(usage(db, vault), measured)
  return measured
}

function addNote(db, fixture, markdown, status = 'archived') {
  const id = randomUUID()
  db.prepare(`INSERT INTO records (id, space_id, path, title, type, status, markdown, sources,
    revision, created_at, updated_at, writer_id) VALUES (?, ?, ?, 'A note', 'note', ?, ?, '[]', 1, ?, ?, ?)`)
    .run(id, fixture.space, `${id}.md`, status, markdown, timestamp, timestamp, fixture.clients.owner.id)
  return id
}

function reviseNote(db, id, markdown) {
  db.prepare('UPDATE records SET markdown = ?, revision = revision + 1 WHERE id = ?').run(markdown, id)
}

test('backfills retained Unicode content, staged imports, histories and change logs before enforcing Free limits', () => {
  const { db, fixture } = setup('0013_evidence_materialization.sql')
  try {
    const record = addNote(db, fixture, 'Fictional 😀\0漢字')
    reviseNote(db, record, 'Another revision')
    addStagedEntry(db, fixture, 'Unpublished 秘密 draft')
    db.exec(readFileSync(new URL(`../migrations/${storageMigration}`, import.meta.url), 'utf8'))
    const prior = checkUsage(db, fixture.vault)
    assert.ok(prior.retained_revisions > prior.retained_records)
    const unicode = 'Fictional 😀\0漢字'
    const history = db.prepare('SELECT bytes FROM retained_revision_storage WHERE record_id = ? AND revision = 1').get(record)
    assert.equal(history.bytes, 256 + Buffer.byteLength(`${record}.mdA note${unicode}[]`))
    const { content_bytes: contentBytes, change_bytes: changeBytes } = prior
    db.prepare('UPDATE free_vault_storage SET byte_limit = ? WHERE vault_id = ?').run(contentBytes + changeBytes, fixture.vault)
    assert.throws(() => addNote(db, fixture, 'Over the byte ceiling'), /uam_storage_quota/)
    assert.deepEqual(checkUsage(db, fixture.vault), prior)
    db.prepare('DELETE FROM revisions WHERE record_id = ? AND revision = 1').run(record)
    assert.equal(checkUsage(db, fixture.vault).content_bytes, contentBytes - history.bytes)
  } finally {
    db.close()
  }
})

test('bounds archived notes and revision writes atomically, allows deletion, and tracks a paid vault before downgrade', () => {
  const { db, fixture } = setup()
  try {
    const before = checkUsage(db, fixture.vault)
    db.prepare('UPDATE free_vault_storage SET record_limit = ?, revision_limit = ? WHERE vault_id = ?')
      .run(before.retained_records + 1, before.retained_revisions + 2, fixture.vault)
    const note = addNote(db, fixture, 'Retained archived note')
    assert.throws(() => addNote(db, fixture, 'Another archived note'), /uam_storage_quota/)
    reviseNote(db, note, 'Allowed revision')
    assert.throws(() => reviseNote(db, note, 'Blocked revision'), /uam_storage_quota/)
    assert.equal(db.prepare('SELECT markdown FROM records WHERE id = ?').get(note).markdown, 'Allowed revision')
    assert.equal(db.prepare('SELECT count(*) AS count FROM revisions WHERE record_id = ?').get(note).count, 2)
    const cap = checkUsage(db, fixture.vault)
    db.prepare('DELETE FROM records WHERE id = ?').run(note)
    const after = checkUsage(db, fixture.vault)
    assert.equal(after.content_bytes, before.content_bytes)
    assert.equal(after.change_bytes, cap.change_bytes)
    assert.equal(after.retained_records, before.retained_records)
    assert.equal(after.retained_revisions, before.retained_revisions)

    db.prepare("UPDATE vault_entitlements SET plan = 'personal' WHERE vault_id = ?").run(fixture.vault)
    addNote(db, fixture, 'Personal note one')
    const second = addNote(db, fixture, 'Personal note two')
    db.prepare("UPDATE vault_entitlements SET plan = 'free' WHERE vault_id = ?").run(fixture.vault)
    assert.equal(checkUsage(db, fixture.vault).retained_records, before.retained_records + 2)
    assert.throws(() => addNote(db, fixture, 'Denied after downgrade'), /uam_storage_quota/)
    db.prepare('DELETE FROM records WHERE id = ?').run(second)
    assert.equal(checkUsage(db, fixture.vault).retained_records, before.retained_records + 1)
  } finally {
    db.close()
  }
})

test('enforces the active note allowance without counting archived notes as active', () => {
  const { db, fixture } = setup()
  try {
    const before = checkUsage(db, fixture.vault)
    db.prepare('UPDATE vault_entitlements SET indexed_notes = ? WHERE vault_id = ?')
      .run(before.active_records + 1, fixture.vault)
    const active = addNote(db, fixture, 'Current note', 'active')
    const archived = addNote(db, fixture, 'Archived note')
    assert.throws(() => addNote(db, fixture, 'Too many active notes', 'active'), /uam_note_quota/)
    const restore = db.prepare("UPDATE records SET status = 'active', revision = revision + 1 WHERE id = ?")
    assert.throws(() => restore.run(archived), /uam_note_quota/)
    db.prepare("UPDATE records SET status = 'archived', revision = revision + 1 WHERE id = ?").run(active)
    restore.run(archived)
    assert.equal(checkUsage(db, fixture.vault).active_records, before.active_records + 1)
  } finally {
    db.close()
  }
})

function addStagedEntry(db, fixture, markdown) {
  const importId = randomUUID()
  db.prepare(`INSERT INTO portability_imports VALUES (?, ?, ?, 'markdown', 'staging', '[]', ?, ?)`)
    .run(importId, fixture.space, fixture.clients.owner.id, timestamp, timestamp)
  db.prepare(`INSERT INTO portability_import_entries VALUES (?, ?, 'draft.md', 'draft.md', 'Draft', ?, 'fixture', '[]')`)
    .run(importId, randomUUID(), markdown)
  return importId
}

test('charges staged note bytes until the entry or its entire import is deleted', () => {
  const { db, fixture } = setup()
  try {
    const before = checkUsage(db, fixture.vault)
    const first = addStagedEntry(db, fixture, 'Discarded preview')
    const second = addStagedEntry(db, fixture, 'Cascade-deleted preview')
    const full = checkUsage(db, fixture.vault)
    assert.ok(full.content_bytes > before.content_bytes)
    db.prepare('UPDATE free_vault_storage SET byte_limit = ? WHERE vault_id = ?')
      .run(full.content_bytes + full.change_bytes, fixture.vault)
    assert.throws(() => addStagedEntry(db, fixture, 'Over quota'), /uam_storage_quota/)
    db.prepare('DELETE FROM portability_import_entries WHERE import_id = ?').run(first)
    db.prepare('DELETE FROM portability_imports WHERE id = ?').run(second)
    assert.deepEqual(checkUsage(db, fixture.vault), before)
  } finally {
    db.close()
  }
})

test('admits one concurrent D1 writer for the final retained note slot', async () => {
  const fixture = makeFixture()
  const emulator = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1', cf: false, telemetry: { enabled: false }, workers: [{
      name: 'storage', modules: true, script: 'export default { fetch() { return new Response(null) } }',
      compatibilityDate: '2026-12-01', d1Databases: ['DB'],
    }],
  }))
  try {
    const db = await emulator.getD1Database('DB', 'storage')
    const migrations = new URL('../migrations/', import.meta.url)
    for (const name of (await readdir(migrations)).sort()) {
      const sql = await readFile(new URL(name, migrations), 'utf8')
      await db.batch(sql.trim().split(/\r?\n\s*\r?\n/).map((statement) => db.prepare(statement)))
    }
    await db.batch(fixtureSql(fixture).trim().split(/;\n/).map((sql) => db.prepare(sql)))
    await db.prepare("INSERT INTO vault_entitlements VALUES (?, 'free', 1500000000, 5000, 3, 30, 3000)").bind(fixture.vault).run()
    await db.prepare('UPDATE free_vault_storage SET record_limit = retained_records + 1 WHERE vault_id = ?').bind(fixture.vault).run()
    const contenders = Array.from({ length: 4 }, () => {
      const record = randomUUID()
      return db.prepare(`INSERT INTO records (id, space_id, path, title, type, status, markdown, sources,
        revision, created_at, updated_at, writer_id) VALUES (?, ?, ?, 'Concurrent note', 'note', 'archived', 'A note', '[]', 1, ?, ?, ?)`)
        .bind(record, fixture.space, `${record}.md`, timestamp, timestamp, fixture.clients.owner.id).run()
    })
    const results = await Promise.allSettled(contenders)
    assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1)
    for (const { status, reason } of results) {
      if (status === 'rejected') assert.match(reason.message, /uam_storage_quota/)
    }
    const actual = await db.prepare(`SELECT retained_records, record_limit FROM free_vault_storage WHERE vault_id = ?`)
      .bind(fixture.vault).first()
    assert.equal(actual.retained_records, actual.record_limit)
  } finally {
    await emulator.dispose()
  }
})
