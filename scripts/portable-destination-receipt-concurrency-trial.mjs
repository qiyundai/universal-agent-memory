import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { derivedCommitment, verifyDerived } from './portable-attestations.mjs'
import { makeFixture } from './fixture.mjs'
import { PortableReceiver } from './portable-receiver.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { openSignedIssuerService } from './portable-signed-service.mjs'
import { openRevisionWitnessEndpoint, openSignedReceiptRelay } from './portable-signed-trial-fixture.mjs'
import { runTrialAdapter } from './portable-trial-adapter.mjs'
import { callPortablePublisher, openPortablePublisher } from './portable-trial-fixture.mjs'

const { values } = parseArgs({ options: { adapter: { type: 'string' }, bundle: { type: 'string', default: '.generated/build' },
  'expect-conservative': { type: 'boolean' }, 'concurrent-writer': { type: 'string' } } })
const adapter = values.adapter ? resolve(values.adapter)
  : fileURLToPath(new URL('./portable-signed-interop-receiver.mjs', import.meta.url))
const receiverSha256 = createHash('sha256').update(await readFile(adapter)).digest('hex')
const archivedSha256 = 'e7a10b6facf03f32fe40f0ba0f48c87daca9a6b6e16c0e1f6aafc01b561f50e2'
if (values['expect-conservative']) assert.equal(receiverSha256, archivedSha256)
const concurrentWriter = values['concurrent-writer'] ? resolve(values['concurrent-writer']) : adapter
const writerSha256 = createHash('sha256').update(await readFile(concurrentWriter)).digest('hex')
if (values['concurrent-writer']) assert.equal(writerSha256, archivedSha256)
const fixture = makeFixture()
const scopes = [
  { name: 'stable', owner: fixture.clients.owner, issuer: fixture.clients.reader, reader: fixture.clients.claude },
  { name: 'west', owner: fixture.clients.outsider }, { name: 'east', owner: fixture.clients.secondOwner },
]
for (const scope of scopes.slice(1)) {
  for (const role of ['issuer', 'reader']) {
    const name = `${scope.name}-${role}`
    scope[role] = { ...scope.owner, id: randomUUID(), label: name, role: 'agent', access: 'read',
      token: 'uam_' + randomBytes(32).toString('base64url') }
    fixture.clients[name] = scope[role]
  }
}
await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/portable-destination-receipt-concurrency-'))
const publisher = await openPortablePublisher(values.bundle, fixture)
const resources = [publisher]
const pulls = []
const proofReads = []
let aliasApprovedDuringArchive = false
const evidence = { receiverSha256, aliasWriterSha256: writerSha256, archivedConservative: values['expect-conservative'] === true, disjoint: [] }
let phase = 'setup'
let pendingProof

function holdStableProof(beforeForward = false) {
  assert.equal(pendingProof, undefined)
  const arrived = Promise.withResolvers()
  const released = Promise.withResolvers()
  pendingProof = { arrived, released, beforeForward }
  return { arrived: arrived.promise, release: released.resolve }
}

async function bounded(promise, message) {
  const signal = new AbortController()
  try {
    return await Promise.race([promise, delay(3000, undefined, { signal: signal.signal, ref: false }).then(() => assert.fail(message))])
  } finally {
    signal.abort()
  }
}

async function sourceRows(response) {
  assert.equal(response.status, 200)
  const raw = await response.clone().text()
  const wire = response.headers.get('Content-Type')?.includes('text/event-stream')
    ? raw.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : raw
  return JSON.parse(wire).result?.structuredContent.records
}

async function fetchProof(url, options) {
  const scope = scopes.find(({ reader }) => options.headers.Authorization === `Bearer ${reader.token}`)
  assert.ok(scope)
  const { params } = JSON.parse(options.body)
  assert.equal(params.name, 'check_memory_revisions')
  assert.equal(params.arguments.space_id, scope.owner.scope)
  const requestedDuring = phase
  const gate = scope.name === 'stable' ? pendingProof : undefined
  if (gate) pendingProof = undefined
  if (gate?.beforeForward) {
    gate.arrived.resolve(params.arguments.record_ids)
    await gate.released.promise
  }
  const response = await publisher.worker.fetch(url, options)
  const rows = await sourceRows(response)
  proofReads.push({ phase: requestedDuring, scope: scope.name, status: response.status, rows })
  if (gate && !gate.beforeForward) {
    gate.arrived.resolve(rows)
    await gate.released.promise
  }
  return response
}

