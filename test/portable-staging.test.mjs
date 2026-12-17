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
const incomplete = { records: [], complete: false }
const noMatch = { records: [], complete: true }
const emulator = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1', cf: false, telemetry: { enabled: false },
  workers: [{
    name: 'portable-staging', ...memoryBundle(), compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'], bindings: { TRIAL_MODE: 'enabled' },
    ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 120, period: 60 } } },
  }],
}))

let worker
let database

before(async () => {
  worker = await emulator.getWorker('portable-staging')
  database = await emulator.getD1Database('DB', 'portable-staging')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const name of (await readdir(migrations)).sort()) {
    const sql = await readFile(new URL(name, migrations), 'utf8')
    await database.batch(sql.trim().split(/\r?\n\s*\r?\n/u).map((statement) => database.prepare(statement)))
  }
  await database.batch(fixtureSql(fixture).trim().split(/;\n/u).map((statement) => database.prepare(statement)))
})

after(() => emulator.dispose())

function byId(records) {
  return records.toSorted((a, b) => a.id.localeCompare(b.id))
}

async function seedNotes(prefix) {
  const notes = Array.from({ length: 43 }, (_, index) => ({
    id: randomUUID(), space_id: fixture.space, path: `staging/${prefix}-${index}.md`, title: 'Copied staging fixture',
    markdown: `The original note uses baselinecopy${index}.`, revision: 1, status: 'active',
  }))
  await database.batch(notes.map((note) => database.prepare(`
    INSERT INTO records (id, space_id, path, title, type, status, markdown, sources, revision, created_at, updated_at, writer_id)
    VALUES (?, ?, ?, ?, 'note', 'active', ?, '[]', 1, ?, ?, ?)
  `).bind(note.id, note.space_id, note.path, note.title, note.markdown, fixture.now, fixture.now, fixture.clients.owner.id)))
  return notes
}

function changedMarker(index) {
  return `pendingcorrection${index}`
}

async function editNotes(notes) {
  const revised = notes.map((note, index) => ({ ...note, revision: 2,
    markdown: `The corrected note uses ${changedMarker(index)}.\n\n${'π'.repeat(23_950)}`.padEnd(24_000, 'x'),
  }))
  assert.ok(revised.every(({ markdown }) => markdown.length === 24_000))
  await database.batch(revised.map((note) => database.prepare(`
    UPDATE records SET revision = ?, markdown = ? WHERE id = ?
  `).bind(note.revision, note.markdown, note.id)))
  return revised
}

async function editNote(note, markdown) {
  const revised = { ...note, revision: note.revision + 1, markdown }
  const changed = await database.prepare(`
    UPDATE records SET revision = ?, markdown = ? WHERE id = ? AND revision = ? RETURNING id
  `).bind(revised.revision, revised.markdown, revised.id, note.revision).first()
  assert.equal(changed?.id, revised.id)
  return revised
}

async function removeNote(note) {
  const reply = await worker.fetch(`${ownerOrigin}/vault/action`, {
    method: 'POST', redirect: 'manual',
    headers: { Origin: ownerOrigin, Cookie: `uam_trial=${fixture.clients.owner.token}` },
    body: new URLSearchParams({ intent: 'delete', record: note.id, space: fixture.space,
      revision: String(note.revision), confirmed: 'yes' }),
  })
  assert.equal(reply.status, 303, await reply.text())
}

async function readObservation(response) {
  const text = await response.text()
  const data = response.headers.get('Content-Type')?.includes('text/event-stream')
    ? text.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : text
  assert.ok(data, text)
  const content = JSON.parse(data).result?.structuredContent
  const checked = content?.checked_revisions ?? content
  return {
    bodies: checked?.records?.flatMap(({ record }) => record ? [{ id: record.id, revision: record.revision }] : []) ?? [],
    deferred: checked?.deferred_record_ids ?? [], errorCode: content?.code, changes: content?.changes, cursor: content?.cursor,
  }
}

