import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { derivedCommitment, issuerFingerprint, verifyDerived } from './portable-attestations.mjs'
import { PortableReceiver } from './portable-receiver.mjs'
import { verifyRevisionCheckpoint, verifyRevisionWitness } from './portable-revision-proof.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { openPublicationReconciler } from './portable-signed-reconcile.mjs'
import { openRevisionWitnessService } from './portable-signed-service.mjs'
import { callPortablePublisher, openPortablePublisher } from './portable-trial-fixture.mjs'

const { values } = parseArgs({ options: { bundle: { type: 'string', default: '.generated/build' }, archived: { type: 'boolean' },
  'natural-cooldown': { type: 'boolean' }, 'edit-pending': { type: 'boolean' } } })
const quota = 30
const noteCount = 64
const feedRequests = 3
const captureRequests = 4
const warmupRequests = quota - feedRequests - captureRequests
const signing = { issuer: 'publication-capture-reuse-trial', ...generateKeyPairSync('ed25519') }
const witnessKeys = generateKeyPairSync('ed25519')
const issuerKey = issuerFingerprint(signing.publicKey)
const readToken = randomBytes(32).toString('base64url')
const checkpointToken = randomBytes(32).toString('base64url')

await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/portable-publication-capture-reuse-'))
const publisher = await openPortablePublisher(values.bundle, undefined, { requestLimit: quota })
const source = { endpoint: publisher.endpoint, spaceId: publisher.fixture.space }
const issuerFile = join(directory, 'issuer.sqlite')
const publicationFile = join(directory, 'publication.sqlite')
const measuredAddress = '192.0.2.200'
const requests = []
const captureGate = Promise.withResolvers()
let capturedResponses = 0
let stage = 'initial'
let ownerCalls = 0
let setupCalls = 0
let witnessWrites = 0
let reconciler
let service

function database(file, action, readOnly = true) {
  const db = new DatabaseSync(file, { readOnly })
  try {
    return action(db)
  } finally {
    db.close()
  }
}

function fixtureClient(address) {
  return { fetch(url, options) {
    const headers = new Headers(options.headers)
    headers.set('CF-Connecting-IP', address)
    return publisher.worker.fetch(url, { ...options, headers })
  } }
}

function owner(tool, args) {
  const address = '192.0.2.' + (1 + Math.floor(ownerCalls++ / 20))
  return callPortablePublisher(fixtureClient(address), publisher.fixture.clients.owner, tool, args)
}

async function edit(note, markdown) {
  const updated = await owner('update_memory', { record_id: note.id, expected_revision: note.revision, patch: { markdown } })
  assert.equal(updated.revision, note.revision + 1)
  return { ...note, revision: updated.revision, markdown }
}

async function sourcePayload(response) {
  const body = await response.clone().text()
  const wire = response.headers.get('content-type')?.includes('text/event-stream')
    ? body.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : body
  const { result } = JSON.parse(wire)
  assert.ok(!result?.isError && result?.structuredContent)
  return result.structuredContent
}

async function captureTogether() {
  capturedResponses++
  if (capturedResponses === captureRequests) captureGate.resolve()
  const timer = new AbortController()
  try {
    await Promise.race([captureGate.promise, delay(3500, undefined, { signal: timer.signal, ref: false })
      .then(() => assert.fail('The first quota window did not admit all four body reads.'))])
  } finally {
    timer.abort()
  }
}