function stored(file, id) {
  const database = new DatabaseSync(file, { readOnly: true })
  try {
    const copy = database.prepare('SELECT revision, payload, signature FROM copies WHERE id = ?').get(id)
    const floor = database.prepare('SELECT revision FROM observed WHERE id = ?').get(id)
    const target = database.prepare('SELECT subscription FROM targets WHERE id = ?').get(id)
    const members = database.prepare('SELECT revision, commitment, conflict FROM quorum_observed WHERE id = ? ORDER BY member_key').all(id)
    return { copy: { ...copy }, floor: { ...floor }, target: { ...target }, members: members.map((row) => ({ ...row })) }
  } finally {
    database.close()
  }
}

function receipt(proof) {
  assert.equal(proof.receipts.length, 1)
  const { endpoint, space_id, record_id, revision } = proof.receipts[0]
  return { endpoint, space_id, record_id, revision }
}

function publisherFloor(file, { endpoint, space_id, record_id }) {
  const database = new DatabaseSync(file, { readOnly: true })
  try {
    const floor = database.prepare('SELECT revision, unavailable FROM publisher_observed WHERE authority = ? AND record_id = ?')
      .get(JSON.stringify([endpoint, space_id]), record_id)
    return floor ? { ...floor } : null
  } finally {
    database.close()
  }
}

function journalHead(file) {
  const database = new DatabaseSync(file, { readOnly: true })
  try {
    return database.prepare('SELECT max(sequence) AS head FROM receiver_issuer_revisions').get().head
  } finally {
    database.close()
  }
}

function exact(record) {
  return { records: [record], unavailable: [], complete: true }
}

async function whileStableHeld(stable, recall, action, releasePhase = phase) {
  const gate = holdStableProof()
  const started = performance.now()
  const foreground = recall(stable).then((reply) => ({ reply, durationMs: Math.round((performance.now() - started) * 10) / 10 }),
    (error) => ({ error }))
  try {
    const captured = await bounded(gate.arrived, 'The real stable source response was not captured')
    assert.deepEqual(captured, [{ record_id: stable.note.id, status: 'available', revision: receipt(stable.proof).revision }])
    const concurrentResult = await bounded(action(), 'The concurrent receiver did not finish during the held source proof')
    phase = releasePhase
    gate.release()
    const result = await bounded(foreground, 'The stable recall did not finish after source release')
    assert.ifError(result.error)
    return { ...result, heldSourceRevision: captured[0].revision, concurrentResult }
  } finally {
    gate.release()
    await foreground
  }
}

