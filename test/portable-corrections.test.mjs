import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from '../scripts/bundle.mjs'
import { fixtureSql, makeFixture } from '../scripts/fixture.mjs'
import { PortableReceiver } from '../scripts/portable-receiver.mjs'

const fixture = makeFixture()
const endpoint = 'https://memory.test/mcp'
const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
const original = 'Quartz 4.x can import an empty header incorrectly. Run the compatibility retry once after importing.'
const corrected = 'Quartz 4.2 needs the compatibility retry after importing an empty header. Quartz 4.3 fixed the import; skip the retry.'
const emulator = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1', cf: false, telemetry: { enabled: false }, workers: [{
    name: 'memory', ...memoryBundle(), compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'], bindings: { TRIAL_MODE: 'enabled' },
    ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 120, period: 60 } } },
  }],
}))

let worker
let database
let nextId = 1

before(async () => {
  worker = await emulator.getWorker('memory')
  database = await emulator.getD1Database('DB', 'memory')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const entry of (await readdir(migrations)).sort()) {
    const sql = await readFile(new URL(entry, migrations), 'utf8')
    await database.batch(sql.trim().split(/\r?\n\s*\r?\n/).map((statement) => database.prepare(statement)))
  }
  await database.batch(fixtureSql(fixture).trim().split(/;\n/).map((statement) => database.prepare(statement)))
})

after(() => emulator.dispose())

async function readEnvelope(reply) {
  const body = await reply.text()
  const payload = reply.headers.get('Content-Type')?.includes('text/event-stream')
    ? body.split('\n').find((line) => line.startsWith('data: ')).slice(6) : body
  return JSON.parse(payload)
}

