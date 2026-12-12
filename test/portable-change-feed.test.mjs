import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from '../scripts/bundle.mjs'
import { fixtureSql, makeFixture } from '../scripts/fixture.mjs'
import { PortableReceiver } from '../scripts/portable-receiver.mjs'

const fixture = makeFixture()
const endpoint = 'https://memory.test/mcp'
const ownerOrigin = 'http://localhost'
const noMatch = { records: [], complete: true }
const incomplete = { records: [], complete: false }
const emulator = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1', cf: false, telemetry: { enabled: false },
  workers: [{
    name: 'portable-feed', ...memoryBundle(), compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'], bindings: { TRIAL_MODE: 'enabled' },
    ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 120, period: 60 } } },
  }],
}))

let worker
let database
let requestId = 0

before(async () => {
  worker = await emulator.getWorker('portable-feed')
  database = await emulator.getD1Database('DB', 'portable-feed')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const entry of (await readdir(migrations)).sort()) {
    const sql = await readFile(new URL(entry, migrations), 'utf8')
    await database.batch(sql.trim().split(/\r?\n\s*\r?\n/).map((statement) => database.prepare(statement)))
  }
  await database.batch(fixtureSql(fixture).trim().split(/;\n/).map((statement) => database.prepare(statement)))
})

after(() => emulator.dispose())

