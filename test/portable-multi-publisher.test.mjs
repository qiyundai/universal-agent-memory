import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { after, before, test } from 'node:test'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from '../scripts/bundle.mjs'
import { fixtureSql, makeFixture } from '../scripts/fixture.mjs'
import { PortableReceiver } from '../scripts/portable-receiver.mjs'

const primary = { name: 'primary', endpoint: 'https://primary.test/mcp', fixture: makeFixture() }
const policyFixture = makeFixture()
for (const client of Object.values(policyFixture.clients)) {
  if (client.scope === policyFixture.space) client.scope = primary.fixture.space
}
policyFixture.space = primary.fixture.space
const policy = { name: 'policy', endpoint: 'https://policy.test/mcp', fixture: policyFixture }
const publishers = [primary, policy]
const bundle = memoryBundle()
const emulator = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1', cf: false, telemetry: { enabled: false },
  workers: publishers.map(({ name }, index) => ({
    name, ...bundle, compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
    d1Databases: { DB: `${name}-memory` }, bindings: { TRIAL_MODE: 'enabled' },
    ratelimits: { REQUEST_LIMIT: { namespace_id: String(1001 + index), simple: { limit: 120, period: 60 } } },
  })),
}))

before(async () => {
  const migrations = new URL('../migrations/', import.meta.url)
  const sqlFiles = await Promise.all((await readdir(migrations)).sort().map((file) => readFile(new URL(file, migrations), 'utf8')))
  for (const publisher of publishers) {
    publisher.worker = await emulator.getWorker(publisher.name)
    publisher.database = await emulator.getD1Database('DB', publisher.name)
    for (const sql of sqlFiles) {
      await publisher.database.batch(sql.trim().split(/\r?\n\s*\r?\n/u).map((statement) => publisher.database.prepare(statement)))
    }
    await publisher.database.batch(fixtureSql(publisher.fixture).trim().split(/;\n/u)
      .map((statement) => publisher.database.prepare(statement)))
  }
})

after(() => emulator.dispose())

function wireRecord({ id, space_id, path, title, markdown, revision, status }) {
  return { id, space_id, path, title, markdown, revision, status }
}

async function insertNote(publisher, id, markdown) {
  const { fixture, database } = publisher
  const note = { id, space_id: fixture.space, path: `handoff/${id}.md`, title: 'Published project guidance',
    markdown, revision: 1, status: 'active' }
  await database.prepare(`
    INSERT INTO records (id, space_id, path, title, type, status, markdown, sources, revision, created_at, updated_at, writer_id)
    VALUES (?, ?, ?, ?, 'note', 'active', ?, '[]', 1, ?, ?, ?)
  `).bind(note.id, note.space_id, note.path, note.title, note.markdown, fixture.now, fixture.now, fixture.clients.owner.id).run()
  return note
}

async function correct(publisher, record, markdown) {
  const reply = await publisher.worker.fetch(publisher.endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${publisher.fixture.clients.owner.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'update_memory',
      arguments: { record_id: record.id, expected_revision: record.revision, patch: { markdown } } } }),
  })
  const text = await reply.text()
  assert.equal(reply.status, 200, text)
  const data = reply.headers.get('Content-Type')?.includes('text/event-stream')
    ? text.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : text
  const envelope = JSON.parse(data)
  assert.equal(envelope.id, 1)
  assert.equal(envelope.error, undefined, JSON.stringify(envelope.error))
  assert.equal(envelope.result.isError, false, JSON.stringify(envelope.result.structuredContent))
  return wireRecord(envelope.result.structuredContent)
}

function receiverOptions(publisher, file) {
  return { file, endpoint: publisher.endpoint, spaceId: publisher.fixture.space, token: publisher.fixture.clients.reader.token,
    fetch: (input, init) => publisher.worker.fetch(new Request(input, init)) }
}

