import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, test } from 'node:test'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from '../scripts/bundle.mjs'
import { fixtureSql, makeFixture } from '../scripts/fixture.mjs'
import { issuerFingerprint, signDerived } from '../scripts/portable-attestations.mjs'
import { PortableIssuerSync } from '../scripts/portable-issuer-sync.mjs'
import { PortableReceiver } from '../scripts/portable-receiver.mjs'
import { openSignedIssuerService } from '../scripts/portable-signed-service.mjs'

const primary = { name: 'primary', endpoint: 'https://primary.test/mcp', fixture: makeFixture() }
const policyFixture = makeFixture()
for (const client of Object.values(policyFixture.clients)) {
  if (client.scope === policyFixture.space) client.scope = primary.fixture.space
}
policyFixture.space = primary.fixture.space
const policy = { name: 'policy', endpoint: 'https://policy.test/mcp', fixture: policyFixture }
const publishers = [primary, policy]
let nextClientAddress = 1
for (const { fixture } of publishers) fixture.clients.codex.access = 'read'

const workerBundle = memoryBundle()
const emulator = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1', cf: false, telemetry: { enabled: false },
  workers: publishers.map(({ name }, index) => ({
    name, ...workerBundle, compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
    d1Databases: { DB: `${name}-attestations` }, bindings: { TRIAL_MODE: 'enabled' },
    ratelimits: { REQUEST_LIMIT: { namespace_id: String(1011 + index), simple: { limit: 120, period: 60 } } },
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

async function insertNote(publisher, id, markdown) {
  const { database, fixture } = publisher
  await database.prepare(`
    INSERT INTO records (id, space_id, path, title, type, status, markdown, sources, revision, created_at, updated_at, writer_id)
    VALUES (?, ?, ?, 'Published handoff', 'note', 'active', ?, '[]', 1, ?, ?, ?)
  `).bind(id, fixture.space, `attestations/${id}.md`, markdown, fixture.now, fixture.now, fixture.clients.owner.id).run()
}

async function updateNote(publisher, id, markdown) {
  const reply = await publisher.worker.fetch(publisher.endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${publisher.fixture.clients.owner.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'update_memory',
      arguments: { record_id: id, expected_revision: 1, patch: { markdown } } } }),
  })
  assert.equal(reply.status, 200)
  const { result } = await readEnvelope(reply)
  assert.equal(result.isError, false)
  return result.structuredContent
}

async function readEnvelope(reply) {
  const text = await reply.text()
  const data = reply.headers.get('Content-Type')?.includes('text/event-stream')
    ? text.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : text
  return JSON.parse(data)
}

function receiverOptions(publisher, file, client, clientAddress, proofs) {
  return {
    file, endpoint: publisher.endpoint, spaceId: publisher.fixture.space, token: client.token,
    fetch: async (input, init) => {
      const request = new Request(input, init)
      request.headers.set('CF-Connecting-IP', clientAddress)
      const response = await publisher.worker.fetch(request)
      const { params } = JSON.parse(init.body)
      if (proofs && response.ok && params.name === 'check_memory_revisions') {
        const { result } = await readEnvelope(response.clone())
        proofs.push({ authority: publisher.name, recordIds: params.arguments.record_ids,
          transferredBodies: result?.structuredContent?.records?.filter((record) => record.record !== undefined).length })
      }
      return response
    },
  }
}

function readManifest(bundle) {
  return JSON.parse(Buffer.from(bundle.payload, 'base64url').toString('utf8'))
}

function manifestCommitment({ version, record, receipts, ancestors }) {
  return createHash('sha256').update(JSON.stringify({ version, record, receipts, ancestors }), 'utf8').digest('hex')
}

function statusFor(bundle) {
  const manifest = readManifest(bundle)
  const { record } = manifest
  return { record_id: record.id, status: 'available', revision: record.revision,
    digest: createHash('sha256').update(record.markdown, 'utf8').digest('hex'), commitment: manifestCommitment(manifest) }
}

function withOriginId(manifest, id) {
  return { ...manifest, record: { ...manifest.record, id } }
}

function clonedStatus(proof, id, manifest) {
  return { ...proof, record_id: id, ...(proof.status === 'available' && proof.record_id !== id ?
    { commitment: manifestCommitment(withOriginId(manifest, id)) } : {}) }
}

async function snapshotStatuses(origin, records) {
  const statuses = await origin.checkDerivedExports(records.map(({ id }) => id))
  assert.ok(statuses.every(({ status }) => status === 'available'))
  return new Map(statuses.map((status) => [status.record_id, status]))
}

