import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { derivedCommitment, issuerFingerprint, verifyDerived } from './portable-attestations.mjs'
import { makeFixture } from './fixture.mjs'
import { PortableReceiver } from './portable-receiver.mjs'
import { verifyRevisionCheckpoint, verifyRevisionWitness } from './portable-revision-proof.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { openPublicationReconciler } from './portable-signed-reconcile.mjs'
import { openRevisionWitnessService } from './portable-signed-service.mjs'
import { callPortablePublisher, openPortablePublisher } from './portable-trial-fixture.mjs'

const { values } = parseArgs({ options: { bundle: { type: 'string', default: '.generated/build' }, baseline: { type: 'boolean' },
  'cap-four': { type: 'boolean' } } })
assert.ok(!(values.baseline && values['cap-four']), 'Choose one control.')
const noteCount = 64
const sliceSize = 16
const sourceQuota = values.baseline ? 1200 : 30
const markdownPadding = values.baseline ? '' : '確'.repeat(23_950)
const predecessorRevisionChecks = 256
const issuer = 'publication-batch-trial'
const signing = { issuer, ...generateKeyPairSync('ed25519') }
const witnessKeys = generateKeyPairSync('ed25519')
const issuerKey = issuerFingerprint(signing.publicKey)
const readToken = randomBytes(32).toString('base64url')
const checkpointToken = randomBytes(32).toString('base64url')
const fixture = makeFixture()

await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/portable-publication-batch-'))
const issuerFile = join(directory, 'issuer.sqlite')
const publicationFile = join(directory, 'publication.sqlite')
const publisher = await openPortablePublisher(values.bundle, fixture, { requestLimit: sourceQuota })
const source = { endpoint: publisher.endpoint, spaceId: fixture.space }
const requests = []
let service
let reconciler
let phase = 'initial'
let race
let setupWrites = 0
let setupReads = 0

function ownerCall(tool, args) {
  const address = '192.0.2.' + (1 + Math.floor(setupWrites++ / 20))
  return callPortablePublisher({ fetch(url, options) {
    const headers = new Headers(options.headers)
    headers.set('CF-Connecting-IP', address)
    return publisher.worker.fetch(url, { ...options, headers })
  } }, fixture.clients.owner, tool, args)
}

async function edit(note, markdown) {
  const updated = await ownerCall('update_memory', { record_id: note.id, expected_revision: note.revision, patch: { markdown } })
  assert.equal(updated.revision, note.revision + 1)
  return { ...note, markdown, revision: updated.revision }
}

async function sourcePayload(response) {
  const body = await response.clone().text()
  const serialized = response.headers.get('content-type')?.includes('text/event-stream')
    ? body.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : body
  const { result } = JSON.parse(serialized)
  assert.ok(!result?.isError && result?.structuredContent)
  return result.structuredContent
}

function createReceiver() {
  return new PortableReceiver({ ...source, file: issuerFile, token: fixture.clients.reader.token, paceSource: true,
    async fetch(url, options) {
      const { params: { name, arguments: args } } = JSON.parse(options.body)
      const headers = new Headers(options.headers)
      const address = phase === 'correction' ? '192.0.2.200' : '198.51.100.' + (1 + Math.floor(setupReads++ / 20))
      headers.set('CF-Connecting-IP', address)
      const response = await publisher.worker.fetch(url, { ...options, headers })
      const feed = name === 'read_memory_changes' || name === 'read_memory_change_groups'
      const metadataOnly = !Object.hasOwn(args, 'known_revisions')
      const payload = feed && response.ok ? await sourcePayload(response) : undefined
      const announced = payload?.groups?.flatMap(({ changes }) => changes ?? []) ?? payload?.changes ?? []
      const replyBytes = phase === 'correction' && !values.baseline && !feed && !metadataOnly && response.ok
        ? (await response.clone().arrayBuffer()).byteLength : 0
      requests.push({ phase, tool: name, status: response.status, ids: args.record_ids?.length ?? 0,
        metadataOnly, feed, announced, replyBytes, latest: payload?.latest_per_record === true })
      if (race && !race.edited && !race.editing && name === 'check_memory_revisions' && response.status === 200 &&
        args.include_cursor === true && !metadataOnly && args.record_ids?.includes(race.note.id) && args.record_ids.length > 1) {
        const { records: rows } = await sourcePayload(response)
        const captured = rows.find(({ record_id }) => record_id === race.note.id)?.record
        if (!race.editing && !race.edited && captured?.revision === race.note.revision) {
          assert.equal(captured.markdown, race.note.markdown)
          race.editing = true
          race.captureIds = [...args.record_ids]
          race.edited = await edit(race.note, 'The fourth source revision arrived before the captured batch could commit.')
        }
      }
      return response
    } })
}

