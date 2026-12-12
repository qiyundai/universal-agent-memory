import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { derivedCommitment, issuerFingerprint, verifyDerived } from './portable-attestations.mjs'
import { verifyRevisionCheckpoint, verifyRevisionWitness } from './portable-revision-proof.mjs'
import { PortableReceiver } from './portable-receiver.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { openPublicationReconciler } from './portable-signed-reconcile.mjs'
import { openRevisionWitnessService } from './portable-signed-service.mjs'
import { callPortablePublisher, openPortablePublisher } from './portable-trial-fixture.mjs'

const { values } = parseArgs({ options: { bundle: { type: 'string', default: '.generated/build' }, baseline: { type: 'boolean' } } })
const issuer = 'publication-claim-trial'
const signing = { issuer, ...generateKeyPairSync('ed25519') }
const witnessKeys = generateKeyPairSync('ed25519')
const issuerKey = issuerFingerprint(signing.publicKey)
const readToken = randomBytes(32).toString('base64url')
const checkpointToken = randomBytes(32).toString('base64url')
const handles = []
const gates = []
const runs = []

await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/portable-publication-claim-'))
const publisher = await openPortablePublisher(values.bundle, undefined, { requestLimit: 400 })
const source = { endpoint: publisher.endpoint, spaceId: publisher.fixture.space }
const witness = new PortableRevisionWitness({ file: join(directory, 'witness.sqlite'), privateKey: witnessKeys.privateKey,
  issuers: { [issuer]: signing.publicKey } })
let service

function gate() {
  const entered = Promise.withResolvers()
  const released = Promise.withResolvers()
  const latch = { async hold() {
    entered.resolve()
    await released.promise
  }, entered: entered.promise, release: released.resolve }
  gates.push(latch)
  return latch
}

async function waitFor(latch, name) {
  const timer = new AbortController()
  try {
    await Promise.race([latch.entered, delay(5000, undefined, { signal: timer.signal, ref: false })
      .then(() => assert.fail(`Timed out waiting for ${name}.`))])
  } finally {
    timer.abort()
  }
}

function start(handle) {
  const run = handle.run()
  runs.push(run)
  void run.catch(() => {})
  return run
}

function ownerCall(tool, args) {
  return callPortablePublisher(publisher.worker, publisher.fixture.clients.owner, tool, args)
}

async function create(name) {
  const markdown = `Synthetic source ${name}, original.`
  const note = await ownerCall('create_memory', { space_id: source.spaceId, path: `claim-trial/${name}.md`,
    title: name, type: 'note', markdown })
  return { ...note, markdown }
}

async function edit(note, markdown) {
  const updated = await ownerCall('update_memory', { record_id: note.id, expected_revision: note.revision, patch: { markdown } })
  assert.equal(updated.revision, note.revision + 1)
  return { ...note, markdown, revision: updated.revision }
}

function access(file, readOnly, action) {
  const db = new DatabaseSync(file, { readOnly })
  try {
    return action(db)
  } finally {
    db.close()
  }
}

function scenario(name) {
  const file = join(directory, `${name}-publication.sqlite`)
  const issuerFile = join(directory, `${name}-issuer.sqlite`)
  const receiver = () => new PortableReceiver({ ...source, file: issuerFile, token: publisher.fixture.clients.reader.token })
  const select = (notes, { beforeCopy, afterExport, beforeBatch, afterBatchExport, batchPublications = false } = {}) => {
    const worker = receiver()
    if (beforeCopy) {
      const copy = worker.copyPublishedMarkdown.bind(worker)
      worker.copyPublishedMarkdown = async (id) => {
        await beforeCopy(id)
        return copy(id)
      }
    }
    if (afterExport) {
      const exportDerived = worker.exportDerived.bind(worker)
      worker.exportDerived = async (id, options) => {
        const bundle = await exportDerived(id, options)
        await afterExport()
        return bundle
      }
    }
    if (beforeBatch) {
      const copy = worker.copyPublishedMarkdownBatch.bind(worker)
      worker.copyPublishedMarkdownBatch = async (ids) => {
        beforeBatch(ids)
        return copy(ids)
      }
    }
    if (afterBatchExport) {
      const exportDerived = worker.exportDerivedBatch.bind(worker)
      worker.exportDerivedBatch = async (ids, options) => {
        const bundles = await exportDerived(ids, options)
        await afterBatchExport(bundles)
        return bundles
      }
    }
    const handle = openPublicationReconciler({ file, source, receiver: worker, signing, recordIds: notes.map(({ id }) => id), batchPublications,
      witnesses: [{ endpoint: `${service.endpoint}/checkpoint`, token: checkpointToken }] })
    handles.push(handle)
    return handle
  }
  const work = ({ id }) => access(file, true, (db) => db.prepare('SELECT * FROM publication_work WHERE source_id = ?').get(id))
  const acknowledgments = ({ id }) => access(file, true, (db) => db.prepare(
    'SELECT checkpoint_key FROM publication_acks WHERE source_id = ? ORDER BY witness_key').all(id).map(({ checkpoint_key }) => checkpoint_key))
  const expire = ({ id }, { requested, dispatch_claim }) => access(file, false, (db) => db.prepare(
    'UPDATE publication_work SET dispatch_lease_until = 0 WHERE source_id = ? AND requested = ? AND dispatch_claim = ?')
    .run(id, requested, dispatch_claim).changes)
  return { select, receiver, work, acknowledgments, expire }
}