test('a hosted issuer reports publisher deferral only for eligible affected copies and bundles', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'portable-issuer-retry-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const sourceId = randomUUID()
  await Promise.all([insertNote(primary, sourceId, 'Independent source.'), insertNote(policy, sourceId, 'Paced source.')])
  const address = '192.0.2.' + nextClientAddress++
  const options = receiverOptions(primary, join(directory, 'issuer.sqlite'), primary.fixture.clients.reader, address)
  const policyOptions = receiverOptions(policy, join(directory, 'policy.sqlite'), policy.fixture.clients.reader, address)
  let throttle
  let policyChecks = 0
  const openReceiver = () => {
    const sharedPolicy = new PortableReceiver({ ...policyOptions, paceSource: true, fetch(input, init) {
      const { params } = JSON.parse(init.body)
      if (params.name === 'check_memory_revisions' && !Object.hasOwn(params.arguments, 'known_revisions')) {
        policyChecks++
        if (throttle) return new Response(null, throttle)
      }
      return policyOptions.fetch(input, init)
    } })
    return { issuer: new PortableReceiver({ ...options, publishers: { policy: sharedPolicy } }), sharedPolicy }
  }
  const { issuer, sharedPolicy } = openReceiver()
  await Promise.all([issuer.importRecords([sourceId]), sharedPolicy.importRecords([sourceId])])
  const independent = await issuer.derive(artifact('independent'), async ({ readCopiedNotes }) =>
    (await readCopiedNotes([sourceId]))[0].markdown)
  const paced = await issuer.derive(artifact('paced'), async ({ readCopiedNotes }) =>
    (await readCopiedNotes([sourceId], 'policy'))[0].markdown)
  const joint = await issuer.derive(artifact('combined'), async ({ readCopiedNotes }) =>
    (await readCopiedNotes([sourceId]))[0].markdown + ' ' + (await readCopiedNotes([sourceId], 'policy'))[0].markdown)
  const signing = { issuer: 'pacing-fixture', ...generateKeyPairSync('ed25519') }
  const bundle = await issuer.exportDerived(paced.id, signing)
  issuer.savePublishedBundle(bundle, signing)
  const unknown = `derived:${randomUUID()}`
  const reader = { principal: 'fixture', token: 'isolated-fixture-read-token', bundleRecordIds: [paced.id, unknown] }
  async function openService(receiver) {
    const service = await openSignedIssuerService(receiver, { issuer: signing.issuer, readers: [reader] })
    t.after(() => service.close())
    return service
  }
  let service = await openService(issuer)
  const post = async (path, args) => {
    const result = await fetch(new URL(path, service.endpoint), { method: 'POST', body: JSON.stringify(args),
      headers: { Authorization: `Bearer ${reader.token}`, 'Content-Type': 'application/json' } })
    assert.equal(result.status, 200)
    return result.json()
  }
  const record_ids = [independent.id, paced.id, joint.id, unknown]
  const healthy = await post('/check', { record_ids })
  assert.deepEqual(healthy.map(({ status }) => status), ['available', 'available', 'available', 'unavailable'])
  assert.deepEqual(await post('/bundle', { record_id: paced.id, after_revision: 0 }), { bundle })

  throttle = { status: 429, headers: { 'Retry-After': '60' } }
  const paused = await post('/check', { record_ids })
  assert.deepEqual([paused[0], paused[3]], [healthy[0], healthy[3]])
  assert.deepEqual(paused.slice(1, 3).map(({ record_id, status }) => [record_id, status]),
    [[paced.id, 'unavailable'], [joint.id, 'unavailable']])
  assert.ok(paused.slice(1, 3).every(({ retry_after_ms }) => retry_after_ms > 55_000 && retry_after_ms <= 60_000))

  const beforeRestart = policyChecks
  throttle = undefined
  await service.close()
  const reopened = openReceiver()
  service = await openService(reopened.issuer)
  assert.ok((await post('/check', { record_ids: [paced.id] }))[0].retry_after_ms > 55_000)
  const pendingBundle = await post('/bundle', { record_id: paced.id, after_revision: 0 })
  assert.equal(pendingBundle.bundle, null)
  assert.ok(pendingBundle.retry_after_ms > 55_000)
  const nullBundle = { bundle: null }
  assert.deepEqual(await post('/bundle', { record_id: paced.id, after_revision: 1 }), nullBundle)
  assert.deepEqual(await post('/bundle', { record_id: joint.id, after_revision: 0 }), nullBundle)
  assert.deepEqual(await post('/bundle', { record_id: unknown, after_revision: 0 }), nullBundle)
  assert.equal(policyChecks, beforeRestart)

  await updateNote(primary, sourceId, 'A definite newer independent revision.')
  assert.deepEqual(await post('/check', { record_ids: [independent.id, joint.id] }),
    [independent.id, joint.id].map((record_id) => ({ record_id, status: 'unavailable' })))
  function expirePolicyPause() {
    const db = new DatabaseSync(policyOptions.file)
    try {
      assert.equal(db.prepare('UPDATE receiver_source_pacing SET retry_at = 0 WHERE singleton = 1').run().changes, 1)
    } finally {
      db.close()
    }
  }
  expirePolicyPause()
  throttle = { status: 503 }
  const [unavailable] = await post('/check', { record_ids: [paced.id] })
  assert.equal(unavailable.status, 'unavailable')
  assert.ok(unavailable.retry_after_ms > 4_500 && unavailable.retry_after_ms <= 5_000)
  assert.deepEqual(await reopened.issuer.checkDerivedExports([paced.id]), [{ record_id: paced.id, status: 'unavailable' }])

  expirePolicyPause()
  throttle = undefined
  await updateNote(policy, sourceId, 'A definite newer revision in the paced publisher store.')
  assert.equal((await reopened.sharedPolicy.importRecords([sourceId])).records[0]?.revision, 2)
  throttle = { status: 429, headers: { 'Retry-After': '60' } }
  const checkedBeforeStale = policyChecks
  assert.deepEqual(await post('/check', { record_ids: [paced.id] }), [{ record_id: paced.id, status: 'unavailable' }])
  assert.equal(policyChecks, checkedBeforeStale + 1)
  assert.deepEqual(await post('/bundle', { record_id: paced.id, after_revision: 0 }), nullBundle)
})

function artifact(path, id) {
  return { path: `derived/${path}.md`, title: 'Transferable handoff', ...(id ? { id } : {}) }
}

function withManifest(bundle, manifest) {
  return { ...bundle, payload: Buffer.from(JSON.stringify(manifest)).toString('base64url') }
}

async function expectUnavailable(receiver, ...records) {
  assert.deepEqual(await receiver.recall(records.map(({ id }) => id)), {
    records: [], unavailable: records.map(({ id }) => ({ record_id: id, reason: 'derived_unavailable' })),
  })
}