async function receiverFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'uam-multi-publisher-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const primaryOptions = receiverOptions(primary, join(directory, 'primary.sqlite'))
  const policyOptions = receiverOptions(policy, join(directory, 'policy.sqlite'))
  const secondary = new PortableReceiver(policyOptions)
  const receiver = new PortableReceiver({ ...primaryOptions, publishers: { policy: secondary } })
  return { receiver, secondary, primaryOptions, policyOptions, directory }
}

function artifact(path, id) {
  return { path: `derived/${path}.md`, title: 'Local project handbook', ...(id ? { id } : {}) }
}

function setReaderRevocation(publisher, revoked) {
  const { database, fixture } = publisher
  return database.prepare('UPDATE connections SET revoked_at = ? WHERE id = ?')
    .bind(revoked ? fixture.now : null, fixture.clients.reader.id).run()
}

function expectLegacyIsolation(file, local, mixed) {
  const database = new DatabaseSync(file)
  try {
    const oldSources = database.prepare('SELECT record_id FROM receiver_derived_sources WHERE derived_id = ?')
    const oldSearch = database.prepare(`SELECT d.id FROM receiver_derived_search f
      JOIN receiver_derived d ON d.rowid = f.rowid WHERE d.id = ?`)
    assert.equal(oldSources.all(local.id).length, 1)
    assert.equal(oldSearch.all(local.id).length, 1)
    assert.deepEqual(oldSources.all(mixed.id), [])
    assert.deepEqual(oldSearch.all(mixed.id), [])
    const oldUpdate = database.prepare('UPDATE receiver_derived SET markdown = ?, revision = revision + 1 WHERE id = ?')
    assert.throws(() => oldUpdate.run('An old writer must not replace a scoped artifact.', mixed.id), /supports scoped derived sources/u)
    const unchanged = database.prepare('SELECT markdown, revision FROM receiver_derived WHERE id = ?').get(mixed.id)
    assert.deepEqual({ ...unchanged }, { markdown: mixed.markdown, revision: mixed.revision })
  } finally {
    database.close()
  }
}

function crowdScopedIndex(file, predecessor, query) {
  const database = new DatabaseSync(file)
  try {
    database.exec('BEGIN IMMEDIATE')
    database.prepare(`WITH RECURSIVE clones(n) AS (
        SELECT 1 UNION ALL SELECT n + 1 FROM clones WHERE n < 128
      ) INSERT INTO receiver_derived(id, path, title, markdown, revision, witness)
      SELECT printf('derived:!superseded-%03d', n), path, title, markdown, revision, witness
      FROM clones CROSS JOIN receiver_derived WHERE id = ?`).run(predecessor.id)
    database.prepare(`INSERT INTO receiver_derived_scoped_sources
      SELECT clone.id, receipt.authority, receipt.record_id, receipt.revision, receipt.witness
      FROM receiver_derived clone CROSS JOIN receiver_derived_scoped_sources receipt
      WHERE clone.id GLOB 'derived:!superseded-*' AND receipt.derived_id = ?`).run(predecessor.id)
    database.exec(`INSERT INTO receiver_derived_scoped_search(rowid, path, title, markdown)
      SELECT rowid, path, title, markdown FROM receiver_derived WHERE id GLOB 'derived:!superseded-*'`)
    const earlyRanks = database.prepare(`SELECT d.id FROM receiver_derived_scoped_search f
      JOIN receiver_derived d ON d.rowid = f.rowid WHERE receiver_derived_scoped_search MATCH ?
      ORDER BY rank, d.id LIMIT 128`).all(query)
    assert.equal(earlyRanks.length, 128)
    assert.ok(earlyRanks.every(({ id }) => id.startsWith('derived:!superseded-')))
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  } finally {
    database.close()
  }
}

