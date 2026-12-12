import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { derivedCommitment, issuerFingerprint, verifyDerived } from './portable-attestations.mjs'
import { makeFixture } from './fixture.mjs'
import { PortableReceiver } from './portable-receiver.mjs'
import { verifyRevisionWitness } from './portable-revision-proof.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { openSignedIssuerService } from './portable-signed-service.mjs'
import { openRevisionWitnessEndpoint, openSignedReceiptRelay } from './portable-signed-trial-fixture.mjs'
import { runTrialAdapter } from './portable-trial-adapter.mjs'
import { callPortablePublisher, openPortablePublisher } from './portable-trial-fixture.mjs'

const { values } = parseArgs({ options: { adapter: { type: 'string' }, bundle: { type: 'string', default: '.generated/build' },
  'expect-conservative': { type: 'boolean' }, 'expect-early-retry': { type: 'boolean' }, 'concurrent-writer': { type: 'string' } } })
const adapter = values.adapter ? resolve(values.adapter)
  : fileURLToPath(new URL('./portable-signed-interop-receiver.mjs', import.meta.url))
const receiverSha256 = createHash('sha256').update(await readFile(adapter)).digest('hex')
const archivedSha256 = 'e7a10b6facf03f32fe40f0ba0f48c87daca9a6b6e16c0e1f6aafc01b561f50e2'
const preEarlyFenceSha256 = 'ead0c3becf0283c80d8a2ddd17aa133b94cc2745181ff07a33d1da96db1d7eed'
if (values['expect-conservative']) assert.equal(receiverSha256, archivedSha256)
if (values['expect-early-retry']) assert.equal(receiverSha256, preEarlyFenceSha256)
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
const issuerChecks = []
const witnessChecks = []
const journalReads = []
let aliasApprovedDuringArchive = false
const evidence = { receiverSha256, aliasWriterSha256: writerSha256, archivedConservative: values['expect-conservative'] === true,
  archivedEarlyRetry: values['expect-early-retry'] === true, disjoint: [], earlyProofs: [] }
let phase = 'setup'
const proofGates = new Map()

function holdProof(dependency, { beforeForward = false, count = 1 } = {}) {
  assert.equal(proofGates.has(dependency), false)
  const arrived = Promise.withResolvers()
  const released = Promise.withResolvers()
  let remaining = count
  proofGates.set(dependency, {
    beforeForward,
    pause(proof) {
      remaining--
      if (!remaining) {
        proofGates.delete(dependency)
        arrived.resolve(proof)
      }
      return released.promise
    },
  })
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
  const gate = scope.name === 'stable' ? proofGates.get('publisher') : undefined
  if (gate?.beforeForward) await gate.pause(params.arguments.record_ids)
  const response = await publisher.worker.fetch(url, options)
  const rows = await sourceRows(response)
  proofReads.push({ phase: requestedDuring, scope: scope.name, status: response.status, rows })
  if (gate && !gate.beforeForward) await gate.pause(rows)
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

function receiverJournal(file, ids) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const scope = db.prepare('SELECT subscription, membership, cursor, through, pending FROM scope WHERE slot = 1').get()
    const observed = db.prepare('SELECT revision FROM observed WHERE id = ?')
    return { ...scope, observed: ids.map((id) => observed.get(id)?.revision) }
  } finally {
    db.close()
  }
}

function exact(record) {
  return { records: [record], unavailable: [], complete: true }
}