function crowdImportedIndex(file, template, signed, privateKey, origins) {
  const manifest = readManifest(signed)
  const db = new DatabaseSync(file)
  try {
    db.exec('BEGIN IMMEDIATE')
    const cloneRecord = db.prepare(`INSERT INTO receiver_derived
      SELECT ?, path, title, markdown, revision, witness FROM receiver_derived WHERE id = ? RETURNING rowid`)
    const cloneImport = db.prepare(`INSERT INTO receiver_derived_imports
      SELECT ?, issuer, ?, origin_revision, authorities_json, ?, ? FROM receiver_derived_imports WHERE derived_id = ?`)
    const cloneSources = db.prepare(`INSERT INTO receiver_derived_import_sources
      SELECT ?, authority, record_id, revision, witness FROM receiver_derived_import_sources WHERE derived_id = ?`)
    const cloneAncestors = manifest.ancestors.length ? db.prepare(`INSERT INTO receiver_derived_import_ancestors
      SELECT ?, record_id, revision FROM receiver_derived_import_ancestors WHERE derived_id = ?`) : undefined
    const cloneSearch = db.prepare('INSERT INTO receiver_derived_import_search(rowid, path, title, markdown) VALUES (?, ?, ?, ?)')
    for (const [index, originId] of origins.entries()) {
      const localId = `derived:!stale-import-${index}`
      const { payload, signature } = signDerived(withOriginId(manifest, originId), privateKey)
      const { rowid } = cloneRecord.get(localId, template.id)
      cloneImport.run(localId, originId, payload, signature, template.id)
      cloneSources.run(localId, template.id)
      cloneAncestors?.run(localId, template.id)
      cloneSearch.run(rowid, template.path, template.title, template.markdown)
    }
    const firstWindow = db.prepare(`SELECT d.id FROM receiver_derived_import_search f
      JOIN receiver_derived d ON d.rowid = f.rowid WHERE receiver_derived_import_search MATCH 'attestedhandoffmarker'
      ORDER BY rank, d.id LIMIT ?`).all(origins.length)
    assert.equal(firstWindow.length, origins.length)
    assert.ok(firstWindow.every(({ id }) => id.startsWith('derived:!stale-import-')))
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  } finally {
    db.close()
  }
}

async function transferFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'uam-portable-attestations-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const id = randomUUID()
  const clientAddress = `192.0.2.${nextClientAddress++}`
  await Promise.all([insertNote(primary, id, 'Use the north gate near the café.'),
    insertNote(policy, id, 'An escort must sign the checklist Ω.')])

  const originPolicy = new PortableReceiver(receiverOptions(policy, join(directory, 'origin-policy.sqlite'), policy.fixture.clients.reader,
    clientAddress))
  const originOptions = receiverOptions(primary, join(directory, 'origin.sqlite'), primary.fixture.clients.reader, clientAddress)
  const origin = new PortableReceiver({ ...originOptions, publishers: { policy: originPolicy } })
  assert.deepEqual((await origin.importRecords([id])).unavailable, [])
  assert.deepEqual((await originPolicy.importRecords([id])).unavailable, [])

  const observations = []
  const destinationPolicyOptions = receiverOptions(policy, join(directory, 'destination-policy.sqlite'), policy.fixture.clients.codex,
    clientAddress, observations)
  const destinationOptions = receiverOptions(primary, join(directory, 'destination.sqlite'), primary.fixture.clients.codex,
    clientAddress, observations)
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const signing = { issuer: 'trial', privateKey }
  const issuers = { trial: { publicKey, check: (ids) => origin.checkDerivedExports(ids) } }
  const openDestination = (trustedIssuers = issuers) => new PortableReceiver({ ...destinationOptions,
    publishers: { localPolicyName: new PortableReceiver(destinationPolicyOptions) }, issuers: trustedIssuers })
  const render = (suffix = '') => async ({ readCopiedNotes }) => {
    const [[first], [second]] = await Promise.all([readCopiedNotes([id]), readCopiedNotes([id], 'policy')])
    return `Attestedhandoffmarker\n\n${first.markdown}\n${second.markdown}${suffix}`
  }
  const first = await origin.derive(artifact('handoff'), render())
  const signed = await origin.exportDerived(first.id, signing)
  return { id, directory, origin, originOptions, originPolicy, first, signed, signing, issuers, render, observations, openDestination,
    destinationOptions, destinationPolicyOptions }
}

test('imports signed Markdown with both scoped receipts and rejects unsigned changes or missing trust', async (t) => {
  const { id, directory, origin, first, signed, issuers, observations, openDestination, destinationOptions, destinationPolicyOptions } =
    await transferFixture(t)
  const manifest = readManifest(signed)
  assert.equal(manifest.version, 1)
  assert.equal(manifest.issuer, 'trial')
  assert.equal(manifest.record.id, first.id)
  assert.equal(manifest.record.markdown, first.markdown)
  assert.deepEqual(manifest.ancestors, [])
  assert.equal(manifest.receipts.length, 2)
  assert.deepEqual(manifest.receipts.map(({ witness, ...receipt }) => receipt).sort((a, b) => a.endpoint.localeCompare(b.endpoint)),
    publishers.map(({ endpoint, fixture }) => ({ endpoint, space_id: fixture.space, record_id: id, revision: 1 }))
      .sort((a, b) => a.endpoint.localeCompare(b.endpoint)))
  assert.ok(manifest.receipts.every(({ witness }) => typeof witness === 'string' && witness.length > 0))
  assert.notEqual(manifest.receipts[0].witness, manifest.receipts[1].witness)
  const absent = `derived:${randomUUID()}`
  assert.deepEqual(await origin.checkDerivedExports([first.id, absent]), [statusFor(signed), { record_id: absent, status: 'unavailable' }])

  const destination = openDestination()
  const changed = { ...manifest, record: { ...manifest.record, markdown: 'Untrustedrender with altered instructions.' } }
  await assert.rejects(() => destination.importDerived(withManifest(signed, changed)))
  await assert.rejects(() => destination.importDerived(withManifest(signed, { ...manifest, receipts: manifest.receipts.slice(1) })))
  const swapped = manifest.receipts.map((receipt, index) => ({ ...receipt, witness: manifest.receipts[1 - index].witness }))
  await assert.rejects(() => destination.importDerived(withManifest(signed, { ...manifest, receipts: swapped })))
  const badSignature = Buffer.from(signed.signature, 'base64url')
  badSignature[0] ^= 1
  await assert.rejects(() => destination.importDerived({ ...signed, signature: badSignature.toString('base64url') }))

  const destinationPolicy = new PortableReceiver(destinationPolicyOptions)
  const noIssuer = new PortableReceiver({ ...destinationOptions, publishers: { localPolicyName: destinationPolicy } })
  await assert.rejects(() => noIssuer.importDerived(signed))
  const inconsistentIssuer = new PortableReceiver({ ...destinationOptions, publishers: { localPolicyName: destinationPolicy },
    issuers: { trial: { publicKey: issuers.trial.publicKey, check: async (ids) =>
      (await origin.checkDerivedExports(ids)).map((status) => ({ ...status, digest: '0'.repeat(64) })) } } })
  await assert.rejects(() => inconsistentIssuer.importDerived(signed))
  const noPolicy = new PortableReceiver({ ...destinationOptions, issuers })
  await assert.rejects(() => noPolicy.importDerived(signed))
  const wrongPolicy = new PortableReceiver({ ...destinationPolicyOptions, file: join(directory, 'wrong-policy.sqlite'),
    spaceId: policy.fixture.privateSpace, token: policy.fixture.clients.outsider.token })
  const wrongScope = new PortableReceiver({ ...destinationOptions, publishers: { policy: wrongPolicy }, issuers })
  await assert.rejects(() => wrongScope.importDerived(signed))

  observations.length = 0
  const imported = await destination.importDerived(signed)
  assert.equal(imported.derived, true)
  assert.equal(imported.markdown, first.markdown)
  assert.notEqual(imported.id, first.id)
  assert.deepEqual(new Set(observations.map(({ authority }) => authority)), new Set(['primary', 'policy']))
  assert.ok(observations.every(({ recordIds, transferredBodies }) =>
    recordIds.length === 1 && recordIds[0] === id && transferredBodies === 0))
  assert.deepEqual((await destination.recall([id])).records, [])
  assert.deepEqual((await destinationPolicy.recall([id])).records, [])
  const reopened = openDestination()
  assert.deepEqual(await reopened.recall([imported.id]), { records: [imported], unavailable: [] })
  assert.deepEqual(await reopened.searchCopiedNotes('attestedhandoffmarker'), { records: [imported], complete: true })
  assert.deepEqual(await reopened.searchCopiedNotes('untrustedrender'), { records: [], complete: true })
})

