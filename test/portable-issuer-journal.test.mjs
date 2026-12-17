import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { appendIssuerRevision, readIssuerChanges, watchIssuerChanges } from '../scripts/portable-issuer-journal.mjs'

const reset = { error: 'cursor_reset_required' }
const noSubscription = { error: 'subscription_not_found' }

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

test('scopes frozen issuer pages to membership at each write and preserves membership when a watch is retried', () => {
  withDatabase(':memory:', (db) => {
    const subscription = randomUUID()
    const access = { principal: 'receiver-a' }
    const tracked = 'derived:handbook'
    const late = 'derived:checklist'
    const pending = 'derived:pending'
    const unrelated = 'derived:unrelated'
    const watch = (record_ids, membership) => watchIssuerChanges(db, { subscription, record_ids, membership }, access)
    const read = (membership, options) => readIssuerChanges(db, { ...options, subscription, membership }, access)

    appendIssuerRevision(db, tracked, 1)
    appendIssuerRevision(db, late, 1)
    const initial = watch([tracked, pending])
    assert.equal(typeof initial.membership, 'string')
    assert.deepEqual(initial, {
      subscription, membership: initial.membership, revisions: [change(tracked, 1), change(pending, null)],
    })
    const start = read(initial.membership)
    assert.deepEqual(start, { changes: [], cursor: start.cursor, through: start.cursor, has_more: false })

    appendIssuerRevision(db, unrelated, 1)
    appendIssuerRevision(db, tracked, 2)
    appendIssuerRevision(db, late, 2)
    appendIssuerRevision(db, tracked, 3)
    appendIssuerRevision(db, unrelated, 2)
    const first = read(initial.membership, { after: start.cursor, limit: 1 })
    assert.deepEqual(first.changes, [change(tracked, 2)])
    assert.equal(first.has_more, true)

    appendIssuerRevision(db, late, 3)
    const expanded = watch([late], initial.membership)
    assert.notEqual(expanded.membership, initial.membership)
    assert.deepEqual(expanded, { subscription, membership: expanded.membership, revisions: [change(late, 3)] })
    appendIssuerRevision(db, tracked, 4)
    appendIssuerRevision(db, late, 4)
    appendIssuerRevision(db, pending, 1)
    appendIssuerRevision(db, unrelated, 3)
    const retried = watch([tracked, late, pending], initial.membership)
    assert.equal(retried.subscription, subscription)
    assert.equal(retried.membership, expanded.membership)
    assert.deepEqual(retried.revisions.toSorted((a, b) => a.record_id.localeCompare(b.record_id)), [
      change(late, 4), change(tracked, 4), change(pending, 1),
    ])
    assert.deepEqual(watch([tracked, pending]), {
      subscription, membership: expanded.membership, revisions: [change(tracked, 4), change(pending, 1)],
    })

    const frozenRequest = { after: first.cursor, through: first.through, limit: 1 }
    const frozen = read(initial.membership, frozenRequest)
    assert.deepEqual(frozen, {
      changes: [change(tracked, 3)], cursor: first.through, through: first.through, has_more: false,
    })
    assert.deepEqual(read(expanded.membership, frozenRequest), frozen)
    const previousMembership = read(initial.membership, { after: frozen.cursor })
    assert.deepEqual(previousMembership.changes, [change(tracked, 4), change(pending, 1)])
    const next = read(expanded.membership, { after: frozen.cursor })
    assert.deepEqual(next.changes, [change(tracked, 4), change(late, 4), change(pending, 1)])
    assert.equal(next.cursor, next.through)
    assert.equal(next.has_more, false)
    assert.deepEqual(read(expanded.membership, { after: null }).changes, [...first.changes, ...frozen.changes, ...next.changes])

    appendIssuerRevision(db, unrelated, 4)
    const skipped = read(expanded.membership, { after: next.cursor, limit: 1 })
    assert.notEqual(skipped.cursor, next.cursor)
    assert.deepEqual(skipped, { changes: [], cursor: skipped.cursor, through: skipped.cursor, has_more: false })
    assert.deepEqual(read(expanded.membership, { after: skipped.cursor }), skipped)
  })
})

