import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { derivedCommitment, issuerFingerprint, verifyDerived } from './portable-attestations.mjs'
import { makeFixture } from './fixture.mjs'
import { verifyRevisionCheckpoint, verifyRevisionWitness } from './portable-revision-proof.mjs'
import { PortableReceiver } from './portable-receiver.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { openPublicationReconciler } from './portable-signed-reconcile.mjs'
import { openRevisionWitnessService } from './portable-signed-service.mjs'
import { callPortablePublisher, openPortablePublisher } from './portable-trial-fixture.mjs'

const { values } = parseArgs({ options: { bundle: { type: 'string', default: '.generated/build' }, baseline: { type: 'boolean' } } })
const issuer = 'publication-priority-trial'
const signing = { issuer, ...generateKeyPairSync('ed25519') }
const witnessKeys = generateKeyPairSync('ed25519')
const issuerKey = issuerFingerprint(signing.publicKey)
const readToken = randomBytes(32).toString('base64url')
const checkpointToken = randomBytes(32).toString('base64url')
const retryIds = Array.from({ length: 16 }, (_, index) => '00000000-0000-4000-8000-' + index.toString(16).padStart(12, '0'))
const fixture = { ...makeFixture(), stateId: retryIds[0] }
const handles = []
const runs = []
const gates = []

await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/portable-publication-priority-'))
const publisher = await openPortablePublisher(values.bundle, fixture, { requestLimit: 500 })
const source = { endpoint: publisher.endpoint, spaceId: fixture.space }
const witness = new PortableRevisionWitness({ file: join(directory, 'witness.sqlite'), privateKey: witnessKeys.privateKey,
  issuers: { [issuer]: signing.publicKey } })
let service

function ownerCall(tool, args) {
  return callPortablePublisher(publisher.worker, fixture.clients.owner, tool, args)
}

