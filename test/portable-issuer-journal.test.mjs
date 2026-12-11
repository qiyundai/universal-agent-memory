import assert from 'node:assert/strict'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { appendIssuerRevision, readIssuerChanges } from '../scripts/portable-issuer-journal.mjs'

const reset = { error: 'cursor_reset_required' }

async function testDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'uam-issuer-journal-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

function withDatabase(file, action) {
  const db = new DatabaseSync(file)
  try {
    return action(db)
  } finally {
    db.close()
  }
}

function change(record_id, revision) {
  return { record_id, revision }
}

test('reopens a durable cursor and drains its frozen window before reading later revisions', async (t) => {
  const directory = await testDirectory(t)
  const issuer = join(directory, 'issuer.sqlite')
  const checkpoint = join(directory, 'follower.sqlite')
  const first = withDatabase(issuer, (db) => {
    const empty = readIssuerChanges(db)
    assert.equal(typeof empty.cursor, 'string')
    assert.deepEqual(empty, { changes: [], cursor: empty.cursor, through: empty.cursor, has_more: false })
    appendIssuerRevision(db, 'derived:handbook', 1)
    appendIssuerRevision(db, 'derived:checklist', 1)
    appendIssuerRevision(db, 'derived:handbook', 2)
    const head = readIssuerChanges(db)
    assert.equal(typeof head.cursor, 'string')
    assert.deepEqual(head, { changes: [], cursor: head.cursor, through: head.cursor, has_more: false })
    const page = readIssuerChanges(db, { after: null, limit: 1 })
    assert.deepEqual(page.changes, [change('derived:handbook', 1)])
    assert.deepEqual(readIssuerChanges(db, { after: empty.cursor, limit: 1 }), page)
    assert.equal(page.through, head.cursor)
    assert.equal(page.has_more, true)
    return page
  })
  withDatabase(checkpoint, (db) => {
    db.exec('CREATE TABLE checkpoint(cursor TEXT NOT NULL, through_cursor TEXT NOT NULL) STRICT')
    db.prepare('INSERT INTO checkpoint VALUES (?, ?)').run(first.cursor, first.through)
  })
  withDatabase(issuer, (db) => {
    appendIssuerRevision(db, 'derived:checklist', 2)
    appendIssuerRevision(db, 'derived:checklist', 3)
  })
  const saved = withDatabase(checkpoint, (db) => db.prepare('SELECT cursor, through_cursor FROM checkpoint').get())
  withDatabase(issuer, (db) => {
    const second = readIssuerChanges(db, { after: saved.cursor, through: saved.through_cursor, limit: 1 })
    assert.deepEqual(second.changes, [change('derived:checklist', 1)])
    assert.equal(second.through, first.through)
    assert.equal(second.has_more, true)
    const last = readIssuerChanges(db, { after: second.cursor, through: second.through, limit: 1 })
    assert.deepEqual(last, {
      changes: [change('derived:handbook', 2)], cursor: first.through, through: first.through, has_more: false,
    })
    const next = readIssuerChanges(db, { after: last.cursor })
    assert.deepEqual(next.changes, [change('derived:checklist', 2), change('derived:checklist', 3)])
    assert.notEqual(next.cursor, first.through)
    assert.equal(next.has_more, false)
  })
})

test('serves at most 250 revisions in a page and resumes from the last returned change', () => {
  withDatabase(':memory:', (db) => {
    const id = 'derived:high-volume'
    db.exec('BEGIN IMMEDIATE')
    for (let revision = 1; revision <= 251; revision++) appendIssuerRevision(db, id, revision)
    db.exec('COMMIT')
    const first = readIssuerChanges(db, { after: null, limit: 250 })
    assert.deepEqual(first.changes, Array.from({ length: 250 }, (_, index) => change(id, index + 1)))
    assert.equal(first.has_more, true)
    assert.deepEqual(readIssuerChanges(db, { after: null, limit: 251 }), first)
    assert.deepEqual(readIssuerChanges(db, { after: null }), first)
    assert.throws(() => readIssuerChanges(db, { after: null, limit: 0 }), RangeError)
    assert.deepEqual(readIssuerChanges(db, { after: first.cursor, through: first.through, limit: 250 }), {
      changes: [change(id, 251)], cursor: first.through, through: first.through, has_more: false,
    })
  })
})

test('keeps the shared prefix valid and rejects sibling cursors at the same journal position', async (t) => {
  const directory = await testDirectory(t)
  const original = join(directory, 'original.sqlite')
  const fork = join(directory, 'fork.sqlite')
  const common = withDatabase(original, (db) => {
    appendIssuerRevision(db, 'derived:handbook', 1)
    return readIssuerChanges(db).cursor
  })
  await copyFile(original, fork)
  const originalHead = withDatabase(original, (db) => {
    appendIssuerRevision(db, 'derived:handbook', 2)
    return readIssuerChanges(db).cursor
  })
  const forkHead = withDatabase(fork, (db) => {
    appendIssuerRevision(db, 'derived:handbook', 2)
    return readIssuerChanges(db).cursor
  })
  assert.notEqual(originalHead, forkHead)

  for (const [file, own, sibling] of [[original, originalHead, forkHead], [fork, forkHead, originalHead]]) {
    withDatabase(file, (db) => {
      assert.deepEqual(readIssuerChanges(db, { after: common }), {
        changes: [change('derived:handbook', 2)], cursor: own, through: own, has_more: false,
      })
      assert.deepEqual(readIssuerChanges(db, { after: sibling }), reset)
      assert.deepEqual(readIssuerChanges(db, { after: common, through: sibling }), reset)
      assert.deepEqual(readIssuerChanges(db, { after: own, through: common }), reset)
      assert.deepEqual(readIssuerChanges(db, { through: own }), reset)
      assert.deepEqual(readIssuerChanges(db, { after: 'not-a-cursor' }), reset)
    })
  }
})

test('seeds native legacy artifacts once and leaves imported artifacts out of the issuer journal', () => {
  withDatabase(':memory:', (db) => {
    db.exec(`
      CREATE TABLE receiver_derived (id TEXT PRIMARY KEY, revision INTEGER NOT NULL) STRICT;
      CREATE TABLE receiver_derived_imports (derived_id TEXT PRIMARY KEY) STRICT;
      INSERT INTO receiver_derived VALUES ('derived:handbook', 3), ('derived:checklist', 1), ('derived:received', 2);
      INSERT INTO receiver_derived_imports VALUES ('derived:received');
    `)
    const head = readIssuerChanges(db)
    assert.deepEqual(head, { changes: [], cursor: head.cursor, through: head.cursor, has_more: false })
    const replay = readIssuerChanges(db, { after: null })
    assert.deepEqual(replay.changes.toSorted((a, b) => a.record_id.localeCompare(b.record_id)), [
      change('derived:checklist', 1), change('derived:handbook', 3),
    ])
    assert.deepEqual(readIssuerChanges(db, { after: null }), replay)

    db.exec('BEGIN IMMEDIATE')
    db.prepare('UPDATE receiver_derived SET revision = ? WHERE id = ?').run(4, 'derived:handbook')
    appendIssuerRevision(db, 'derived:handbook', 4)
    db.exec('COMMIT')
    const next = readIssuerChanges(db, { after: head.cursor })
    assert.deepEqual(next.changes, [change('derived:handbook', 4)])
    assert.equal(next.has_more, false)
  })
})
