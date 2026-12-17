import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { PortableReceiver } from '../scripts/portable-receiver.mjs'
import { openPublicationReconciler } from '../scripts/portable-signed-reconcile.mjs'
import { callPortablePublisher, openPortablePublisher } from '../scripts/portable-trial-fixture.mjs'

const endpoint = 'https://memory.test/mcp'
const groupedTool = 'read_memory_change_groups'

async function readEnvelope(response) {
  const body = await response.text()
  const wire = response.headers.get('content-type')?.includes('text/event-stream')
    ? body.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : body
  return JSON.parse(wire)
}

function success(envelope) {
  assert.equal(envelope.error, undefined)
  assert.equal(envelope.result?.isError, false)
  return envelope.result.structuredContent
}

async function readGroups({ fixture, worker }, groups, { client = fixture.clients.reader, latestPerRecord } = {}) {
  const response = await worker.fetch(endpoint, { method: 'POST',
    headers: { Authorization: `Bearer ${client.token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: groupedTool,
      arguments: { space_id: fixture.space, groups, latest_per_record: latestPerRecord } } }) })
  assert.equal(response.status, 200)
  const envelope = await readEnvelope(response)
  assert.equal(envelope.id, 1)
  return envelope
}

test('grouped source reads isolate reset or malformed peers and keep frozen page cutoffs', async (t) => {
  const publisher = await openPortablePublisher('.generated/build', undefined, { requestLimit: 200 })
  const directory = await mkdtemp(join(tmpdir(), 'uam-grouped-reader-'))
  t.after(async () => {
    await publisher.close()
    await rm(directory, { recursive: true, force: true })
  })
  const { fixture, worker } = publisher
  const owner = (tool, args) => callPortablePublisher(worker, fixture.clients.owner, tool, args)
  const create = (name) => owner('create_memory', { space_id: fixture.space, path: `grouped/${name}.md`,
    title: name, type: 'note', markdown: name })
  const edit = ({ id, revision }, markdown) =>
    owner('update_memory', { record_id: id, expected_revision: revision, patch: { markdown } })
  const head = () => owner('read_memory_changes', { space_id: fixture.space })
  const grouped = (groups, client) => readGroups(publisher, groups, { client })

  const busy = await create('retained-window')
  const peer = await create('fresh-window')
  const unrelated = await create('unrelated-tail')
  const reset = await create('isolated-reset')
  const anchor = (await head()).cursor
  const foreign = await callPortablePublisher(worker, fixture.clients.outsider, 'read_memory_changes', { space_id: fixture.privateSpace })
  const changedPeer = await edit(peer, 'The peer changes inside the initial shared head.')
  let busyRevision = busy.revision
  for (let index = 0; index < 42; index++) {
    const changed = await edit({ ...busy, revision: busyRevision }, 'Selected revision ' + (index + 2))
    assert.equal(changed.revision, ++busyRevision)
  }
  await edit(unrelated, 'A trailing notice outside both selected groups.')
  const through = (await head()).cursor

  const initial = success(await grouped([
    { record_ids: [busy.id, busy.id], after: anchor },
    { record_ids: [peer.id], after: anchor },
    { record_ids: [reset.id], after: foreign.cursor },
  ]))
  assert.deepEqual(Object.keys(initial), ['groups'])
  const [first, confirmedPeer, invalid] = initial.groups
  assert.equal(initial.groups.length, 3)
  assert.deepEqual(first.record_ids, [busy.id])
  assert.deepEqual(first.changes, Array.from({ length: 40 }, (_, index) => ({ record_id: busy.id, revision: index + 2 })))
  assert.equal(first.through, through)
  assert.notEqual(first.cursor, through)
  assert.equal(first.has_more, true)
  assert.deepEqual(confirmedPeer, { record_ids: [peer.id], changes: [{ record_id: peer.id, revision: changedPeer.revision }],
    cursor: through, through, has_more: false })
  assert.deepEqual(invalid, { record_ids: [reset.id], error: 'cursor_reset_required' })

  const newer = await edit({ ...peer, revision: changedPeer.revision }, 'The peer advances beyond the frozen head.')
  const newHead = (await head()).cursor
  assert.notEqual(newHead, through)
  const options = [{ recordIds: [busy.id], after: first.cursor, through }, { recordIds: [peer.id], after: through },
    { recordIds: [reset.id], after: foreign.cursor }]
  const raw = options.map(({ recordIds, after, through }) => ({ record_ids: recordIds, after, through }))
  const tail = success(await grouped(raw)).groups
  assert.deepEqual(tail, [
    { record_ids: [busy.id], changes: [busyRevision - 1, busyRevision].map((revision) => ({ record_id: busy.id, revision })),
      cursor: through, through, has_more: false },
    { record_ids: [peer.id], changes: [{ record_id: peer.id, revision: newer.revision }], cursor: newHead, through: newHead, has_more: false },
    { record_ids: [reset.id], error: 'cursor_reset_required' },
  ])

  const receiver = new PortableReceiver({ endpoint, spaceId: fixture.space, file: join(directory, 'receiver.sqlite'),
    token: fixture.clients.reader.token, async fetch(url, init) {
      const actual = await readEnvelope(await worker.fetch(url, init))
      const [valid, malformed, reset] = actual.result.structuredContent.groups
      actual.result.structuredContent.groups = [valid, { ...malformed, record_ids: [unrelated.id] }, reset]
      return new Response(JSON.stringify(actual), { headers: { 'Content-Type': 'application/json' } })
    } })
  assert.deepEqual(await receiver.readSourceChangeGroups(options), {
    pages: [tail[0], undefined, { error: 'cursor_reset_required' }],
  })

  const denied = await grouped([{ record_ids: [peer.id], after: through }], fixture.clients.outsider)
  assert.equal(denied.result?.isError, true)
  assert.equal(denied.result.structuredContent.code, 'not_found')
  assert.equal(denied.result.structuredContent.groups, undefined)

  for (const groups of [[], Array.from({ length: 9 }, (_, index) => ({
    record_ids: ['00000000-0000-4000-8000-' + String(index).padStart(12, '0')],
  })), [{ record_ids: Array(257).fill(busy.id) }], [{ record_ids: [busy.id] }, { record_ids: [busy.id, busy.id] }]]) {
    const rejected = await grouped(groups)
    assert.ok(rejected.error || rejected.result?.isError)
    assert.equal(rejected.result?.structuredContent?.groups, undefined)
  }
})

test('latest grouped mode orders kept notices and preserves deletions at the frozen cutoff', async (t) => {
  const publisher = await openPortablePublisher('.generated/build', undefined, { requestLimit: 200 })
  t.after(() => publisher.close())
  const { fixture, worker } = publisher
  const owner = (tool, args) => callPortablePublisher(worker, fixture.clients.owner, tool, args)
  const create = (name) => owner('create_memory', { space_id: fixture.space, path: `latest-grouped/${name}.md`,
    title: name, type: 'note', markdown: name })
  const edit = ({ id, revision }, markdown) =>
    owner('update_memory', { record_id: id, expected_revision: revision, patch: { markdown } })
  const readHead = async () => (await owner('read_memory_changes', { space_id: fixture.space })).cursor
  const anchor = await readHead()
  const notes = []
  for (let index = 0; index < 41; index++) notes.push(await create('selected-' + index))
  const [hot, deleted] = notes
  const second = await edit(hot, 'Intermediate source value.')
  const changed = await edit({ ...hot, revision: second.revision }, 'Newest source value inside the frozen window.')
  assert.equal(changed.revision, 3)
  const origin = 'http://localhost'
  const deletion = await worker.fetch(origin + '/vault/action', { method: 'POST', redirect: 'manual',
    headers: { Origin: origin, Cookie: `uam_trial=${fixture.clients.owner.token}` },
    body: new URLSearchParams({ intent: 'delete', record: deleted.id, space: fixture.space,
      revision: String(deleted.revision), confirmed: 'yes' }) })
  assert.equal(deletion.status, 303)
  const unrelated = await create('unselected-tail')
  const through = await readHead()
  const ids = notes.map(({ id }) => id).sort()
  const compact = async (groups) => {
    const page = success(await readGroups(publisher, groups, { latestPerRecord: true }))
    assert.equal(page.latest_per_record, true)
    return page.groups
  }
  const [first, reset] = await compact([{ record_ids: ids.toReversed(), after: anchor },
    { record_ids: [unrelated.id], after: 'unrecognized-cursor' }])
  assert.deepEqual(first.record_ids, ids)
  assert.deepEqual(first.changes, [...notes.slice(2).map(({ id }) => ({ record_id: id, revision: 1 })),
    { record_id: hot.id, revision: changed.revision }])
  assert.equal(first.changes.length, 40)
  assert.equal(first.through, through)
  assert.notEqual(first.cursor, through)
  assert.equal(first.has_more, true)
  assert.deepEqual(reset, { record_ids: [unrelated.id], error: 'cursor_reset_required' })

  const later = await edit({ ...hot, revision: changed.revision }, 'This edit arrives after the window is frozen.')
  const nextHead = await readHead()
  assert.notEqual(nextHead, through)
  const [last] = await compact([{ record_ids: ids, after: first.cursor, through }])
  assert.deepEqual(last, { record_ids: ids, changes: [{ record_id: deleted.id, revision: deleted.revision + 1 }],
    cursor: through, through, has_more: false })
  const [next] = await compact([{ record_ids: ids, after: last.cursor }])
  assert.deepEqual(next, { record_ids: ids, changes: [{ record_id: hot.id, revision: later.revision }],
    cursor: nextHead, through: nextHead, has_more: false })
  const [quiet] = await compact([{ record_ids: ids, after: nextHead }])
  assert.deepEqual(quiet, { record_ids: ids, changes: [], cursor: nextHead, through: nextHead, has_more: false })

  const rejected = await readGroups(publisher, [{ record_ids: ids, after: anchor }], { latestPerRecord: false })
  assert.ok(rejected.error || rejected.result?.isError)
  assert.equal(rejected.result?.structuredContent?.groups, undefined)
})

async function reconcilerFixture(t, count) {
  const directory = await mkdtemp(join(tmpdir(), 'uam-grouped-scheduler-'))
  const file = join(directory, 'publication.sqlite')
  const recordIds = Array.from({ length: count }, (_, index) => 'source-' + String(index).padStart(5, '0'))
  const source = { endpoint: 'http://127.0.0.1:1/mcp', spaceId: 'fixture-space' }
  const signing = { issuer: 'grouped-scheduler-fixture', ...generateKeyPairSync('ed25519') }
  const witnesses = [{ endpoint: 'http://127.0.0.1:2/checkpoint', token: 'fixture' }]
  const handles = []
  function open(receiver) {
    const handle = openPublicationReconciler({ file, source, signing, witnesses, recordIds,
      filterSourceChanges: true, receiver })
    handles.push(handle)
    return handle
  }
  function storage(action) {
    const db = new DatabaseSync(file)
    try {
      return action(db)
    } finally {
      db.close()
    }
  }
  await open({}).close()
  storage((db) => {
    const rows = db.prepare('SELECT record_ids FROM publication_feed_groups ORDER BY record_ids').all()
    const settle = db.prepare(`UPDATE publication_feed_groups SET initialized = 1, cursor = 'head-before', visited = ?
      WHERE record_ids = ?`)
    for (const [index, { record_ids }] of rows.entries()) settle.run(index + 1, record_ids)
    db.exec('UPDATE publication_work SET completed = requested')
  })
  t.after(async () => {
    await Promise.allSettled(handles.map((handle) => handle.close()))
    await rm(directory, { recursive: true, force: true })
  })
  const groups = () => storage((db) => db.prepare('SELECT * FROM publication_feed_groups ORDER BY record_ids').all())
  const pending = () => storage((db) => db.prepare('SELECT source_id FROM publication_work WHERE requested > completed ORDER BY source_id')
    .all().map(({ source_id }) => source_id))
  return { open, groups, pending }
}

function confirmedGroup(recordIds, cursor = 'head-after') {
  return { record_ids: recordIds, changes: [], cursor, through: cursor, has_more: false }
}

test('grouped polling limits logical pages to eight and resumes the deferred group first', async (t) => {
  const fixture = await reconcilerFixture(t, 2049)
  const initial = fixture.groups()
  assert.equal(initial.length, 9)
  const requests = []
  const receiver = { readSourceChangeGroups(groups) {
    requests.push(groups)
    return { pages: groups.map(({ recordIds }) => confirmedGroup(recordIds)) }
  } }
  const first = fixture.open(receiver)
  assert.equal((await first.run()).sourceComplete, false)
  assert.deepEqual(requests.map(({ length }) => length), [8])
  assert.deepEqual(requests[0].map(({ recordIds }) => JSON.stringify(recordIds)), initial.slice(0, 8).map(({ record_ids }) => record_ids))
  const partial = fixture.groups()
  assert.deepEqual(partial.slice(0, 8).map(({ cursor }) => cursor), Array(8).fill('head-after'))
  assert.deepEqual(partial[8], initial[8])
  await first.close()

  const second = fixture.open(receiver)
  await second.run()
  assert.deepEqual(requests.map(({ length }) => length), [8, 8])
  assert.deepEqual(requests[1][0], { recordIds: JSON.parse(initial[8].record_ids), after: 'head-before' })
  assert.ok(fixture.groups().every(({ cursor }) => cursor === 'head-after'))
  assert.deepEqual(fixture.pending(), [])
  await second.close()

  const quiet = await fixture.open(receiver).run()
  assert.equal(quiet.pages, 1)
  assert.equal(quiet.sourceComplete, true)
  assert.deepEqual(requests.map(({ length }) => length), [8, 8, 8])
})

test('a reset and malformed grouped reply do not block a valid peer or advance the malformed checkpoint', async (t) => {
  const fixture = await reconcilerFixture(t, 513)
  const before = fixture.groups()
  const reset = JSON.parse(before[2].record_ids)
  const single = []
  const handle = fixture.open({
    readSourceChangeGroups(groups) {
      assert.deepEqual(groups.map(({ recordIds }) => JSON.stringify(recordIds)), before.map(({ record_ids }) => record_ids))
      return { pages: [confirmedGroup(groups[0].recordIds), undefined, { error: 'cursor_reset_required' }] }
    },
    readSourceChanges(options) {
      single.push(options)
      return confirmedGroup(options.recordIds)
    },
  })
  const result = await handle.run()
  assert.equal(result.pages, 2)
  assert.equal(result.sourceComplete, false)
  assert.deepEqual(single, [{ recordIds: reset }])
  const after = fixture.groups()
  assert.deepEqual(after.map(({ cursor }) => cursor), ['head-after', 'head-before', 'head-after'])
  assert.deepEqual(after.map(({ through }) => through), [null, null, null])
  assert.deepEqual(fixture.pending(), reset)
})

test('a quiet first page cannot cover invalid, missing, reset, or moved peers in its batch', async (t) => {
  for (const kind of ['malformed', 'missing', 'reset', 'moved']) {
    await t.test(kind, async (scenario) => {
      const fixture = await reconcilerFixture(scenario, 257)
      const before = fixture.groups()
      const resetIds = JSON.parse(before[1].record_ids)
      const single = []
      const handle = fixture.open({
        readSourceChangeGroups([first, peer]) {
          const quiet = confirmedGroup(first.recordIds, 'head-before')
          const page = confirmedGroup(peer.recordIds, 'head-after')
          if (kind === 'malformed') return { pages: [quiet, { ...page, record_ids: ['wrong-scope'] }] }
          if (kind === 'missing') return { pages: [quiet, undefined] }
          if (kind === 'reset') return { pages: [quiet, { error: 'cursor_reset_required' }] }
          return { pages: [quiet, { ...page, changes: [{ record_id: peer.recordIds[0], revision: 2 }] }] }
        },
        readSourceChanges(options) {
          single.push(options)
          return confirmedGroup(options.recordIds)
        },
      })
      const result = await handle.run()
      const after = fixture.groups()
      assert.equal(after[0].cursor, 'head-before')
      if (kind === 'malformed' || kind === 'missing') {
        assert.equal(result.sourceComplete, false)
        assert.equal(result.pages, 1)
        assert.equal(after[1].cursor, 'head-before')
        assert.deepEqual(fixture.pending(), [])
      } else {
        assert.equal(result.sourceComplete, true)
        assert.equal(result.pages, 2)
        assert.equal(after[1].cursor, 'head-after')
        assert.deepEqual(fixture.pending(), resetIds)
      }
      assert.deepEqual(single, kind === 'reset' ? [{ recordIds: resetIds }] : [])
    })
  }
})