async function create(name) {
  const markdown = `Synthetic source ${name}, original.`
  const note = await ownerCall('create_memory', { space_id: source.spaceId, path: `priority-trial/${name}.md`,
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
  const base = { ...source, file: issuerFile, token: fixture.clients.reader.token }
  let remaining = Infinity
  let attempts = []
  let calls = 0
  const work = (id) => access(file, true, (db) => db.prepare('SELECT * FROM publication_work WHERE source_id = ?').get(id))
  const pending = () => access(file, true, (db) => db.prepare(
    'SELECT * FROM publication_work WHERE requested > completed ORDER BY dispatch_order, source_id').all())
  const preferences = () => access(file, true, (db) => db.prepare(
    'SELECT correction_turn FROM publication_feed WHERE singleton = 1').get().correction_turn)
  const receiver = () => new PortableReceiver(base)
  const open = (ids, { beforeCopy, afterExport } = {}) => {
    const worker = new PortableReceiver({ ...base, paceSource: true, fetch: async (url, init) => {
      calls++
      const { params: { name, arguments: args } } = JSON.parse(init.body)
      if (name === 'check_memory_revisions' && Object.hasOwn(args, 'known_revisions') && !args.include_cursor) {
        assert.equal(args.record_ids.length, 1)
        const [id] = args.record_ids
        const forwarded = remaining > 0
        attempts.push({ id, forwarded, correction: work(id)?.correction_pending })
        if (!forwarded) return new Response(null, { status: 429, headers: { 'Retry-After': '60' } })
        remaining--
      }
      return fetch(url, init)
    } })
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
    const handle = openPublicationReconciler({ file, source, receiver: worker, signing, recordIds: ids,
      witnesses: [{ endpoint: `${service.endpoint}/checkpoint`, token: checkpointToken }] })
    handles.push(handle)
    return handle
  }
  const run = async (ids) => {
    const handle = open(ids)
    try {
      return await handle.run()
    } finally {
      await handle.close()
    }
  }
  return { work, pending, preferences, receiver, open, run,
    reset({ allowance = Infinity } = {}) { remaining = allowance; attempts = []; calls = 0 },
    trace: () => ({ calls, attempts: [...attempts] }),
    retryAt: () => new PortableReceiver({ ...base, paceSource: true }).sourceRetryAt(),
    releasePause(retryAt) {
      const changed = access(issuerFile, false, (db) => db.prepare(
        'UPDATE receiver_source_pacing SET retry_at = 0 WHERE singleton = 1 AND retry_at = ?').run(retryAt).changes)
      assert.equal(changed, 1)
    },
    acknowledgments: (id) => access(file, true, (db) => db.prepare(
      'SELECT checkpoint_key FROM publication_acks WHERE source_id = ?').all(id).map(({ checkpoint_key }) => checkpoint_key)) }
}

async function witnessed(recordId) {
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
  const row = trial.work(note.id)
  assert.ok(row.record_id)
  assert.equal(row.completed, row.requested)
  if (!values.baseline) assert.equal(row.correction_pending, 0)
  assert.deepEqual(trial.acknowledgments(note.id), [row.checkpoint_key])
  const bundle = verifyDerived(await trial.receiver().readPublishedBundle(issuer, row.record_id, 0), signing.publicKey)
  assert.equal(bundle?.issuer, issuer)
  assert.equal(bundle.record.markdown, note.markdown)
  assert.deepEqual(bundle.receipts.map(({ endpoint, space_id, record_id, revision }) => ({ endpoint, space_id, record_id, revision })),
    [{ endpoint: source.endpoint, space_id: source.spaceId, record_id: note.id, revision: note.revision }])
  const checkpoint = verifyRevisionCheckpoint({ payload: row.payload, signature: row.signature }, signing.publicKey)
  const floor = { record_id: row.record_id, revision: row.revision, commitment: derivedCommitment(bundle) }
  assert.equal(checkpoint?.issuer, issuer)
  assert.deepEqual(checkpoint.records, [floor])
  assert.deepEqual(await witnessed(row.record_id), { ...floor, conflict: false })
  return row
}

function hold() {
  const entered = Promise.withResolvers()
  const released = Promise.withResolvers()
  const gate = { async wait() { entered.resolve(); await released.promise }, entered: entered.promise, release: released.resolve }
  gates.push(gate)
  return gate
}

async function waitFor(gate, name) {
  const timer = new AbortController()
  try {
    await Promise.race([gate.entered, delay(5000, undefined, { signal: timer.signal, ref: false })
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

async function mixedBursts() {
  const trial = scenario('mixed')
  const archived = await publisher.db.prepare(`UPDATE records SET status = 'archived', revision = revision + 1
    WHERE id = ? RETURNING revision`).bind(fixture.stateId).first()
  assert.equal(archived?.revision, 2)
  const fresh = []
  for (let index = 0; index < 6; index++) fresh.push(await create('bursts-' + index))
  let unselected = await create('unselected')
  const selected = [...retryIds, ...fresh.map(({ id }) => id)]
  const bootstrap = await trial.run(selected)
  assert.equal(bootstrap.published, fresh.length)
  assert.equal(bootstrap.acknowledged, fresh.length)
  assert.deepEqual(trial.pending().map(({ source_id }) => source_id), retryIds)
  if (!values.baseline) assert.ok(trial.trace().attempts.every(({ correction }) => correction === 0))
  const original = new Map(fresh.map(({ id }) => [id, trial.work(id)]))

  const restored = await publisher.db.prepare(`UPDATE records SET status = 'active', revision = revision + 1
    WHERE id = ? AND status = 'archived' RETURNING revision`).bind(fixture.stateId).first()
  assert.equal(restored?.revision, 3)
  const recovered = await edit({ id: fixture.stateId, revision: 3 }, 'The original unavailable note is now an authorized source again.')
  const rounds = []
  for (let round = 0; round < 3; round++) {
    const expectedRetries = trial.pending().filter(({ source_id }) => retryIds.includes(source_id)).map(({ source_id }) => source_id)
    const notes = []
    for (const note of fresh.slice(round * 2, round * 2 + 2)) {
      notes.push(await edit(note, `Authenticated synthetic correction ${round + 1} for ${note.title}.`))
    }
    unselected = await edit(unselected, `Unselected edit ${round + 1}.`)
    trial.reset({ allowance: 4 })
    const result = await trial.run(selected)
    const { attempts } = trial.trace()
    const accepted = attempts.filter(({ forwarded }) => forwarded)
    assert.equal(attempts.length, 5)
    assert.equal(accepted.length, 4)
    assert.equal(attempts.at(-1).forwarded, false)
    assert.equal(trial.work(unselected.id), undefined)
    assert.equal(result.pendingDeliveries, 0)
    const correctionIds = notes.map(({ id }) => id).sort()
    if (values.baseline) {
      assert.deepEqual(accepted.map(({ id }) => id), expectedRetries.slice(0, 4))
      assert.equal(result.published, round === 0 ? 1 : 0)
      for (const note of notes) {
        const previous = original.get(note.id)
        assert.equal(trial.work(note.id).checkpoint_key, previous.checkpoint_key)
        assert.equal((await witnessed(previous.record_id)).revision, previous.revision)
        assert.equal(await trial.receiver().readPublishedBundle(issuer, previous.record_id, 0), null)
      }
    } else {
      assert.deepEqual(accepted.map(({ id }) => id), [correctionIds[0], expectedRetries[0], correctionIds[1], expectedRetries[1]])
      assert.deepEqual(accepted.map(({ correction }) => correction), [1, 0, 1, 0])
      assert.equal(result.published, notes.length + (round === 0 ? 1 : 0))
      for (const note of notes) {
        const updated = await verifyPublication(trial, note)
        assert.equal(updated.record_id, original.get(note.id).record_id)
        assert.equal(updated.revision, 2)
      }
    }
    assert.equal(result.acknowledged, result.published)
    if (round === 0) await verifyPublication(trial, recovered)
    const retryAt = trial.retryAt()
    assert.ok(retryAt > Date.now())
    trial.releasePause(retryAt)
    rounds.push({ dispatches: accepted.map(({ id }) => correctionIds.includes(id) ? 'correction' : 'retry'),
      witnessedCorrections: values.baseline ? 0 : notes.length, result })
  }
  return { bootstrapPublished: bootstrap.published, initialRetries: retryIds.length, recoveredRetryWitnessed: true,
    correctionWitnesses: rounds.reduce((sum, round) => sum + round.witnessedCorrections, 0), rounds }
}

async function pausedCorrection() {
  const trial = scenario('paused')
  const [later, earlier] = [await create('pause-one'), await create('pause-two')].sort((left, right) => left.id.localeCompare(right.id))
  const retry = retryIds.at(-1)
  const selected = [earlier.id, later.id, retry]
  assert.equal((await trial.run(selected)).acknowledged, 2)
  const firstEdit = await edit(earlier, 'The upcoming correction meets the pacing boundary before its first body read.')
  trial.reset({ allowance: 0 })
  const first = await trial.run(selected)
  assert.equal(first.published, 0)
  assert.deepEqual(trial.trace().attempts, [{ id: earlier.id, forwarded: false, correction: 1 }])
  const retryAt = trial.retryAt()
  assert.ok(retryAt > Date.now())
  const pending = trial.pending()
  assert.equal(trial.work(earlier.id).correction_pending, 1)
  assert.equal(trial.preferences(), 0)

  trial.reset()
  const skipped = await trial.run(selected)
  assert.equal(skipped.sourceComplete, false)
  assert.deepEqual(trial.trace(), { calls: 0, attempts: [] })
  assert.deepEqual(trial.pending(), pending)
  assert.equal(trial.preferences(), 0)

  const secondEdit = await edit(later, 'This correction arrives on a later authenticated feed page.')
  trial.releasePause(retryAt)
  trial.reset({ allowance: 0 })
  const retryTurn = await trial.run(selected)
  assert.equal(retryTurn.published, 0)
  assert.deepEqual(trial.trace().attempts, [{ id: retry, forwarded: false, correction: 0 }])
  const earlierWork = trial.work(earlier.id)
  const laterWork = trial.work(later.id)
  assert.ok(earlierWork.dispatch_order < laterWork.dispatch_order)
  assert.deepEqual([earlierWork.correction_pending, laterWork.correction_pending], [1, 1])

  const nextRetryAt = trial.retryAt()
  assert.ok(nextRetryAt > Date.now())
  trial.releasePause(nextRetryAt)
  trial.reset()
  const recovered = await trial.run(selected)
  assert.deepEqual(trial.trace().attempts.map(({ id, correction }) => [id, correction]), [[earlier.id, 1], [retry, 0], [later.id, 1]])
  assert.equal(recovered.acknowledged, 2)
  await verifyPublication(trial, firstEdit)
  await verifyPublication(trial, secondEdit)
  return { zeroSourceRequestsWhilePaused: true, correctionSurvivedFirstRejectedRequest: true, retryPreferenceSurvivedReopen: true,
    correctionFifoAcrossFeedPages: true, skipped, recovered }
}

async function newerCorrection() {
  const trial = scenario('generation')
  const note = await create('generation-eligible')
  const selected = [note.id]
  assert.equal((await trial.run(selected)).acknowledged, 1)
  const original = await verifyPublication(trial, note)
  const before = await witnessed(original.record_id)
  const prior = await edit(note, 'This signed correction waits while another edit comes in.')
  const oldResult = hold()
  const old = start(trial.open(selected, { afterExport: oldResult.wait }))
  await waitFor(oldResult, 'the former generation’s signed bundle')
  const oldClaim = trial.work(note.id)
  assert.equal(oldClaim.correction_pending, 1)
  assert.ok(oldClaim.dispatch_claim)

  const latest = await edit(prior, 'The newer authenticated correction must retain its exact claim marker.')
  const currentDispatch = hold()
  const current = start(trial.open(selected, { beforeCopy: currentDispatch.wait }))
  await waitFor(currentDispatch, 'the current generation’s dispatch')
  const currentClaim = trial.work(note.id)
  assert.ok(currentClaim.requested > oldClaim.requested)
  assert.ok(currentClaim.dispatch_claim)
  assert.notEqual(currentClaim.dispatch_claim, oldClaim.dispatch_claim)
  assert.equal(currentClaim.correction_pending, 1)

  oldResult.release()
  const late = await old
  assert.equal(late.published, 0)
  assert.equal(late.acknowledged, 0)
  assert.deepEqual(trial.work(note.id), currentClaim)
  assert.deepEqual(trial.acknowledgments(note.id), [original.checkpoint_key])
  assert.deepEqual(await witnessed(original.record_id), before)
  assert.equal(await trial.receiver().readPublishedBundle(issuer, original.record_id, 0), null)

  currentDispatch.release()
  const recovered = await current
  assert.equal(recovered.published, 1)
  assert.equal(recovered.acknowledged, 1)
  await verifyPublication(trial, latest)
  return { originalGeneration: oldClaim.requested, newerGeneration: currentClaim.requested,
    staleCallbackPreservedCurrentMarkerAndAcknowledgment: true, recovered }
}

try {
  service = await openRevisionWitnessService(witness, { readToken, checkpointToken })
  const mixed = await mixedBursts()
  const focused = values.baseline ? {} : { paced: await pausedCorrection(), generation: await newerCorrection() }
  const evidence = { passed: true, baseline: Boolean(values.baseline), mixed, ...focused }
  const file = join(directory, 'evidence.json')
  await writeFile(file, JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify({ evidence: file, ...evidence }))
} finally {
  for (const gate of gates) gate.release()
  await Promise.allSettled(runs)
  await Promise.allSettled(handles.map((handle) => handle.close()))
  await Promise.all([service?.close(), publisher.close()])
}