test('withholds imported artifacts and descendants when issuer status or the destination grant changes', async (t) => {
  const { id, origin, first, signed, signing, render, openDestination } = await transferFixture(t)
  const destination = openDestination()
  const imported = await destination.importDerived(signed)
  const renderChild = (parent) => async ({ readDerivedNote }) =>
    `Transitiveattestation ${(await readDerivedNote(parent.id)).markdown}`
  const child = await destination.derive(artifact('local-summary'), renderChild(imported))
  assert.deepEqual(await destination.recall([imported.id, child.id]), { records: [imported, child], unavailable: [] })

  const rerendered = await origin.derive(artifact('handoff', first.id), render('\nLayout updated without changing the source notes.'))
  assert.equal(rerendered.revision, first.revision + 1)
  const refreshedBundle = await origin.exportDerived(first.id, signing)
  const refreshedStatus = statusFor(refreshedBundle)
  assert.deepEqual(await origin.checkDerivedExports([first.id]), [refreshedStatus])
  const reopened = openDestination()
  await expectUnavailable(reopened, imported, child)
  assert.deepEqual((await reopened.searchCopiedNotes('transitiveattestation')).records, [])
  await assert.rejects(() => reopened.importDerived(signed))

  const refreshed = await reopened.importDerived(refreshedBundle)
  assert.equal(refreshed.id, imported.id)
  assert.equal(refreshed.revision, imported.revision + 1)
  assert.equal(refreshed.markdown, rerendered.markdown)
  await expectUnavailable(reopened, child)
  const refreshedChild = await reopened.derive(artifact('local-summary', child.id), renderChild(refreshed))
  assert.equal(refreshedChild.revision, child.revision + 1)

  const destinationGrant = policy.fixture.clients.codex.id
  await policy.database.prepare('UPDATE connections SET revoked_at = ? WHERE id = ?').bind(policy.fixture.now, destinationGrant).run()
  try {
    assert.deepEqual(await origin.checkDerivedExports([first.id]), [refreshedStatus])
    await expectUnavailable(reopened, refreshed, refreshedChild)
    assert.deepEqual((await reopened.searchCopiedNotes('attestedhandoffmarker')).records, [])
    await assert.rejects(() => reopened.importDerived(refreshedBundle))
  } finally {
    await policy.database.prepare('UPDATE connections SET revoked_at = NULL WHERE id = ?').bind(destinationGrant).run()
  }
  assert.deepEqual(await reopened.recall([refreshed.id]), { records: [refreshed], unavailable: [] })

  const corrected = await updateNote(policy, id, 'The escort must now sign the revised checklist.')
  assert.equal(corrected.revision, 2)
  assert.deepEqual(await origin.checkDerivedExports([first.id]), [{ record_id: first.id, status: 'unavailable' }])
  await expectUnavailable(reopened, refreshed, refreshedChild)
  await assert.rejects(() => reopened.importDerived(refreshedBundle))
})

test('checks a signed origin ancestor even when the issuer still reports the child as current', async (t) => {
  const { origin, first, signed, signing, render, issuers, destinationOptions, destinationPolicyOptions } = await transferFixture(t)
  const child = await origin.derive(artifact('origin-child'), async ({ readDerivedNote }) =>
    `Originchildmarker ${(await readDerivedNote(first.id)).markdown}`)
  const attestation = await origin.exportDerived(child.id, signing)
  const manifest = readManifest(attestation)
  const originalParentStatus = statusFor(signed)
  assert.equal(manifest.version, 2)
  assert.deepEqual(manifest.ancestors, [{ id: first.id, revision: first.revision, commitment: originalParentStatus.commitment }])
  const [cached] = await origin.checkDerivedExports([child.id])
  assert.deepEqual(cached, statusFor(attestation))

  const statusRequests = []
  let ancestorOverride
  const destination = new PortableReceiver({ ...destinationOptions,
    publishers: { localPolicyName: new PortableReceiver(destinationPolicyOptions) },
    issuers: { trial: { publicKey: issuers.trial.publicKey, check: async (ids) => {
      statusRequests.push(...ids)
      return (await origin.checkDerivedExports(ids)).map((status) => status.record_id === child.id ? cached : ancestorOverride ?? status)
    } } },
  })
  const imported = await destination.importDerived(attestation)
  assert.deepEqual(await destination.recall([imported.id]), { records: [imported], unavailable: [] })

  const parentManifest = readManifest(signed)
  const competing = signDerived({ ...parentManifest, record: { ...parentManifest.record, title: 'Competing parent title' } }, signing.privateKey)
  ancestorOverride = statusFor(competing)
  assert.notEqual(ancestorOverride.commitment, originalParentStatus.commitment)
  assert.deepEqual({ ...ancestorOverride, commitment: originalParentStatus.commitment }, originalParentStatus)
  statusRequests.length = 0
  await expectUnavailable(destination, imported)
  assert.deepEqual(new Set(statusRequests), new Set([child.id, first.id]))
  assert.deepEqual(await destination.searchCopiedNotes('originchildmarker'), { records: [], complete: true })
  await assert.rejects(() => destination.importDerived(attestation))
  ancestorOverride = undefined
  assert.deepEqual(await destination.recall([imported.id]), { records: [imported], unavailable: [] })

  const parent = await origin.derive(artifact('handoff', first.id), render('\nThe parent layout changed.'))
  assert.equal(parent.revision, first.revision + 1)
  const parentStatus = statusFor(await origin.exportDerived(parent.id, signing))
  assert.deepEqual(await origin.checkDerivedExports([child.id, first.id]), [
    { record_id: child.id, status: 'unavailable' }, parentStatus,
  ])
  statusRequests.length = 0
  await expectUnavailable(destination, imported)
  assert.deepEqual(new Set(statusRequests), new Set([child.id, first.id]))
  assert.deepEqual((await destination.searchCopiedNotes('originchildmarker')).records, [])
  await assert.rejects(() => destination.importDerived(attestation))
})