function activeClaim(trial, note) {
  const row = trial.work(note)
  assert.ok(row.requested > row.completed)
  assert.equal(typeof row.dispatch_claim, 'string')
  assert.ok(row.dispatch_claim && row.dispatch_lease_until > Date.now())
  return row
}

async function concurrentFollowers() {
  const trial = scenario('concurrent')
  const selected = [await create('concurrent-one'), await create('concurrent-two')].sort((left, right) => left.id.localeCompare(right.id))
  const [held, peer] = selected
  const blocker = gate()
  const firstCalls = []
  const secondCalls = []
  const first = trial.select(selected, { async beforeCopy(id) {
    firstCalls.push(id)
    if (id === held.id) await blocker.hold()
  } })
  const second = trial.select(selected, { beforeCopy(id) { secondCalls.push(id) } })
  const running = start(first)
  await waitFor(blocker, 'the first source dispatch')
  const active = values.baseline ? undefined : activeClaim(trial, held)
  const progressed = await second.run()
  if (values.baseline) {
    assert.deepEqual(secondCalls, [held.id, peer.id])
    assert.equal(progressed.published, 2)
    assert.equal(progressed.acknowledged, 2)
  } else {
    assert.deepEqual(secondCalls, [peer.id])
    assert.equal(progressed.published, 1)
    assert.equal(progressed.acknowledged, 1)
    assert.equal(progressed.pendingPublications, 1)
    assert.equal(trial.work(held).dispatch_claim, active.dispatch_claim)
    assert.equal(trial.work(held).record_id, null)
  }
  await verifyPublication(trial, peer)
  blocker.release()
  const resumed = await running
  if (!values.baseline) {
    assert.deepEqual(firstCalls, [held.id])
    assert.equal(resumed.published, 1)
    assert.equal(resumed.acknowledged, 1)
  }
  await verifyPublication(trial, held)
  const heldDispatches = [...firstCalls, ...secondCalls].filter((id) => id === held.id).length
  assert.equal(heldDispatches, values.baseline ? 2 : 1)
  return { heldDispatches, peerDeliveredWhileHeld: true, progressed, resumed }
}

async function expiredLease() {
  const trial = scenario('expired')
  const note = await create('expired')
  const oldResult = gate()
  const oldRun = start(trial.select([note], { afterExport: oldResult.hold }))
  await waitFor(oldResult, 'the old signed result')
  const expired = activeClaim(trial, note)
  assert.equal(trial.expire(note, expired), 1)

  const takeover = gate()
  const newRun = start(trial.select([note], { beforeCopy: takeover.hold }))
  await waitFor(takeover, 'the recovered lease dispatch')
  const recovered = activeClaim(trial, note)
  assert.equal(recovered.requested, expired.requested)
  assert.notEqual(recovered.dispatch_claim, expired.dispatch_claim)

  oldResult.release()
  assert.equal((await oldRun).published, 0)
  assert.equal(trial.work(note).dispatch_claim, recovered.dispatch_claim)
  assert.equal(trial.work(note).completed, expired.completed)
  assert.deepEqual(trial.acknowledgments(note), [])

  takeover.release()
  const delivered = await newRun
  assert.equal(delivered.published, 1)
  assert.equal(delivered.acknowledged, 1)
  await verifyPublication(trial, note)
  return { recoveredSameGeneration: true, expiredCallbackDiscarded: true, delivered }
}