test('binds issuer subscription cursors to the authorized scope and rejects sibling journal lineages', async (t) => {
  const directory = await testDirectory(t)
  const original = join(directory, 'issuer.sqlite')
  const fork = join(directory, 'fork.sqlite')
  const beforeWatch = join(directory, 'before-watch.sqlite')
  const recordId = 'derived:handbook'
  const first = randomUUID()
  const second = randomUUID()
  const missing = randomUUID()
  const access = { principal: 'receiver-a' }
  const otherAccess = { principal: 'receiver-b' }
  const watch = (db, subscription) => watchIssuerChanges(db, { subscription, record_ids: [recordId] }, access)
  const read = (db, subscription, membership, options) => readIssuerChanges(db, { ...options, subscription, membership }, access)
  withDatabase(original, (db) => appendIssuerRevision(db, recordId, 1))
  await copyFile(original, beforeWatch)
  const { shared, membership } = withDatabase(original, (db) => {
    const firstWatch = watch(db, first)
    const secondWatch = watch(db, second)
    assert.deepEqual(firstWatch.revisions, [change(recordId, 1)])
    assert.deepEqual(secondWatch.revisions, [change(recordId, 1)])
    assert.deepEqual(watchIssuerChanges(db, { subscription: first, record_ids: [recordId] }, otherAccess), noSubscription)
    const firstHead = read(db, first, firstWatch.membership).cursor
    const secondHead = read(db, second, secondWatch.membership).cursor
    const unscopedHead = readIssuerChanges(db).cursor
    assert.equal(new Set([firstHead, secondHead, unscopedHead]).size, 3)

    const firstRequest = { after: firstHead, subscription: first, membership: firstWatch.membership }
    assert.deepEqual(read(db, missing, firstWatch.membership, { after: firstHead }), noSubscription)
    assert.deepEqual(readIssuerChanges(db, firstRequest, otherAccess), noSubscription)
    assert.deepEqual(readIssuerChanges(db, firstRequest), noSubscription)
    assert.deepEqual(readIssuerChanges(db, { after: null }, access), noSubscription)
    assert.deepEqual(readIssuerChanges(db, { after: firstHead, subscription: first }, access), reset)
    assert.deepEqual(read(db, first, secondWatch.membership, { after: firstHead }), reset)
    assert.deepEqual(read(db, second, secondWatch.membership, { after: firstHead }), reset)
    assert.deepEqual(read(db, first, firstWatch.membership, { after: firstHead, through: secondHead }), reset)
    assert.deepEqual(read(db, first, firstWatch.membership, { after: unscopedHead }), reset)
    assert.deepEqual(readIssuerChanges(db, { after: firstHead }), reset)
    return { shared: firstHead, membership: firstWatch.membership }
  })
  await copyFile(original, fork)
  const newerMembership = withDatabase(original, (db) => {
    const expanded = watchIssuerChanges(db, { subscription: first, membership, record_ids: ['derived:late'] }, access)
    assert.notEqual(expanded.membership, membership)
    assert.deepEqual(read(db, first, expanded.membership, { after: shared }), {
      changes: [], cursor: shared, through: shared, has_more: false,
    })
    return expanded.membership
  })
  withDatabase(fork, (db) => {
    assert.deepEqual(read(db, first, membership, { after: shared }), {
      changes: [], cursor: shared, through: shared, has_more: false,
    })
    assert.deepEqual(read(db, first, newerMembership, { after: shared }), reset)
    assert.deepEqual(watchIssuerChanges(db, {
      subscription: first, membership: newerMembership, record_ids: ['derived:late'],
    }, access), reset)
    assert.equal(watch(db, first).membership, membership)
  })
  withDatabase(beforeWatch, (db) => {
    assert.deepEqual(read(db, first, membership, { after: shared }), noSubscription)
    const recreated = watch(db, first)
    assert.deepEqual(recreated.revisions, [change(recordId, 1)])
    assert.deepEqual(read(db, first, recreated.membership, { after: shared }), reset)
  })

  const createBranch = (file) => withDatabase(file, (db) => {
    appendIssuerRevision(db, recordId, 2)
    const page = read(db, first, membership, { after: shared })
    assert.deepEqual(page, { changes: [change(recordId, 2)], cursor: page.cursor, through: page.cursor, has_more: false })
    return page.cursor
  })
  const originalHead = createBranch(original)
  const forkHead = createBranch(fork)
  assert.notEqual(originalHead, forkHead)
  for (const [file, sibling] of [[original, forkHead], [fork, originalHead]]) {
    withDatabase(file, (db) => {
      assert.deepEqual(read(db, first, membership, { after: sibling }), reset)
      assert.deepEqual(read(db, first, membership, { after: shared, through: sibling }), reset)
    })
  }
})

test('registers at most 250 unique issuer watch IDs atomically', () => {
  withDatabase(':memory:', (db) => {
    const subscription = randomUUID()
    const access = { principal: 'receiver-a' }
    const valid = Array.from({ length: 250 }, (_, index) => `derived:watch-${String(index).padStart(3, '0')}`)
    for (const record_ids of [[], [valid[0], valid[0]], [...valid, 'derived:too-many']]) {
      assert.throws(() => watchIssuerChanges(db, { subscription, record_ids }, access), TypeError)
      assert.deepEqual(readIssuerChanges(db, { subscription, after: null }, access), noSubscription)
    }
    assert.throws(() => watchIssuerChanges(db, { subscription: 'not-a-uuid', record_ids: valid }, access), TypeError)
    assert.throws(() => watchIssuerChanges(db, { subscription, record_ids: valid }), TypeError)
    const accepted = watchIssuerChanges(db, { subscription, record_ids: valid }, access)
    assert.equal(accepted.subscription, subscription)
    assert.equal(typeof accepted.membership, 'string')
    assert.deepEqual(accepted.revisions, valid.map((id) => change(id, null)))
  })
})