async function expectRecall(receiver, requested, records, unavailable = []) {
  const result = await receiver.recall(requested.map(({ id }) => id))
  assert.deepEqual(result.records, records)
  assert.equal(result.unavailable.length, unavailable.length)
  assert.deepEqual(new Set(result.unavailable.map(({ record_id }) => record_id)), new Set(unavailable.map(({ id }) => id)))
  assert.ok(result.unavailable.every(({ reason }) => reason === 'derived_unavailable'))
}

test('tracks same-ID inputs by authenticated publisher across correction, reopen, and revocation', async (t) => {
  const id = randomUUID()
  const [primaryNote, policyNote] = await Promise.all([
    insertNote(primary, id, 'The primary route uses the north gate. Primarysourcedetail.'),
    insertNote(policy, id, 'The policy requires a safety escort. Policysourcedetail.'),
  ])
  const { receiver, secondary, primaryOptions, policyOptions } = await receiverFixture(t)
  assert.deepEqual(await receiver.importRecords([id]), { records: [primaryNote], unavailable: [] })
  assert.deepEqual(await secondary.importRecords([id]), { records: [policyNote], unavailable: [] })
  await expectRecall(receiver, [primaryNote], [primaryNote])
  await expectRecall(secondary, [policyNote], [policyNote])
  assert.deepEqual(await receiver.searchCopiedNotes('policysourcedetail'), { records: [], complete: true })
  assert.deepEqual(await secondary.searchCopiedNotes('primarysourcedetail'), { records: [], complete: true })

  const renderPrimary = async ({ readCopiedNotes }) => {
    const [record] = await readCopiedNotes([id])
    return `Publisherhandoffmarker Primaryonlymarker ${record.markdown}`
  }
  const renderPolicy = async ({ readCopiedNotes }) => {
    const [record] = await readCopiedNotes([id], 'policy')
    return `Publisherhandoffmarker Policyonlymarker ${record.markdown}`
  }
  const renderMixed = async ({ readCopiedNotes }) => {
    const [[first], [second]] = await Promise.all([readCopiedNotes([id]), readCopiedNotes([id], 'policy')])
    assert.equal(first.space_id, second.space_id)
    assert.match(first.markdown, /Primarysourcedetail/u)
    assert.match(second.markdown, /Policysourcedetail/u)
    return `Publisherhandoffmarker Mixedpublishermarker ${first.markdown} ${second.markdown}`
  }
  const local = await receiver.derive(artifact('primary'), renderPrimary)
  const external = await receiver.derive(artifact('policy'), renderPolicy)
  const mixed = await receiver.derive(artifact('mixed'), renderMixed)
  const renderChild = async ({ readDerivedNote }) => `Transitivemarker ${(await readDerivedNote(mixed.id)).markdown}`
  const child = await receiver.derive(artifact('child'), renderChild)
  assert.equal(mixed.markdown, `Publisherhandoffmarker Mixedpublishermarker ${primaryNote.markdown} ${policyNote.markdown}`)
  expectLegacyIsolation(primaryOptions.file, local, mixed)

  const reopened = new PortableReceiver({ ...primaryOptions, publishers: { policy: new PortableReceiver(policyOptions) } })
  await expectRecall(reopened, [mixed, external, local, child], [mixed, external, local, child])
  assert.deepEqual(await reopened.searchCopiedNotes('transitivemarker'), { records: [child], complete: true })

  const correction = await correct(primary, primaryNote, 'The primary route now uses the south gate. Primarysourcedetail.')
  await expectRecall(reopened, [mixed, external, local, child], [external], [mixed, local, child])
  assert.deepEqual(await reopened.searchCopiedNotes('primaryonlymarker'), { records: [], complete: true })
  assert.deepEqual(await reopened.searchCopiedNotes('policyonlymarker'), { records: [external], complete: true })
  await expectRecall(reopened, [correction], [correction])
  await expectRecall(secondary, [policyNote], [policyNote])

  const currentLocal = await reopened.derive(artifact('primary', local.id), renderPrimary)
  const currentMixed = await reopened.derive(artifact('mixed', mixed.id), renderMixed)
  const currentChild = await reopened.derive(artifact('child', child.id), renderChild)
  assert.equal(currentLocal.revision, 2)
  assert.equal(currentMixed.revision, 2)
  assert.equal(currentChild.revision, 2)
  assert.equal(currentMixed.markdown, `Publisherhandoffmarker Mixedpublishermarker ${correction.markdown} ${policyNote.markdown}`)
  await expectRecall(reopened, [currentMixed, external, currentLocal, currentChild], [currentMixed, external, currentLocal, currentChild])

  const requested = [currentMixed, external, currentLocal, currentChild]
  const withheld = [currentMixed, external, currentChild]
  const withoutPolicy = new PortableReceiver(primaryOptions)
  await expectRecall(withoutPolicy, requested, [currentLocal], withheld)
  assert.deepEqual(await withoutPolicy.searchCopiedNotes('primaryonlymarker'), { records: [currentLocal], complete: true })
  assert.deepEqual((await withoutPolicy.searchCopiedNotes('mixedpublishermarker')).records, [])
  assert.deepEqual((await withoutPolicy.searchCopiedNotes('publisherhandoffmarker')).records, [currentLocal])

  await setReaderRevocation(primary, true)
  try {
    await expectRecall(reopened, requested, [external], [currentMixed, currentLocal, currentChild])
    assert.deepEqual(await reopened.searchCopiedNotes('publisherhandoffmarker'), { records: [external], complete: false })
    assert.deepEqual((await reopened.recall([correction.id])).records, [])
    await expectRecall(secondary, [policyNote], [policyNote])
  } finally {
    await setReaderRevocation(primary, false)
  }
  await expectRecall(reopened, requested, requested)

  await setReaderRevocation(policy, true)
  try {
    await expectRecall(reopened, requested, [currentLocal], withheld)
    assert.deepEqual(await reopened.searchCopiedNotes('primaryonlymarker'), { records: [currentLocal], complete: true })
    assert.deepEqual((await reopened.searchCopiedNotes('mixedpublishermarker')).records, [])
    assert.deepEqual(await reopened.searchCopiedNotes('publisherhandoffmarker'), { records: [currentLocal], complete: false })
    await expectRecall(reopened, [correction], [correction])
    assert.deepEqual((await secondary.recall([id])).records, [])
  } finally {
    await setReaderRevocation(policy, false)
  }
})