async function widePartialClaim() {
  const trial = scenario('wide-partial-claim')
  const notes = []
  for (let index = 0; index < 16; index++) notes.push(await create('wide-peer-' + index))
  notes.sort((left, right) => left.id.localeCompare(right.id))
  const unavailable = { id: '00000000-0000-4000-8000-000000000001' }
  assert.ok(unavailable.id < notes[0].id)
  const selected = [unavailable, ...notes]
  const cohort = selected.slice(0, 16)
  const peer = selected.at(-1)
  const [expired, edited] = notes
  const block = gate()
  const firstCalls = []
  let signed = 0
  const first = trial.select(selected, { batchPublications: true,
    beforeBatch(ids) { firstCalls.push(ids) },
    async afterBatchExport(bundles) {
      signed = bundles.size
      await block.hold()
    },
  })
  const running = start(first)
  await waitFor(block, 'the wide batch of signed results')
  assert.deepEqual(firstCalls.map(({ length }) => length), [16], 'The first native publication claim did not reserve the full slice.')
  assert.deepEqual(firstCalls, [cohort.map(({ id }) => id)])
  assert.equal(signed, 15)
  const claims = new Map(cohort.map((note) => [note.id, activeClaim(trial, note)]))
  const heldRows = [...claims.values()]
  assert.equal(new Set(heldRows.map(({ dispatch_claim }) => dispatch_claim)).size, 1)
  assert.ok(heldRows.every(({ checkpoint_key }) => checkpoint_key === null))

  const peerCalls = []
  const second = trial.select(selected, { batchPublications: true, beforeBatch(ids) { peerCalls.push(ids) } })
  const progressed = await second.run()
  assert.deepEqual(peerCalls, [[peer.id]])
  assert.equal(progressed.published, 1)
  assert.equal(progressed.acknowledged, 1)
  assert.equal(progressed.pendingPublications, 16)
  const peerRow = await verifyPublication(trial, peer)
  for (const note of cohort) assert.deepEqual(trial.work(note), claims.get(note.id))
  await second.close()

  assert.equal(trial.expire(expired, claims.get(expired.id)), 1)
  const correction = await edit(edited, 'A new source revision supersedes a signed result held in the wide batch.')
  const recoveryCalls = []
  const reopened = trial.select(selected, { batchPublications: true, beforeBatch(ids) { recoveryCalls.push(ids) } })
  const recovered = await reopened.run()
  assert.deepEqual(recoveryCalls.flat().toSorted(), [expired.id, correction.id].sort())
  assert.equal(recovered.published, 2)
  assert.equal(recovered.acknowledged, 2)
  assert.equal(recovered.pendingPublications, 14)
  const expiredRow = await verifyPublication(trial, expired)
  const currentRow = await verifyPublication(trial, correction)
  assert.equal(expiredRow.requested, claims.get(expired.id).requested)
  assert.ok(currentRow.requested > claims.get(edited.id).requested)
  assert.equal(currentRow.revision, 2)
  await reopened.close()

  block.release()
  const completed = await running
  assert.equal(completed.published, 13)
  assert.equal(completed.acknowledged, 13)
  assert.equal(completed.pendingPublications, 1)
  assert.equal(completed.pendingDeliveries, 0)
  assert.deepEqual(trial.work(peer), peerRow)
  assert.deepEqual(trial.work(expired), expiredRow)
  assert.deepEqual(trial.work(correction), currentRow)
  assert.deepEqual(trial.acknowledgments(correction), [currentRow.checkpoint_key])
  assert.equal((await witnessFloor(currentRow.record_id)).revision, 2)
  await first.close()

  const finalCalls = []
  const final = trial.select(selected, { batchPublications: true, beforeBatch(ids) { finalCalls.push(ids) } })
  const resumed = await final.run()
  assert.deepEqual(finalCalls, [[unavailable.id]])
  assert.equal(resumed.published, 0)
  assert.equal(resumed.acknowledged, 0)
  assert.equal(resumed.pendingPublications, 1)
  assert.equal(resumed.pendingDeliveries, 0)
  const pending = trial.work(unavailable)
  assert.ok(pending.requested > pending.completed)
  assert.equal(pending.record_id, null)
  assert.equal(pending.dispatch_claim, null)
  assert.deepEqual(trial.acknowledgments(unavailable), [])
  for (const note of notes) await verifyPublication(trial, note.id === correction.id ? correction : note)
  return { firstSliceSize: firstCalls[0].length, initiallySigned: signed, peerDeliveredWhileHeld: true, progressed, recovered,
    recoveredSourceRevision: correction.revision, recoveredWitnessRevision: currentRow.revision,
    lateResultsPreservedNewerCheckpoint: true, completed, resumed, verifiedWitnessRecords: notes.length }
}