async function fetchSource(url, options) {
  const phase = stage
  const { params: { name: tool, arguments: args } } = JSON.parse(options.body)
  const address = phase === 'initial' ? '198.51.100.' + (1 + Math.floor(setupCalls++ / 20))
    : phase === 'resumed' && !values['natural-cooldown'] ? '192.0.2.201' : measuredAddress
  const response = await fixtureClient(address).fetch(url, options)
  if (phase === 'initial') return response
  const revisionCheck = tool === 'check_memory_revisions'
  const capture = revisionCheck && Object.hasOwn(args, 'known_revisions')
  const digest = revisionCheck && !capture && args.include_body_digests === true
  const payload = response.ok && revisionCheck ? await sourcePayload(response) : undefined
  const bodies = payload?.records.flatMap(({ record }) => record ? [record] : []) ?? []
  requests.push({ phase, tool, status: response.status, capture, digest, ids: args.record_ids, known: args.known_revisions, bodies,
    retryAfter: response.headers.get('retry-after') })
  if (phase === 'first' && capture && bodies.length) await captureTogether()
  return response
}

function createReceiver() {
  return new PortableReceiver({ ...source, file: issuerFile, token: publisher.fixture.clients.reader.token,
    paceSource: true, fetch: fetchSource })
}

function open(notes) {
  return openPublicationReconciler({ file: publicationFile, source, signing, recordIds: notes.map(({ id }) => id),
    receiver: createReceiver(), createPublicationReceiver: createReceiver, batchPublications: true, filterSourceChanges: true,
    witnesses: [{ endpoint: new URL('/checkpoint', service.endpoint).href, token: checkpointToken }] })
}

