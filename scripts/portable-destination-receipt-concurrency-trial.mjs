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
import { signRevisionCheckpoint, verifyRevisionWitness } from './portable-revision-proof.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { openSignedIssuerService } from './portable-signed-service.mjs'
import { openRevisionWitnessEndpoint, openSignedReceiptRelay } from './portable-signed-trial-fixture.mjs'
import { runTrialAdapter } from './portable-trial-adapter.mjs'
import { callPortablePublisher, openPortablePublisher } from './portable-trial-fixture.mjs'

const { values } = parseArgs({ options: { adapter: { type: 'string' }, bundle: { type: 'string', default: '.generated/build' },
  'expect-conservative': { type: 'boolean' }, 'expect-early-retry': { type: 'boolean' },
  'expect-slow-quorum': { type: 'boolean' }, 'expect-mixed-quorum-wait': { type: 'boolean' },
  'expect-replacement-recheck': { type: 'boolean' }, 'expect-replacement-replay': { type: 'boolean' },
  'expect-bundle-replay': { type: 'boolean' }, 'expect-watch-expansion-replay': { type: 'boolean' },
  'concurrent-writer': { type: 'string' } } })
const adapter = values.adapter ? resolve(values.adapter)
  : fileURLToPath(new URL('./portable-signed-interop-receiver.mjs', import.meta.url))
const receiverSha256 = createHash('sha256').update(await readFile(adapter)).digest('hex')
const archivedSha256 = 'e7a10b6facf03f32fe40f0ba0f48c87daca9a6b6e16c0e1f6aafc01b561f50e2'
const preEarlyFenceSha256 = 'ead0c3becf0283c80d8a2ddd17aa133b94cc2745181ff07a33d1da96db1d7eed'
const preQuorumFastPathSha256 = 'f93f1922af286ff9a54e09c93c3db41be71a0d2bbca34acc830a7f310fe78f54'
const preMixedQuorumSha256 = 'd38dea30e8e92f0bf57e7717b20c7b29eb50908ce4a8b0da3ae729a085595d85'
const preReplacementReuseSha256 = 'cfeb9f74b198572d5743b371091c40072dbb80d82ee05808cab2e2b762f8c5e9'
const preReplacementCommitSha256 = '78a59026583614ca56e1ea1cb67978fa2dcc04ef31496698ba8f8ae80839a334'
const preWatchContinuitySha256 = '4e727ed01179d0edd1aa4db659df93b725f816bfd53bf4ce84e999c2bddd4c35'
const preBundleContinuitySha256 = 'fe276381fb9744887186b6c7b25298f56087596578dee9a5dbe35386eac11eb8'
if (values['expect-bundle-replay']) assert.equal(receiverSha256, preBundleContinuitySha256)
if (values['expect-conservative']) assert.equal(receiverSha256, archivedSha256)
if (values['expect-early-retry']) assert.equal(receiverSha256, preEarlyFenceSha256)
if (values['expect-slow-quorum']) assert.equal(receiverSha256, preQuorumFastPathSha256)
if (values['expect-mixed-quorum-wait']) assert.equal(receiverSha256, preMixedQuorumSha256)
if (values['expect-replacement-recheck']) assert.equal(receiverSha256, preReplacementReuseSha256)
if (values['expect-replacement-replay']) assert.equal(receiverSha256, preReplacementCommitSha256)
if (values['expect-watch-expansion-replay']) assert.equal(receiverSha256, preWatchContinuitySha256)
const waitForSlowWitness = values['expect-slow-quorum'] || values['expect-early-retry'] || values['expect-conservative']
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
const publisher = await openPortablePublisher(values.bundle, fixture, { requestLimit: 320 })
const resources = [publisher]
const pulls = []
const watchStarts = []
const issuerStarts = []
const publisherStarts = []
const proofReads = []
const issuerChecks = []
const witnessChecks = []
const journalReads = []
let aliasApprovedDuringArchive = false
let slowWitness
let parentOnlyForChild = false
const evidence = { receiverSha256, aliasWriterSha256: writerSha256, archivedConservative: values['expect-conservative'] === true,
  archivedEarlyRetry: values['expect-early-retry'] === true, disjoint: [], earlyProofs: [], slowWitness: [] }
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
  publisherStarts.push(scope.name)
  const gate = scope.name === 'stable' ? proofGates.get('publisher') : undefined
  if (gate?.beforeForward) await gate.pause(params.arguments.record_ids)
  const response = await publisher.worker.fetch(url, options)
  const rows = await sourceRows(response)
  proofReads.push({ phase: requestedDuring, scope: scope.name, status: response.status, rows })
  if (gate && !gate.beforeForward) await gate.pause(rows)
  return response
}

const observerOptions = Object.freeze({ readOnly: true, timeout: 1000 })