test('finds an independent import behind a full signed cohort sharing a corrected input', async (t) => {
  const { id, origin, originPolicy, first, signed, signing, issuers, destinationOptions, destinationPolicyOptions } = await transferFixture(t)
  const manifest = readManifest(signed)
  const independentId = randomUUID()
  await insertNote(policy, independentId, first.markdown)
  assert.deepEqual((await originPolicy.importRecords([independentId])).unavailable, [])
  const independent = await origin.derive(artifact('handoff'), async ({ readCopiedNotes }) => {
    const [note] = await readCopiedNotes([independentId], 'policy')
    return note.markdown
  })
  const origins = Array.from({ length: 128 }, (_, index) => `derived:cohort-origin-${index}`)
  const cohort = new Set(origins)
  const sourceId = (originId) => cohort.has(originId) ? first.id : originId
  const destination = new PortableReceiver({ ...destinationOptions,
    publishers: { localPolicyName: new PortableReceiver(destinationPolicyOptions) },
    issuers: { trial: { publicKey: issuers.trial.publicKey, check: async (ids) => {
      const proofs = await origin.checkDerivedExports([...new Set(ids.map(sourceId))])
      const byId = new Map(proofs.map((proof) => [proof.record_id, proof]))
      return ids.map((originId) => clonedStatus(byId.get(sourceId(originId)), originId, manifest))
    } } },
  })
  const mixed = await destination.importDerived(signed)
  const independentBundle = await origin.exportDerived(independent.id, signing)
  const valid = await destination.importDerived(independentBundle)
  crowdImportedIndex(destinationOptions.file, mixed, signed, signing.privateKey, origins)
  const before = await destination.searchCopiedNotes('attestedhandoffmarker')
  assert.equal(before.complete, true)
  assert.equal(before.records.length, 20)
  assert.ok(before.records.every(({ id: localId }) => localId.startsWith('derived:!stale-import-')))

  const correction = await updateNote(policy, id, 'The escort must now sign the revised checklist Ω.')
  assert.equal(correction.revision, 2)
  assert.deepEqual(await origin.checkDerivedExports([first.id, independent.id]), [
    { record_id: first.id, status: 'unavailable' }, statusFor(independentBundle),
  ])
  assert.deepEqual(await destination.searchCopiedNotes('attestedhandoffmarker'), { records: [valid], complete: true })
  await expectUnavailable(destination, mixed)
})

test('reranks a changed signed ancestor cohort without excluding the same ancestor at another issuer', async (t) => {
  const { id, directory, origin, originOptions, originPolicy, first, signed, signing, issuers, render,
    destinationOptions, destinationPolicyOptions } = await transferFixture(t)
  const child = await origin.derive(artifact('handbook-child'), async ({ readDerivedNote }) =>
    (await readDerivedNote(first.id)).markdown)
  const signedChild = await origin.exportDerived(child.id, signing)

  const independentFile = join(directory, 'independent-origin.sqlite')
  await copyFile(originOptions.file, independentFile)
  const independentOrigin = new PortableReceiver({ ...originOptions, file: independentFile, publishers: { policy: originPolicy } })
  const independentKey = generateKeyPairSync('ed25519')
  const independentSigned = await independentOrigin.exportDerived(child.id, { issuer: 'independent', privateKey: independentKey.privateKey })
  const manifest = readManifest(signedChild)
  const independentManifest = readManifest(independentSigned)
  assert.deepEqual(independentManifest.record, manifest.record)
  assert.deepEqual(independentManifest.ancestors, [{ id: first.id, revision: first.revision, commitment: statusFor(signed).commitment }])

  const origins = Array.from({ length: 256 }, (_, index) => `derived:ancestor-cohort-origin-${index}`)
  const cohort = new Set(origins)
  const sourceId = (originId) => cohort.has(originId) ? child.id : originId
  const checkedCohort = new Set()
  const destination = new PortableReceiver({ ...destinationOptions,
    publishers: { localPolicyName: new PortableReceiver(destinationPolicyOptions) },
    issuers: {
      trial: { publicKey: issuers.trial.publicKey, check: async (ids) => {
        for (const originId of ids) if (cohort.has(originId)) checkedCohort.add(originId)
        const proofs = await origin.checkDerivedExports([...new Set(ids.map(sourceId))])
        const byId = new Map(proofs.map((proof) => [proof.record_id, proof]))
        return ids.map((originId) => clonedStatus(byId.get(sourceId(originId)), originId, manifest))
      } },
      independent: { publicKey: independentKey.publicKey, check: (ids) => independentOrigin.checkDerivedExports(ids) },
    },
  })
  const template = await destination.importDerived(signedChild)
  const independent = await destination.importDerived(independentSigned)
  crowdImportedIndex(destinationOptions.file, template, signedChild, signing.privateKey, origins)
  const oldDestination = new DatabaseSync(destinationOptions.file)
  try {
    oldDestination.exec('DROP TABLE receiver_derived_import_ancestors')
    const before = await destination.searchCopiedNotes('attestedhandoffmarker')
    assert.equal(before.complete, true)
    assert.equal(before.records.length, 20)
    assert.ok(before.records.every(({ id: localId }) => localId.startsWith('derived:!stale-import-')))
    const restored = oldDestination.prepare(`SELECT count(*) AS count FROM receiver_derived_import_ancestors
      WHERE record_id = ? AND revision = ?`).get(first.id, first.revision)
    assert.equal(restored.count, origins.length + 2)
  } finally {
    oldDestination.close()
  }

  const parent = await origin.derive(artifact('handoff', first.id), render('\nReorganized without changing the publisher sources.'))
  assert.equal(parent.revision, 2)
  assert.equal((await origin.recall([id])).records[0].revision, 1)
  assert.equal((await originPolicy.recall([id])).records[0].revision, 1)
  assert.deepEqual(await origin.checkDerivedExports([child.id, first.id]), [
    { record_id: child.id, status: 'unavailable' }, statusFor(await origin.exportDerived(parent.id, signing)),
  ])
  assert.deepEqual(await independentOrigin.checkDerivedExports([child.id, first.id]), [statusFor(independentSigned), statusFor(signed)])
  checkedCohort.clear()
  assert.deepEqual(await destination.searchCopiedNotes('attestedhandoffmarker'), { records: [independent], complete: true })
  assert.equal(checkedCohort.size, 128)
  await expectUnavailable(destination, template)
})