async function call(client, name, parameters) {
  const id = nextId++
  const reply = await worker.fetch(endpoint, {
    method: 'POST', headers: { ...headers, Authorization: `Bearer ${fixture.clients[client].token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: parameters } }),
  })
  assert.equal(reply.status, 200, await reply.clone().text())
  const response = await readEnvelope(reply)
  assert.equal(response.id, id)
  return response
}

async function create(path, markdown, type = 'note') {
  const { result, error } = await call('owner', 'create_memory', {
    space_id: fixture.space, path, title: 'Quartz import guidance', type, markdown,
  })
  assert.equal(error, undefined)
  assert.equal(result.isError, false)
  return result.structuredContent
}

async function update(record, markdown) {
  const { result, error } = await call('owner', 'update_memory', {
    record_id: record.id, expected_revision: record.revision, patch: { markdown },
  })
  assert.equal(error, undefined)
  assert.equal(result.isError, false)
  return result.structuredContent
}

function portableRecord({ id, space_id, path, title, markdown, revision, status }) {
  return { id, space_id, path, title, markdown, revision, status }
}

async function receiverFixture(t, client, fetch) {
  const directory = await mkdtemp(join(tmpdir(), 'uam-portable-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'receiver.sqlite')
  const options = { file, endpoint, spaceId: fixture.space, token: fixture.clients[client].token, fetch }
  return { file, options, receiver: new PortableReceiver(options) }
}

function trackedFetch(calls, serve = (_, request) => worker.fetch(request)) {
  return async (input, init) => {
    const request = new Request(input, init)
    const rpc = await request.clone().json()
    if (rpc.method === 'tools/call') calls.push(rpc.params)
    return serve(rpc, request)
  }
}

test('checks only current revisions available in the reader’s authorized space', async () => {
  const proposed = await create('portability/proposed.md', 'A proposed future change.', 'decision')
  const absent = randomUUID()
  const recordIds = [fixture.stateId, fixture.privateId, fixture.otherId, proposed.id, absent]
  const scope = { space_id: fixture.space, record_ids: recordIds }
  const { result } = await call('reader', 'check_memory_revisions', scope)
  assert.equal(result.isError, false)
  const metadata = { records: [
    { record_id: fixture.stateId, status: 'available', revision: 1 },
    ...recordIds.slice(1).map((record_id) => ({ record_id, status: 'unavailable' })),
  ] }
  assert.deepEqual(result.structuredContent, metadata)
  const existing = await call('reader', 'read_memory', { record_id: fixture.stateId })
  const initial = await call('reader', 'check_memory_revisions', { ...scope, known_revisions: [] })
  assert.deepEqual(initial.result.structuredContent.records, [
    { ...metadata.records[0], record: portableRecord(existing.result.structuredContent) },
    ...metadata.records.slice(1),
  ])
  for (const revision of [1, 2]) {
    const checked = await call('reader', 'check_memory_revisions', {
      ...scope, known_revisions: [{ record_id: fixture.stateId, revision }],
    })
    assert.deepEqual(checked.result.structuredContent, metadata)
  }
  const denied = await call('reader', 'check_memory_revisions', { space_id: fixture.privateSpace, record_ids: [fixture.privateId] })
  assert.equal(denied.result.isError, true)
  assert.equal(denied.result.structuredContent.code, 'not_found')
  const batch = [fixture.stateId, ...Array.from({ length: 99 }, () => randomUUID())]
  const capacity = await call('reader', 'check_memory_revisions', { space_id: fixture.space, record_ids: batch })
  assert.deepEqual(capacity.result.structuredContent.records.map(({ record_id }) => record_id), batch)
  const oversize = await call('reader', 'check_memory_revisions', { space_id: fixture.space, record_ids: [...batch, randomUUID()] })
  assert.ok(oversize.error || oversize.result?.isError)
})

test('refreshes a separate persistent copy once and keeps unrelated Markdown unchanged', async (t) => {
  const workaround = await create('portability/quartz.md', original)
  const calls = []
  let sourceRecords
  const fetch = trackedFetch(calls, async (_, request) => {
    const reply = await worker.fetch(request)
    const { result } = await readEnvelope(reply.clone())
    sourceRecords = result.structuredContent.records
    return reply
  })
  const { file, options, receiver } = await receiverFixture(t, 'reader', fetch)
  const ids = [workaround.id, fixture.stateId]
  const scope = { space_id: fixture.space, record_ids: ids }
  const checkCall = (known_revisions) => ({ name: 'check_memory_revisions', arguments: { ...scope, known_revisions } })
  const imported = await receiver.importRecords(ids)
  assert.deepEqual(imported.unavailable, [])
  assert.equal(imported.records.find(({ id }) => id === workaround.id).markdown, original)
  assert.deepEqual(calls, [checkCall([])])
  const copied = await readFile(file)
  assert.equal(copied.subarray(0, 16).toString(), 'SQLite format 3\0')
  assert.equal(copied.includes(fixture.clients.reader.token), false)
  const before = await receiver.snapshot()
  assert.equal(before.endpoint, endpoint)
  assert.equal(before.space_id, fixture.space)
  assert.equal(before.records.find(({ id }) => id === workaround.id).revision, 1)

  const revised = await update(workaround, corrected)
  assert.equal(revised.id, workaround.id)
  assert.equal(revised.revision, 2)
  assert.deepEqual(await receiver.snapshot(), before)

  calls.length = 0
  const reopened = new PortableReceiver(options)
  const result = await reopened.recall(ids)
  assert.deepEqual(result.unavailable, [])
  const after = await reopened.snapshot()
  const fresh = after.records.find(({ id }) => id === workaround.id)
  assert.equal(fresh.markdown, corrected)
  assert.equal(fresh.revision, 2)
  assert.deepEqual(result.records.find(({ id }) => id === workaround.id), fresh)
  assert.deepEqual(after.records.find(({ id }) => id === fixture.stateId), before.records.find(({ id }) => id === fixture.stateId))
  assert.deepEqual(calls, [checkCall(ids.map((record_id) => ({ record_id, revision: 1 })))])
  assert.deepEqual(sourceRecords, [
    { record_id: workaround.id, status: 'available', revision: 2, record: portableRecord(revised) },
    { record_id: fixture.stateId, status: 'available', revision: 1 },
  ])

  calls.length = 0
  assert.deepEqual(await reopened.recall(ids), result)
  const known = [{ record_id: workaround.id, revision: 2 }, { record_id: fixture.stateId, revision: 1 }]
  assert.deepEqual(calls, [checkCall(known)])
  assert.deepEqual(sourceRecords, known.map((row) => ({ ...row, status: 'available' })))
})

test('withholds copied text when the source is offline, rolled back, archived, or revoked', async (t) => {
  const outdated = await create('portability/unsupported.md', original)
  const retained = await create('portability/retained.md', 'Unrelated import settings.')
  const calls = []
  let mode = 'live'
  let bodyRevision = 1
  const fetch = trackedFetch(calls, (rpc, request) => {
    if (mode === 'offline') throw new Error('Source offline')
    if (mode === 'replay' && rpc.params?.name === 'check_memory_revisions') {
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { structuredContent: {
        records: [{ record_id: outdated.id, status: 'available', revision: 1 }],
      } } })
    }
    if (mode === 'mismatched-body' && rpc.params?.name === 'check_memory_revisions') {
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { structuredContent: {
        records: [{ record_id: outdated.id, status: 'available', revision: 2,
          record: { ...portableRecord(outdated), revision: bodyRevision } }],
      } } })
    }
    return worker.fetch(request)
  })
  const { receiver } = await receiverFixture(t, 'claude', fetch)
  assert.deepEqual((await receiver.importRecords([outdated.id, retained.id])).unavailable, [])
  await update(outdated, corrected)

  mode = 'mismatched-body'
  for (bodyRevision of [1, 3]) {
    assert.deepEqual(await receiver.recall([outdated.id]), {
      records: [], unavailable: [{ record_id: outdated.id, reason: 'invalid_source_response' }],
    })
    assert.equal((await receiver.snapshot()).records.find(({ id }) => id === outdated.id).revision, 1)
  }

  mode = 'live'
  const current = await receiver.recall([outdated.id])
  assert.equal(current.records[0].revision, 2)

  calls.length = 0
  mode = 'replay'
  assert.deepEqual(await receiver.recall([outdated.id]), {
    records: [], unavailable: [{ record_id: outdated.id, reason: 'source_rollback' }],
  })
  assert.deepEqual(calls.map(({ name }) => name), ['check_memory_revisions'])

  mode = 'offline'
  assert.deepEqual(await receiver.recall([retained.id]), {
    records: [], unavailable: [{ record_id: retained.id, reason: 'source_unavailable' }],
  })

  mode = 'live'
  await database.prepare("UPDATE records SET status = 'archived', revision = revision + 1, updated_at = ? WHERE id = ?")
    .bind(new Date().toISOString(), outdated.id).run()
  const archived = await receiver.recall([outdated.id, retained.id])
  assert.deepEqual(archived.records.map(({ id }) => id), [retained.id])
  assert.deepEqual(archived.unavailable, [{ record_id: outdated.id, reason: 'source_unavailable' }])

  await database.prepare('UPDATE connections SET revoked_at = ? WHERE id = ?')
    .bind(new Date().toISOString(), fixture.clients.claude.id).run()
  assert.deepEqual(await receiver.recall([retained.id]), {
    records: [], unavailable: [{ record_id: retained.id, reason: 'source_unavailable' }],
  })
})

test('does not serve or persist an older response after another receiver commits a newer revision', { timeout: 10_000 }, async (t) => {
  const originalNote = await create('portability/overlapping-recalls.md', original)
  const captured = Promise.withResolvers()
  const release = Promise.withResolvers()
  let pause = false
  const fetch = trackedFetch([], async (rpc, request) => {
    const response = await worker.fetch(request)
    if (pause && rpc.params?.name === 'check_memory_revisions') {
      captured.resolve(response.clone())
      await release.promise
    }
    return response
  })
  const { receiver, options } = await receiverFixture(t, 'reader', fetch)
  assert.equal((await receiver.importRecords([originalNote.id])).records[0].revision, 1)
  const revisionTwo = await update(originalNote, corrected)
  const secondReceiver = new PortableReceiver({ ...options, fetch: trackedFetch([]) })

  pause = true
  const delayedRecall = receiver.recall([originalNote.id])
  let latest
  try {
    const response = await Promise.race([
      captured.promise,
      delayedRecall.then(() => assert.fail('Expected a pending publisher batch response.')),
    ])
    const { result } = await readEnvelope(response)
    assert.deepEqual(result.structuredContent.records, [
      { record_id: originalNote.id, status: 'available', revision: 2, record: portableRecord(revisionTwo) },
    ])
    const revisionThree = await update(revisionTwo, 'Quartz 4.4 adds native compatibility diagnostics.')
    const secondRecall = await secondReceiver.recall([originalNote.id])
    assert.deepEqual(secondRecall.unavailable, [])
    latest = secondRecall.records[0]
    assert.equal(latest.revision, 3)
    assert.equal(latest.markdown, revisionThree.markdown)
    assert.deepEqual((await secondReceiver.snapshot()).records, [latest])
  } finally {
    release.resolve()
    await delayedRecall
  }

  assert.deepEqual(await delayedRecall, {
    records: [], unavailable: [{ record_id: originalNote.id, reason: 'superseded_during_recall' }],
  })
  assert.deepEqual((await receiver.snapshot()).records, [latest])
})
