import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openPublicationReconciler } from '../scripts/portable-signed-reconcile.mjs'

const head = 'checkpoint-before'
const nextHead = 'checkpoint-after'

function emptyPage(recordIds, cursor) {
  return { record_ids: recordIds, changes: [], cursor, through: cursor, has_more: false }
}

async function createFixture(t, count = 257) {
  const directory = await mkdtemp(join(tmpdir(), 'uam-quiet-feed-'))
  const file = join(directory, 'publication.sqlite')
  const recordIds = Array.from({ length: count }, (_, index) => 'source-' + String(index).padStart(5, '0'))
  const source = { endpoint: 'http://127.0.0.1:1/mcp', spaceId: 'fixture-space' }
  const signing = { issuer: 'fixture-quiet-feed', ...generateKeyPairSync('ed25519') }
  const witnesses = [{ endpoint: 'http://127.0.0.1:2/checkpoint', token: 'fixture' }]
  const handles = []

  function open(read, selection = recordIds) {
    const requests = []
    const handle = openPublicationReconciler({ file, source, signing, witnesses, recordIds: selection, filterSourceChanges: true,
      receiver: { readSourceChanges(options) {
        requests.push(options)
        return read(options, requests.length)
      } } })
    handles.push(handle)
    return { handle, requests }
  }

  function storage(action, readOnly = true) {
    const db = new DatabaseSync(file, { readOnly })
    try {
      return action(db)
    } finally {
      db.close()
    }
  }

  function snapshot() {
    return storage((db) => ({
      groups: db.prepare('SELECT * FROM publication_feed_groups ORDER BY record_ids').all().map((row) => ({ ...row })),
      feed: { ...db.prepare('SELECT * FROM publication_feed WHERE singleton = 1').get() },
      pending: db.prepare('SELECT source_id FROM publication_work WHERE requested > completed ORDER BY source_id').all()
        .map(({ source_id }) => source_id),
    }))
  }

  function seed(groupState = () => [head, null]) {
    storage((db) => {
      const groups = db.prepare('SELECT record_ids FROM publication_feed_groups ORDER BY record_ids').all()
      const write = db.prepare(`UPDATE publication_feed_groups SET initialized = 1, cursor = ?, through = ?, visited = ?
        WHERE record_ids = ?`)
      for (const [index, group] of groups.entries()) write.run(...groupState(index), index + 1, group.record_ids)
      db.exec("UPDATE publication_feed SET initialized = 1, cursor = 'legacy-only'; UPDATE publication_work SET completed = requested")
    }, false)
    return snapshot().groups
  }

  t.after(async () => {
    await Promise.allSettled(handles.map((handle) => handle.close()))
    await rm(directory, { recursive: true, force: true })
  })
  await open(() => undefined).handle.close()
  return { open, storage, snapshot, seed, recordIds }
}

test('one quiet read covers initialized groups sharing the confirmed checkpoint', async (t) => {
  const fixture = await createFixture(t)
  const groups = fixture.seed()
  const before = fixture.snapshot()
  const opened = fixture.open(({ recordIds }) => emptyPage(recordIds, head))
  const result = await opened.handle.run()

  assert.equal(opened.requests.length, 1)
  assert.deepEqual(opened.requests, [{ after: head, recordIds: JSON.parse(groups[0].record_ids) }])
  assert.equal(result.pages, 1)
  assert.equal(result.sourceComplete, true)
  const after = fixture.snapshot()
  assert.deepEqual(after.groups, [{ ...groups[0], visited: groups[1].visited + 1 }, groups[1]])
  assert.deepEqual(after.feed, before.feed)
  assert.deepEqual(after.pending, [])
})

test('different or frozen group checkpoints require reading each group', async (t) => {
  for (const { name, state } of [
    { name: 'different cursor', state: (index) => [index ? nextHead : head, null] },
    { name: 'frozen range', state: (index) => [head, index ? nextHead : null] },
    { name: 'empty journal', state: () => [null, null] },
  ]) {
    await t.test(name, async (scenario) => {
      const fixture = await createFixture(scenario)
      const groups = fixture.seed(state)
      const opened = fixture.open(({ after, through, recordIds }) => emptyPage(recordIds, through ?? after))
      assert.equal((await opened.handle.run()).sourceComplete, true)
      assert.deepEqual(opened.requests.slice(0, 2).map(({ recordIds }) => JSON.stringify(recordIds)), groups.map(({ record_ids }) => record_ids))
      const after = fixture.snapshot()
      assert.ok(after.groups.every(({ visited }, index) => visited > groups[index].visited))
      assert.equal(after.feed.cursor, 'legacy-only')
      assert.deepEqual(after.pending, [])
    })
  }
})