test('rechecks an external mirror that advances while another publisher proof is pending', { timeout: 10_000 }, async (t) => {
  const id = randomUUID()
  const [, policyNote] = await Promise.all([
    insertNote(primary, id, 'The reception desk uses the red tag.'),
    insertNote(policy, id, 'The approval desk uses the blue tag.'),
  ])
  const { receiver, secondary, primaryOptions, policyOptions } = await receiverFixture(t)
  assert.deepEqual((await receiver.importRecords([id])).unavailable, [])
  assert.deepEqual((await secondary.importRecords([id])).unavailable, [])
  const mixed = await receiver.derive(artifact('overlapping-proofs'), async ({ readCopiedNotes }) => {
    const [[first], [second]] = await Promise.all([readCopiedNotes([id]), readCopiedNotes([id], 'policy')])
    return `${first.markdown} ${second.markdown}`
  })

  const primaryHeld = Promise.withResolvers()
  const policyRead = Promise.withResolvers()
  const releasePrimary = Promise.withResolvers()
  const observedPolicy = new PortableReceiver({ ...policyOptions, fetch: async (input, init) => {
    const reply = await policyOptions.fetch(input, init)
    assert.equal(reply.status, 200)
    const body = reply.text.bind(reply)
    reply.text = async () => {
      const text = await body()
      policyRead.resolve()
      return text
    }
    return reply
  } })
  const delayed = new PortableReceiver({ ...primaryOptions, publishers: { policy: observedPolicy }, fetch: async (input, init) => {
    const reply = await primaryOptions.fetch(input, init)
    assert.equal(reply.status, 200)
    primaryHeld.resolve()
    await releasePrimary.promise
    return reply
  } })
  const pending = expectRecall(delayed, [mixed], [], [mixed])
  try {
    await Promise.race([Promise.all([primaryHeld.promise, policyRead.promise]),
      pending.then(() => assert.fail('Expected the primary proof to remain pending.'))])
    await setImmediate()
    const corrected = await correct(policy, policyNote, 'The approval desk now uses the green tag.')
    await expectRecall(secondary, [corrected], [corrected])
  } finally {
    releasePrimary.resolve()
    await pending
  }
})