function requestSummary(name, allowRateLimit = false) {
  const rows = requests.filter((request) => request.phase === name)
  assert.ok(rows.every(({ status }) => status === 200 || (allowRateLimit && status === 429)),
    'The source returned an unexpected HTTP error during the publication trial.')
  const checks = rows.filter(({ tool }) => tool === 'check_memory_revisions')
  const measuredBodyReplies = name === 'correction' && !values.baseline
  return { requests: rows.length, feedRequests: rows.filter(({ feed }) => feed).length,
    compactedFeedRequests: rows.filter(({ latest }) => latest).length, rateLimited: rows.filter(({ status }) => status === 429).length,
    announced: new Set(rows.flatMap(({ announced }) => announced)).size,
    revisionChecks: checks.length, singleIdChecks: checks.filter(({ ids }) => ids === 1).length,
    maxIdsPerCheck: Math.max(0, ...checks.map(({ ids }) => ids)), metadataOnlyChecks: checks.filter(({ metadataOnly }) => metadataOnly).length,
    ...(measuredBodyReplies ? { maxBodyReplyBytes: Math.max(0, ...checks.map(({ replyBytes }) => replyBytes)) } : {}) }
}

function query(file, sql, ...bindings) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return db.prepare(sql).all(...bindings)
  } finally {
    db.close()
  }
}

function publicationWork() {
  return new Map(query(publicationFile, 'SELECT * FROM publication_work').map((row) => [row.source_id, row]))
}