function stored(file, id) {
  const database = new DatabaseSync(file, observerOptions)
  try {
    database.exec('BEGIN')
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
  const database = new DatabaseSync(file, observerOptions)
  try {
    const floor = database.prepare('SELECT revision, unavailable FROM publisher_observed WHERE authority = ? AND record_id = ?')
      .get(JSON.stringify([endpoint, space_id]), record_id)
    return floor ? { ...floor } : null
  } finally {
    database.close()
  }
}

function journalHead(file) {
  const database = new DatabaseSync(file, observerOptions)
  try {
    return database.prepare('SELECT max(sequence) AS head FROM receiver_issuer_revisions').get().head
  } finally {
    database.close()
  }
}

function receiverJournal(file, ids) {
  const db = new DatabaseSync(file, observerOptions)
  try {
    db.exec('BEGIN')
    const scope = db.prepare('SELECT subscription, membership, cursor, through, pending FROM scope WHERE slot = 1').get()
    const observed = db.prepare('SELECT revision FROM observed WHERE id = ?')
    return { ...scope, observed: ids.map((id) => observed.get(id)?.revision) }
  } finally {
    db.close()
  }
}

function watchedTargets(file) {
  const db = new DatabaseSync(file, observerOptions)
  try {
    return new Map(db.prepare('SELECT id, subscription FROM targets').all().map(({ id, subscription }) => [id, subscription]))
  } finally {
    db.close()
  }
}

function exact(record) {
  return { records: [record], unavailable: [], complete: true }
}

async function waitForWitnessFloor(file, member, id, expected) {
  const db = new DatabaseSync(file, observerOptions)
  try {
    const read = db.prepare('SELECT revision, commitment, conflict FROM quorum_observed WHERE member_key = ? AND id = ?')
    for (let attempt = 0; attempt < 80; attempt++) {
      if (read.get(member, id)?.revision === expected.revision) break
      await delay(15)
    }
    assert.deepEqual({ ...read.get(member, id) }, expected)
  } finally {
    db.close()
  }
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
  const expectedWitness = [{ record_id: stable.copy.id, revision: 1, commitment: stableCommitment, conflict: false }]
  const unknownWitness = [{ record_id: stable.copy.id, revision: null, commitment: null, conflict: false }]
  const expectedIssuer = [{ record_id: stable.copy.id, status: 'available', revision: 1, commitment: stableCommitment,
    digest: createHash('sha256').update(stable.copy.markdown).digest('hex') }]
  const lateFloor = { revision: 2, commitment: createHash('sha256').update('unpublished witness view').digest('hex'), conflict: 0 }
  for (const artifact of [west, east]) {
    assert.notEqual(receipt(artifact.proof).space_id, originalReceipt.space_id)
    assert.notEqual(receipt(artifact.proof).record_id, originalReceipt.record_id)
  }
  const alias = await derive(stable, 'alias')
  assert.notEqual(alias.copy.id, stable.copy.id)
  assert.deepEqual(alias.proof.receipts, stable.proof.receipts)
  async function deriveChild(name) {
    const copy = await issuer.derive({ path: `signed/${name}.md`, title: name }, async ({ readDerivedNote }) =>
      `Child: ${(await readDerivedNote(stable.copy.id)).markdown}`)
    const bundle = await issuer.exportDerived(copy.id, signing)
    const proof = verifyDerived(bundle, signing.publicKey)
    assert.deepEqual(proof.record, copy)
    assert.deepEqual(proof.ancestors, [{ id: stable.copy.id, revision: 1, commitment: stableCommitment }])
    return { copy, bundle, proof }
  }

  const child = await deriveChild('child')
  const replacementChild = await deriveChild('replacement-child')
  const childWitness = { record_id: child.copy.id, revision: 1, commitment: derivedCommitment(child.proof), conflict: false }
  const replacementWitness = { record_id: replacementChild.copy.id, revision: 1,
    commitment: derivedCommitment(replacementChild.proof), conflict: false }
  const unknownChild = { ...childWitness, revision: null, commitment: null }
  notes.push(alias, child, replacementChild)

  const token = randomBytes(32).toString('base64url')
  const journalStore = join(directory, 'concurrent-journal.sqlite')
  const writerIds = [west.copy.id, east.copy.id]
  const observedIssuer = {
    watchDerivedExportChanges(...args) {
      watchStarts.push(args[0].record_ids)
      return issuer.watchDerivedExportChanges(...args)
    },
  }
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
    issuerStarts.push(args[0])
    const rows = await issuer.checkDerivedExports(...args)
    if (rows.some(({ record_id }) => record_id === stable.copy.id || record_id === child.copy.id)) {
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
    if (bundle) await proofGates.get('bundle')?.pause(bundle)
    return bundle
  }
  const site = await openSignedIssuerService(observedIssuer, { issuer: signing.issuer,
    readers: [{ token, principal: signing.issuer, bundleRecordIds: notes.map(({ copy }) => copy.id) }] })
  resources.push(site)
  const checkpoint = issuer.exportDerivedRevisionCheckpoint(notes.map(({ copy }) => copy.id), signing)
  const parentCheckpoint = issuer.exportDerivedRevisionCheckpoint([stable.copy.id], signing)
  const issuerKey = issuerFingerprint(signing.publicKey)
  const witnesses = []
  const members = []
  for (let index = 0; index < 4; index++) {
    const keys = generateKeyPairSync('ed25519')
    const witnessOptions = { privateKey: keys.privateKey, issuers: { [signing.issuer]: signing.publicKey } }
    const witness = new PortableRevisionWitness({ ...witnessOptions, file: join(directory, `witness-${index}.sqlite`) })
    const empty = index === 1 ? new PortableRevisionWitness({ ...witnessOptions, file: join(directory, 'witness-empty.sqlite') }) : undefined
    const partial = index < 2 ? new PortableRevisionWitness({ ...witnessOptions, file: join(directory, `witness-partial-${index}.sqlite`) }) : undefined
    const parentOnly = index === 1 || index === 2
      ? new PortableRevisionWitness({ ...witnessOptions, file: join(directory, `witness-parent-only-${index}.sqlite`) }) : undefined
    if (parentOnly) assert.equal(parentOnly.accept(parentCheckpoint), 1)
    const advanced = index === 0 && !waitForSlowWitness
      ? new PortableRevisionWitness({ ...witnessOptions, file: join(directory, 'witness-advanced.sqlite') }) : undefined
    if (partial) {
      const id = index === 0 ? stable.copy.id : child.copy.id
      assert.equal(partial.accept(issuer.exportDerivedRevisionCheckpoint([id], signing)), 1)
    }
    if (advanced) {
      const checkpoint = signRevisionCheckpoint({ issuer: signing.issuer,
        records: [{ record_id: stable.copy.id, revision: lateFloor.revision, commitment: lateFloor.commitment }] }, signing.privateKey)
      assert.equal(advanced.accept(checkpoint), 1)
    }
    assert.equal(witness.accept(checkpoint), notes.length)
    witnesses.push(witness)
    const endpoint = await openRevisionWitnessEndpoint(async (body) => {
      const childOnlyGap = parentOnlyForChild && body.record_ids.includes(child.copy.id)
      const holder = childOnlyGap && parentOnly ? parentOnly : slowWitness?.late && advanced ? advanced
        : slowWitness?.overlap && partial ? partial : slowWitness?.unknown === index ? empty : witness
      const envelope = holder.check(body)
      const stableOrigin = body.record_ids.includes(stable.copy.id)
      if (stableOrigin || phase.startsWith('replacement-')) {
        const proof = verifyRevisionWitness(envelope, keys.publicKey)
        assert.equal(proof.nonce, body.nonce)
        assert.equal(proof.issuer, signing.issuer)
        assert.equal(proof.issuer_key, issuerKey)
        witnessChecks.push({ phase, member: index, rows: proof.records })
        if (stableOrigin && slowWitness && !slowWitness.firstNonces.has(index)) slowWitness.firstNonces.set(index, proof.nonce)
        if (stableOrigin && index === 0) await proofGates.get('slow-witness')?.pause(proof.records)
        if (stableOrigin && index < 2) await proofGates.get('witness')?.pause(proof.records)
      }
      return envelope
    }, { observe({ request, status }) {
      if (!slowWitness || status !== 200 || slowWitness.firstNonces.get(index) !== request?.nonce) return
      slowWitness.sent.add(index)
      if (index === 0) slowWitness.heldReplyReady.resolve()
      else if ([1, 2, 3].every((member) => slowWitness.sent.has(member))) slowWitness.peersReady.resolve()
    } })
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
  const slowCases = [{ label: 'compatible' }, { label: 'insufficient', unknown: 1 }, { label: 'overlapping-ancestors', overlap: true }]
  if (!waitForSlowWitness) slowCases.push({ label: 'late-advanced', late: true })
  const lateStore = join(directory, 'late-witness.sqlite')
  if (!waitForSlowWitness) assert.deepEqual(await invoke(stable, 'import', adapter, lateStore), exact(stable.copy))
  const slowMemberKey = createHash('sha256').update(Buffer.from(members[0].public_key, 'base64url')).digest('base64url')
  for (const { label, unknown, overlap, late } of slowCases) {
    phase = `slow-witness-${label}`
    const gate = holdProof('slow-witness')
    const issuerGate = late ? holdProof('issuer') : undefined
    const trial = { unknown, overlap, late, firstNonces: new Map(), sent: new Set(), peersReady: Promise.withResolvers(),
      heldReplyReady: Promise.withResolvers() }
    slowWitness = trial
    const artifact = overlap ? child : stable
    const store = late ? lateStore : file
    const before = stored(store, artifact.copy.id)
    const replies = (member) => overlap
      ? [member === 0 ? unknownChild : childWitness, member === 1 ? unknownWitness[0] : expectedWitness[0]]
      : member === unknown ? unknownWitness
      : member === 0 && late ? [{ record_id: artifact.copy.id, ...lateFloor, conflict: false }] : expectedWitness
    let settled = false
    const pending = invoke(artifact, 'recall', adapter, store).then((reply) => ({ reply, finishedAt: performance.now() }),
      (error) => ({ error })).finally(() => { settled = true })
    try {
      const [held] = await bounded(Promise.all([gate.arrived, trial.peersReady.promise]), 'The held witness and three peer sends did not arrive')
      assert.deepEqual(held, replies(0))
      assert.deepEqual([...trial.sent].sort(), [1, 2, 3])
      const checked = witnessChecks.filter((entry) => entry.phase === phase).sort((left, right) => left.member - right.member)
      assert.deepEqual(checked.map(({ member }) => member), [0, 1, 2, 3])
      for (const { member, rows } of checked) assert.deepEqual(rows, replies(member))
      const started = performance.now()
      const completedBeforeRelease = label === 'compatible' && !waitForSlowWitness
      if (completedBeforeRelease) {
        const result = await bounded(pending, 'Recall blocked despite three compatible signed witness replies')
        assert.ifError(result.error)
        assert.deepEqual(result.reply, exact(artifact.copy))
      } else if (late) {
        assert.deepEqual(await bounded(issuerGate.arrived, 'Three matching peers did not reach the issuer with the fourth held'), expectedIssuer)
        assert.equal(settled, false)
        assert.equal(stored(store, artifact.copy.id).members.filter(({ revision }) => revision === 2).length, 0)
      } else {
        await delay(1000)
        assert.equal(settled, false, 'Recall finished before the necessary witness replied')
        assert.equal(issuerChecks.filter((entry) => entry.phase === phase).length, 0)
      }
      assert.equal(trial.sent.has(0), false)
      gate.release()
      await bounded(trial.heldReplyReady.promise, 'The fourth signed response did not leave its gate after release')
      if (late) {
        await waitForWitnessFloor(store, slowMemberKey, artifact.copy.id, lateFloor)
        assert.equal(settled, false)
        issuerGate.release()
      }
      const result = await bounded(pending, 'Recall did not recover once the fourth witness replied')
      assert.ifError(result.error)
      assert.deepEqual(result.reply, overlap ? { records: [], unavailable: [artifact.copy.id], complete: false } : exact(artifact.copy))
      if (late) {
        await waitForWitnessFloor(store, slowMemberKey, artifact.copy.id, lateFloor)
        assert.deepEqual(stored(store, artifact.copy.id).copy, before.copy)
      } else assert.deepEqual(stored(store, artifact.copy.id), before)
      const originChecks = issuerChecks.filter((entry) => entry.phase === phase).length
      const sourceChecks = proofReads.filter((entry) => entry.phase === phase && entry.scope === 'stable').length
      assert.equal(originChecks, overlap ? 0 : 1)
      assert.equal(sourceChecks, overlap ? 0 : 1)
      evidence.slowWitness.push({ case: label, verifiedPeersBeforeRelease: 3,
        compatiblePeersBeforeRelease: unknown !== undefined || overlap ? 2 : 3,
        completedBeforeRelease, withheldAfterRelease: overlap === true, issuerChecks: originChecks, sourceChecks,
        recallAfterPeersMs: Math.round(result.finishedAt - started), retainedLateWitnessRevision: late ? lateFloor.revision : undefined })
    } finally {
      gate.release()
      issuerGate?.release()
      await pending
      slowWitness = undefined
    }
  }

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

  async function publishChildRevision(revision, ancestors, saveBundle = true) {
    const { id, path, title } = replacementChild.copy
    const copy = await issuer.derive({ id, path, title }, async ({ readDerivedNote }) => {
      const content = await Promise.all(ancestors.map(({ id }) => readDerivedNote(id)))
      return `Child revision ${revision}: ${content.map(({ markdown }) => markdown).join('\n')}`
    })
    assert.equal(copy.revision, revision)
    const bundle = await issuer.exportDerived(copy.id, signing)
    const proof = verifyDerived(bundle, signing.publicKey)
    assert.deepEqual(proof.record, copy)
    assert.deepEqual(new Map(proof.ancestors.map(({ id, revision }) => [id, revision])),
      new Map(ancestors.map(({ id, revision }) => [id, revision])))
    if (saveBundle) issuer.savePublishedBundle(bundle, signing)
    const checkpoint = issuer.exportDerivedRevisionCheckpoint([copy.id], signing)
    for (const witness of witnesses.slice(1)) assert.equal(witness.accept(checkpoint), 1)
    return { copy, bundle, proof }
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

  async function importIndependentRoot(artifact, store, proofIds) {
    const root = artifact.copy.id
    const before = receiverJournal(store, proofIds)
    const targets = watchedTargets(store)
    for (const id of proofIds) assert.equal(targets.get(id), before.subscription)
    assert.equal(before.pending, 0)
    assert.equal(targets.has(root), false)
    assert.deepEqual(stored(store, root).copy, {})
    assert.deepEqual(await invoke(artifact, 'import', adapter, store), exact(artifact.copy))
    const after = receiverJournal(store, [...proofIds, root])
    assert.equal(after.subscription, before.subscription)
    assert.notEqual(after.membership, before.membership)
    assert.equal(after.cursor, after.through)
    assert.equal(after.pending, 0)
    assert.deepEqual(after.observed, [...before.observed, artifact.copy.revision])
    assert.deepEqual(watchedTargets(store), targets.set(root, before.subscription))
    assert.deepEqual(stored(store, root).copy, { revision: artifact.copy.revision, ...artifact.bundle })
  }

  const testJournal = !values['expect-early-retry'] && !values['expect-conservative']
  const mixedStore = join(directory, 'mixed-quorum.sqlite')
  const mixedIds = [stable.copy.id, child.copy.id]
  const testMixed = !waitForSlowWitness
  if (testJournal) {
    for (const artifact of [stable, west, east]) {
      assert.deepEqual(await invoke(artifact, 'import', adapter, journalStore), exact(artifact.copy))
    }
    assert.deepEqual(await invoke(stable, 'recall', adapter, journalStore), exact(stable.copy))
  }
  if (testMixed) {
    for (const artifact of [stable, child, west]) assert.deepEqual(await invoke(artifact, 'import', adapter, mixedStore), exact(artifact.copy))
    assert.deepEqual(await invoke(stable, 'recall', adapter, mixedStore, mixedIds), { ...exact(stable.copy), records: [stable.copy, child.copy] })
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
  if (testMixed) {
    phase = 'mixed-quorum'
    const witnessGate = holdProof('slow-witness')
    const historical = values['expect-mixed-quorum-wait'] === true
    const issuerGate = historical ? undefined : holdProof('issuer')
    const trial = { firstNonces: new Map(), sent: new Set(), peersReady: Promise.withResolvers(), heldReplyReady: Promise.withResolvers() }
    slowWitness = trial
    parentOnlyForChild = true
    const saved = mixedIds.map((id) => stored(mixedStore, id))
    let settled = false
    const pending = invoke(stable, 'recall', adapter, mixedStore, mixedIds).then((reply) => ({ reply, finishedAt: performance.now() }),
      (error) => ({ error })).finally(() => { settled = true })
    try {
      const [held] = await bounded(Promise.all([witnessGate.arrived, trial.peersReady.promise]), 'The mixed cohort and held member did not arrive')
      assert.deepEqual(held, [expectedWitness[0], childWitness])
      assert.deepEqual([...trial.sent].sort(), [1, 2, 3])
      const peers = witnessChecks.filter((entry) => entry.phase === phase && trial.sent.has(entry.member)).sort((a, b) => a.member - b.member)
      assert.deepEqual(peers.map(({ member, rows }) => [member, rows]), [
        [1, [expectedWitness[0], unknownChild]], [2, [expectedWitness[0], unknownChild]], [3, [expectedWitness[0], childWitness]],
      ])
      const peerReadyAt = performance.now()
      let installed
      if (historical) {
        await delay(1000)
        assert.equal(settled, false)
        assert.equal(issuerChecks.filter((entry) => entry.phase === phase).length, 0)
        witnessGate.release()
      } else {
        assert.deepEqual(await bounded(issuerGate.arrived, 'The healthy mixed candidate did not reach its issuer before the held witness'), expectedIssuer)
        installed = await bounded(install(westTwo, adapter, mixedStore), 'An unrelated signed correction did not install during the issuer hold')
        assert.deepEqual(mixedIds.map((id) => stored(mixedStore, id)), saved)
        assert.equal(settled, false)
        assert.equal(trial.sent.has(0), false)
        issuerGate.release()
      }
      const result = await bounded(pending, 'Mixed recall did not finish once its two outcomes were known')
      assert.ifError(result.error)
      assert.deepEqual(result.reply, { records: [stable.copy], unavailable: [child.copy.id], complete: false })
      if (!historical) assert.equal(trial.sent.has(0), false)
      witnessGate.release()
      await bounded(trial.heldReplyReady.promise, 'Held mixed witness did not leave its gate after release')
      const origins = issuerChecks.filter((entry) => entry.phase === phase)
      assert.deepEqual(origins.map(({ rows }) => rows), [expectedIssuer])
      const publishers = proofReads.filter((entry) => entry.phase === phase && entry.scope === 'stable')
      assert.deepEqual(publishers.map(({ rows }) => rows), [[{ record_id: stable.note.id, status: 'available', revision: 1 }]])
      assert.deepEqual(mixedIds.map((id) => stored(mixedStore, id)), saved)
      assert.equal(pulls.some(({ phase: stage, id }) => stage === phase && mixedIds.includes(id)), false)
      evidence.mixedQuorum = { stableSigners: 3, childSigners: 1, heldMembers: 1, finishedBeforeHeldMember: !historical,
        stableRevision: result.reply.records[0].revision, childWithheld: true, recallAfterPeersMs: Math.round(result.finishedAt - peerReadyAt),
        issuerChecks: origins.length, sourceChecks: publishers.length, installed }
    } finally {
      witnessGate.release()
      issuerGate?.release()
      await pending
      parentOnlyForChild = false
      slowWitness = undefined
    }
  }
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

  if (testMixed && !values['expect-mixed-quorum-wait']) {
    evidence.replacementProofs = []
    const replacementIds = [stable.copy.id, replacementChild.copy.id]
    const newAncestor = await derive(westTwo, 'replacement-west')
    certifyReplacement(newAncestor)
    let installedChild
    for (const [revision, ancestors] of [[2, [stable.copy]], [3, [stable.copy, newAncestor.copy]]]) {
      const { copy, bundle, proof } = await publishChildRevision(revision, ancestors)
      installedChild = { copy, bundle }
      const beforeEnrollment = receiverJournal(file, [newAncestor.copy.id])
      assert.deepEqual(beforeEnrollment.observed, [undefined])
      phase = revision === 2 ? 'replacement-same-lineage' : 'replacement-new-ancestor'
      const gate = holdProof('slow-witness')
      const trial = { firstNonces: new Map(), sent: new Set(), peersReady: Promise.withResolvers(), heldReplyReady: Promise.withResolvers() }
      slowWitness = trial
      let settled = false
      const pending = invoke(stable, 'recall', adapter, file, replacementIds).then((reply) => ({ reply }), (error) => ({ error }))
        .finally(() => { settled = true })
      try {
        const [held] = await bounded(Promise.all([gate.arrived, trial.peersReady.promise]), 'The replacement cohort and held member did not arrive')
        assert.deepEqual(held, [expectedWitness[0], replacementWitness])
        assert.deepEqual([...trial.sent].sort(), [1, 2, 3])
        const cohort = witnessChecks.filter(({ phase: stage, member }) => stage === phase && trial.sent.has(member)).slice(0, 3)
        const replacementRow = { record_id: replacementChild.copy.id, revision, commitment: derivedCommitment(proof), conflict: false }
        assert.deepEqual(cohort.map(({ rows }) => rows), Array.from({ length: 3 }, () => [expectedWitness[0], replacementRow]))
        const historic = values['expect-replacement-recheck'] === true
        if (historic) {
          await delay(1000)
          assert.equal(settled, false)
          assert.equal(pulls.some(({ phase: stage }) => stage === phase), false)
          gate.release()
        }
        const result = await bounded(pending, 'A certified replacement waited for a nonessential witness')
        assert.ifError(result.error)
        assert.deepEqual(result.reply, { records: [stable.copy, copy], unavailable: [], complete: true })
        if (!historic) assert.equal(trial.sent.has(0), false)
        gate.release()
        await bounded(trial.heldReplyReady.promise, 'The original held witness did not respond after release')
        const requests = witnessChecks.filter(({ phase: stage }) => stage === phase)
        const rechecks = requests.filter(({ rows }) => rows.some(({ record_id }) => record_id === newAncestor.copy.id))
        assert.equal(requests.length, historic || revision === 3 ? 8 : 4)
        assert.equal(rechecks.length, revision === 3 ? 4 : 0)
        if (revision === 3) {
          const ancestorRow = { record_id: newAncestor.copy.id, revision: newAncestor.copy.revision,
            commitment: derivedCommitment(newAncestor.proof), conflict: false }
          for (const { rows } of rechecks) assert.deepEqual(rows.find(({ record_id }) => record_id === ancestorRow.record_id), ancestorRow)
          const enrolled = receiverJournal(file, [newAncestor.copy.id])
          assert.equal(enrolled.subscription, beforeEnrollment.subscription)
          assert.notEqual(enrolled.membership, beforeEnrollment.membership)
          assert.deepEqual(enrolled.observed, [newAncestor.copy.revision])
        }
        const installed = stored(file, replacementChild.copy.id)
        assert.deepEqual(installed.copy, { revision, ...bundle })
        assert.equal(installed.members.filter((row) => row.revision === revision &&
          row.commitment === replacementRow.commitment && !row.conflict).length, 3)
        assert.deepEqual(pulls.filter(({ phase: stage }) => stage === phase),
          [{ phase, id: replacementChild.copy.id, afterRevision: revision - 1, revision }])
        evidence.replacementProofs.push({ revision, freshRequests: requests.length, newAncestorRequests: rechecks.length,
          finishedBeforeHeldMember: !historic, installedWithWitnesses: 3 })
      } finally {
        gate.release()
        await pending
        slowWitness = undefined
      }
    }
    const beforeRace = stored(file, replacementChild.copy.id)
    const currentAncestors = [stable.copy, newAncestor.copy]
    const disjointStore = join(directory, 'replacement-disjoint.sqlite')
    const watchExpansionStore = join(directory, 'replacement-watch-expansion.sqlite')
    const testWatchExpansion = !values['expect-replacement-recheck'] && !values['expect-replacement-replay']
    if (!values['expect-replacement-recheck']) {
      for (const artifact of [installedChild, eastTwo]) {
        assert.deepEqual(await invoke(artifact, 'import', adapter, disjointStore), exact(artifact.copy))
      }
    }
    if (testWatchExpansion) assert.deepEqual(await invoke(installedChild, 'import', adapter, watchExpansionStore), exact(installedChild.copy))
    const testBundle = testWatchExpansion && !values['expect-watch-expansion-replay']
    const bundleStores = ['control', 'disjoint', 'advance'].map((name) => join(directory, `bundle-${name}.sqlite`))
    if (testBundle) {
      for (const store of bundleStores) {
        for (const artifact of [installedChild, eastTwo]) assert.deepEqual(await invoke(artifact, 'import', adapter, store), exact(artifact.copy))
      }
    }
    let eastFour
    const four = await publishChildRevision(4, currentAncestors)
    if (!values['expect-replacement-recheck']) {
      const beforeInstall = stored(disjointStore, four.copy.id).copy
      assert.deepEqual(beforeInstall, { revision: 3, ...installedChild.bundle })
      const beforePhase = 'replacement-disjoint-proof'
      const afterPhase = 'replacement-disjoint-release'
      const childPhase = (entry) => entry.phase === beforePhase || entry.phase === afterPhase
      const witnessStart = witnessChecks.length
      const publisherStart = proofReads.length
      const provesChild = ({ rows }) => rows.some(({ record_id }) => record_id === four.copy.id)
      phase = beforePhase
      const installed = await whileStableHeld(stable, () => invoke(replacementChild, 'recall', adapter, disjointStore), async () => {
        assert.deepEqual(pulls.filter(childPhase), [{ phase: beforePhase, id: four.copy.id, afterRevision: 3, revision: 4 }])
        assert.equal(witnessChecks.slice(witnessStart).filter(provesChild).length, 4)
        const roots = [four.copy.id, east.copy.id]
        const initialJournal = receiverJournal(disjointStore, roots)
        assert.deepEqual(initialJournal.observed, [4, 2])
        let lastCursor = initialJournal.cursor
        const eastInstalls = []
        for (const revision of [3, 4]) {
          phase = `east-disjoint-install-${revision}`
          const markdown = `Independent East revision ${revision}.`
          const change = await callPortablePublisher(publisher.worker, east.scope.owner, 'update_memory',
            { record_id: east.note.id, expected_revision: revision - 1, patch: { markdown } })
          assert.equal(change.revision, revision)
          assert.deepEqual((await east.source.importRecords([east.note.id])).records.map(({ id, revision }) => [id, revision]), [[east.note.id, revision]])
          const next = await derive(east, 'east', east.copy.id)
          assert.equal(next.copy.revision, revision)
          assert.equal(next.copy.markdown, markdown)
          assert.equal(receipt(next.proof).revision, revision)
          certifyReplacement(next)
          assert.equal(stored(disjointStore, next.copy.id).copy.revision, revision - 1)
          assert.deepEqual(await invoke(next, 'recall', adapter, disjointStore), exact(next.copy))
          const durable = stored(disjointStore, next.copy.id)
          assert.deepEqual(durable.copy, { revision, ...next.bundle })
          assert.deepEqual(durable.members, Array.from({ length: 4 }, () =>
            ({ revision, commitment: derivedCommitment(next.proof), conflict: 0 })))
          assert.deepEqual(pulls.filter((entry) => entry.phase === phase), [{ phase, id: next.copy.id, afterRevision: revision - 1, revision }])
          assert.deepEqual(stored(disjointStore, four.copy.id).copy, beforeInstall)
          const settledJournal = receiverJournal(disjointStore, roots)
          assert.equal(settledJournal.subscription, initialJournal.subscription)
          assert.equal(settledJournal.membership, initialJournal.membership)
          assert.equal(settledJournal.cursor, settledJournal.through)
          assert.notEqual(settledJournal.cursor, lastCursor)
          assert.deepEqual(settledJournal.observed, [4, revision])
          lastCursor = settledJournal.cursor
          eastFour = next
          eastInstalls.push(revision)
        }
        return eastInstalls
      }, { releasePhase: afterPhase })
      assert.deepEqual(installed.reply, exact(four.copy))
      const admitted = stored(disjointStore, four.copy.id)
      assert.deepEqual(admitted.copy, { revision: 4, ...four.bundle })
      assert.equal(admitted.members.filter(({ revision, commitment, conflict }) =>
        revision === 4 && commitment === derivedCommitment(four.proof) && conflict === 0).length, 3)
      assert.deepEqual(installed.concurrentResult, [3, 4])
      const childPulls = pulls.filter(childPhase)
      const childWitnesses = witnessChecks.slice(witnessStart).filter(provesChild)
      const childProofs = proofReads.slice(publisherStart).filter(({ scope }) => scope === 'stable' || scope === 'west')
      const attempts = values['expect-replacement-replay'] ? 2 : 1
      evidence.replacementConcurrentWrites = { installedRevision: 4, eastRevisionsWhileHeld: installed.concurrentResult,
        bundles: childPulls.length, witnessChecks: childWitnesses.length, publisherChecks: childProofs.length }
      assert.equal(childPulls.length, attempts)
      assert.ok(childPulls.every(({ id, afterRevision, revision }) => id === four.copy.id && afterRevision === 3 && revision === 4))
      assert.deepEqual(members.map((_, member) => childWitnesses.filter((entry) => entry.member === member).length), Array(4).fill(attempts))
      assert.equal(childProofs.length, attempts * 2)
      for (const { scope, proof } of [stable, westTwo]) {
        const { record_id, revision } = receipt(proof)
        assert.deepEqual(childProofs.filter((entry) => entry.scope === scope.name).map(({ rows }) => rows),
          Array.from({ length: attempts }, () => [{ record_id, status: 'available', revision }]))
      }
    }
    async function heldBundle(store, label, action) {
      phase = `replacement-bundle-${label}`
      const watchStart = watchStarts.length
      const issuerStart = issuerStarts.length
      const publisherStart = publisherStarts.length
      const witnessStart = witnessChecks.length
      const pullStart = pulls.length
      const checks = () => ({
        watches: watchStarts.slice(watchStart).filter((ids) => ids.includes(four.copy.id)).length,
        issuer: issuerStarts.slice(issuerStart).filter((ids) => ids.includes(four.copy.id)).length,
        publishers: publisherStarts.slice(publisherStart).filter((scope) => scope === 'stable' || scope === 'west').length,
      })
      const before = stored(store, four.copy.id).copy
      assert.deepEqual(before, { revision: 3, ...installedChild.bundle })
      const held = await whileStableHeld(stable, () => invoke(replacementChild, 'recall', adapter, store), async () => {
        assert.deepEqual(checks(), { watches: 0, issuer: 0, publishers: 0 })
        await action()
        assert.deepEqual(stored(store, four.copy.id).copy, before)
        assert.deepEqual(checks(), { watches: 0, issuer: 0, publishers: 0 })
      }, { dependency: 'bundle', releasePhase: `${phase}-release` })
      assert.deepEqual(held.captured, four.bundle)
      const revisions = pulls.slice(pullStart).filter(({ id }) => id === four.copy.id).map(({ revision }) => revision)
      const requests = witnessChecks.slice(witnessStart).filter(({ rows }) => rows.some(({ record_id }) => record_id === four.copy.id))
      const memberChecks = members.map((_, index) => requests.filter(({ member }) => member === index).length)
      return { reply: held.reply, revisions, memberChecks, ...checks() }
    }
    if (testBundle) {
      evidence.bundleDelivery = {}
      for (const [index, label] of ['control', 'disjoint'].entries()) {
        const store = bundleStores[index]
        const { reply, ...checks } = await heldBundle(store, label, async () => {
          if (label === 'control') return
          assert.equal(stored(store, east.copy.id).copy.revision, 2)
          assert.deepEqual(await invoke(eastTwo, 'recall', adapter, store), exact(eastFour.copy))
          assert.deepEqual(stored(store, east.copy.id).copy, { revision: 4, ...eastFour.bundle })
        })
        assert.deepEqual(reply, exact(four.copy))
        assert.deepEqual(stored(store, four.copy.id).copy, { revision: 4, ...four.bundle })
        const rounds = label === 'disjoint' && values['expect-bundle-replay'] ? 2 : 1
        assert.deepEqual(checks, { revisions: Array(rounds).fill(4), memberChecks: Array(4).fill(rounds),
          watches: 1, issuer: 1, publishers: 2 })
        evidence.bundleDelivery[label] = checks
      }
    }
    const proofIds = [four.copy.id, ...currentAncestors.map(({ id }) => id)]
    let unrelatedRoot
    if (testWatchExpansion) {
      unrelatedRoot = await derive(eastTwo, 'new-watch-root')
      assert.equal(unrelatedRoot.copy.revision, 1)
      assert.deepEqual(unrelatedRoot.proof.ancestors, [])
      assert.deepEqual(receipt(unrelatedRoot.proof), { ...receipt(eastTwo.proof), revision: 4 })
      certifyReplacement(unrelatedRoot)
      const priorCopy = stored(watchExpansionStore, four.copy.id).copy
      assert.deepEqual(priorCopy, { revision: 3, ...installedChild.bundle })
      const before = 'replacement-watch-expansion-held'
      const after = 'replacement-watch-expansion-release'
      const replacementPhase = ({ phase }) => phase === before || phase === after
      const witnessStart = witnessChecks.length
      const publisherStart = proofReads.length
      phase = before
      const expanded = await whileStableHeld(stable, () => invoke(replacementChild, 'recall', adapter, watchExpansionStore), async () => {
        assert.deepEqual(pulls.filter(replacementPhase), [{ phase: before, id: four.copy.id, afterRevision: 3, revision: 4 }])
        assert.equal(witnessChecks.slice(witnessStart).filter(replacementPhase).length, 4)
        phase = 'watch-expansion-import'
        await importIndependentRoot(unrelatedRoot, watchExpansionStore, proofIds)
        assert.deepEqual(stored(watchExpansionStore, four.copy.id).copy, priorCopy)
      }, { releasePhase: after })
      assert.deepEqual(expanded.reply, exact(four.copy))
      const installed = stored(watchExpansionStore, four.copy.id)
      assert.deepEqual(installed.copy, { revision: 4, ...four.bundle })
      assert.equal(installed.members.filter(({ revision, commitment, conflict }) =>
        revision === 4 && commitment === derivedCommitment(four.proof) && conflict === 0).length, 3)
      const replacementPulls = pulls.filter(replacementPhase)
      const replacementWitnesses = witnessChecks.slice(witnessStart).filter(replacementPhase)
      const replacementProofs = proofReads.slice(publisherStart).filter(({ scope }) => scope === 'stable' || scope === 'west')
      const rounds = values['expect-watch-expansion-replay'] ? 2 : 1
      evidence.replacementWatchExpansion = { installedRevision: 4, appendedRootRevision: unrelatedRoot.copy.revision,
        bundles: replacementPulls.length, witnessChecks: replacementWitnesses.length, publisherChecks: replacementProofs.length }
      assert.equal(replacementPulls.length, rounds)
      assert.ok(replacementPulls.every(({ id, afterRevision, revision }) => id === four.copy.id && afterRevision === 3 && revision === 4))
      assert.deepEqual(members.map((_, member) => replacementWitnesses.filter((entry) => entry.member === member).length), Array(4).fill(rounds))
      assert.equal(replacementProofs.length, rounds * 2)
      for (const { scope, proof } of [stable, newAncestor]) {
        const { record_id, revision } = receipt(proof)
        assert.deepEqual(replacementProofs.filter((entry) => entry.scope === scope.name).map(({ rows }) => rows),
          Array.from({ length: rounds }, () => [{ record_id, status: 'available', revision }]))
      }
    }
    phase = 'replacement-proof-held'
    const raced = await whileStableHeld(stable, () => recall(replacementChild), async () => {
      assert.deepEqual(pulls.filter(({ phase: stage }) => stage === phase), [{ phase, id: four.copy.id, afterRevision: 3, revision: 4 }])
      if (unrelatedRoot) {
        phase = 'replacement-proof-watch-expansion'
        await importIndependentRoot(unrelatedRoot, file, proofIds)
        assert.deepEqual(stored(file, replacementChild.copy.id).copy, beforeRace.copy)
      }
      if (testBundle) {
        const store = bundleStores[2]
        const { reply, revisions, watches, issuer, publishers } = await heldBundle(store, 'advance', async () => {
          await publishChildRevision(5, currentAncestors, false)
          assert.deepEqual(await invoke(eastTwo, 'recall', adapter, store), exact(eastFour.copy))
          assert.equal(stored(store, four.copy.id).floor.revision, 5)
        })
        assert.deepEqual(reply.records, [])
        assert.deepEqual(reply.unavailable, [four.copy.id])
        assert.deepEqual(revisions, [4, null])
        assert.deepEqual([watches, issuer, publishers], [0, 0, 0])
        assert.deepEqual(stored(store, four.copy.id).copy, { revision: 3, ...installedChild.bundle })
        evidence.bundleDelivery.advance = { revisions, observed: 5, stored: 3, withheld: true }
      } else await publishChildRevision(5, currentAncestors, false)
      phase = 'replacement-proof-advance'
      const advanced = await recall(replacementChild)
      assert.deepEqual(advanced.records, [])
      assert.deepEqual(advanced.unavailable, [replacementChild.copy.id])
      const attempts = pulls.filter(({ phase: stage }) => stage === phase)
      assert.ok(attempts.length > 0)
      for (const attempt of attempts) assert.deepEqual(attempt, { phase, id: four.copy.id, afterRevision: 3, revision: null })
      const durable = stored(file, replacementChild.copy.id)
      assert.deepEqual(durable.copy, beforeRace.copy)
      assert.equal(durable.floor.revision, 5)
      assert.equal(durable.members.filter(({ revision, commitment, conflict }) =>
        revision === four.copy.revision && commitment === derivedCommitment(four.proof) && conflict === 0).length, 3)
      return durable
    }, { releasePhase: 'replacement-proof-release' })
    assert.deepEqual(raced.reply.records, [])
    assert.deepEqual(raced.reply.unavailable, [replacementChild.copy.id])
    assert.deepEqual(stored(file, replacementChild.copy.id), raced.concurrentResult)
    evidence.staleReplacement = { candidateRevision: 4, retainedCopyRevision: beforeRace.copy.revision,
      observedIssuerRevision: raced.concurrentResult.floor.revision, candidateWitnessFloors: 3, withheld: true,
      unrelatedWatchAppended: Boolean(unrelatedRoot) }
  }

  phase = 'alias-old-proof'
  const mixedAlias = testMixed && !values['expect-mixed-quorum-wait']
  const aliasRecall = mixedAlias ? (artifact) => invoke(artifact, 'recall', adapter, file, mixedIds) : recall
  const childBefore = stored(file, child.copy.id)
  parentOnlyForChild = mixedAlias
  let result
  try {
    result = await whileStableHeld(stable, aliasRecall, async () => {
      phase = 'alias-install'
      const replacement = await publishReplacement(alias, 'alias')
      const installed = await install(replacement, concurrentWriter)
      assert.deepEqual(stored(file, stable.copy.id), stableBefore)
      const beforeRelease = values['expect-conservative'] ? null : publisherFloor(file, originalReceipt)
      if (!values['expect-conservative'] && !values['concurrent-writer']) assert.deepEqual(beforeRelease, { revision: 2, unavailable: 0 })
      return { ...installed, publisherFloorBeforeRelease: beforeRelease }
    }, { releasePhase: 'alias-release' })
  } finally {
    parentOnlyForChild = false
  }
  assert.deepEqual(result.reply.records, [])
  assert.deepEqual(result.reply.unavailable, mixedAlias ? mixedIds : [stable.copy.id])
  assert.deepEqual(stored(file, stable.copy.id), stableBefore)
  assert.deepEqual(stored(file, child.copy.id), childBefore)
  if (mixedAlias) {
    assert.equal(pulls.some(({ id, phase }) => id === child.copy.id && phase.startsWith('alias-')), false)
    evidence.mixedQuorum.sharedSourceFloorWithheld = true
  }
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
  const archiveReplacement = mixedAlias ? await publishChildRevision(6, [stableTwo.copy, westTwo.copy]) : undefined
  const savedReplacement = archiveReplacement && stored(file, replacementChild.copy.id).copy
  const copiesBeforeArchive = [stable, alias].map(({ copy }) => stored(file, copy.id))
  const issuerFile = sourceOptions(scopes[0]).file
  const journalBeforeArchive = journalHead(issuerFile)
  const pullsBeforeArchive = pulls.length
  async function archiveSource() {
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
  }
  phase = 'archive-old-proof'
  const negative = await whileStableHeld(stableTwo, recall, async () => {
    if (!archiveReplacement) return archiveSource()
    phase = 'archive-held-replacement'
    const replacement = await whileStableHeld(stableTwo, () => recall(replacementChild), async () => {
      assert.deepEqual(pulls.slice(pullsBeforeArchive), [{ phase, id: replacementChild.copy.id,
        afterRevision: savedReplacement.revision, revision: archiveReplacement.copy.revision }])
      return archiveSource()
    }, { releasePhase: 'archive-replacement-release' })
    assert.deepEqual(replacement.reply.records, [])
    assert.deepEqual(replacement.reply.unavailable, [replacementChild.copy.id])
    assert.deepEqual(stored(file, replacementChild.copy.id).copy, savedReplacement)
    const replacementPulls = pulls.slice(pullsBeforeArchive).map(({ revision }) => revision)
    assert.deepEqual(replacementPulls, [archiveReplacement.copy.revision, null])
    evidence.archivedReplacement = { candidateRevision: archiveReplacement.copy.revision,
      savedRevision: savedReplacement.revision, source: replacement.concurrentResult, withheld: true, replacementPulls }
    return replacement.concurrentResult
  }, { releasePhase: 'archive-release' })
  if (!values['expect-conservative'] || negative.reply.records.length === 0) {
    assert.deepEqual(negative.reply.records, [])
    assert.deepEqual(negative.reply.unavailable, [stable.copy.id])
  } else assert.deepEqual(negative.reply, exact(stableTwo.copy))
  assert.equal(pulls.length, pullsBeforeArchive + (archiveReplacement ? 2 : 0))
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