test('an invalid empty probe cannot skip its peer', async (t) => {
  for (const { name, invalidate } of [
    { name: 'wrong echo', invalidate: (page) => ({ ...page, record_ids: page.record_ids.toReversed() }) },
    { name: 'mismatched window', invalidate: (page) => ({ ...page, cursor: nextHead }) },
    { name: 'empty continuation', invalidate: (page) => ({ ...page, has_more: true }) },
  ]) {
    await t.test(name, async (scenario) => {
      const fixture = await createFixture(scenario)
      const groups = fixture.seed()
      const opened = fixture.open(({ recordIds }, index) => {
        const page = emptyPage(recordIds, head)
        return index === 1 ? invalidate(page) : page
      })
      const result = await opened.handle.run()
      assert.equal(result.sourceComplete, false)
      assert.equal(result.pages, 1)
      assert.deepEqual(opened.requests.map(({ recordIds }) => JSON.stringify(recordIds)), groups.map(({ record_ids }) => record_ids))
      const after = fixture.snapshot()
      assert.ok(after.groups.every(({ initialized, cursor, through }) => initialized === 1 && cursor === head && through === null))
      assert.deepEqual(after.pending, [])
    })
  }
})

test('a new head advances only the probe group and the next group enqueues its own notice', async (t) => {
  const fixture = await createFixture(t)
  const groups = fixture.seed()
  let betweenReads
  const opened = fixture.open(({ recordIds }, index) => {
    const page = emptyPage(recordIds, nextHead)
    if (index === 1) return page
    betweenReads = fixture.snapshot()
    return { ...page, changes: [{ record_id: recordIds[0], revision: 2 }] }
  })
  const result = await opened.handle.run()

  assert.equal(result.pages, 2)
  assert.equal(result.sourceComplete, true)
  assert.equal(betweenReads.groups[0].cursor, nextHead)
  assert.deepEqual(betweenReads.groups[1], groups[1])
  assert.deepEqual(betweenReads.pending, [])
  const after = fixture.snapshot()
  assert.ok(after.groups.every(({ cursor }) => cursor === nextHead))
  assert.deepEqual(after.pending, [fixture.recordIds.at(-1)])
  assert.equal(after.feed.cursor, 'legacy-only')
})

test('a typed cursor reset reanchors only that group', async (t) => {
  const fixture = await createFixture(t)
  fixture.seed()
  fixture.storage((db) => db.exec('UPDATE publication_feed_groups SET visited = 3 - visited'), false)
  const groups = fixture.snapshot().groups
  let resetState
  const opened = fixture.open(({ after, recordIds }, index) => {
    if (index === 1) return { error: 'cursor_reset_required' }
    if (index === 2) resetState = fixture.snapshot()
    return emptyPage(recordIds, after ?? nextHead)
  })
  assert.equal((await opened.handle.run()).sourceComplete, true)

  const [primary, reset] = groups.map(({ record_ids }) => JSON.parse(record_ids))
  assert.deepEqual(opened.requests, [
    { recordIds: reset, after: head },
    { recordIds: primary, after: head },
    { recordIds: reset },
  ])
  assert.deepEqual(resetState.groups[0], groups[0])
  assert.deepEqual(resetState.groups[1], { ...groups[1], initialized: 0, cursor: null, through: null, visited: groups[0].visited + 1 })
  const after = fixture.snapshot()
  assert.deepEqual(after.groups.map(({ cursor }) => cursor), [head, nextHead])
  assert.deepEqual(after.pending, reset)
  assert.equal(after.feed.cursor, 'legacy-only')
})