test('returns an independent policy match behind a full candidate window of superseded mixed artifacts', async (t) => {
  const marker = 'Crowdedhandbookmarker'
  const markdown = `${marker} Apply the phased checklist.`
  const [local, superseded, independent] = await Promise.all([
    insertNote(primary, randomUUID(), 'The primary team owns the phased handoff.'),
    insertNote(policy, randomUUID(), markdown),
    insertNote(policy, randomUUID(), markdown),
  ])
  const { receiver, secondary, primaryOptions, policyOptions } = await receiverFixture(t)
  assert.deepEqual((await receiver.importRecords([local.id])).unavailable, [])
  assert.deepEqual((await secondary.importRecords([superseded.id, independent.id])).unavailable, [])
  const mixed = await receiver.derive(artifact('ranked'), async ({ readCopiedNotes }) => {
    await readCopiedNotes([local.id])
    const [record] = await readCopiedNotes([superseded.id], 'policy')
    return record.markdown
  })
  const valid = await receiver.derive(artifact('ranked'), async ({ readCopiedNotes }) => {
    const [record] = await readCopiedNotes([independent.id], 'policy')
    return record.markdown
  })
  assert.equal(mixed.markdown, valid.markdown)
  crowdScopedIndex(primaryOptions.file, mixed, marker)

  await correct(policy, superseded, 'The updated procedure uses the revised checklist.')
  const reopened = new PortableReceiver({ ...primaryOptions, publishers: { policy: new PortableReceiver(policyOptions) } })
  assert.deepEqual(await reopened.searchCopiedNotes(marker), { records: [valid], complete: true })
  await expectRecall(reopened, [mixed, valid], [valid], [mixed])
})

test('refuses duplicate publisher scopes and unknown or reserved aliases', async (t) => {
  const { receiver, secondary, primaryOptions, policyOptions, directory } = await receiverFixture(t)
  assert.throws(() => new PortableReceiver({ ...primaryOptions, publishers: { default: secondary } }))
  assert.throws(() => new PortableReceiver({ ...primaryOptions,
    publishers: { policy: secondary, duplicate: new PortableReceiver(policyOptions) } }))
  assert.throws(() => new PortableReceiver({ ...primaryOptions, publishers: { duplicate: new PortableReceiver(primaryOptions) } }))
  const otherSpace = new PortableReceiver({ ...policyOptions, file: join(directory, 'other-space.sqlite'),
    spaceId: policy.fixture.privateSpace, token: policy.fixture.clients.outsider.token })
  assert.doesNotThrow(() => new PortableReceiver({ ...primaryOptions, publishers: { policy: secondary, otherSpace } }))

  const id = primary.fixture.stateId
  assert.deepEqual((await receiver.importRecords([id])).unavailable, [])
  let triedUnknown = false
  await assert.rejects(() => receiver.derive(artifact('unknown'), async ({ readCopiedNotes }) => {
    const [known] = await readCopiedNotes([id])
    await assert.rejects(async () => readCopiedNotes([id], 'typo'))
    triedUnknown = true
    return `Unknownpublisher ${known.markdown}`
  }))
  assert.equal(triedUnknown, true)
  assert.deepEqual(await receiver.searchCopiedNotes('unknownpublisher'), { records: [], complete: true })
})
