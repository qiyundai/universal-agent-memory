import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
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
const largeMarkdown = `${'π'.repeat(11_000)}${'x'.repeat(10_000)}`
const emulator = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1', cf: false, telemetry: { enabled: false },
  workers: [{
    name: 'portable-pipeline', ...memoryBundle(), compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'], bindings: { TRIAL_MODE: 'enabled' },
    ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 120, period: 60 } } },
  }],
}))

let worker
let database
let requestId = 0

before(async () => {
  worker = await emulator.getWorker('portable-pipeline')
  database = await emulator.getD1Database('DB', 'portable-pipeline')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const file of (await readdir(migrations)).sort()) {
    const sql = await readFile(new URL(file, migrations), 'utf8')
    await database.batch(sql.trim().split(/\r?\n\s*\r?\n/u).map((statement) => database.prepare(statement)))
  }
  await database.batch(fixtureSql(fixture).trim().split(/;\n/u).map((statement) => database.prepare(statement)))
})

after(() => emulator.dispose())

async function readEnvelope(reply) {
  const text = await reply.text()
  assert.equal(reply.status, 200, text)
  const data = reply.headers.get('Content-Type')?.includes('text/event-stream')
    ? text.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : text
  assert.ok(data, text)
  return JSON.parse(data)
}

async function call(name, args, client = 'reader') {
  const id = ++requestId
  const reply = await worker.fetch(endpoint, {
    method: 'POST', headers: {
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${fixture.clients[client].token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  })
  const envelope = await readEnvelope(reply)
  assert.equal(envelope.id, id)
  assert.equal(envelope.error, undefined, JSON.stringify(envelope.error))
  return envelope.result
}

function success(result) {
  assert.equal(result.isError, false, JSON.stringify(result.structuredContent))
  return result.structuredContent
}

function readChanges(args = {}, client = 'reader') {
  return call('read_memory_changes', { space_id: fixture.space, ...args }, client)
}

async function create(path, markdown) {
  return success(await call('create_memory', {
    space_id: fixture.space, path: `pipeline/${path}.md`, title: 'Portable pipeline fixture', type: 'note', markdown,
  }, 'owner'))
}

async function update(record, markdown) {
  return success(await call('update_memory', {
    record_id: record.id, expected_revision: record.revision, patch: { markdown },
  }, 'owner'))
}

async function ownerAction(intent, record) {
  const reply = await worker.fetch(`${ownerOrigin}/vault/action`, {
    method: 'POST', redirect: 'manual',
    headers: { Origin: ownerOrigin, Cookie: `uam_trial=${fixture.clients.owner.token}` },
    body: new URLSearchParams({ intent, record: record.id, space: fixture.space, revision: String(record.revision), confirmed: 'yes' }),
  })
  assert.equal(reply.status, 303, await reply.text())
}

function portableRecord({ id, space_id, path, title, markdown, revision, status }) {
  return { id, space_id, path, title, markdown, revision, status }
}

function pipeline(ids, knownRevisions, limit) {
  return { record_ids: ids, known_revisions: knownRevisions, ...(limit === undefined ? {} : { limit }) }
}

function known(ids, revision) {
  return ids.map((record_id) => ({ record_id, revision }))
}

async function seedNotes(prefix, count, markdown) {
  const notes = Array.from({ length: count }, (_, index) => portableRecord({
    id: randomUUID(), space_id: fixture.space, path: `pipeline/${prefix}-${index}.md`, title: 'Pipeline bulk fixture',
    revision: 1, status: 'active', markdown: markdown(index),
  }))
  await database.batch(notes.map((note) => database.prepare(`
    INSERT INTO records (id, space_id, path, title, type, status, markdown, sources, revision, created_at, updated_at, writer_id)
    VALUES (?, ?, ?, ?, 'note', 'active', ?, '[]', 1, ?, ?, ?)
  `).bind(note.id, note.space_id, note.path, note.title, note.markdown, fixture.now, fixture.now, fixture.clients.owner.id)))
  return notes
}

async function reviseNotes(notes, markdown) {
  const revised = notes.map((note, index) => ({ ...note, markdown: markdown(index), revision: note.revision + 1 }))
  await database.batch(revised.map((note) => database.prepare(`
    UPDATE records SET revision = ?, markdown = ? WHERE id = ?
  `).bind(note.revision, note.markdown, note.id)))
  return revised
}

async function receiverFixture(t, legacyPipeline) {
  const directory = await mkdtemp(join(tmpdir(), 'uam-portable-pipeline-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const calls = []
  const checks = []
  const options = {
    endpoint, spaceId: fixture.space, token: fixture.clients.reader.token, file: join(directory, 'receiver.sqlite'),
    fetch: async (input, init) => {
      const request = new Request(input, init)
      const rpc = await request.clone().json()
      calls.push(rpc.params)
      const { pipeline: requested, ...feedArgs } = rpc.params.arguments
      if (!requested) return worker.fetch(request)
      if (legacyPipeline === 'reject') {
        return Response.json({ jsonrpc: '2.0', id: rpc.id, error: { code: -32602, message: 'Invalid params' } })
      }
      if (legacyPipeline === 'ignore') {
        const earlierRpc = { ...rpc, params: { ...rpc.params, arguments: feedArgs } }
        return worker.fetch(new Request(request, { body: JSON.stringify(earlierRpc) }))
      }
      const reply = await worker.fetch(request)
      const result = (await readEnvelope(reply.clone())).result?.structuredContent?.checked_revisions
      if (result) checks.push(result)
      return reply
    },
  }
  return { calls, checks, options, receiver: new PortableReceiver(options) }
}

test('pipelines the next frozen metadata page with current revision bodies scoped to requested copies', async () => {
  const original = await create('frozen-current', 'The initially copied guidance.')
  const archived = await create('frozen-archived', 'Archived text must stay unavailable.')
  const deleted = await create('frozen-deleted', 'Deleted text must stay unavailable.')
  const start = success(await readChanges())
  const second = await update(original, 'The correction within the frozen bounds.')
  await ownerAction('archive', archived)
  await ownerAction('delete', deleted)
  const firstPage = success(await readChanges({ after: start.cursor, limit: 1 }))
  assert.deepEqual(firstPage.changes, [{ record_id: original.id, revision: 2 }])
  assert.equal(firstPage.has_more, true)
  assert.equal(firstPage.checked_revisions, undefined)

  const current = await update(second, 'The correction after the end of the frozen page window.')
  const head = success(await readChanges())
  const missing = randomUUID()
  const recordIds = [original.id, fixture.stateId, archived.id, deleted.id, fixture.privateId, fixture.otherId, missing]
  const args = { after: firstPage.cursor, through: firstPage.through, pipeline: pipeline(recordIds, known(recordIds, 1), 2) }
  const combined = success(await readChanges(args))
  assert.deepEqual(combined, {
    changes: [{ record_id: archived.id, revision: 2 }, { record_id: deleted.id, revision: 2 }],
    cursor: firstPage.through, through: firstPage.through, has_more: false,
    checked_revisions: {
      records: [
        { record_id: original.id, status: 'available', revision: 3, record: portableRecord(current) },
        { record_id: fixture.stateId, status: 'available', revision: 1 },
        ...recordIds.slice(2).map((record_id) => ({ record_id, status: 'unavailable' })),
      ],
      cursor: head.cursor, deferred_record_ids: [],
    },
  })
  assert.notEqual(combined.checked_revisions.cursor, combined.through)
  const next = success(await readChanges({ after: combined.cursor }))
  assert.deepEqual(next.changes, [{ record_id: original.id, revision: 3 }])

  const foreign = success(await readChanges({ space_id: fixture.privateSpace }, 'outsider'))
  const invalid = await readChanges({ ...args, through: foreign.cursor })
  assert.equal(invalid.isError, true)
  assert.equal(invalid.structuredContent.code, 'cursor_reset_required')
  assert.equal(invalid.structuredContent.checked_revisions, undefined)
  const denied = await readChanges({ ...args, space_id: fixture.privateSpace })
  assert.equal(denied.isError, true)
  assert.equal(denied.structuredContent.code, 'not_found')
  assert.equal(denied.structuredContent.checked_revisions, undefined)
})

test('limits journal metadata independently of the byte budget and delivers every deferred body on retry', async () => {
  const start = success(await readChanges())
  const copied = await seedNotes('budget', 25, () => 'Small stored version.')
  const revised = await reviseNotes(copied, (index) => `Revised body ${index}.\n\n${largeMarkdown}`)
  const copiedIds = revised.map(({ id }) => id)
  const head = success(await readChanges())
  const limited = success(await readChanges({ after: start.cursor, pipeline: pipeline([fixture.stateId, copiedIds[0]],
    known([fixture.stateId, copiedIds[0]], 1), 1) }))
  assert.deepEqual(limited.changes, [{ record_id: copiedIds[0], revision: 1 }])
  assert.equal(limited.has_more, true)
  assert.deepEqual(limited.checked_revisions, {
    records: [
      { record_id: fixture.stateId, status: 'available', revision: 1 },
      { record_id: copiedIds[0], status: 'available', revision: 2, record: revised[0] },
    ],
    cursor: head.cursor, deferred_record_ids: [],
  })

  let pending = [...copiedIds, fixture.stateId, fixture.privateId]
  const received = []
  while (pending.length) {
    const page = success(await readChanges({ after: head.cursor, pipeline: pipeline(pending, known(pending, 1)) }))
    assert.deepEqual(page.changes, [])
    const { records, cursor, deferred_record_ids: deferred } = page.checked_revisions
    assert.equal(cursor, head.cursor)
    assert.ok(records.length > 0)
    assert.equal(records.length + deferred.length, pending.length)
    assert.deepEqual(new Set([...records.map(({ record_id }) => record_id), ...deferred]), new Set(pending))
    if (pending.includes(fixture.stateId)) {
      assert.deepEqual(records.find(({ record_id }) => record_id === fixture.stateId), {
        record_id: fixture.stateId, status: 'available', revision: 1,
      })
      assert.deepEqual(records.find(({ record_id }) => record_id === fixture.privateId), {
        record_id: fixture.privateId, status: 'unavailable',
      })
      assert.ok(deferred.length > 0)
    }
    const bodies = records.flatMap(({ record }) => record ? [record] : [])
    assert.ok(bodies.reduce((bytes, record) => bytes + Buffer.byteLength(JSON.stringify(record)), 0) <= 512 * 1024)
    received.push(...bodies)
    pending = deferred
  }
  assert.deepEqual(received.sort((a, b) => a.id.localeCompare(b.id)), revised.toSorted((a, b) => a.id.localeCompare(b.id)))
})

test('syncs multiple pages and deferred bodies with fallback for legacy publishers that ignore or reject the pipeline', async (t) => {
  const copied = await seedNotes('receiver', 45, () => 'Previously indexed marker bluebell.')
  const ids = copied.map(({ id }) => id)
  const optimized = await receiverFixture(t)
  const permissiveLegacy = await receiverFixture(t, 'ignore')
  const strictLegacy = await receiverFixture(t, 'reject')
  const copies = [optimized, permissiveLegacy, strictLegacy]
  for (const { receiver, calls } of copies) {
    assert.equal(await receiver.beginFollowing(), true)
    assert.deepEqual((await receiver.importRecords(ids)).unavailable, [])
    assert.deepEqual(await receiver.searchCopiedNotes('burnished'), { records: [], complete: true })
    calls.length = 0
  }

  const revised = await reviseNotes(copied, (index) => `${index === copied.length - 1 ? 'burnished' : 'corrected'} marker.\n\n${largeMarkdown}`)
  const decoy = await create('unimported', 'Unimported note also mentions the burnished marker.')
  for (const { receiver, options } of copies) {
    const reopened = new PortableReceiver(options)
    assert.deepEqual(await reopened.searchCopiedNotes('burnished'), { records: [revised.at(-1)], complete: true })
    assert.deepEqual(await reopened.searchCopiedNotes('bluebell'), { records: [], complete: true })
    assert.deepEqual((await receiver.snapshot()).records, revised.toSorted((a, b) => a.id.localeCompare(b.id)))
  }

  const requestedPipelines = optimized.calls.filter(({ arguments: args }) => args.pipeline)
  assert.ok(requestedPipelines.length)
  const deferred = optimized.checks.flatMap(({ deferred_record_ids }) => deferred_record_ids)
  assert.ok(deferred.length)
  for (const { name, arguments: args } of requestedPipelines) {
    assert.equal(name, 'read_memory_changes')
    assert.equal(typeof args.after, 'string')
    assert.equal(typeof args.through, 'string')
    assert.ok(args.pipeline.limit > 40 && args.pipeline.limit <= 160)
    assert.ok(args.pipeline.record_ids.every((id) => ids.includes(id) && id !== decoy.id))
    assert.deepEqual(args.pipeline.known_revisions, known(args.pipeline.record_ids, 1))
  }
  const alreadyDelivered = optimized.checks.flatMap(({ records }) => records.filter(({ record }) => record).map(({ record_id }) => record_id))
  const requestedSeparately = optimized.calls.filter(({ name }) => name === 'check_memory_revisions')
    .flatMap(({ arguments: args }) => args.record_ids)
  assert.ok(deferred.every((id) => requestedSeparately.includes(id)))
  assert.ok(alreadyDelivered.every((id) => !requestedSeparately.includes(id)))
  for (const { calls } of [permissiveLegacy, strictLegacy]) {
    assert.ok(calls.some(({ arguments: args }) => args.pipeline))
    const legacyChecks = calls.filter(({ name }) => name === 'check_memory_revisions')
    assert.deepEqual(new Set(legacyChecks.flatMap(({ arguments: args }) => args.record_ids)), new Set(ids))
  }

  const strictProbe = strictLegacy.calls.findIndex(({ arguments: args }) => args.pipeline)
  const retry = strictLegacy.calls[strictProbe + 1]
  assert.equal(retry.name, 'read_memory_changes')
  assert.equal(retry.arguments.pipeline, undefined)
  for (const key of ['space_id', 'after', 'through', 'witness']) {
    assert.equal(retry.arguments[key], strictLegacy.calls[strictProbe].arguments[key])
  }
})