try {
  const relay = await openSignedReceiptRelay({ worker: { fetch: fetchProof } },
    Object.fromEntries(scopes.map(({ name, reader }) => [name, reader])))
  resources.push(relay)
  const signing = { issuer: 'destination-receipt-concurrency', ...generateKeyPairSync('ed25519') }
  const publicWire = (key) => key.export({ format: 'der', type: 'spki' }).toString('base64url')
  const sourceOptions = (scope) => ({ file: join(directory, `${scope.name}-issuer.sqlite`), endpoint: relay.endpoint,
    spaceId: scope.owner.scope, token: scope.issuer.token, fetch: (url, request) => publisher.worker.fetch(url, request) })
  const secondaries = scopes.slice(1).map((scope) => new PortableReceiver(sourceOptions(scope)))
  const issuer = new PortableReceiver({ ...sourceOptions(scopes[0]), publishers: { west: secondaries[0], east: secondaries[1] } })
  const sources = [issuer, ...secondaries]
  async function derive({ scope, note, source }, name, id) {
    const copy = await issuer.derive({ ...(id ? { id } : {}), path: `signed/${name}.md`, title: name }, async ({ readCopiedNotes }) => {
      const [record] = await readCopiedNotes([note.id], scope.name === 'stable' ? undefined : scope.name)
      return name === 'alias' ? `Alias: ${record.markdown}` : record.markdown
    })
    const bundle = await issuer.exportDerived(copy.id, signing)
    const proof = verifyDerived(bundle, signing.publicKey)
    assert.deepEqual(proof.record, copy)
    return { scope, note, source, copy, bundle, proof }
  }

  const notes = []
  for (const [index, scope] of scopes.entries()) {
    const note = await callPortablePublisher(publisher.worker, scope.owner, 'create_memory', { space_id: scope.owner.scope,
      path: `original/${scope.name}.md`, title: scope.name, markdown: `Verified revision one in ${scope.name}.`, type: 'note' })
    const source = sources[index]
    assert.deepEqual((await source.importRecords([note.id])).records.map(({ id, revision }) => [id, revision]), [[note.id, 1]])
    const artifact = await derive({ scope, note, source }, scope.name)
    assert.deepEqual(receipt(artifact.proof), { endpoint: relay.endpoint, space_id: scope.owner.scope, record_id: note.id, revision: 1 })
    notes.push(artifact)
  }
  const [stable, west, east] = notes
  const originalReceipt = receipt(stable.proof)
  for (const artifact of [west, east]) {
    assert.notEqual(receipt(artifact.proof).space_id, originalReceipt.space_id)
    assert.notEqual(receipt(artifact.proof).record_id, originalReceipt.record_id)
  }
  const alias = await derive(stable, 'alias')
  assert.notEqual(alias.copy.id, stable.copy.id)
  assert.deepEqual(alias.proof.receipts, stable.proof.receipts)
  notes.push(alias)

  const token = randomBytes(32).toString('base64url')
  const observedIssuer = Object.fromEntries(['watchDerivedExportChanges', 'readDerivedExportChanges']
    .map((method) => [method, (...args) => issuer[method](...args)]))
  observedIssuer.checkDerivedExports = async (...args) => {
    const rows = await issuer.checkDerivedExports(...args)
    if (phase === 'archive-proof' && rows.some((row) => row.record_id === alias.copy.id && row.status === 'available' && row.revision === 2)) {
      aliasApprovedDuringArchive = true
    }
    return rows
  }
  observedIssuer.readPublishedBundle = async (...args) => {
    const bundle = await issuer.readPublishedBundle(...args)
    pulls.push({ phase, id: args[1], afterRevision: args[2], revision: bundle ? verifyDerived(bundle, signing.publicKey).record.revision : null })
    return bundle
  }
  const site = await openSignedIssuerService(observedIssuer, { issuer: signing.issuer,
    readers: [{ token, principal: signing.issuer, bundleRecordIds: notes.map(({ copy }) => copy.id) }] })
  resources.push(site)
  const checkpoint = issuer.exportDerivedRevisionCheckpoint(notes.map(({ copy }) => copy.id), signing)
  const witnesses = []
  const members = []
  for (let index = 0; index < 4; index++) {
    const keys = generateKeyPairSync('ed25519')
    const witness = new PortableRevisionWitness({ file: join(directory, `witness-${index}.sqlite`), privateKey: keys.privateKey,
      issuers: { [signing.issuer]: signing.publicKey } })
    assert.equal(witness.accept(checkpoint), notes.length)
    witnesses.push(witness)
    const endpoint = await openRevisionWitnessEndpoint((body) => witness.check(body))
    resources.push(endpoint)
    members.push({ endpoint: endpoint.endpoint, bearer: endpoint.token, public_key: publicWire(keys.publicKey) })
  }

  const file = join(directory, 'shared.sqlite')
  const config = { file, issuer: { name: signing.issuer, endpoint: site.endpoint, bearer: token,
    public_key: publicWire(signing.publicKey), pull: true }, publishers: scopes.map(({ reader }) => ({
    endpoint: relay.endpoint, space_id: reader.scope, bearer: reader.token,
  })), revision_witnesses: { members, max_faults: 1 } }
  const invoke = (artifact, operation = 'recall', executable = adapter) => runTrialAdapter(process.execPath, [executable, '--store-root', directory], {
    ...config, operation, record_ids: [artifact.copy.id], ...(operation === 'import' ? { bundle: artifact.bundle } : {}),
  })
  const recall = (artifact) => invoke(artifact)
  for (const artifact of notes) assert.deepEqual(await invoke(artifact, 'import'), exact(artifact.copy))

  async function publishReplacement(artifact, name) {
    const { scope, note, source, copy } = artifact
    const markdown = `Real revision two for ${name}.`
    const edited = await callPortablePublisher(publisher.worker, scope.owner, 'update_memory', { record_id: note.id,
      expected_revision: 1, patch: { markdown } })
    assert.equal(edited.revision, 2)
    assert.deepEqual((await source.importRecords([note.id])).records.map(({ id, revision }) => [id, revision]), [[note.id, 2]])
    const replacement = await derive(artifact, name, copy.id)
    assert.equal(replacement.copy.id, copy.id)
    assert.equal(replacement.copy.revision, 2)
    assert.equal(replacement.copy.markdown, name === 'alias' ? `Alias: ${markdown}` : markdown)
    assert.deepEqual(receipt(replacement.proof), { ...receipt(artifact.proof), revision: 2 })
    certifyReplacement(replacement)
    return replacement
  }

  function certifyReplacement({ bundle, copy }) {
    issuer.savePublishedBundle(bundle, signing)
    const checkpoint = issuer.exportDerivedRevisionCheckpoint([copy.id], signing)
    for (const witness of witnesses) assert.equal(witness.accept(checkpoint), 1)
  }

  async function install(replacement, executable = adapter) {
    assert.equal(stored(file, replacement.copy.id).copy.revision, 1)
    assert.deepEqual(await invoke(replacement, 'recall', executable), exact(replacement.copy))
    const { copy, members } = stored(file, replacement.copy.id)
    assert.deepEqual(copy, { revision: 2, ...replacement.bundle })
    assert.deepEqual(members, Array.from({ length: 4 }, () => ({ revision: 2, commitment: derivedCommitment(replacement.proof), conflict: 0 })))
    assert.ok(pulls.some(({ phase: stage, id, afterRevision, revision }) => stage === phase && id === replacement.copy.id &&
      afterRevision === 1 && revision === 2))
    const sourceReceipt = receipt(replacement.proof)
    assert.ok(proofReads.some(({ phase: stage, rows }) => stage === phase &&
      rows.some((row) => row.record_id === sourceReceipt.record_id && row.revision === 2 && row.status === 'available')))
    return { revision: copy.revision, witnessFloors: members.length }
  }

  const replacements = [await publishReplacement(west, 'west'), await publishReplacement(east, 'east')]
  assert.deepEqual(await recall(stable), exact(stable.copy))
  const stableBefore = stored(file, stable.copy.id)
  for (const replacement of replacements) {
    phase = `disjoint-${replacement.scope.name}`
    const result = await whileStableHeld(stable, recall, () => install(replacement))
    assert.deepEqual(result.reply, exact(stable.copy))
    assert.deepEqual(stored(file, stable.copy.id), stableBefore)
    const stableProofs = proofReads.filter((entry) => entry.phase === phase && entry.scope === 'stable')
    evidence.disjoint.push({ scope: replacement.scope.name, stableRevision: result.reply.records[0].revision,
      sourceChecks: stableProofs.length, installed: result.concurrentResult, durationMs: result.durationMs })
    assert.equal(stableProofs.length, values['expect-conservative'] ? 2 : 1, 'Unexpected stable source check count during a disjoint install')
    assert.ok(stableProofs.every(({ rows }) => rows.length === 1 && rows[0].record_id === stable.note.id &&
      rows[0].status === 'available' && rows[0].revision === 1))
  }

  phase = 'alias-old-proof'
  const result = await whileStableHeld(stable, recall, async () => {
    phase = 'alias-install'
    const replacement = await publishReplacement(alias, 'alias')
    const installed = await install(replacement, concurrentWriter)
    assert.deepEqual(stored(file, stable.copy.id), stableBefore)
    const beforeRelease = values['expect-conservative'] ? null : publisherFloor(file, originalReceipt)
    if (!values['expect-conservative'] && !values['concurrent-writer']) assert.deepEqual(beforeRelease, { revision: 2, unavailable: 0 })
    return { ...installed, publisherFloorBeforeRelease: beforeRelease }
  }, 'alias-release')
  assert.deepEqual(result.reply.records, [])
  assert.deepEqual(result.reply.unavailable, [stable.copy.id])
  assert.deepEqual(stored(file, stable.copy.id), stableBefore)
  phase = 'fresh-after-alias'
  const fresh = await recall(stable)
  assert.deepEqual(fresh.records, [])
  assert.deepEqual(fresh.unavailable, [stable.copy.id])
  assert.deepEqual(stored(file, stable.copy.id), stableBefore)
  evidence.sharedReceipt = { heldSourceRevision: result.heldSourceRevision, aliasRevision: result.concurrentResult.revision,
    aliasWitnessFloors: result.concurrentResult.witnessFloors, stableWithheld: true, stableProofRowsUnchanged: true,
    publisherFloorBeforeRelease: result.concurrentResult.publisherFloorBeforeRelease,
    freshRecallWithheld: true, durationMs: result.durationMs }

  phase = 'prepare-unavailable-proof'
  const stableTwo = await derive(stable, 'stable', stable.copy.id)
  assert.equal(stableTwo.copy.revision, 2)
  assert.deepEqual(receipt(stableTwo.proof), { ...originalReceipt, revision: 2 })
  certifyReplacement(stableTwo)
  await install(stableTwo)
  const copiesBeforeArchive = [stable, alias].map(({ copy }) => stored(file, copy.id))
  const issuerFile = sourceOptions(scopes[0]).file
  const journalBeforeArchive = journalHead(issuerFile)
  const pullsBeforeArchive = pulls.length
  phase = 'archive-old-proof'
  const negative = await whileStableHeld(stableTwo, recall, async () => {
    phase = 'archive-proof'
    const gate = holdStableProof(true)
    const pending = recall(alias).then((reply) => ({ reply }), (error) => ({ error }))
    try {
      assert.deepEqual(await bounded(gate.arrived, 'Alias did not reach its publisher check before archive'), [stable.note.id])
      assert.equal(aliasApprovedDuringArchive, true)
      const ownerOrigin = new URL(publisher.endpoint).origin
      const archived = await publisher.worker.fetch(`${ownerOrigin}/vault/action`, { method: 'POST', redirect: 'manual',
        headers: { Origin: ownerOrigin, Cookie: `uam_trial=${stable.scope.owner.token}` },
        body: new URLSearchParams({ intent: 'archive', record: stable.note.id, space: stable.scope.owner.scope, revision: '2' }) })
      assert.equal(archived.status, 303)
      assert.deepEqual(await publisher.db.prepare('SELECT status, revision FROM records WHERE id = ?').bind(stable.note.id).first(),
        { status: 'archived', revision: 3 })
      gate.release()
      const aliasResponse = await bounded(pending, 'Alias did not finish after its source was archived')
      assert.ifError(aliasResponse.error)
      assert.deepEqual(aliasResponse.reply, { records: [], unavailable: [alias.copy.id], complete: true })
      assert.deepEqual(proofReads.filter((entry) => entry.phase === 'archive-proof'), [{ phase: 'archive-proof', scope: 'stable',
        status: 200, rows: [{ record_id: stable.note.id, status: 'unavailable' }] }])
      assert.deepEqual([stable, alias].map(({ copy }) => stored(file, copy.id)), copiesBeforeArchive)
      const floor = values['expect-conservative'] ? null : publisherFloor(file, originalReceipt)
      if (!values['expect-conservative']) assert.deepEqual(floor, { revision: 2, unavailable: 1 })
      return floor
    } finally {
      gate.release()
      await pending
    }
  }, 'archive-release')
  if (!values['expect-conservative'] || negative.reply.records.length === 0) {
    assert.deepEqual(negative.reply.records, [])
    assert.deepEqual(negative.reply.unavailable, [stable.copy.id])
  } else assert.deepEqual(negative.reply, exact(stableTwo.copy))
  assert.equal(pulls.length, pullsBeforeArchive)
  assert.equal(journalHead(issuerFile), journalBeforeArchive)
  assert.deepEqual([stable, alias].map(({ copy }) => stored(file, copy.id)), copiesBeforeArchive)
  evidence.unavailableReceipt = { heldSourceRevision: negative.heldSourceRevision, publisherFloorBeforeRelease: negative.concurrentResult,
    stableWithheld: negative.reply.records.length === 0, copyAndWitnessRowsUnchanged: true, issuerJournalUnchanged: true, bundlePulls: 0 }
  evidence.passed = true
} finally {
  await Promise.allSettled(resources.reverse().map((resource) => resource.close()))
  const file = join(directory, 'evidence.json')
  await writeFile(file, JSON.stringify({ ...evidence, pulls, proofReads }, null, 2) + '\n')
  console.log(JSON.stringify({ evidence: file, ...evidence }))
}