test('resumes an interrupted issuer window and retains revision fences across issuer journal rollback', async (t) => {
  const { directory, origin, originOptions, originPolicy, first, signing, issuers, render, openDestination } = await transferFixture(t)
  const child = await origin.derive(artifact('journal-child'), async ({ readDerivedNote }) =>
    `Originjournalchild ${(await readDerivedNote(first.id)).markdown}`)
  const renderLate = (suffix = '') => async (reader) => `Latejournalartifact ${await render(suffix)(reader)}`
  const late = await origin.derive(artifact('late-journal-import'), renderLate())
  const [signedChild, signedLate] = await Promise.all([origin.exportDerived(child.id, signing), origin.exportDerived(late.id, signing)])
  const rollbackFile = join(directory, 'origin-before-journal-updates.sqlite')
  await copyFile(originOptions.file, rollbackFile)
  const rollback = new PortableReceiver({ ...originOptions, file: rollbackFile, publishers: { policy: originPolicy } })

  const cached = await snapshotStatuses(origin, [first, child, late])
  const requests = []
  let journal = origin
  let interruptNext = false
  let interrupted
  let unavailable = false
  const trusted = { trial: { publicKey: issuers.trial.publicKey,
    check: async (ids) => ids.map((id) => cached.get(id)),
    changes: (request) => {
      requests.push(request)
      if (unavailable) throw new Error('Issuer journal temporarily unavailable')
      const page = journal.readDerivedExportChanges({ ...request, limit: 1 })
      if (interruptNext && page.has_more) {
        interrupted = page
        unavailable = true
      }
      return page
    },
  } }
  const destination = openDestination(trusted)
  const imported = await destination.importDerived(signedChild)
  assert.deepEqual(await destination.searchCopiedNotes('originjournalchild'), { records: [imported], complete: true })

  const parentUpdate = await origin.derive(artifact('handoff', first.id), render('\nRevised signed ancestor.'))
  const lateUpdate = await origin.derive(artifact('late-journal-import', late.id), renderLate('\nRevised before the first transfer.'))
  interruptNext = true
  assert.deepEqual(await destination.searchCopiedNotes('originjournalchild'), { records: [], complete: false })
  assert.deepEqual(interrupted.changes, [{ record_id: first.id, revision: parentUpdate.revision }])
  assert.equal(interrupted.has_more, true)
  assert.deepEqual(requests.at(-1), { after: interrupted.cursor, through: interrupted.through, limit: 250 })
  await expectUnavailable(destination, imported)

  requests.length = 0
  unavailable = false
  interruptNext = false
  const reopened = openDestination(trusted)
  assert.deepEqual(await reopened.searchCopiedNotes('originjournalchild'), { records: [], complete: true })
  assert.deepEqual(requests[0], { after: interrupted.cursor, through: interrupted.through, limit: 250 })
  await assert.rejects(() => reopened.importDerived(signedLate), /unavailable/i)
  const updatedBundle = await origin.exportDerived(late.id, signing)
  const updatedStatus = statusFor(updatedBundle)
  cached.set(late.id, updatedStatus)
  const current = await reopened.importDerived(updatedBundle)
  assert.equal(current.markdown, lateUpdate.markdown)

  journal = rollback
  const frozenHead = origin.readDerivedExportChanges().cursor
  assert.deepEqual(rollback.readDerivedExportChanges({ after: frozenHead }), { error: 'cursor_reset_required' })
  assert.deepEqual(await reopened.searchCopiedNotes('originjournalchild'), { records: [], complete: false })
  assert.deepEqual(requests.at(-1), { after: frozenHead, limit: 250 })
  await expectUnavailable(openDestination(trusted), imported)
  requests.length = 0
  assert.deepEqual(await reopened.searchCopiedNotes('originjournalchild'), { records: [], complete: true })
  assert.deepEqual(requests[0], { after: null, limit: 250 })
  await expectUnavailable(reopened, imported)
  assert.deepEqual(await reopened.recall([current.id]), { records: [current], unavailable: [] })

  const destinationGrant = policy.fixture.clients.codex.id
  await policy.database.prepare('UPDATE connections SET revoked_at = ? WHERE id = ?').bind(policy.fixture.now, destinationGrant).run()
  try {
    assert.deepEqual(await origin.checkDerivedExports([late.id]), [updatedStatus])
    await expectUnavailable(openDestination(trusted), current)
    assert.deepEqual((await reopened.searchCopiedNotes('latejournalartifact')).records, [])
  } finally {
    await policy.database.prepare('UPDATE connections SET revoked_at = NULL WHERE id = ?').bind(destinationGrant).run()
  }
})