async function verifyPublished(notes, derivedRevision) {
  const work = database(publicationFile, (db) => db.prepare(`SELECT w.*, a.checkpoint_key AS acknowledged
    FROM publication_work w LEFT JOIN publication_acks a USING (source_id)`).all())
  const byId = new Map(work.map((row) => [row.source_id, row]))
  const bundles = database(issuerFile, (db) => db.prepare('SELECT record_id, payload, signature FROM receiver_published_bundles WHERE issuer = ?')
    .all(signing.issuer))
  const saved = new Map(bundles.map(({ record_id, payload, signature }) => [record_id, { payload, signature }]))
  const expected = notes.map((note) => {
    const row = byId.get(note.id)
    assert.equal(row?.revision, derivedRevision)
    assert.equal(row.acknowledged, row.checkpoint_key)
    const bundle = verifyDerived(saved.get(row.record_id), signing.publicKey)
    assert.equal(bundle?.issuer, signing.issuer)
    assert.equal(bundle.record.id, row.record_id)
    assert.equal(bundle.record.revision, derivedRevision)
    assert.equal(bundle.record.markdown, note.markdown)
    assert.deepEqual(bundle.receipts.map(({ endpoint, space_id, record_id, revision }) => ({ endpoint, space_id, record_id, revision })),
      [{ endpoint: source.endpoint, space_id: source.spaceId, record_id: note.id, revision: note.revision }])
    const floor = { record_id: row.record_id, revision: derivedRevision, commitment: derivedCommitment(bundle) }
    assert.deepEqual(verifyRevisionCheckpoint({ payload: row.payload, signature: row.signature }, signing.publicKey)?.records, [floor])
    return { ...floor, conflict: false }
  })
  const nonce = randomBytes(16).toString('hex')
  const reply = await fetch(new URL('/check', service.endpoint), { method: 'POST', redirect: 'error',
    signal: AbortSignal.timeout(5000), headers: { Authorization: `Bearer ${readToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ issuer: signing.issuer, issuer_key: issuerKey, nonce, record_ids: expected.map(({ record_id }) => record_id) }) })
  assert.equal(reply.status, 200)
  const proof = verifyRevisionWitness(await reply.json(), witnessKeys.publicKey)
  assert.deepEqual([proof?.version, proof?.issuer, proof?.issuer_key, proof?.nonce], [2, signing.issuer, issuerKey, nonce])
  assert.deepEqual(proof.records, expected)
  return expected.map(({ record_id }) => record_id)
}

function bodyMap(records) {
  return new Map(records.flatMap(({ bodies }) => bodies).map((record) => [record.id, record]))
}

function summary(phase) {
  const wire = requests.filter((entry) => entry.phase === phase)
  return { requests: wire.length, feedRequests: wire.filter(({ tool }) => tool.startsWith('read_memory_change')).length,
    rateLimited: wire.filter(({ status }) => status === 429).length, digestChecks: wire.filter(({ digest }) => digest).length,
    captureRequests: wire.filter(({ capture }) => capture).length,
    bodyRecords: wire.reduce((count, { bodies }) => count + bodies.length, 0), distinctBodyRecords: bodyMap(wire).size }
}

async function firstQuotaWindow(notes) {
  const remaining = 60_000 - Date.now() % 60_000
  if (remaining <= 12_000) await delay(remaining + 250)
  const client = fixtureClient(measuredAddress)
  for (let index = 0; index < warmupRequests; index++) {
    const head = await callPortablePublisher(client, publisher.fixture.clients.reader, 'read_memory_changes', { space_id: source.spaceId })
    assert.equal(head.has_more, false)
  }
  stage = 'first'
  const first = await reconciler.run()
  const firstWire = summary('first')
  assert.equal(first.sourceComplete, true)
  assert.equal(first.published, 0)
  assert.equal(first.acknowledged, 0)
  assert.equal(first.pendingPublications, notes.length)
  assert.equal(firstWire.feedRequests, feedRequests)
  assert.equal(firstWire.captureRequests, captureRequests)
  assert.equal(firstWire.bodyRecords, notes.length)
  assert.equal(firstWire.distinctBodyRecords, notes.length)
  assert.equal(firstWire.requests - firstWire.rateLimited + warmupRequests, quota)
  assert.ok(firstWire.rateLimited > 0)
  assert.ok(requests.filter(({ status }) => status === 429).every(({ tool, capture, retryAfter }) =>
    tool === 'check_memory_revisions' && !capture && retryAfter === '60'))

  const captured = bodyMap(requests.filter(({ phase }) => phase === 'first'))
  const cached = new Map(database(issuerFile, (db) => db.prepare('SELECT id, revision, markdown FROM receiver_records').all())
    .map((row) => [row.id, row]))
  for (const { id, revision, markdown } of notes) {
    assert.equal(captured.get(id)?.revision, revision)
    assert.equal(captured.get(id)?.markdown, markdown)
    assert.deepEqual({ ...cached.get(id) }, { id, revision, markdown })
  }
  return { first, firstWire, captured: captured.size }
}

async function finishCooldown(retryAt) {
  if (values['natural-cooldown']) {
    await delay(Math.max(0, retryAt - Date.now()) + 250)
    assert.equal(createReceiver().sourceRetryAt(), retryAt)
    assert.ok(Date.now() > retryAt)
    return
  }
  const expired = database(issuerFile, (db) => db.prepare(
    'UPDATE receiver_source_pacing SET retry_at = 0 WHERE singleton = 1 AND retry_at = ?').run(retryAt), false)
  assert.equal(expired.changes, 1)
}

try {
  const witness = new PortableRevisionWitness({ file: join(directory, 'witness.sqlite'), privateKey: witnessKeys.privateKey,
    issuers: { [signing.issuer]: signing.publicKey } })
  service = await openRevisionWitnessService({
    accept(checkpoint) {
      witnessWrites++
      return witness.accept(checkpoint)
    },
    check(challenge) { return witness.check(challenge) },
  }, { readToken, checkpointToken })

  const initial = []
  for (let index = 0; index < noteCount; index++) {
    const markdown = 'Original synthetic selected note ' + index + '.'
    const created = await owner('create_memory', { space_id: source.spaceId, path: `capture-reuse/${index}.md`,
      title: 'Selected capture reuse note', type: 'note', markdown })
    initial.push({ ...created, markdown })
  }
  reconciler = open(initial)
  const setup = await reconciler.run()
  assert.equal(setup.published, noteCount)
  assert.equal(setup.acknowledged, noteCount)
  const initialDerivedIds = await verifyPublished(initial, 1)

  const corrected = []
  for (const [index, note] of initial.entries()) {
    corrected.push(await edit(note, 'Authenticated source correction ' + index + '.'))
  }
  const blocked = await firstQuotaWindow(corrected)
  const retryAt = createReceiver().sourceRetryAt()
  assert.ok(retryAt > Date.now())
  assert.deepEqual(await verifyPublished(initial, 1), initialDerivedIds)
  await reconciler.close()

  stage = 'paused'
  reconciler = open(corrected)
  const beforePauseWrites = witnessWrites
  const paused = await reconciler.run()
  assert.equal(paused.sourceComplete, false)
  assert.equal(paused.published, 0)
  assert.equal(paused.acknowledged, 0)
  assert.equal(paused.pendingPublications, noteCount)
  assert.equal(summary('paused').requests, 0)
  assert.equal(witnessWrites, beforePauseWrites)
  assert.equal(createReceiver().sourceRetryAt(), retryAt)

  let changed
  if (values['edit-pending']) {
    changed = await edit(corrected[0], 'A real selected edit supersedes one cached capture during cooldown.')
    corrected[0] = changed
  }
  await finishCooldown(retryAt)
  stage = 'resumed'
  const resumed = await reconciler.run()
  assert.equal(resumed.sourceComplete, true)
  assert.equal(resumed.published, noteCount)
  assert.equal(resumed.acknowledged, noteCount)
  assert.equal(resumed.pendingPublications, 0)
  assert.equal(resumed.pendingDeliveries, 0)
  assert.deepEqual(await verifyPublished(corrected, 2), initialDerivedIds)

  const resumedWire = summary('resumed')
  const captures = requests.filter((entry) => entry.phase === 'resumed' && entry.capture)
  const provenIds = requests.filter((entry) => entry.phase === 'resumed' && entry.digest && entry.status === 200)
    .flatMap(({ ids }) => ids)
  assert.deepEqual(provenIds.sort(), corrected.map(({ id }) => id).sort())
  const known = captures.flatMap(({ known }) => known)
  const bodies = bodyMap(captures)
  const expectedBodyNotes = values.archived ? corrected : changed ? [changed] : []
  assert.equal(resumedWire.rateLimited, 0)
  assert.equal(resumedWire.captureRequests, captureRequests)
  assert.equal(resumedWire.bodyRecords, expectedBodyNotes.length)
  assert.deepEqual([...bodies.keys()].sort(), expectedBodyNotes.map(({ id }) => id).sort())
  for (const { id, revision, markdown } of expectedBodyNotes) {
    assert.equal(bodies.get(id).revision, revision)
    assert.equal(bodies.get(id).markdown, markdown)
  }
  if (values.archived) assert.deepEqual(known, [])
  else assert.deepEqual(known.toSorted((left, right) => left.record_id.localeCompare(right.record_id)),
    initial.map(({ id }) => ({ record_id: id, revision: 2 })).sort((left, right) => left.record_id.localeCompare(right.record_id)))

  const evidence = { passed: true, archived: Boolean(values.archived), selectedRecords: noteCount, sourceQuota: quota, warmupRequests,
    naturalCooldown: Boolean(values['natural-cooldown']), editedCachedSource: Boolean(changed), first: blocked.first,
    firstWire: blocked.firstWire, capturedBeforePause: blocked.captured, paused, pausedSourceRequests: 0, pausedWitnessWrites: 0,
    resumed, resumedWire, unchangedCapturedBodiesDownloadedAgain: bodies.size - Number(Boolean(changed)),
    resumedWitnessRevision: 2, correctedWitnessFloors: noteCount, captureSetup: 'Four actual Worker body replies were released together.',
    cooldown: values['natural-cooldown'] ? 'Waited for the real stored deadline on the same quota bucket.'
      : 'Cleared the exact stored test deadline and switched to a fresh local quota bucket.' }
  const file = join(directory, 'evidence.json')
  await writeFile(file, JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify({ evidence: file, ...evidence }))
} finally {
  await reconciler?.close()
  await Promise.all([service?.close(), publisher.close()])
}
