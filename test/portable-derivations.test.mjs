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
fixture.clients.claude.access = 'read'
const endpoint = 'https://memory.test/mcp'
const emulator = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1', cf: false, telemetry: { enabled: false },
  workers: [{
    name: 'portable-derivations', ...memoryBundle(), compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'], bindings: { TRIAL_MODE: 'enabled' },
    ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 120, period: 60 } } },
  }],
}))

let worker
let database
let requestId = 0

before(async () => {
  worker = await emulator.getWorker('portable-derivations')
  database = await emulator.getD1Database('DB', 'portable-derivations')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const file of (await readdir(migrations)).sort()) {
    const sql = await readFile(new URL(file, migrations), 'utf8')
    await database.batch(sql.trim().split(/\r?\n\s*\r?\n/u).map((statement) => database.prepare(statement)))
  }
  await database.batch(fixtureSql(fixture).trim().split(/;\n/u).map((statement) => database.prepare(statement)))
})

after(() => emulator.dispose())

async function publisherResponse(name, args, client) {
  const id = ++requestId
  const reply = await worker.fetch(endpoint, {
    method: 'POST', headers: {
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${client.token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  })
  const text = await reply.text()
  assert.equal(reply.status, 200, text)
  const data = reply.headers.get('Content-Type')?.includes('text/event-stream')
    ? text.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : text
  const envelope = JSON.parse(data)
  assert.equal(envelope.id, id)
  return envelope
}

async function publisherCall(name, args, client = fixture.clients.owner) {
  const envelope = await publisherResponse(name, args, client)
  assert.equal(envelope.error, undefined, JSON.stringify(envelope.error))
  assert.equal(envelope.result.isError, false, JSON.stringify(envelope.result.structuredContent))
  return envelope.result.structuredContent
}

function create(path, markdown) {
  return publisherCall('create_memory', { space_id: fixture.space, path: `source/${path}.md`,
    title: 'Publisher documentation', type: 'note', markdown })
}

function update({ id, revision }, markdown) {
  return publisherCall('update_memory', { record_id: id, expected_revision: revision, patch: { markdown } })
}

function directRecord({ id, space_id, path, title, markdown, revision, status }) {
  return { id, space_id, path, title, markdown, revision, status }
}

function artifact(path, id) {
  return { path: `derived/${path}.md`, title: 'Local handbook', ...(id ? { id } : {}) }
}

async function receiverFixture(t, { client = 'reader', serve = (request) => worker.fetch(request) } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'uam-portable-derivations-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const options = { file: join(directory, 'receiver.sqlite'), endpoint, spaceId: fixture.space,
    token: fixture.clients[client].token, fetch: (input, init) => serve(new Request(input, init)) }
  return { receiver: new PortableReceiver(options), options }
}

async function expectSearch(receiver, query, records, complete = true) {
  const result = await receiver.searchCopiedNotes(query)
  const byId = (left, right) => left.id.localeCompare(right.id)
  assert.deepEqual(result.records.toSorted(byId), records.toSorted(byId))
  assert.equal(result.complete, complete)
}

async function expectUnavailable(receiver, ...records) {
  assert.deepEqual(await receiver.recall(records.map(({ id }) => id)), {
    records: [], unavailable: records.map(({ id }) => ({ record_id: id, reason: 'derived_unavailable' })),
  })
}

test('checks a bounded set of prior same-space witnesses with the current revision snapshot', async () => {
  const reader = fixture.clients.reader
  const space_id = fixture.space
  const first = await publisherCall('read_memory_changes', { space_id }, reader)
  const record = await create('compact-witnesses', 'An active note in the selected space.')
  const current = await publisherCall('read_memory_changes', { space_id }, reader)
  const foreign = await publisherCall('read_memory_changes', { space_id: fixture.privateSpace }, fixture.clients.outsider)
  const unknown = '0'.repeat(32)
  const args = { space_id, record_ids: [record.id], include_cursor: true }
  const rows = [{ record_id: record.id, status: 'available', revision: 1 }]
  const singular = await publisherCall('check_memory_revisions', { ...args, witness: first.cursor }, reader)
  assert.deepEqual(singular, { records: rows, cursor: current.cursor })

  const checked = await publisherCall('check_memory_revisions', { ...args, witness: first.cursor,
    witnesses: [current.cursor, foreign.cursor, unknown, first.cursor, current.cursor, 'malformed'] }, reader)
  assert.deepEqual(checked, { records: rows, cursor: current.cursor, verified_witnesses: [current.cursor, first.cursor] })
  const empty = await publisherCall('check_memory_revisions', { ...args, witnesses: [] }, reader)
  assert.deepEqual(empty, { records: rows, cursor: current.cursor, verified_witnesses: [] })
  const maximum = await publisherCall('check_memory_revisions', { ...args, witnesses: Array(100).fill(first.cursor) }, reader)
  assert.deepEqual(maximum.verified_witnesses, [first.cursor])

  const checkFailure = async (params, code) => {
    const { result } = await publisherResponse('check_memory_revisions', params, reader)
    assert.equal(result.isError, true)
    assert.equal(result.structuredContent.code, code)
    for (const field of ['records', 'cursor', 'verified_witnesses']) assert.equal(result.structuredContent[field], undefined)
  }
  await checkFailure({ ...args, witness: foreign.cursor, witnesses: [first.cursor] }, 'cursor_reset_required')
  await checkFailure({ ...args, include_cursor: false, witnesses: [first.cursor] }, 'cursor_reset_required')
  await checkFailure({ ...args, space_id: fixture.privateSpace, witnesses: [foreign.cursor] }, 'not_found')
  const oversized = await publisherResponse('check_memory_revisions', { ...args, witnesses: Array(101).fill(first.cursor) }, reader)
  assert.ok(oversized.error || oversized.result?.isError)
})

test('derivations track both publisher notes and exact parent revisions without suppressing same-text copies', async (t) => {
  const guide = await create('guide', 'Take the east bridge for the marshroute.')
  const policy = await create('policy', 'Use the bridge before daybreakscope.')
  const initialMarkdown = `Sharedsummary ${guide.markdown} ${policy.markdown}`
  const independent = await create('independent', initialMarkdown)
  const { receiver, options } = await receiverFixture(t)
  const imported = [guide, policy, independent].map(directRecord)
  assert.deepEqual(await receiver.importRecords(imported.map(({ id }) => id)), { records: imported, unavailable: [] })
  assert.deepEqual(await receiver.recall([guide.id]), { records: [imported[0]], unavailable: [] })
  await expectSearch(receiver, 'sharedsummary', [imported[2]])

  const renderHandbook = (suffix = '') => async ({ readCopiedNotes }) => {
    const inputs = await readCopiedNotes([guide.id, policy.id])
    return `Sharedsummary ${inputs.map(({ markdown }) => markdown).join(' ')}${suffix}`
  }
  const initial = await receiver.derive(artifact('handbook'), renderHandbook())
  assert.equal(typeof initial.id, 'string')
  assert.deepEqual(initial, { ...artifact('handbook'), id: initial.id, space_id: fixture.space,
    markdown: initialMarkdown, revision: 1, status: 'active', derived: true })
  const copiedByText = await receiver.derive(artifact('independent'), async ({ readCopiedNotes }) => {
    const [record] = await readCopiedNotes([independent.id])
    return record.markdown
  })
  assert.equal(copiedByText.markdown, initial.markdown)
  const renderChild = async ({ readDerivedNote }) => {
    const parent = await readDerivedNote(initial.id)
    return `Transitivecheck ${parent.markdown}`
  }
  const child = await receiver.derive(artifact('checklist'), renderChild)
  const reopened = new PortableReceiver(options)
  assert.deepEqual(await reopened.recall([initial.id, child.id, guide.id]), { records: [initial, child, imported[0]], unavailable: [] })
  await expectSearch(reopened, 'sharedsummary', [initial, child, copiedByText, imported[2]])

  const rewritten = await reopened.derive(artifact('renamed-handbook', initial.id), renderHandbook(' Formatting revised.'))
  assert.deepEqual(rewritten, { ...initial, path: 'derived/renamed-handbook.md', revision: 2,
    markdown: `${initialMarkdown} Formatting revised.` })
  await expectUnavailable(reopened, child)
  await expectSearch(reopened, 'transitivecheck', [])
  const rewrittenChild = await reopened.derive(artifact('checklist', child.id), renderChild)
  assert.equal(rewrittenChild.revision, 2)
  assert.match(rewrittenChild.markdown, /Formatting revised/u)

  const corrected = await update(guide, 'Take the west bridge for the marshroute.')
  await expectUnavailable(reopened, rewritten, rewrittenChild)
  await expectSearch(reopened, 'sharedsummary', [copiedByText, imported[2]])
  assert.deepEqual(await reopened.recall([guide.id, independent.id]), {
    records: [directRecord(corrected), imported[2]], unavailable: [],
  })

  const regenerated = await reopened.derive(artifact('renamed-handbook', initial.id), renderHandbook())
  const regeneratedChild = await reopened.derive(artifact('checklist', child.id), renderChild)
  assert.equal(regenerated.revision, 3)
  assert.equal(regeneratedChild.revision, 3)
  assert.match(regeneratedChild.markdown, /west bridge/u)
  await expectSearch(reopened, 'transitivecheck', [regeneratedChild])

  await update(policy, 'Use the bridge after daybreakscope.')
  await expectUnavailable(reopened, regeneratedChild, regenerated)
  await expectSearch(reopened, 'sharedsummary', [copiedByText, imported[2]])
  assert.deepEqual(await reopened.recall([guide.id]), { records: [directRecord(corrected)], unavailable: [] })
})

test('refuses unproven derivations and swallowed source read failures', { timeout: 10_000 }, async (t) => {
  const copied = await create('eligible', 'Text actually present in this receiver.')
  const unimported = await create('unimported', 'Text only present at the publisher.')
  const captured = Promise.withResolvers()
  const release = Promise.withResolvers()
  let pauseCapture = false
  const { receiver } = await receiverFixture(t, { serve: async (request) => {
    if (!pauseCapture) return worker.fetch(request)
    pauseCapture = false
    const { params } = await request.clone().json()
    assert.equal(params.name, 'check_memory_revisions')
    assert.deepEqual(params.arguments.record_ids, [copied.id])
    assert.deepEqual(params.arguments.known_revisions, [])
    const reply = await worker.fetch(request)
    assert.equal(reply.status, 200)
    captured.resolve()
    await release.promise
    return reply
  } })
  assert.deepEqual((await receiver.importRecords([copied.id])).unavailable, [])
  await assert.rejects(() => receiver.derive(artifact('no-read'), async () => 'Unprovenartifact text without a read.'))

  let readBeforeRejection = false
  await assert.rejects(() => receiver.derive(artifact('caught-read'), async ({ readCopiedNotes }) => {
    const [present] = await readCopiedNotes([copied.id])
    assert.deepEqual(present, directRecord(copied))
    await assert.rejects(() => readCopiedNotes([unimported.id]))
    readBeforeRejection = true
    return `Unprovenartifact ${present.markdown}`
  }))
  assert.equal(readBeforeRejection, true)

  pauseCapture = true
  const unawaited = assert.rejects(() => receiver.derive(artifact('pending-read'), async ({ readCopiedNotes }) => {
    void readCopiedNotes([copied.id])
    return 'Unprovenartifact text prepared before the read could finish.'
  }))
  try {
    await Promise.race([captured.promise, unawaited.then(() => assert.fail('Expected the managed read to remain pending.'))])
  } finally {
    release.resolve()
    await unawaited
  }

  await expectSearch(receiver, 'unprovenartifact', [])
  assert.deepEqual(await receiver.recall([copied.id]), { records: [directRecord(copied)], unavailable: [] })
})

test('withholds a render whose publisher source changes before it finishes', async (t) => {
  const source = await create('during-render', 'Start the meeting at the south entrance.')
  const { receiver, options } = await receiverFixture(t)
  assert.deepEqual((await receiver.importRecords([source.id])).unavailable, [])
  let revised
  await assert.rejects(() => receiver.derive(artifact('mid-render'), async ({ readCopiedNotes }) => {
    const [captured] = await readCopiedNotes([source.id])
    assert.equal(captured.revision, 1)
    revised = await update(source, 'Start the meeting at the north entrance.')
    return `Midrenderstale ${captured.markdown}`
  }))
  assert.equal(revised?.revision, 2)
  const reopened = new PortableReceiver(options)
  await expectSearch(reopened, 'midrenderstale', [])
  assert.deepEqual(await reopened.recall([source.id]), { records: [directRecord(revised)], unavailable: [] })
})

test('withholds distinct witnessed artifacts when publisher state changes between their checks', async (t) => {
  const sources = [
    await create('witness-a', 'The first binder uses a red label.'),
    await create('witness-b', 'The second binder uses a blue label.'),
  ]
  const client = fixture.clients.claude
  const proofStatuses = []
  let interleave
  let changedSource
  const { receiver } = await receiverFixture(t, { client: 'claude', serve: async (request) => {
    const rpc = await request.clone().json()
    const { params } = rpc
    const { witnesses, ...legacyArgs } = params.arguments
    if (witnesses !== undefined) {
      const legacyRpc = { ...rpc, params: { ...params, arguments: legacyArgs } }
      return worker.fetch(new Request(request, { body: JSON.stringify(legacyRpc) }))
    }
    const reply = await worker.fetch(request)
    if (!interleave) return reply
    const args = params.arguments
    if (params.name !== 'check_memory_revisions' || !args.include_cursor || args.known_revisions !== undefined) return reply
    proofStatuses.push(reply.status)
    if (proofStatuses.length === 1 && reply.ok) {
      if (interleave === 'edit') {
        const earlier = sources.find(({ id }) => id === args.record_ids[0])
        changedSource = await update(earlier, 'Use a silver label for this binder.')
      } else {
        await database.prepare('UPDATE connections SET revoked_at = ? WHERE id = ?').bind(fixture.now, client.id).run()
      }
    }
    return reply
  } })
  assert.deepEqual((await receiver.importRecords(sources.map(({ id }) => id))).unavailable, [])
  const render = (source) => async ({ readCopiedNotes }) => {
    const [record] = await readCopiedNotes([source.id])
    return `Witnesspair ${record.markdown}`
  }
  const first = await receiver.derive(artifact('witness-a'), render(sources[0]))
  await create('witness-advance', 'Unrelated update advances the publisher journal.')
  const second = await receiver.derive(artifact('witness-b'), render(sources[1]))
  await expectSearch(receiver, 'witnesspair', [first, second])

  interleave = 'edit'
  await expectSearch(receiver, 'witnesspair', [], false)
  assert.equal(changedSource.revision, 2)
  assert.ok(proofStatuses.length >= 2)
  assert.ok(proofStatuses.every((status) => status === 200))

  interleave = undefined
  const index = sources.findIndex(({ id }) => id === changedSource.id)
  const active = [first, second]
  active[index] = await receiver.derive(artifact(`witness-${index === 0 ? 'a' : 'b'}`, active[index].id), render(changedSource))
  await expectSearch(receiver, 'witnesspair', active)

  proofStatuses.length = 0
  interleave = 'revoke'
  await expectUnavailable(receiver, ...active)
  assert.deepEqual(proofStatuses, [200, 401])
})

test('withholds derived text when the publisher is unavailable and after a credential is revoked', async (t) => {
  const source = await create('revocable', 'Keep the register in the dispatch room.')
  let offline = false
  const { receiver, options } = await receiverFixture(t, {
    serve: (request) => offline ? new Response(null, { status: 503 }) : worker.fetch(request) })
  assert.deepEqual((await receiver.importRecords([source.id])).unavailable, [])
  const derived = await receiver.derive(artifact('revocable'), async ({ readCopiedNotes }) => {
    const [record] = await readCopiedNotes([source.id])
    return `Revocableartifact ${record.markdown}`
  })
  await expectSearch(receiver, 'revocableartifact', [derived])

  offline = true
  const offlineReceiver = new PortableReceiver(options)
  await expectUnavailable(offlineReceiver, derived)
  await expectSearch(offlineReceiver, 'revocableartifact', [], false)
  offline = false
  await expectSearch(offlineReceiver, 'revocableartifact', [derived])

  await database.prepare('UPDATE connections SET revoked_at = ? WHERE id = ?')
    .bind(fixture.now, fixture.clients.reader.id).run()
  const revoked = new PortableReceiver(options)
  await expectUnavailable(revoked, derived)
  await expectSearch(revoked, 'revocableartifact', [], false)
})