async function whileStableHeld(stable, recall, action, { dependency = 'publisher', releasePhase = phase } = {}) {
  const gate = holdProof(dependency, { count: dependency === 'witness' ? 2 : 1 })
  const started = performance.now()
  let settled = false
  const foreground = recall(stable).then((reply) => ({ reply, durationMs: Math.round((performance.now() - started) * 10) / 10 }),
    (error) => ({ error })).finally(() => { settled = true })
  try {
    const captured = await bounded(gate.arrived, `The stable ${dependency} response was not captured`)
    if (dependency === 'publisher') {
      assert.deepEqual(captured, [{ record_id: stable.note.id, status: 'available', revision: receipt(stable.proof).revision }])
    }
    const concurrentResult = await bounded(action(), `The concurrent receiver did not finish during the held ${dependency} proof`)
    assert.equal(settled, false, `The stable recall finished before ${dependency} release`)
    phase = releasePhase
    gate.release()
    const result = await bounded(foreground, `The stable recall did not finish after ${dependency} release`)
    assert.ifError(result.error)
    return { ...result, captured, concurrentResult }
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
  const stableCommitment = derivedCommitment(stable.proof)
  for (const artifact of [west, east]) {
    assert.notEqual(receipt(artifact.proof).space_id, originalReceipt.space_id)
    assert.notEqual(receipt(artifact.proof).record_id, originalReceipt.record_id)
  }
  const alias = await derive(stable, 'alias')
  assert.notEqual(alias.copy.id, stable.copy.id)
  assert.deepEqual(alias.proof.receipts, stable.proof.receipts)
  notes.push(alias)

  const token = randomBytes(32).toString('base64url')
  const journalStore = join(directory, 'concurrent-journal.sqlite')
  const writerIds = [west.copy.id, east.copy.id]
  const observedIssuer = { watchDerivedExportChanges: (...args) => issuer.watchDerivedExportChanges(...args) }
  observedIssuer.readDerivedExportChanges = async (request, authorization) => {
    const stage = phase
    const beforeReply = stage === 'journal-resume' ? receiverJournal(journalStore, writerIds) : undefined
    const reply = await issuer.readDerivedExportChanges(request, authorization)
    if (stage === 'journal-resume') journalReads.push({ request, reply, beforeReply })
    if (stage === 'journal-held') await proofGates.get('changes')?.pause({ request, reply })
    return reply
  }
  observedIssuer.checkDerivedExports = async (...args) => {
    const requestedDuring = phase
    const rows = await issuer.checkDerivedExports(...args)
    if (rows.some(({ record_id }) => record_id === stable.copy.id)) {
      issuerChecks.push({ phase: requestedDuring, rows })
      await proofGates.get('issuer')?.pause(rows)
    }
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
  const issuerKey = issuerFingerprint(signing.publicKey)
  const witnesses = []
  const members = []
  for (let index = 0; index < 4; index++) {
    const keys = generateKeyPairSync('ed25519')
    const witness = new PortableRevisionWitness({ file: join(directory, `witness-${index}.sqlite`), privateKey: keys.privateKey,
      issuers: { [signing.issuer]: signing.publicKey } })
    assert.equal(witness.accept(checkpoint), notes.length)
    witnesses.push(witness)
    const endpoint = await openRevisionWitnessEndpoint(async (body) => {
      const envelope = witness.check(body)
      if (body.record_ids.includes(stable.copy.id)) {
        const proof = verifyRevisionWitness(envelope, keys.publicKey)
        assert.equal(proof.nonce, body.nonce)
        assert.equal(proof.issuer, signing.issuer)
        assert.equal(proof.issuer_key, issuerKey)
        witnessChecks.push({ phase, member: index, rows: proof.records })
        if (index < 2) await proofGates.get('witness')?.pause(proof.records)
      }
      return envelope
    })
    resources.push(endpoint)
    members.push({ endpoint: endpoint.endpoint, bearer: endpoint.token, public_key: publicWire(keys.publicKey) })
  }

  const file = join(directory, 'shared.sqlite')
  const config = { issuer: { name: signing.issuer, endpoint: site.endpoint, bearer: token,
    public_key: publicWire(signing.publicKey), pull: true }, publishers: scopes.map(({ reader }) => ({
    endpoint: relay.endpoint, space_id: reader.scope, bearer: reader.token,
  })), revision_witnesses: { members, max_faults: 1 } }
  const invoke = (artifact, operation = 'recall', executable = adapter, store = file, recordIds = [artifact.copy.id]) =>
    runTrialAdapter(process.execPath, [executable, '--store-root', directory], {
      ...config, file: store, operation, record_ids: recordIds, ...(operation === 'import' ? { bundle: artifact.bundle } : {}),
    })
  const recall = (artifact) => invoke(artifact)
  for (const artifact of notes) assert.deepEqual(await invoke(artifact, 'import'), exact(artifact.copy))
  const earlyCases = [{ dependency: 'witness', writer: west }, { dependency: 'issuer', writer: east }]
  for (const scenario of earlyCases) {
    scenario.store = join(directory, `early-${scenario.dependency}.sqlite`)
    for (const artifact of [stable, scenario.writer]) {
      assert.deepEqual(await invoke(artifact, 'import', adapter, scenario.store), exact(artifact.copy))
    }
  }

  const concurrentImportStore = join(directory, 'concurrent-import.sqlite')
  assert.deepEqual(await invoke(stable, 'import', adapter, concurrentImportStore), exact(stable.copy))
  phase = 'concurrent-import'
  const importedDuringRecall = await whileStableHeld(stable,
    (artifact) => invoke(artifact, 'recall', adapter, concurrentImportStore, [artifact.copy.id, alias.copy.id]),
    () => invoke(alias, 'import', adapter, concurrentImportStore), { dependency: 'witness' })
  assert.deepEqual(importedDuringRecall.concurrentResult, exact(alias.copy))
  assert.deepEqual(importedDuringRecall.reply, { records: [stable.copy, alias.copy], unavailable: [], complete: true })
  evidence.concurrentImportVisible = true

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

  async function install(replacement, executable = adapter, store = file) {
    assert.equal(stored(store, replacement.copy.id).copy.revision, 1)
    assert.deepEqual(await invoke(replacement, 'recall', executable, store), exact(replacement.copy))
    const { copy, members } = stored(store, replacement.copy.id)
    assert.deepEqual(copy, { revision: 2, ...replacement.bundle })
    assert.deepEqual(members, Array.from({ length: 4 }, () => ({ revision: 2, commitment: derivedCommitment(replacement.proof), conflict: 0 })))
    assert.ok(pulls.some(({ phase: stage, id, afterRevision, revision }) => stage === phase && id === replacement.copy.id &&
      afterRevision === 1 && revision === 2))
    const sourceReceipt = receipt(replacement.proof)
    assert.ok(proofReads.some(({ phase: stage, rows }) => stage === phase &&
      rows.some((row) => row.record_id === sourceReceipt.record_id && row.revision === 2 && row.status === 'available')))
    return { revision: copy.revision, witnessFloors: members.length }
  }

  const testJournal = !values['expect-early-retry'] && !values['expect-conservative']
  if (testJournal) {
    for (const artifact of [stable, west, east]) {
      assert.deepEqual(await invoke(artifact, 'import', adapter, journalStore), exact(artifact.copy))
    }
    assert.deepEqual(await invoke(stable, 'recall', adapter, journalStore), exact(stable.copy))
  }
  const westTwo = await publishReplacement(west, 'west')
  let eastTwo
  if (testJournal) {
    phase = 'journal-held'
    const before = receiverJournal(journalStore, writerIds)
    const raced = await whileStableHeld(stable, (artifact) => invoke(artifact, 'recall', adapter, journalStore), async () => {
      phase = 'journal-winner'
      eastTwo = await publishReplacement(east, 'east')
      await install(eastTwo, adapter, journalStore)
      return receiverJournal(journalStore, writerIds)
    }, { dependency: 'changes', releasePhase: 'journal-resume' })
    const { request, reply } = raced.captured
    const winner = raced.concurrentResult
    assert.deepEqual(before.observed, [1, 1])
    assert.equal(request.after, before.cursor)
    assert.equal(request.membership, winner.membership)
    assert.deepEqual(reply.changes, [{ record_id: west.copy.id, revision: 2 }])
    assert.notEqual(reply.cursor, winner.cursor)
    assert.deepEqual(winner.observed, [2, 2])
    assert.equal(journalReads.length, 1)
    assert.equal(journalReads[0].request.after, winner.cursor)
    assert.deepEqual(journalReads[0].beforeReply, winner)
    assert.deepEqual(journalReads[0].reply.changes, [])
    assert.deepEqual(receiverJournal(journalStore, writerIds), winner)
    assert.deepEqual(raced.reply, exact(stable.copy))
    evidence.journalResumedAtWinner = true
  } else eastTwo = await publishReplacement(east, 'east')
  const replacements = [westTwo, eastTwo]
  const expectedWitness = [{ record_id: stable.copy.id, revision: 1, commitment: stableCommitment, conflict: false }]
  const expectedIssuer = [{ record_id: stable.copy.id, status: 'available', revision: 1, commitment: stableCommitment,
    digest: createHash('sha256').update(stable.copy.markdown).digest('hex') }]
  for (const { dependency, writer, store } of earlyCases) {
    const read = (artifact) => invoke(artifact, 'recall', adapter, store, [artifact.copy.id, alias.copy.id])
    const expected = { ...exact(stable.copy), unavailable: [alias.copy.id] }
    phase = `warm-${dependency}`
    assert.deepEqual(await read(stable), expected)
    const initial = stored(store, stable.copy.id)
    const replacement = replacements.find(({ scope }) => scope === writer.scope)
    phase = `early-${dependency}`
    const result = await whileStableHeld(stable, read, () => install(replacement, adapter, store), { dependency })
    assert.deepEqual(result.captured, dependency === 'witness' ? expectedWitness : expectedIssuer)
    assert.deepEqual(result.reply, expected)
    assert.deepEqual(stored(store, stable.copy.id), initial)
    const checks = witnessChecks.filter((entry) => entry.phase === phase)
    const memberChecks = members.map((_, member) => checks.filter((entry) => entry.member === member).length)
    const originChecks = issuerChecks.filter((entry) => entry.phase === phase)
    const sourceChecks = proofReads.filter((entry) => entry.phase === phase && entry.scope === 'stable')
    evidence.earlyProofs.push({ dependency, stableRevision: result.reply.records[0].revision, unimportedWithheld: true, memberChecks,
      issuerChecks: originChecks.length, sourceChecks: sourceChecks.length, installed: result.concurrentResult, durationMs: result.durationMs })
    for (const { rows } of checks) assert.deepEqual(rows, expectedWitness)
    for (const { rows } of originChecks) assert.deepEqual(rows, expectedIssuer)
    for (const { rows } of sourceChecks) {
      assert.deepEqual(rows, [{ record_id: stable.note.id, status: 'available', revision: 1 }])
    }
    if (values['expect-conservative'] || values['expect-early-retry']) {
      if (dependency === 'witness') assert.equal(memberChecks[0], 2)
      else assert.equal(originChecks.length, 2)
    } else {
      assert.deepEqual(memberChecks, [1, 1, 1, 1])
      assert.equal(originChecks.length, 1)
      assert.equal(sourceChecks.length, 1)
    }
  }

  phase = 'warm-disjoint'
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
  }, { releasePhase: 'alias-release' })
  assert.deepEqual(result.reply.records, [])
  assert.deepEqual(result.reply.unavailable, [stable.copy.id])
  assert.deepEqual(stored(file, stable.copy.id), stableBefore)
  phase = 'fresh-after-alias'
  const fresh = await recall(stable)
  assert.deepEqual(fresh.records, [])
  assert.deepEqual(fresh.unavailable, [stable.copy.id])
  assert.deepEqual(stored(file, stable.copy.id), stableBefore)
  evidence.sharedReceipt = { heldSourceRevision: result.captured[0].revision, aliasRevision: result.concurrentResult.revision,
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
    const gate = holdProof('publisher', { beforeForward: true })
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
  }, { releasePhase: 'archive-release' })
  if (!values['expect-conservative'] || negative.reply.records.length === 0) {
    assert.deepEqual(negative.reply.records, [])
    assert.deepEqual(negative.reply.unavailable, [stable.copy.id])
  } else assert.deepEqual(negative.reply, exact(stableTwo.copy))
  assert.equal(pulls.length, pullsBeforeArchive)
  assert.equal(journalHead(issuerFile), journalBeforeArchive)
  assert.deepEqual([stable, alias].map(({ copy }) => stored(file, copy.id)), copiesBeforeArchive)
  evidence.unavailableReceipt = { heldSourceRevision: negative.captured[0].revision, publisherFloorBeforeRelease: negative.concurrentResult,
    stableWithheld: negative.reply.records.length === 0, copyAndWitnessRowsUnchanged: true, issuerJournalUnchanged: true, bundlePulls: 0 }
  evidence.passed = true
} finally {
  await Promise.allSettled(resources.reverse().map((resource) => resource.close()))
  const file = join(directory, 'evidence.json')
  await writeFile(file, JSON.stringify({ ...evidence, pulls, proofReads }, null, 2) + '\n')
  console.log(JSON.stringify({ evidence: file, ...evidence }))
}