async function witnessFloors(recordIds) {
  const nonce = randomBytes(16).toString('hex')
  const response = await fetch(new URL('/check', service.endpoint), { method: 'POST', redirect: 'error',
    signal: AbortSignal.timeout(5000), headers: { Authorization: `Bearer ${readToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ issuer, issuer_key: issuerKey, nonce, record_ids: recordIds }) })
  assert.equal(response.status, 200)
  const proof = verifyRevisionWitness(await response.json(), witnessKeys.publicKey)
  assert.equal(proof?.version, 2)
  assert.equal(proof.issuer, issuer)
  assert.equal(proof.issuer_key, issuerKey)
  assert.equal(proof.nonce, nonce)
  assert.deepEqual(proof.records.map(({ record_id }) => record_id), recordIds)
  return proof.records
}

async function verifyPublications(notes) {
  const work = publicationWork()
  const bundles = new Map(query(issuerFile, 'SELECT record_id, payload, signature FROM receiver_published_bundles WHERE issuer = ?', issuer)
    .map(({ record_id, payload, signature }) => [record_id, { payload, signature }]))
  const acknowledgments = new Map(query(publicationFile, 'SELECT source_id, checkpoint_key FROM publication_acks')
    .map(({ source_id, checkpoint_key }) => [source_id, checkpoint_key]))
  const expected = notes.map((note) => {
    const row = work.get(note.id)
    assert.ok(row?.record_id, 'A selected note has no published copy.')
    assert.equal(row.requested, row.completed)
    assert.equal(acknowledgments.get(note.id), row.checkpoint_key)
    const bundle = verifyDerived(bundles.get(row.record_id), signing.publicKey)
    assert.equal(bundle?.issuer, issuer)
    assert.deepEqual({ id: bundle.record.id, path: bundle.record.path, title: bundle.record.title,
      markdown: bundle.record.markdown, revision: bundle.record.revision },
    { id: row.record_id, path: note.path, title: note.title, markdown: note.markdown, revision: row.revision })
    assert.equal(bundle.receipts.length, 1)
    assert.deepEqual({ ...bundle.receipts[0], witness: undefined },
      { endpoint: source.endpoint, space_id: source.spaceId, record_id: note.id, revision: note.revision, witness: undefined })
    const checkpoint = verifyRevisionCheckpoint({ payload: row.payload, signature: row.signature }, signing.publicKey)
    assert.equal(checkpoint?.issuer, issuer)
    const floor = { record_id: row.record_id, revision: row.revision, commitment: derivedCommitment(bundle) }
    assert.deepEqual(checkpoint.records, [floor])
    return { ...floor, conflict: false }
  })
  assert.deepEqual(await witnessFloors(expected.map(({ record_id }) => record_id)), expected)
  return expected
}

async function runBatchPhase() {
  const first = await reconciler.run()
  assert.equal(first.published, noteCount)
  assert.equal(first.pendingPublications, 0)
  if (!values.baseline) {
    assert.equal(first.acknowledged, noteCount, 'The grouped publication did not deliver all checkpoints in one run.')
    assert.equal(first.pendingDeliveries, 0)
    return { first }
  }
  const drain = await reconciler.run()
  assert.equal(first.acknowledged + drain.acknowledged, noteCount)
  assert.equal(drain.published, 0)
  assert.equal(drain.pendingDeliveries, 0)
  return { first, drain }
}

async function runStaleCohort(notes, previousFloors) {
  const cohort = []
  for (const [index, note] of notes.entries()) {
    cohort.push(await edit(note, `Third source revision for the stale-slice fixture, item ${index}.`))
  }
  const [stale, ...peers] = cohort
  const before = previousFloors[0]
  phase = 'race'
  race = { note: stale }
  const raced = await reconciler.run()
  const { captureIds, edited } = race
  race = undefined
  assert.equal(edited?.revision, 4, 'The real source did not change between batch capture and verification.')
  assert.equal(captureIds.length, sliceSize)
  assert.ok(captureIds.includes(stale.id))
  assert.ok(captureIds.every((id) => cohort.some((note) => note.id === id)))
  assert.equal(raced.published, peers.length)
  assert.equal(raced.acknowledged, peers.length)
  assert.equal(raced.pendingPublications, 1)
  assert.equal(raced.pendingDeliveries, 0)
  const staleWork = publicationWork().get(stale.id)
  assert.equal(staleWork.record_id, before.record_id)
  assert.equal(staleWork.revision, before.revision)
  assert.ok(staleWork.requested > staleWork.completed)
  const peerFloors = await verifyPublications(peers)
  assert.ok(peerFloors.every(({ revision }) => revision === 3))
  assert.deepEqual(await witnessFloors([before.record_id]), [before])
  const racedRequests = requestSummary('race')
  phase = 'verify-stale'
  assert.equal(await createReceiver().readPublishedBundle(issuer, before.record_id, 0), null)

  phase = 'recovery'
  const recovered = await reconciler.run()
  assert.equal(recovered.published, 1)
  assert.equal(recovered.acknowledged, 1)
  assert.equal(recovered.pendingPublications, 0)
  assert.equal(recovered.pendingDeliveries, 0)
  const [current] = await verifyPublications([edited])
  assert.equal(current.record_id, before.record_id)
  assert.ok(current.revision > before.revision)
  return { slicedNotes: cohort.length, capturedTogether: captureIds.length,
    sameSlicePeersDelivered: captureIds.length - 1, racedRequests, raced, recovered,
    sourceRevisionAfterEdit: edited.revision, witnessRevisionDuringRace: before.revision,
    witnessRevisionAfterRecovery: current.revision, staleBundleWithheld: true, recoveredExactBody: true }
}

try {
  const notes = []
  for (let index = 0; index < noteCount; index++) {
    notes.push(await ownerCall('create_memory', { space_id: fixture.space,
      path: `correction-cost/${index}.md`, title: 'Correction cost note', type: 'note',
      markdown: `Original synthetic Markdown for note ${index}.` }))
  }
  const witness = new PortableRevisionWitness({ file: join(directory, 'witness.sqlite'), privateKey: witnessKeys.privateKey,
    issuers: { [issuer]: signing.publicKey } })
  service = await openRevisionWitnessService(witness, { readToken, checkpointToken })
  reconciler = openPublicationReconciler({ file: publicationFile, source, receiver: createReceiver(),
    createPublicationReceiver: createReceiver, batchPublications: !values.baseline, filterSourceChanges: !values.baseline, signing,
    recordIds: notes.map(({ id }) => id), witnesses: [{ endpoint: `${service.endpoint}/checkpoint`, token: checkpointToken }] })

  const initial = await runBatchPhase()
  const initialFloors = await verifyPublications(notes)
  assert.ok(initialFloors.every(({ revision }) => revision === 1))
  const correctedNotes = []
  for (const [index, note] of notes.entries()) {
    correctedNotes.push(await edit(note, `Corrected synthetic Markdown for note ${index}.` + markdownPadding))
  }
  if (values['cap-four']) {
    const remaining = 60_000 - Date.now() % 60_000
    if (remaining <= 12_000) await delay(remaining + 250)
  }
  phase = 'correction'
  const started = performance.now()
  const correction = values['cap-four'] ? { first: await reconciler.run() } : await runBatchPhase()
  const elapsedMs = Math.round(performance.now() - started)
  const correctionRequests = requestSummary('correction', Boolean(values['cap-four']))
  const correctedWork = publicationWork()
  const corrected = correctedNotes.filter(({ id }) => correctedWork.get(id).revision === 2)
  const correctedIds = new Set(corrected.map(({ id }) => id))
  const correctedFloors = await verifyPublications(corrected)
  assert.deepEqual(correctedFloors.map(({ record_id, revision }) => ({ record_id, revision })),
    initialFloors.filter((_, index) => correctedIds.has(notes[index].id)).map(({ record_id }) => ({ record_id, revision: 2 })))
  if (!values.baseline) {
    assert.equal(correction.first.sourceComplete, true)
    assert.equal(correctionRequests.feedRequests, 3)
    assert.equal(correctionRequests.compactedFeedRequests, 3)
    assert.equal(correctionRequests.announced, noteCount)
  }

  let staleCohort
  let quiet
  if (values.baseline) {
    assert.equal(correctionRequests.revisionChecks, predecessorRevisionChecks)
    assert.equal(correctionRequests.singleIdChecks, predecessorRevisionChecks)
    assert.equal(correctionRequests.maxIdsPerCheck, 1)
  } else if (values['cap-four']) {
    assert.equal(correctionRequests.maxIdsPerCheck, 4)
    assert.ok(correctionRequests.rateLimited > 0)
    assert.equal(correctionRequests.requests - correctionRequests.rateLimited, sourceQuota)
    assert.ok(corrected.length > 0 && corrected.length < noteCount)
    assert.equal(correction.first.published, corrected.length)
    assert.equal(correction.first.acknowledged, corrected.length)
    assert.equal(correction.first.pendingPublications, noteCount - corrected.length)
    const waiting = initialFloors.filter((_, index) => !correctedIds.has(notes[index].id))
    assert.deepEqual(await witnessFloors(waiting.map(({ record_id }) => record_id)), waiting)
  } else {
    assert.equal(correctionRequests.revisionChecks, 16)
    assert.equal(correctionRequests.maxIdsPerCheck, sliceSize)
    assert.equal(correctionRequests.singleIdChecks, 0)
    assert.ok(correctionRequests.requests <= sourceQuota)
    assert.equal(corrected.length, noteCount)
    staleCohort = await runStaleCohort(correctedNotes, correctedFloors)
    phase = 'quiet'
    const result = await reconciler.run()
    const wire = requestSummary('quiet')
    assert.equal(result.sourceComplete, true)
    assert.equal(result.published, 0)
    assert.equal(result.acknowledged, 0)
    assert.equal(result.pendingDeliveries, 0)
    assert.equal(wire.revisionChecks, 0)
    quiet = { result, wire }
  }

  const evidence = { passed: true, scope: 'Disposable native Worker and SQLite witness, synthetic Markdown',
    baseline: Boolean(values.baseline), capFour: Boolean(values['cap-four']), notes: noteCount, sourceQuota, initial, correction, elapsedMs,
    maxCorrectionMarkdownBytes: Math.max(...correctedNotes.map(({ markdown }) => Buffer.byteLength(markdown))),
    initialRequests: requestSummary('initial'), correctionRequests,
    comparedToPredecessorRevisionChecks: predecessorRevisionChecks, verifiedCorrectionFloors: correctedFloors.length,
    ...(staleCohort ? { staleCohort, quiet } : {}) }
  const file = join(directory, 'evidence.json')
  await writeFile(file, JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify({ evidence: file, ...evidence }))
} finally {
  await reconciler?.close()
  await Promise.all([service?.close(), publisher.close()])
}