test('fences a delayed initial issuer page across reset and keeps same-name key observations independent', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec("CREATE TABLE receiver_derived_imports (issuer TEXT NOT NULL); INSERT INTO receiver_derived_imports VALUES ('trial')")
  const issuer = 'trial'
  const firstKey = issuerFingerprint(generateKeyPairSync('ed25519').publicKey)
  const secondKey = issuerFingerprint(generateKeyPairSync('ed25519').publicKey)
  const originId = randomUUID()
  const originInputs = [{ issuer, originId, revision: 1, ancestors: [] }]
  const page = (cursor, revision) => ({
    changes: [{ record_id: originId, revision }], cursor, through: cursor, has_more: false,
  })
  const open = (fingerprint, changes) => new PortableIssuerSync({
    database: (read) => read(db),
    write: (write) => write(db),
    issuers: new Map([[issuer, { fingerprint, changes }]]),
  })
  const requested = Promise.withResolvers()
  const respond = Promise.withResolvers()
  const old = open(firstKey, (request) => {
    requested.resolve(request)
    return respond.promise
  })
  const delayed = old.refresh()
  assert.deepEqual(await requested.promise, { after: null, limit: 250 })

  const requests = []
  const current = open(firstKey, (request) => {
    requests.push(request)
    if (requests.length === 1) return page('first-branch', 3)
    if (requests.length === 2) return { error: 'cursor_reset_required' }
    return page('second-branch', 2)
  })
  assert.equal((await current.refresh()).complete, true)
  assert.equal((await current.refresh()).complete, false)
  const checkpoint = db.prepare('SELECT cursor, version FROM receiver_issuer_checkpoints WHERE issuer = ? AND fingerprint = ?')
  const reset = checkpoint.get(issuer, firstKey)
  assert.equal(reset.cursor, null)
  respond.resolve(page('stalled-branch', 7))
  assert.deepEqual(await delayed, { complete: false, proofs: [] })
  assert.deepEqual(checkpoint.get(issuer, firstKey), reset)

  assert.equal((await current.refresh()).complete, true)
  assert.deepEqual(requests.map(({ after }) => after), [null, 'first-branch', null])
  assert.equal(checkpoint.get(issuer, firstKey).cursor, 'second-branch')
  assert.equal(current.notSuperseded(db, originInputs), false)
  assert.equal(current.notSuperseded(db, [{ ...originInputs[0], revision: 3 }]), true)

  const otherRequests = []
  const other = open(secondKey, (request) => {
    otherRequests.push(request)
    return page('different-key', 1)
  })
  assert.equal((await other.refresh()).complete, true)
  assert.deepEqual(otherRequests, [{ after: null, limit: 250 }])
  assert.equal(other.notSuperseded(db, originInputs), true)
  assert.equal(current.notSuperseded(db, originInputs), false)
  assert.equal(checkpoint.get(issuer, secondKey).cursor, 'different-key')
})

test('enrollment fences a stale import and recovers a restored membership at the same journal head', async (t) => {
  const { directory, origin, originOptions, originPolicy, first, signing, issuers, render, openDestination } = await transferFixture(t)
  const renderChild = async ({ readDerivedNote }) => `Scopeenrollmentmarker ${(await readDerivedNote(first.id)).markdown}`
  const child = await origin.derive(artifact('scoped-child'), renderChild)
  const unrelated = await origin.derive(artifact('unrelated-origin'), render())
  const late = await origin.derive(artifact('late-origin'), render())
  const racing = await origin.derive(artifact('racing-origin'), render())
  const oldChild = await origin.exportDerived(child.id, signing)
  const signedRacing = await origin.exportDerived(racing.id, signing)
  const cached = await snapshotStatuses(origin, [first, child, late, racing])
  const principal = { principal: 'destination-fixture' }
  let activeJournal = origin
  let reviseDuringEnrollment = true
  let holdRacingEnrollment = true
  let revokeDuringEnrollment = false
  let parent
  const racingReady = Promise.withResolvers()
  const releaseRacing = Promise.withResolvers()
  const enrollments = []
  const pages = []
  const trusted = { trial: { publicKey: issuers.trial.publicKey, check: async (ids) => ids.map((id) => cached.get(id)),
    watch: async (request) => {
      if (reviseDuringEnrollment) {
        reviseDuringEnrollment = false
        parent = await origin.derive(artifact('handoff', first.id), render('\nUpdated during enrollment.'))
      }
      const reply = activeJournal.watchDerivedExportChanges(request, principal)
      enrollments.push({ request, reply })
      if (holdRacingEnrollment && request.record_ids.includes(racing.id)) {
        holdRacingEnrollment = false
        racingReady.resolve()
        await releaseRacing.promise
      }
      if (revokeDuringEnrollment) {
        await policy.database.prepare('UPDATE connections SET revoked_at = ? WHERE id = ?')
          .bind(policy.fixture.now, policy.fixture.clients.codex.id).run()
      }
      return reply
    },
    changes: (request) => {
      const reply = activeJournal.readDerivedExportChanges(request, principal)
      pages.push({ request, reply })
      return reply
    },
  } }
  const destination = openDestination(trusted)
  await assert.rejects(() => destination.importDerived(oldChild), /unavailable/i)
  assert.deepEqual(enrollments[0].request.record_ids, [child.id, first.id])
  assert.ok(enrollments[0].reply.revisions.some(({ record_id, revision }) => record_id === first.id && revision === 2))
  assert.deepEqual(await destination.searchCopiedNotes('scopeenrollmentmarker'), { records: [], complete: true })

  const corrected = await origin.derive(artifact('scoped-child', child.id), renderChild)
  const correctedBundle = await origin.exportDerived(corrected.id, signing)
  cached.set(first.id, statusFor(await origin.exportDerived(parent.id, signing)))
  cached.set(child.id, statusFor(correctedBundle))
  const accepted = await destination.importDerived(correctedBundle)
  assert.deepEqual(await destination.searchCopiedNotes('scopeenrollmentmarker'), { records: [accepted], complete: true })
  const rejected = assert.rejects(destination.importDerived(signedRacing), /unavailable/i)
  try {
    await racingReady.promise
    await origin.derive(artifact('racing-origin', racing.id), render('\nChanged after the enrollment snapshot.'))
    assert.deepEqual(await openDestination(trusted).searchCopiedNotes('scopeenrollmentmarker'), { records: [accepted], complete: true })
    assert.deepEqual(pages.at(-1).reply.changes, [])
    assert.notEqual(pages.at(-1).reply.cursor, pages.at(-1).request.after)
  } finally {
    releaseRacing.resolve()
  }
  await rejected
  assert.deepEqual(enrollments.filter(({ request }) => request.record_ids.includes(racing.id))
    .map(({ reply }) => reply.revisions[0].revision), [1, 2])
  assert.deepEqual(await destination.searchCopiedNotes('scopeenrollmentmarker'), { records: [accepted], complete: true })
  const originalRead = pages.at(-1)
  const restoredFile = join(directory, 'issuer-before-late-enrollment.sqlite')
  await copyFile(originOptions.file, restoredFile)
  const restored = new PortableReceiver({ ...originOptions, file: restoredFile, publishers: { policy: originPolicy } })

  await destination.importDerived(await origin.exportDerived(late.id, signing))
  const lateEnrollment = enrollments.at(-1)
  assert.notEqual(lateEnrollment.reply.membership, originalRead.request.membership)
  assert.deepEqual(restored.readDerivedExportChanges({ ...originalRead.request, after: originalRead.reply.cursor }, principal).changes, [])
  activeJournal = restored
  assert.deepEqual(await destination.searchCopiedNotes('scopeenrollmentmarker'), { records: [accepted], complete: false })
  assert.deepEqual(pages.at(-1).reply, { error: 'cursor_reset_required' })

  const reopened = openDestination(trusted)
  assert.deepEqual(await reopened.searchCopiedNotes('scopeenrollmentmarker'), { records: [accepted], complete: true })
  assert.notEqual(enrollments.at(-1).request.subscription, lateEnrollment.request.subscription)
  assert.deepEqual(new Set(enrollments.at(-1).request.record_ids), new Set([child.id, first.id, late.id]))
  await restored.derive(artifact('unrelated-origin', unrelated.id), render('\nUnrelated revision.'))
  assert.deepEqual(await reopened.searchCopiedNotes('scopeenrollmentmarker'), { records: [accepted], complete: true })
  assert.deepEqual(pages.at(-1).reply.changes, [])
  assert.notEqual(pages.at(-1).reply.cursor, pages.at(-1).request.after)

  const temporarilyUnknown = await origin.derive(artifact('unknown-to-restored-scope'), render())
  const signedUnknown = await origin.exportDerived(temporarilyUnknown.id, signing)
  cached.set(temporarilyUnknown.id, statusFor(signedUnknown))
  await assert.rejects(() => reopened.importDerived(signedUnknown), /enrollment.*unavailable/i)

  const duringRevocation = await restored.derive(artifact('revoked-during-scope-enrollment'), render())
  const signedRevoked = await restored.exportDerived(duringRevocation.id, signing)
  cached.set(duringRevocation.id, statusFor(signedRevoked))
  revokeDuringEnrollment = true
  try {
    await assert.rejects(() => reopened.importDerived(signedRevoked), /source.*unavailable/i)
  } finally {
    await policy.database.prepare('UPDATE connections SET revoked_at = NULL WHERE id = ?').bind(policy.fixture.clients.codex.id).run()
  }
})