test('a concurrent advance of a peer invalidates the held common-checkpoint proof', async (t) => {
  const fixture = await createFixture(t)
  const groups = fixture.seed()
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const opened = fixture.open(async ({ after, recordIds }, index) => {
    if (index === 1) {
      entered.resolve()
      await release.promise
    }
    return emptyPage(recordIds, after)
  })
  const run = opened.handle.run()
  void run.catch(() => {})
  try {
    await Promise.race([entered.promise, run.then(() => assert.fail('The first probe finished before being held.'))])
    fixture.storage((db) => {
      db.prepare('UPDATE publication_feed_groups SET cursor = ?, visited = 3 WHERE record_ids = ?').run(nextHead, groups[1].record_ids)
    }, false)
  } finally {
    release.resolve()
  }

  assert.equal((await run).sourceComplete, true)
  assert.deepEqual(opened.requests.map(({ after }) => after), [head, nextHead])
  assert.equal(fixture.snapshot().groups[1].cursor, nextHead)
})

test('a held probe cannot change restored group state after an A-to-B-to-A selection change', async (t) => {
  const fixture = await createFixture(t)
  const groups = fixture.seed()
  const original = fixture.snapshot()
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let atFreshRequest
  const opened = fixture.open(async ({ after, recordIds }, index) => {
    if (index === 1) {
      entered.resolve()
      await release.promise
    } else {
      atFreshRequest ??= fixture.snapshot()
    }
    return emptyPage(recordIds, after ?? nextHead)
  })
  const run = opened.handle.run()
  void run.catch(() => {})
  let restored
  try {
    await Promise.race([entered.promise, run.then(() => assert.fail('The stale probe was not held.'))])
    await fixture.open(() => undefined, [...fixture.recordIds.slice(0, -1), 'source-alternate']).handle.close()
    await fixture.open(() => undefined).handle.close()
    fixture.storage((db) => db.exec('UPDATE publication_work SET completed = requested'), false)
    restored = fixture.snapshot()
    assert.equal(restored.feed.selection, original.feed.selection)
    assert.equal(restored.feed.selection_generation, original.feed.selection_generation + 2)
    assert.deepEqual(restored.groups[0], groups[0])
    assert.deepEqual(restored.groups[1], { ...groups[1], initialized: 0, cursor: null, through: null, visited: 0 })
  } finally {
    release.resolve()
  }

  assert.equal((await run).sourceComplete, true)
  assert.deepEqual(atFreshRequest, restored)
  assert.ok(opened.requests.length >= 3)
  assert.deepEqual(fixture.snapshot().groups.map(({ cursor }) => cursor), [head, nextHead])
})

test('a changed head reaches more than eight groups across restart', async (t) => {
  const fixture = await createFixture(t, 2049)
  const groups = fixture.seed()
  assert.equal(groups.length, 9)
  const quiet = fixture.open(({ recordIds }) => emptyPage(recordIds, head))
  assert.equal((await quiet.handle.run()).sourceComplete, true)
  assert.equal(quiet.requests.length, 1)
  await quiet.handle.close()

  const changed = fixture.open(({ recordIds }) => emptyPage(recordIds, nextHead))
  assert.equal((await changed.handle.run()).sourceComplete, false)
  assert.deepEqual(changed.requests.map(({ recordIds }) => JSON.stringify(recordIds)), groups.slice(1).map(({ record_ids }) => record_ids))
  assert.deepEqual(fixture.snapshot().groups.map(({ cursor }) => cursor), [head, ...Array(8).fill(nextHead)])
  await changed.handle.close()

  const reopened = fixture.open(({ recordIds }) => emptyPage(recordIds, nextHead))
  await reopened.handle.run()
  assert.deepEqual(reopened.requests[0], { recordIds: JSON.parse(groups[0].record_ids), after: head })
  const covered = fixture.snapshot()
  assert.ok(covered.groups.every(({ cursor }) => cursor === nextHead))
  assert.deepEqual(covered.pending, [])
  await reopened.handle.close()

  const quietAgain = fixture.open(({ recordIds }) => emptyPage(recordIds, nextHead))
  assert.equal((await quietAgain.handle.run()).sourceComplete, true)
  assert.equal(quietAgain.requests.length, 1)
  const after = fixture.snapshot()
  const probed = JSON.stringify(quietAgain.requests[0].recordIds)
  assert.deepEqual(after.groups.filter(({ record_ids }) => record_ids !== probed), covered.groups.filter(({ record_ids }) => record_ids !== probed))
})
