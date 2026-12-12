import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { derivedCommitment, issuerFingerprint, verifyDerived } from './portable-attestations.mjs'
import { makeFixture } from './fixture.mjs'
import { PortableReceiver } from './portable-receiver.mjs'
import { verifyRevisionCheckpoint, verifyRevisionWitness } from './portable-revision-proof.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { openPublicationReconciler } from './portable-signed-reconcile.mjs'
import { openRevisionWitnessService } from './portable-signed-service.mjs'
import { callPortablePublisher, openPortablePublisher } from './portable-trial-fixture.mjs'

const { values } = parseArgs({ options: { bundle: { type: 'string', default: '.generated/build' }, baseline: { type: 'boolean' } } })
const noteCount = 64
const sliceSize = 4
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
const publisher = await openPortablePublisher(values.bundle, fixture, { requestLimit: 1200 })
const source = { endpoint: publisher.endpoint, spaceId: fixture.space }
const requests = []
let service
let reconciler
let phase = 'initial'
let race

const ownerCall = (tool, args) => callPortablePublisher(publisher.worker, fixture.clients.owner, tool, args)

async function edit(note, markdown) {
  const updated = await ownerCall('update_memory', { record_id: note.id, expected_revision: note.revision, patch: { markdown } })
  assert.equal(updated.revision, note.revision + 1)
  return { ...note, markdown, revision: updated.revision }
}

async function revisionRows(response) {
  const body = await response.clone().text()
  const serialized = response.headers.get('content-type')?.includes('text/event-stream')
    ? body.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : body
  const { result } = JSON.parse(serialized)
  assert.ok(!result?.isError && Array.isArray(result?.structuredContent?.records))
  return result.structuredContent.records
}

function createReceiver() {
  return new PortableReceiver({ ...source, file: issuerFile, token: fixture.clients.reader.token, paceSource: true,
    async fetch(url, options) {
      const { params: { name, arguments: args } } = JSON.parse(options.body)
      const response = await fetch(url, options)
      requests.push({ phase, tool: name, status: response.status, ids: args.record_ids?.length ?? 0,
        metadataOnly: !Object.hasOwn(args, 'known_revisions') })
      if (race && !race.edited && !race.editing && name === 'check_memory_revisions' && response.status === 200 &&
        args.record_ids?.includes(race.note.id) && args.record_ids.length > 1) {
        const rows = await revisionRows(response)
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

function requestSummary(name) {
  const rows = requests.filter((request) => request.phase === name)
  assert.ok(rows.every(({ status }) => status === 200), 'The source returned an HTTP error during the publication trial.')
  const checks = rows.filter(({ tool }) => tool === 'check_memory_revisions')
  return { requests: rows.length, feedRequests: rows.filter(({ tool }) => tool === 'read_memory_changes').length,
    revisionChecks: checks.length, singleIdChecks: checks.filter(({ ids }) => ids === 1).length,
    maxIdsPerCheck: Math.max(0, ...checks.map(({ ids }) => ids)), metadataOnlyChecks: checks.filter(({ metadataOnly }) => metadataOnly).length }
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
  const expected = notes.map((note) => {
    const row = work.get(note.id)
    assert.ok(row?.record_id, 'A selected note has no published copy.')
    assert.equal(row.requested, row.completed)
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
  for (const [index, note] of notes.slice(0, 8).entries()) {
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
  assert.ok(captureIds.length >= 2 && captureIds.length <= sliceSize)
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
    createPublicationReceiver: createReceiver, ...(values.baseline ? {} : { batchPublications: true }), signing,
    recordIds: notes.map(({ id }) => id), witnesses: [{ endpoint: `${service.endpoint}/checkpoint`, token: checkpointToken }] })

  const initial = await runBatchPhase()
  const initialFloors = await verifyPublications(notes)
  assert.ok(initialFloors.every(({ revision }) => revision === 1))
  const correctedNotes = []
  for (const [index, note] of notes.entries()) correctedNotes.push(await edit(note, `Corrected synthetic Markdown for note ${index}.`))
  phase = 'correction'
  const started = performance.now()
  const correction = await runBatchPhase()
  const elapsedMs = Math.round(performance.now() - started)
  const correctionRequests = requestSummary('correction')
  const correctedFloors = await verifyPublications(correctedNotes)
  assert.deepEqual(correctedFloors.map(({ record_id, revision }) => ({ record_id, revision })),
    initialFloors.map(({ record_id }) => ({ record_id, revision: 2 })))

  let staleCohort
  let quiet
  if (values.baseline) {
    assert.equal(correctionRequests.revisionChecks, predecessorRevisionChecks)
    assert.equal(correctionRequests.singleIdChecks, predecessorRevisionChecks)
    assert.equal(correctionRequests.maxIdsPerCheck, 1)
  } else {
    assert.ok(correctionRequests.revisionChecks <= 96 && correctionRequests.revisionChecks > 0,
      'Grouped publication exceeded the source revision-check budget.')
    assert.equal(correctionRequests.maxIdsPerCheck, sliceSize)
    assert.ok(correctionRequests.singleIdChecks < correctionRequests.revisionChecks)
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
    baseline: Boolean(values.baseline), notes: noteCount, initial, correction, elapsedMs,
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