test('follows a local imported ancestor through a second issuer without re-signing the forwarded import', async (t) => {
  const { directory, origin, first, signed, signing, render, openDestination, destinationOptions, destinationPolicyOptions } =
    await transferFixture(t)
  const middle = openDestination()
  const forwarded = await middle.importDerived(signed)
  const nested = await middle.derive(artifact('nested-scope'), async ({ readDerivedNote }) =>
    `Nestedscopehandoff ${(await readDerivedNote(forwarded.id)).markdown}`)
  const legacyCheckpoint = middle.readDerivedExportChanges()
  const key = generateKeyPairSync('ed25519')
  const issuer = 'middle'
  const principal = { principal: 'second-destination' }
  const enrollments = []
  const notices = []
  const receiver = new PortableReceiver({ ...destinationOptions, file: join(directory, 'second-destination.sqlite'),
    publishers: { policy: new PortableReceiver(destinationPolicyOptions) },
    issuers: { [issuer]: { publicKey: key.publicKey, check: (ids) => middle.checkDerivedExports(ids),
      watch: (request) => {
        const response = middle.watchDerivedExportChanges(request, principal)
        enrollments.push(...response.revisions)
        return response
      },
      changes: (request) => {
        const response = middle.readDerivedExportChanges(request, principal)
        notices.push(...response.changes)
        return response
      },
    } },
  })

  const copied = await receiver.importDerived(await middle.exportDerived(nested.id, { issuer, privateKey: key.privateKey }))
  assert.ok(enrollments.some(({ record_id, revision }) => record_id === forwarded.id && revision === 1))
  assert.deepEqual(await receiver.searchCopiedNotes('nestedscopehandoff'), { records: [copied], complete: true })
  await assert.rejects(() => middle.exportDerived(forwarded.id, { issuer, privateKey: key.privateKey }), /unavailable/i)
  const updated = await origin.derive(artifact('handoff', first.id), render('\nNew issuer-only revision.'))
  assert.equal(updated.revision, 2)
  const relayed = await middle.importDerived(await origin.exportDerived(first.id, signing))
  assert.deepEqual([relayed.id, relayed.revision], [forwarded.id, 2])
  assert.deepEqual(await receiver.searchCopiedNotes('nestedscopehandoff'), { records: [], complete: true })
  assert.deepEqual(notices, [{ record_id: forwarded.id, revision: 2 }])
  await expectUnavailable(receiver, copied)
  assert.deepEqual(middle.readDerivedExportChanges({ after: legacyCheckpoint.cursor }), legacyCheckpoint)
  const newNested = await middle.derive(artifact('nested-scope', nested.id), async ({ readDerivedNote }) =>
    `Nestedscopehandoff ${(await readDerivedNote(forwarded.id)).markdown}`)
  assert.deepEqual(middle.readDerivedExportChanges({ after: legacyCheckpoint.cursor }).changes,
    [{ record_id: nested.id, revision: newNested.revision }])
})