async function receiverFixture(t, client) {
  const directory = await mkdtemp(join(tmpdir(), 'uam-portable-staging-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const calls = []
  let deferredAllowance
  const options = {
    endpoint, spaceId: fixture.space, token: fixture.clients[client].token, file: join(directory, 'receiver.sqlite'),
    fetch: async (input, init) => {
      const request = new Request(input, init)
      const { params } = await request.clone().json()
      const trace = { name: params.name, args: params.arguments, status: 0, bodies: [], deferred: [] }
      calls.push(trace)
      if (params.name === 'check_memory_revisions' && deferredAllowance !== undefined) {
        if (deferredAllowance === 0) {
          trace.status = 429
          return new Response(null, { status: 429, headers: { 'Retry-After': '60' } })
        }
        deferredAllowance--
      }
      const response = await worker.fetch(request)
      trace.status = response.status
      if (response.ok) Object.assign(trace, await readObservation(response.clone()))
      return response
    },
  }
  return {
    receiver: new PortableReceiver(options), options, calls,
    interruptDeferredReads() { deferredAllowance = 1 },
    resumeDeferredReads() { deferredAllowance = undefined },
  }
}

async function enrollCopies(t, prefix, client) {
  const original = await seedNotes(prefix)
  const connection = await receiverFixture(t, client)
  const { receiver } = connection
  assert.equal(await receiver.beginFollowing(), true)
  assert.deepEqual((await receiver.importRecords(original.map(({ id }) => id))).unavailable, [])
  assert.deepEqual(await receiver.searchCopiedNotes(changedMarker(0)), noMatch)
  return { ...connection, original }
}

async function interruptPage(connection) {
  const { receiver, calls, original } = connection
  const revised = await editNotes(original)
  calls.length = 0
  connection.interruptDeferredReads()
  assert.deepEqual(await receiver.searchCopiedNotes(changedMarker(0)), incomplete)
  const inline = calls.find(({ args }) => args.pipeline)
  assert.ok(inline?.bodies.length)
  const deferred = calls.filter(({ name }) => name === 'check_memory_revisions')
  assert.ok(deferred.length >= 2)
  assert.equal(deferred[0].status, 200)
  assert.ok(deferred[0].bodies.length)
  assert.equal(deferred[1].status, 429)
  assert.ok(inline.deferred.length > deferred[0].bodies.length)
  assert.deepEqual((await receiver.snapshot()).records, byId(original))
  assert.deepEqual((await new PortableReceiver(connection.options).snapshot()).records, byId(original))
  return { ...connection, original, revised, inlineBodies: inline.bodies, deferredBodies: deferred[0].bodies,
    committedCursor: calls[0].args.after, stagedWitness: deferred[0].args.witness }
}

test('resumes a rate-limited page across reopen without repeating fetched bodies and follows newer edits and tombstones', async (t) => {
  const interrupted = await interruptPage(await enrollCopies(t, 'resume', 'reader'))
  const { calls, options, revised, inlineBodies, deferredBodies } = interrupted
  const edited = revised.find(({ id }) => id === deferredBodies[0].id)
  const deleted = revised.find(({ id }) => id === inlineBodies[0].id)
  const followup = await editNote(edited, 'The latest source text uses verifiablecurrentlabel.')
  await removeNote(deleted)

  calls.length = 0
  interrupted.resumeDeferredReads()
  const reopened = new PortableReceiver(options)
  assert.deepEqual(await reopened.searchCopiedNotes('verifiablecurrentlabel'), { records: [followup], complete: true })
  assert.deepEqual(await reopened.searchCopiedNotes(changedMarker(revised.indexOf(edited))), noMatch)
  assert.deepEqual(await reopened.searchCopiedNotes(changedMarker(revised.indexOf(deleted))), noMatch)
  const expected = revised.filter(({ id }) => id !== deleted.id).map((note) => note.id === followup.id ? followup : note)
  assert.deepEqual((await reopened.snapshot()).records, byId(expected))

  const replayedBodies = calls.flatMap(({ bodies }) => bodies)
  const alreadyFetched = new Set([...inlineBodies, ...deferredBodies].map(({ id }) => id))
  assert.ok(replayedBodies.some(({ id, revision }) => id === followup.id && revision === 3))
  assert.ok(replayedBodies.some(({ id, revision }) => !alreadyFetched.has(id) && revision === 2))
  assert.deepEqual(replayedBodies.filter(({ id, revision }) => revision === 2 && alreadyFetched.has(id)), [])
})

test('a delayed staged response cannot overwrite a newer copy committed by another receiver of the same file',
  { timeout: 10_000 }, async (t) => {
    const interrupted = await interruptPage(await enrollCopies(t, 'overlap', 'reader'))
    const { options, revised } = interrupted
    interrupted.resumeDeferredReads()
    const captured = Promise.withResolvers()
    const release = Promise.withResolvers()
    const delayed = new PortableReceiver({ ...options, fetch: async (input, init) => {
      const response = await options.fetch(input, init)
      const { params } = JSON.parse(init.body)
      if (params.name === 'check_memory_revisions') {
        const { bodies } = await readObservation(response.clone())
        captured.resolve(bodies[0])
        await release.promise
      }
      return response
    } })

    const pending = delayed.searchCopiedNotes('pendingcorrection20')
    const concurrent = new PortableReceiver(options)
    let correction
    try {
      const olderBody = await Promise.race([
        captured.promise,
        pending.then(() => assert.fail('Expected a deferred revision check to remain pending.')),
      ])
      assert.equal(olderBody.revision, 2)
      const older = revised.find(({ id }) => id === olderBody.id)
      correction = await editNote(older, 'The later source text uses concurrentcorrection.')
      assert.deepEqual(await concurrent.searchCopiedNotes('concurrentcorrection'), { records: [correction], complete: true })
    } finally {
      release.resolve()
      await pending
    }

    assert.deepEqual(await pending, incomplete)
    const expected = revised.map((note) => note.id === correction.id ? correction : note)
    assert.deepEqual((await concurrent.snapshot()).records, byId(expected))
  })

test('a quiet response cannot complete a search after another receiver stages a newer page', { timeout: 10_000 }, async (t) => {
  const connection = await enrollCopies(t, 'quiet-overlap', 'reader')
  const { receiver, options, original, calls } = connection
  const captured = Promise.withResolvers()
  const release = Promise.withResolvers()
  let pauseNextFeed = true
  const delayed = new PortableReceiver({ ...options, fetch: async (input, init) => {
    const response = await options.fetch(input, init)
    const { params } = JSON.parse(init.body)
    if (pauseNextFeed && params.name === 'read_memory_changes') {
      pauseNextFeed = false
      captured.resolve(await readObservation(response.clone()))
      await release.promise
    }
    return response
  } })

  const pending = delayed.searchCopiedNotes('baselinecopy0')
  let interrupted
  try {
    const quiet = await Promise.race([
      captured.promise,
      pending.then(() => assert.fail('Expected a quiet journal response to remain pending.')),
    ])
    assert.deepEqual(quiet.changes, [])
    interrupted = await interruptPage(connection)
    assert.equal(quiet.cursor, interrupted.committedCursor)
  } finally {
    release.resolve()
    await pending
  }
  assert.deepEqual(await pending, incomplete)
  assert.deepEqual((await receiver.snapshot()).records, byId(original))

  const { revised, inlineBodies, deferredBodies } = interrupted
  const alreadyFetched = new Set([...inlineBodies, ...deferredBodies].map(({ id }) => id))
  calls.length = 0
  interrupted.resumeDeferredReads()
  assert.deepEqual(await receiver.searchCopiedNotes(changedMarker(0)), { records: [revised[0]], complete: true })
  assert.deepEqual(calls.flatMap(({ bodies }) => bodies).filter(({ id }) => alreadyFetched.has(id)), [])
})

test('revalidates the staged witness while the older committed cursor is still valid', async (t) => {
  const interrupted = await interruptPage(await enrollCopies(t, 'witness', 'reader'))
  const { calls, options, original, committedCursor, stagedWitness } = interrupted
  assert.equal(typeof committedCursor, 'string')
  assert.equal(typeof stagedWitness, 'string')
  assert.notEqual(stagedWitness, committedCursor)
  const changed = await database.prepare(`
    UPDATE changes SET portable_cursor = lower(hex(randomblob(16))) WHERE space_id = ? AND portable_cursor = ?
  `).bind(fixture.space, stagedWitness).run()
  assert.equal(changed.meta.changes, 1)

  calls.length = 0
  interrupted.resumeDeferredReads()
  const reopened = new PortableReceiver(options)
  assert.deepEqual(await reopened.searchCopiedNotes(changedMarker(0)), incomplete)
  assert.ok(calls.some(({ args, errorCode }) => errorCode === 'cursor_reset_required' &&
    (args.witness === stagedWitness || args.through === stagedWitness)))
  assert.ok(calls.every(({ bodies }) => bodies.length === 0))
  assert.deepEqual((await reopened.snapshot()).records, byId(original))
})

test('withholds staged progress after credential revocation and after restoration invalidates its publisher witness', async (t) => {
  const interrupted = await interruptPage(await enrollCopies(t, 'restore', 'claude'))
  const { calls, options, original } = interrupted
  const connection = fixture.clients.claude
  interrupted.resumeDeferredReads()

  await database.prepare('UPDATE connections SET revoked_at = ? WHERE id = ?').bind(fixture.now, connection.id).run()
  calls.length = 0
  const revoked = new PortableReceiver(options)
  assert.deepEqual(await revoked.searchCopiedNotes(changedMarker(0)), incomplete)
  assert.ok(calls.some(({ status }) => status === 401))
  assert.ok(calls.every(({ bodies }) => bodies.length === 0))
  assert.deepEqual((await revoked.snapshot()).records, byId(original))

  await database.prepare('UPDATE connections SET revoked_at = NULL WHERE id = ?').bind(connection.id).run()
  await database.prepare('UPDATE changes SET portable_cursor = lower(hex(randomblob(16))) WHERE space_id = ?')
    .bind(fixture.space).run()
  await database.prepare('UPDATE records SET revision = revision + 1 WHERE id = ?').bind(fixture.stateId).run()
  calls.length = 0
  const restored = new PortableReceiver(options)
  assert.deepEqual(await restored.searchCopiedNotes(changedMarker(0)), incomplete)
  assert.ok(calls.some(({ args }) => typeof args.witness === 'string'))
  assert.ok(calls.every(({ bodies }) => bodies.length === 0))
  assert.deepEqual((await restored.snapshot()).records, byId(original))
})