async function fenceLateGeneration(name, swapSelection) {
  const trial = scenario(name)
  const note = await create(name)
  const initial = await trial.select([note]).run()
  assert.equal(initial.acknowledged, 1)
  const original = await verifyPublication(trial, note)
  const originalFloor = await witnessFloor(original.record_id)
  const changed = await edit(note, `Synthetic source ${name}, corrected.`)
  const oldResult = gate()
  const oldRun = start(trial.select([note], { afterExport: oldResult.hold }))
  await waitFor(oldResult, 'a signed correction for the old generation')
  const oldClaim = activeClaim(trial, note)

  let latest = changed
  let peer
  let peerCheckpoint
  if (swapSelection) {
    peer = await create('selection-intermediate')
    assert.equal((await trial.select([peer]).run()).acknowledged, 1)
    peerCheckpoint = await verifyPublication(trial, peer)
  } else {
    latest = await edit(changed, 'The same signed source changed again before the older result completed.')
  }

  const currentDispatch = gate()
  const currentRun = start(trial.select([note], { beforeCopy: currentDispatch.hold }))
  await waitFor(currentDispatch, 'a dispatch for the new generation')
  const currentClaim = activeClaim(trial, note)
  assert.ok(currentClaim.requested > oldClaim.requested)
  assert.notEqual(currentClaim.dispatch_claim, oldClaim.dispatch_claim)

  oldResult.release()
  const late = await oldRun
  assert.equal(late.published, 0)
  assert.equal(late.acknowledged, 0)
  const fenced = trial.work(note)
  assert.equal(fenced.dispatch_claim, currentClaim.dispatch_claim)
  assert.equal(fenced.requested, currentClaim.requested)
  assert.equal(fenced.completed, original.completed)
  assert.equal(fenced.checkpoint_key, original.checkpoint_key)
  assert.deepEqual(trial.acknowledgments(note), [original.checkpoint_key])
  assert.deepEqual(await witnessFloor(original.record_id), originalFloor)
  if (!swapSelection) assert.equal(await trial.receiver().readPublishedBundle(issuer, original.record_id, 0), null)

  currentDispatch.release()
  const delivered = await currentRun
  assert.equal(delivered.published, 1)
  assert.equal(delivered.acknowledged, 1)
  const current = await verifyPublication(trial, latest)
  assert.equal(current.record_id, original.record_id)
  assert.ok(current.revision > original.revision)
  if (peer) {
    assert.equal((await verifyPublication(trial, peer)).checkpoint_key, peerCheckpoint.checkpoint_key)
  }
  return { requestedBefore: oldClaim.requested, requestedAfter: currentClaim.requested,
    lateCallbackDiscarded: true, priorAcknowledgmentUntilReplacement: true, delivered,
    ...(peer ? { intermediateSelectionAcknowledgmentPreserved: true } : { staleBundleWithheld: true }) }
}

async function witnessFloor(recordId) {
  const nonce = randomBytes(16).toString('hex')
  const response = await fetch(new URL('/check', service.endpoint), { method: 'POST', redirect: 'error',
    signal: AbortSignal.timeout(5000), headers: { Authorization: `Bearer ${readToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ issuer, issuer_key: issuerKey, nonce, record_ids: [recordId] }) })
  assert.equal(response.status, 200)
  const proof = verifyRevisionWitness(await response.json(), witnessKeys.publicKey)
  assert.deepEqual([proof?.version, proof?.issuer, proof?.issuer_key, proof?.nonce], [2, issuer, issuerKey, nonce])
  assert.equal(proof.records.length, 1)
  assert.equal(proof.records[0].record_id, recordId)
  return proof.records[0]
}

async function verifyPublication(trial, note) {
  const row = trial.work(note)
  assert.ok(row.record_id)
  assert.equal(row.completed, row.requested)
  assert.deepEqual(trial.acknowledgments(note), [row.checkpoint_key])
  const bundle = verifyDerived(await trial.receiver().readPublishedBundle(issuer, row.record_id, 0), signing.publicKey)
  assert.equal(bundle?.issuer, issuer)
  assert.equal(bundle.record.markdown, note.markdown)
  assert.deepEqual(bundle.receipts.map(({ endpoint, space_id, record_id, revision }) => ({ endpoint, space_id, record_id, revision })),
    [{ endpoint: source.endpoint, space_id: source.spaceId, record_id: note.id, revision: note.revision }])
  const checkpoint = verifyRevisionCheckpoint({ payload: row.payload, signature: row.signature }, signing.publicKey)
  const floor = { record_id: row.record_id, revision: row.revision, commitment: derivedCommitment(bundle) }
  assert.equal(checkpoint?.issuer, issuer)
  assert.deepEqual(checkpoint.records, [floor])
  assert.deepEqual(await witnessFloor(row.record_id), { ...floor, conflict: false })
  return row
}

try {
  service = await openRevisionWitnessService(witness, { readToken, checkpointToken })
  const concurrent = await concurrentFollowers()
  const scenarios = values.baseline ? {} : { expiredLease: await expiredLease(),
    newerGeneration: await fenceLateGeneration('newer-generation', false), selectionABA: await fenceLateGeneration('selection-aba', true),
    widePartialClaim: await widePartialClaim() }
  const evidence = { passed: true, baseline: Boolean(values.baseline), concurrent, ...scenarios }
  const file = join(directory, 'evidence.json')
  await writeFile(file, JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify({ evidence: file, ...evidence }))
} finally {
  for (const latch of gates) latch.release()
  await Promise.allSettled(runs)
  await Promise.allSettled(handles.map((handle) => handle.close()))
  await Promise.all([service?.close(), publisher.close()])
}