async function call(name, args, client = 'reader') {
  const id = ++requestId
  const reply = await worker.fetch(endpoint, {
    method: 'POST', headers: {
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${fixture.clients[client].token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  })
  const body = await reply.text()
  assert.equal(reply.status, 200, body)
  const data = reply.headers.get('Content-Type')?.includes('text/event-stream')
    ? body.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : body
  assert.ok(data, body)
  const envelope = JSON.parse(data)
  assert.equal(envelope.id, id)
  assert.equal(envelope.error, undefined, JSON.stringify(envelope.error))
  return envelope.result
}

function success(result) {
  assert.equal(result.isError, false, JSON.stringify(result.structuredContent))
  return result.structuredContent
}

async function create(path, markdown, client = 'owner') {
  return success(await call('create_memory', {
    space_id: fixture.clients[client].scope, path: `portable-feed/${path}.md`, title: 'Portable feed fixture',
    type: 'note', markdown,
  }, client))
}

async function update(record, markdown) {
  return success(await call('update_memory', {
    record_id: record.id, expected_revision: record.revision, patch: { markdown },
  }, 'owner'))
}

async function ownerAction(intent, record, fields = {}) {
  const reply = await worker.fetch(`${ownerOrigin}/vault/action`, {
    method: 'POST', redirect: 'manual',
    headers: { Origin: ownerOrigin, Cookie: `uam_trial=${fixture.clients.owner.token}` },
    body: new URLSearchParams({ intent, record: record.id, space: record.space_id, revision: String(record.revision), ...fields }),
  })
  assert.equal(reply.status, 303, await reply.text())
}

function readChanges(args = {}, client = 'reader') {
  return call('read_memory_changes', { space_id: fixture.space, ...args }, client)
}

function portableRecord({ id, space_id, path, title, markdown, revision, status }) {
  return { id, space_id, path, title, markdown, revision, status }
}

function hit(record) {
  return { records: [portableRecord(record)], complete: true }
}

async function receiverFixture(t, client = 'reader', serve = (request) => worker.fetch(request)) {
  const directory = await mkdtemp(join(tmpdir(), 'uam-portable-feed-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const calls = []
  const options = {
    endpoint, spaceId: fixture.space, token: fixture.clients[client].token, file: join(directory, 'receiver.sqlite'),
    fetch: async (input, init) => {
      const request = new Request(input, init)
      const rpc = await request.clone().json()
      calls.push(rpc.params)
      return serve(request, rpc)
    },
  }
  return { options, calls, receiver: new PortableReceiver(options) }
}

test('pages a frozen metadata window and rejects cursors from a different scope or position', async () => {
  const start = success(await readChanges())
  assert.equal(typeof start.cursor, 'string')
  assert.ok(start.cursor.length)
  assert.deepEqual(start, { changes: [], cursor: start.cursor, through: start.cursor, has_more: false })
  const replay = success(await readChanges({ after: null, limit: 1 }))
  assert.deepEqual(replay.changes, [{ record_id: fixture.stateId, revision: 1 }])
  assert.equal(replay.through, start.cursor)

  const first = await create('first', 'First in this authorized window.')
  await create('other-scope', 'Visible exclusively in another space.', 'outsider')
  const second = await create('second', 'Second in this authorized window.')
  const pageOne = success(await readChanges({ after: start.cursor, limit: 1 }))
  assert.deepEqual(pageOne.changes, [{ record_id: first.id, revision: 1 }])
  assert.equal(pageOne.has_more, true)
  assert.notEqual(pageOne.cursor, pageOne.through)

  const later = await update(first, 'The same record gets another revision beyond the frozen window.')
  const pageTwo = success(await readChanges({ after: pageOne.cursor, through: pageOne.through, limit: 1 }))
  assert.deepEqual(pageTwo, {
    changes: [{ record_id: second.id, revision: 1 }], cursor: pageOne.through, through: pageOne.through, has_more: false,
  })
  const next = success(await readChanges({ after: pageTwo.cursor }))
  assert.deepEqual(next.changes, [{ record_id: later.id, revision: 2 }])
  assert.deepEqual(success(await readChanges({ after: next.cursor })), {
    changes: [], cursor: next.cursor, through: next.cursor, has_more: false,
  })

  const foreign = success(await readChanges({ space_id: fixture.privateSpace }, 'outsider'))
  for (const args of [{ after: foreign.cursor }, { after: `${next.cursor}-tampered` },
    { after: next.cursor, through: start.cursor }]) {
    const error = await readChanges(args)
    assert.equal(error.isError, true)
    assert.equal(error.structuredContent.code, 'cursor_reset_required')
    assert.equal(error.structuredContent.cursor, undefined)
    assert.equal(error.structuredContent.changes, undefined)
  }
  const denied = await readChanges({ space_id: fixture.privateSpace, after: foreign.cursor })
  assert.equal(denied.isError, true)
  assert.equal(denied.structuredContent.code, 'not_found')
  assert.equal(denied.structuredContent.cursor, undefined)

  const check = success(await call('check_memory_revisions', {
    space_id: fixture.space, record_ids: [later.id], known_revisions: [{ record_id: later.id, revision: 2 }],
    include_cursor: true,
  }))
  assert.deepEqual(check, { records: [{ record_id: later.id, status: 'available', revision: 2 }], cursor: next.cursor })
})

test('revalidates pre-enrollment copies and searches fresh edits without fetching unrelated records', async (t) => {
  const original = await create('search', 'Use the meltwindow calibration for this model.')
  const unrelated = await create('retained', 'Unrelated spectrum calibration settings.')
  const { receiver, options, calls } = await receiverFixture(t)
  assert.deepEqual((await receiver.importRecords([original.id, unrelated.id])).unavailable, [])
  const beforeFollowing = await update(original, 'Use the firstlight calibration for this model.')

  calls.length = 0
  assert.equal(await receiver.beginFollowing(), true)
  assert.deepEqual(await receiver.searchCopiedNotes('firstlight'), hit(beforeFollowing))
  const revalidation = calls.find(({ name, arguments: args }) => name === 'check_memory_revisions' &&
    args.include_cursor === true && args.known_revisions.length === 0)
  assert.deepEqual(new Set(revalidation?.arguments.record_ids), new Set([original.id, unrelated.id]))
  assert.deepEqual(await receiver.searchCopiedNotes('meltwindow'), noMatch)

  const corrected = await update(beforeFollowing, 'Use the honeycomb calibration for this model.')
  await create('unimported', 'The other model uses the same honeycomb calibration.')
  calls.length = 0
  const reopened = new PortableReceiver(options)
  assert.deepEqual(await reopened.searchCopiedNotes('honeycomb'), hit(corrected))
  assert.equal(calls[0].name, 'read_memory_changes')
  const checks = calls.filter(({ name }) => name === 'check_memory_revisions')
  assert.ok(checks.length)
  assert.deepEqual([...new Set(checks.flatMap(({ arguments: args }) => args.record_ids))], [corrected.id])
  assert.deepEqual((await reopened.snapshot()).records.sort((a, b) => a.id.localeCompare(b.id)),
    [portableRecord(corrected), portableRecord(unrelated)].sort((a, b) => a.id.localeCompare(b.id)))
  assert.deepEqual(await reopened.searchCopiedNotes('firstlight'), noMatch)
  assert.deepEqual(await reopened.searchCopiedNotes('spectrum'), hit(unrelated))
  assert.equal(await reopened.beginFollowing(), true)
  assert.deepEqual(await reopened.searchCopiedNotes('honeycomb'), hit(corrected))
})

test('withholds legacy copies when recovery prunes their history or changes a body without increasing its revision', async (t) => {
  const removed = await create('legacy-removed', 'The former trail leads to aldergrove.')
  const divergent = await create('legacy-divergent', 'The former path ends at limestone.')
  const retained = await create('legacy-retained', 'The existing beacon is still visible.')
  const deletedCopy = await receiverFixture(t)
  const divergentCopy = await receiverFixture(t)
  assert.deepEqual((await deletedCopy.receiver.importRecords([removed.id, retained.id])).unavailable, [])
  assert.deepEqual((await divergentCopy.receiver.importRecords([divergent.id])).unavailable, [])

  await ownerAction('delete', removed, { confirmed: 'yes' })
  await database.batch([
    database.prepare('DELETE FROM revisions WHERE record_id = ? AND revision = ?').bind(divergent.id, divergent.revision),
    database.prepare('UPDATE records SET markdown = ? WHERE id = ?').bind('The restored path ends at sandstone.', divergent.id),
    database.prepare('DELETE FROM changes WHERE record_id IN (?, ?)').bind(removed.id, divergent.id),
  ])

  assert.equal(await deletedCopy.receiver.beginFollowing(), true)
  assert.deepEqual(await deletedCopy.receiver.searchCopiedNotes('aldergrove'), noMatch)
  assert.deepEqual(await deletedCopy.receiver.searchCopiedNotes('beacon'), hit(retained))
  assert.equal(await divergentCopy.receiver.beginFollowing(), true)
  const quarantined = new PortableReceiver(divergentCopy.options)
  assert.deepEqual(await quarantined.searchCopiedNotes('limestone'), noMatch)
  assert.deepEqual(await quarantined.searchCopiedNotes('sandstone'), noMatch)
  assert.deepEqual(await quarantined.recall([divergent.id]), {
    records: [], unavailable: [{ record_id: divergent.id, reason: 'invalid_source_response' }],
  })
})

test('keeps the checkpoint retryable after a malformed revision response and removes archived and deleted matches', async (t) => {
  const note = await create('interrupted', 'Glacier is the current label.')
  const retained = await create('retained-tombstone', 'The nearby glen keeps its own label.')
  let malformedRevisionResponse
  const { receiver, options, calls } = await receiverFixture(t, 'reader', (request, rpc) => {
    if (malformedRevisionResponse && rpc.params.name === 'check_memory_revisions') {
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { structuredContent: malformedRevisionResponse } })
    }
    return worker.fetch(request)
  })
  assert.equal(await receiver.beginFollowing(), true)
  assert.deepEqual((await receiver.importRecords([note.id, retained.id])).unavailable, [])
  assert.deepEqual(await receiver.searchCopiedNotes('glacier'), hit(note))

  const corrected = await update(note, 'Icefield is the current label.')
  malformedRevisionResponse = {
    records: [{ record_id: corrected.id, status: 'available', revision: corrected.revision,
      record: { ...portableRecord(corrected), id: retained.id } }],
    cursor: success(await readChanges()).cursor,
  }
  calls.length = 0
  assert.deepEqual(await receiver.searchCopiedNotes('glacier'), incomplete)
  const failedFeed = calls.find(({ name }) => name === 'read_memory_changes')
  assert.equal(typeof failedFeed.arguments.after, 'string')
  assert.equal((await receiver.snapshot()).records.find(({ id }) => id === note.id).revision, note.revision)

  calls.length = 0
  malformedRevisionResponse = undefined
  const reopened = new PortableReceiver(options)
  assert.deepEqual(await reopened.searchCopiedNotes('icefield'), hit(corrected))
  const resumedFeed = calls.find(({ name }) => name === 'read_memory_changes')
  assert.equal(resumedFeed.arguments.after, failedFeed.arguments.after)

  await ownerAction('archive', corrected)
  assert.deepEqual(await reopened.searchCopiedNotes('icefield'), noMatch)
  await ownerAction('restore', { ...corrected, revision: corrected.revision + 1 }, { previous: String(corrected.revision) })
  const restored = { ...corrected, revision: corrected.revision + 2 }
  assert.deepEqual(await reopened.searchCopiedNotes('icefield'), hit(restored))
  await ownerAction('delete', restored, { confirmed: 'yes' })
  assert.deepEqual(await reopened.searchCopiedNotes('icefield'), noMatch)
  assert.deepEqual(await reopened.searchCopiedNotes('glen'), hit(retained))
})

test('does not rewind a checkpoint when a newer search commits while a revision response is pending', { timeout: 10_000 }, async (t) => {
  const note = await create('overlap', 'The first marker is reservoir.')
  const captured = Promise.withResolvers()
  const release = Promise.withResolvers()
  let pauseNextRevisionResponse = false
  const { receiver, options, calls } = await receiverFixture(t, 'reader', async (request, rpc) => {
    const reply = await worker.fetch(request)
    if (pauseNextRevisionResponse && rpc.params.name === 'check_memory_revisions') {
      pauseNextRevisionResponse = false
      captured.resolve(reply.clone())
      await release.promise
    }
    return reply
  })
  assert.equal(await receiver.beginFollowing(), true)
  assert.deepEqual((await receiver.importRecords([note.id])).unavailable, [])
  assert.deepEqual(await receiver.searchCopiedNotes('reservoir'), hit(note))

  const older = await update(note, 'The next marker is tidalpool.')
  pauseNextRevisionResponse = true
  const pending = receiver.searchCopiedNotes('tidalpool')
  const parallel = new PortableReceiver(options)
  let newest
  try {
    const reply = await Promise.race([
      captured.promise,
      pending.then(() => assert.fail('Expected the older revision response to remain pending.')),
    ])
    assert.match(await reply.text(), /tidalpool/u)
    newest = await update(older, 'The latest marker is saltmarsh.')
    assert.deepEqual(await parallel.searchCopiedNotes('saltmarsh'), hit(newest))
  } finally {
    release.resolve()
    await pending
  }
  assert.deepEqual(await pending, noMatch)

  const head = success(await readChanges())
  calls.length = 0
  assert.deepEqual(await parallel.searchCopiedNotes('saltmarsh'), hit(newest))
  assert.equal(calls[0].arguments.after, head.cursor)
})

test('withholds search matches through publisher outage, source cursor reset, and credential revocation', async (t) => {
  const note = await create('unavailable', 'The fixed label is penumbra.')
  let offline = false
  const { receiver, options, calls } = await receiverFixture(t, 'claude', (request) => {
    if (offline) return new Response(null, { status: 503 })
    return worker.fetch(request)
  })
  assert.equal(await receiver.beginFollowing(), true)
  assert.deepEqual((await receiver.importRecords([note.id])).unavailable, [])
  assert.deepEqual(await receiver.searchCopiedNotes('penumbra'), hit(note))

  offline = true
  assert.deepEqual(await new PortableReceiver(options).searchCopiedNotes('penumbra'), incomplete)
  offline = false
  assert.deepEqual(await receiver.searchCopiedNotes('penumbra'), hit(note))

  const preexisting = await receiverFixture(t, 'claude')
  assert.deepEqual((await preexisting.receiver.importRecords([note.id])).unavailable, [])
  assert.equal(await preexisting.receiver.beginFollowing(), true)
  preexisting.calls.length = 0
  calls.length = 0
  await database.prepare('UPDATE changes SET portable_cursor = lower(hex(randomblob(16))) WHERE space_id = ?')
    .bind(fixture.space).run()
  await create('new-lineage', 'Later unrelated work cannot validate the previous source lineage.')
  const reopened = new PortableReceiver(options)
  assert.deepEqual(await reopened.searchCopiedNotes('penumbra'), incomplete)
  assert.equal(typeof calls[0].arguments.after, 'string')
  assert.equal((await readChanges({ after: calls[0].arguments.after })).structuredContent.code, 'cursor_reset_required')
  assert.deepEqual(await new PortableReceiver(preexisting.options).searchCopiedNotes('penumbra'), incomplete)
  const preexistingWitness = preexisting.calls.find(({ arguments: args }) => typeof args.witness === 'string')
  assert.ok(preexistingWitness)

  const renewed = await receiverFixture(t, 'claude')
  assert.equal(await renewed.receiver.beginFollowing(), true)
  assert.deepEqual((await renewed.receiver.importRecords([note.id])).unavailable, [])
  assert.deepEqual(await renewed.receiver.searchCopiedNotes('penumbra'), hit(note))
  await database.prepare('UPDATE connections SET revoked_at = ? WHERE id = ?')
    .bind(fixture.now, fixture.clients.claude.id).run()
  assert.deepEqual(await new PortableReceiver(renewed.options).searchCopiedNotes('penumbra'), incomplete)
})
