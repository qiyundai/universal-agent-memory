import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { derivedCommitment, verifyDerived } from './portable-attestations.mjs'
import { PortableReceiver } from './portable-receiver.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { publishPortableNote } from './portable-signed-publisher.mjs'
import { openSignedIssuerService } from './portable-signed-service.mjs'
import { openRevisionWitnessEndpoint, openSignedReceiptRelay } from './portable-signed-trial-fixture.mjs'
import { runTrialAdapter } from './portable-trial-adapter.mjs'
import { callPortablePublisher, openPortablePublisher } from './portable-trial-fixture.mjs'

const { values } = parseArgs({ options: { adapter: { type: 'string' }, bundle: { type: 'string', default: '.generated/build' },
  'expect-lock': { type: 'boolean' } } })
const adapter = values.adapter ? resolve(values.adapter)
  : fileURLToPath(new URL('./portable-signed-interop-receiver.mjs', import.meta.url))
const receiverSha256 = createHash('sha256').update(await readFile(adapter)).digest('hex')
const rounded = (value) => Math.round(value * 10) / 10

function holdNext() {
  let current
  let calls = 0
  return { get calls() { return calls }, arm(count = 1) {
    assert.equal(current, undefined)
    const arrived = Promise.withResolvers()
    const released = Promise.withResolvers()
    current = { arrived, released, remaining: count }
    return { arrived: arrived.promise, release: released.resolve }
  }, async observe(value, inspect = () => undefined) {
    calls++
    if (!current) return value
    const held = current
    held.remaining--
    if (!held.remaining) {
      current = undefined
      held.arrived.resolve({ time: performance.now(), evidence: await inspect(value) })
    }
    await held.released.promise
    return value
  } }
}

async function bounded(promise, message, timeoutMs = 3000) {
  const signal = new AbortController()
  try {
    return await Promise.race([promise, delay(timeoutMs, undefined, { signal: signal.signal, ref: false })
      .then(() => assert.fail(message))])
  } finally {
    signal.abort()
  }
}

function track(promise) {
  const started = performance.now()
  let settled = false
  const result = promise.then((reply) => ({ reply }), (error) => ({ error })).then((outcome) => {
    settled = true
    const completed = performance.now()
    return { ...outcome, completed, durationMs: rounded(completed - started) }
  })
  return { result, get settled() { return settled } }
}

function exactCopy(record) {
  return { records: [record], unavailable: [], complete: true }
}

function locked(file) {
  const database = new DatabaseSync(file)
  try {
    database.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE; ROLLBACK')
    return false
  } catch (error) {
    assert.match(error.message, /database is locked/u)
    return true
  } finally {
    database.close()
  }
}

async function holdForThreeSeconds(start) {
  await delay(Math.max(0, 3000 - (performance.now() - start)))
}

async function contention({ recall, file, separateFile, witnessHold, issuerHold, expected }) {
  const witness = witnessHold.arm(2)
  const background = track(recall(file))
  let issuer
  let same
  let separate
  let issuerPhase
  try {
    const { time: witnessEntered } = await bounded(witness.arrived, 'The background recall never reached the witness')
    const sameFileLockedDuringWitness = locked(file)
    assert.equal(locked(separateFile), false)
    const initialWitnessCalls = witnessHold.calls
    same = track(recall(file))
    separate = track(recall(separateFile))
    const control = await bounded(separate.result, 'The separate receiver could not finish during the witness hold')
    assert.ifError(control.error)
    assert.deepEqual(control.reply, expected)

    await holdForThreeSeconds(witnessEntered)
    assert.equal(background.settled, false)
    const sameFinishedDuringFirstHold = same.settled
    const newWitnessCallsBeforeRelease = witnessHold.calls - initialWitnessCalls
    issuer = issuerHold.arm()
    const witnessReleased = performance.now()
    witness.release()
    const { time: issuerEntered } = await bounded(issuer.arrived, 'The background recall never reached the issuer after witnessing', 1500)
    const sameFileLockedDuringIssuer = locked(file)
    issuerPhase = track(recall(file))
    await holdForThreeSeconds(issuerEntered)
    assert.equal(background.settled, false)
    const sameFinishedDuringIssuerHold = same.settled
    const issuerPhaseFinishedBeforeRelease = issuerPhase.settled
    const issuerReleased = performance.now()
    issuer.release()
    const [finished, foreground, issuerForeground] = await Promise.all([background.result, same.result, issuerPhase.result])
    assert.ifError(finished.error)
    assert.ifError(foreground.error)
    assert.ifError(issuerForeground.error)
    assert.deepEqual(finished.reply, expected)
    assert.deepEqual(issuerForeground.reply, expected)
    assert.deepEqual(await recall(file), expected)
    return { witnessHeldMs: rounded(witnessReleased - witnessEntered), issuerHeldMs: rounded(issuerReleased - issuerEntered),
      sameFileLockedDuringWitness, sameFileLockedDuringIssuer, sameFinishedDuringFirstHold, sameFinishedDuringIssuerHold,
      issuerPhaseFinishedBeforeRelease, issuerPhaseForegroundMs: issuerForeground.durationMs,
      newWitnessCallsBeforeRelease, foreground: { durationMs: foreground.durationMs, ...foreground.reply },
      separateForegroundMs: control.durationMs, backgroundMs: finished.durationMs, recoveredWithoutReimport: true }
  } finally {
    witness.release()
    issuer?.release()
    await Promise.all([background.result, same?.result, separate?.result, issuerPhase?.result])
  }
}

async function receiptRows(response) {
  assert.equal(response.status, 200)
  const wire = await response.clone().text()
  const encoded = response.headers.get('Content-Type')?.includes('text/event-stream')
    ? wire.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : wire
  const payload = JSON.parse(encoded).result?.structuredContent
  assert.ok(payload?.records)
  return payload.records
}

function durableCopy(file, id) {
  const database = new DatabaseSync(file, { readOnly: true })
  try {
    const copy = database.prepare('SELECT revision FROM copies WHERE id = ?').get(id)
    const observed = database.prepare('SELECT member_key, revision, commitment, conflict FROM quorum_observed WHERE id = ? ORDER BY member_key').all(id)
    return { revision: copy?.revision, floors: observed.map((row) => ({ ...row })) }
  } finally {
    database.close()
  }
}

async function oldRecallRace({ recall, file, sourceHold, sourceId, memberKeys, publishReplacement, signing }) {
  const gate = sourceHold.arm()
  const background = track(recall(file))
  let foreground
  try {
    const { evidence } = await bounded(gate.arrived, 'The background recall did not capture the original source reply')
    assert.deepEqual(evidence, [{ record_id: sourceId, status: 'available', revision: 1 }])
    const { artifact, markdown } = await publishReplacement()
    const proof = verifyDerived(artifact.bundle, signing.publicKey)
    assert.equal(proof.record.revision, 2)
    assert.equal(proof.record.markdown, markdown)
    assert.deepEqual(proof.receipts.map(({ record_id, revision }) => [record_id, revision]), [[sourceId, 2]])
    const expected = exactCopy(proof.record)
    const commitment = derivedCommitment(proof)
    const state = { revision: 2, floors: memberKeys.map((member_key) => ({ member_key, revision: 2, commitment, conflict: 0 })) }
    foreground = track(recall(file))
    const current = await bounded(foreground.result, 'The foreground could not install the newer signed copy during the old proof')
    assert.ifError(current.error)
    assert.deepEqual(current.reply, expected)
    assert.equal(background.settled, false)
    assert.deepEqual(durableCopy(file, proof.record.id), state)
    gate.release()
    const staleAttempt = await background.result
    assert.ifError(staleAttempt.error)
    if (staleAttempt.reply.records.length) assert.deepEqual(staleAttempt.reply, expected)
    else {
      assert.deepEqual(staleAttempt.reply.unavailable, [proof.record.id])
      assert.equal(typeof staleAttempt.reply.complete, 'boolean')
    }
    assert.deepEqual(durableCopy(file, proof.record.id), state)
    assert.deepEqual(await recall(file), expected)
    return { heldSourceRevision: evidence[0].revision, foregroundRevision: proof.record.revision,
      backgroundRevision: staleAttempt.reply.records[0]?.revision ?? null, backgroundComplete: staleAttempt.reply.complete,
      storedRevision: state.revision, highestWitnessedRevision: state.floors[0].revision, witnessFloors: state.floors.length,
      foregroundMs: current.durationMs }
  } finally {
    gate.release()
    await Promise.all([background.result, foreground?.result])
  }
}

function localMembership(file) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const { subscription, membership } = db.prepare('SELECT subscription, membership FROM scope WHERE slot = 1').get()
    const intent = db.prepare('SELECT subscription, membership, record_ids FROM watch_intent WHERE slot = 1').get()
    const enrolled = db.prepare('SELECT id, subscription FROM targets ORDER BY id').all()
    assert.ok(enrolled.every((row) => row.subscription === subscription))
    const copies = db.prepare('SELECT id FROM copies ORDER BY id').all()
    return { subscription, membership, intent: intent ? { ...intent } : null,
      targets: enrolled.map(({ id }) => id), copies: copies.map(({ id }) => id) }
  } finally {
    db.close()
  }
}

function issuerMembership(file, subscription) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const { version, token: membership } = db.prepare(`SELECT version, token FROM receiver_issuer_membership_versions
      WHERE subscription = ? ORDER BY version DESC LIMIT 1`).get(subscription)
    const rows = db.prepare(`SELECT record_id FROM receiver_issuer_subscription_members
      WHERE subscription = ? ORDER BY record_id`).all(subscription)
    return { version, membership, targets: rows.map(({ record_id }) => record_id) }
  } finally {
    db.close()
  }
}

function crashableImport(request) {
  const env = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR']
    .filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]))
  const child = spawn(process.execPath, [adapter, '--store-root', directory], { env, windowsHide: true,
    stdio: ['pipe', 'ignore', 'ignore'] })
  const exited = new Promise((done) => {
    child.once('error', (error) => done({ error }))
    child.once('close', (code, signal) => done({ code, signal }))
    child.stdin.once('error', (error) => done({ error }))
  })
  child.stdin.end(JSON.stringify({ api_version: 1, ...request }))
  return { exited, kill() { return child.kill('SIGKILL') } }
}

async function lostWatchReply({ file, issuerFile, initialId, watchHold, watchCalls, publishAdditional, request, invoke }) {
  const baseline = await invoke(file, 'recall')
  assert.equal(baseline.records[0]?.id, initialId)
  assert.equal(baseline.records[0]?.revision, 1)
  assert.deepEqual(baseline.unavailable, [])
  const interrupted = await publishAdditional('interrupted-import')
  const different = await publishAdditional('different-import')
  const previous = localMembership(file)
  const remoteBefore = issuerMembership(issuerFile, previous.subscription)
  assert.ok(previous.membership)
  assert.deepEqual(previous.targets, [initialId])
  assert.deepEqual(previous.copies, [initialId])
  assert.equal(previous.intent, null)
  assert.equal(previous.membership, remoteBefore.membership)
  assert.deepEqual(previous.targets, remoteBefore.targets)

  const firstCall = watchCalls.length
  const gate = watchHold.arm()
  const child = crashableImport(request(file, 'import', interrupted.bundle, [interrupted.record.id]))
  try {
    await bounded(gate.arrived, 'The issuer did not commit the interrupted watch before the reply hold')
    const enrolled = issuerMembership(issuerFile, previous.subscription)
    const exact = { subscription: previous.subscription, record_ids: [interrupted.record.id], membership: previous.membership }
    assert.deepEqual(watchCalls[firstCall]?.request, exact)
    assert.equal(watchCalls[firstCall].reply.membership, enrolled.membership)
    assert.equal(enrolled.version, remoteBefore.version + 1)
    assert.deepEqual(enrolled.targets, [initialId, interrupted.record.id].sort())
    const pending = localMembership(file)
    assert.deepEqual(pending, { ...previous, intent: { subscription: exact.subscription, membership: exact.membership,
      record_ids: JSON.stringify(exact.record_ids) } })
    assert.deepEqual(await bounded(invoke(file, 'recall'), 'The enrolled copy could not use its confirmed membership during the held watch'),
      exactCopy(baseline.records[0]))
    assert.equal(watchCalls.length, firstCall + 1)
    assert.deepEqual(localMembership(file), pending)
    assert.ok(child.kill(), 'The receiver exited before the committed watch reply was held')
    const stopped = await bounded(child.exited, 'The interrupted receiver did not exit')
    assert.ifError(stopped.error)
    assert.equal(stopped.signal, 'SIGKILL')
    assert.deepEqual(localMembership(file), pending)
    gate.release()

    assert.deepEqual(await invoke(file, 'import', different.bundle, [different.record.id]), exactCopy(different.record))
    const replay = watchCalls.slice(firstCall)
    assert.equal(replay.length, 3)
    assert.deepEqual(replay[1].request, exact)
    assert.deepEqual(replay[1].reply, replay[0].reply)
    assert.deepEqual(replay[2].request, { subscription: previous.subscription, record_ids: [different.record.id], membership: enrolled.membership })
    const recovered = issuerMembership(issuerFile, previous.subscription)
    const enrolledIds = [initialId, interrupted.record.id, different.record.id].sort()
    const admittedIds = [initialId, different.record.id].sort()
    assert.deepEqual(recovered, { version: enrolled.version + 1, membership: replay[2].reply.membership, targets: enrolledIds })
    assert.deepEqual(localMembership(file), { subscription: previous.subscription, membership: recovered.membership,
      intent: null, targets: enrolledIds, copies: admittedIds })

    const checked = await invoke(file, 'recall', undefined, enrolledIds)
    assert.deepEqual(checked.records.toSorted((a, b) => a.id.localeCompare(b.id)),
      [baseline.records[0], different.record].toSorted((a, b) => a.id.localeCompare(b.id)))
    assert.deepEqual(checked.unavailable, [interrupted.record.id])
    assert.deepEqual(await invoke(file, 'import', interrupted.bundle, [interrupted.record.id]), exactCopy(interrupted.record))
    const all = await invoke(file, 'recall', undefined, enrolledIds)
    assert.deepEqual(all.records.toSorted((a, b) => a.id.localeCompare(b.id)),
      [baseline.records[0], interrupted.record, different.record].toSorted((a, b) => a.id.localeCompare(b.id)))
    assert.deepEqual(all.unavailable, [])
    assert.equal(all.complete, true)
    assert.deepEqual(issuerMembership(issuerFile, previous.subscription), recovered)
    assert.deepEqual(localMembership(file), { subscription: previous.subscription, membership: recovered.membership,
      intent: null, targets: enrolledIds, copies: enrolledIds })
    return { stopped: stopped.signal, foregroundRevisionDuringWatch: baseline.records[0].revision,
      extraWatchCallsBeforeCrash: 0, replayedExactIntent: true, remoteVersionAfterLostReply: enrolled.version,
      remoteVersionAfterDifferentImport: recovered.version, durableTargetsAfterRecovery: enrolledIds.length,
      copiesBeforeExplicitReimport: admittedIds.length, ghostCopyVisible: false, allCopiesAfterExplicitImport: all.records.length }
  } finally {
    gate.release()
    child.kill()
    await child.exited
  }
}

await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/portable-destination-concurrency-'))
const publisher = await openPortablePublisher(values.bundle)
const resources = [publisher]
const { owner, reader, claude } = publisher.fixture.clients
const spaceId = publisher.fixture.space
const witnessHold = holdNext()
const issuerHold = holdNext()
const sourceHold = holdNext()
const watchHold = holdNext()
const watchCalls = []
const evidence = { receiverSha256, archivedLockExpected: values['expect-lock'] === true }

try {
  const source = await callPortablePublisher(publisher.worker, owner, 'create_memory', { space_id: spaceId,
    path: 'concurrency/cookies.md', title: 'Current cookies guidance', markdown: 'Revision one verified advice.', type: 'note' })
  const relay = await openSignedReceiptRelay({ worker: { async fetch(url, options) {
    const reply = await publisher.worker.fetch(url, options)
    return sourceHold.observe(reply, receiptRows)
  } } }, { destination: claude })
  resources.push(relay)
  const signing = { issuer: 'destination-concurrency-trial', ...generateKeyPairSync('ed25519') }
  const issuerFile = join(directory, 'issuer.sqlite')
  const issuer = new PortableReceiver({ file: issuerFile, endpoint: relay.endpoint, spaceId,
    token: reader.token, fetch: (url, options) => publisher.worker.fetch(url, options) })
  const initial = await publishPortableNote(issuer, source.id, signing)
  const initialProof = verifyDerived(initial.bundle, signing.publicKey)
  assert.equal(initialProof.record.revision, 1)
  const token = randomBytes(32).toString('base64url')
  const observedIssuer = Object.fromEntries(['checkDerivedExports', 'readPublishedBundle']
    .map((method) => [method, (...args) => issuer[method](...args)]))
  observedIssuer.watchDerivedExportChanges = async (request, context) => {
    const reply = await issuer.watchDerivedExportChanges(request, context)
    watchCalls.push({ request, reply })
    return watchHold.observe(reply)
  }
  observedIssuer.readDerivedExportChanges = async (...args) => issuerHold.observe(await issuer.readDerivedExportChanges(...args))
  const site = await openSignedIssuerService(observedIssuer, { issuer: signing.issuer,
    readers: [{ token, principal: 'destination-concurrency', bundleRecordIds: [initial.record_id] }] })
  resources.push(site)
  const witnesses = []
  const members = []
  for (let index = 0; index < 4; index++) {
    const keys = generateKeyPairSync('ed25519')
    const witness = new PortableRevisionWitness({ file: join(directory, `witness-${index}.sqlite`), privateKey: keys.privateKey,
      issuers: { [signing.issuer]: signing.publicKey } })
    assert.equal(witness.accept(initial.checkpoint), 1)
    witnesses.push(witness)
    const endpoint = await openRevisionWitnessEndpoint((request) => {
      const reply = witness.check(request)
      return index < 2 ? witnessHold.observe(reply) : reply
    })
    resources.push(endpoint)
    members.push({ endpoint: endpoint.endpoint, bearer: endpoint.token,
      public_key: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') })
  }
  const config = { issuer: { name: signing.issuer, endpoint: site.endpoint, bearer: token,
    public_key: signing.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'), pull: true },
  publishers: [{ endpoint: relay.endpoint, space_id: spaceId, bearer: claude.token }],
  revision_witnesses: { members, max_faults: 1 }, record_ids: [initial.record_id] }
  const request = (file, operation, bundle, recordIds = config.record_ids) =>
    ({ ...config, file, operation, record_ids: recordIds, ...(bundle ? { bundle } : {}) })
  const invoke = (...args) => runTrialAdapter(process.execPath, [adapter, '--store-root', directory], request(...args))
  const recall = (file) => invoke(file, 'recall')
  const file = join(directory, 'shared.sqlite')
  const separateFile = join(directory, 'separate.sqlite')
  const expected = exactCopy(initialProof.record)
  for (const store of [file, separateFile]) assert.deepEqual(await invoke(store, 'import', initial.bundle), expected)
  evidence.contention = await contention({ recall, file, separateFile, witnessHold, issuerHold, expected })
  const { foreground, sameFinishedDuringFirstHold, sameFinishedDuringIssuerHold, sameFileLockedDuringWitness,
    sameFileLockedDuringIssuer, newWitnessCallsBeforeRelease, issuerPhaseFinishedBeforeRelease } = evidence.contention
  const { durationMs, ...reply } = foreground
  if (values['expect-lock']) {
    assert.equal(sameFinishedDuringFirstHold, false)
    assert.equal(sameFinishedDuringIssuerHold, true)
    assert.equal(sameFileLockedDuringWitness, true)
    assert.equal(sameFileLockedDuringIssuer, true)
    assert.equal(issuerPhaseFinishedBeforeRelease, false)
    assert.equal(newWitnessCallsBeforeRelease, 2)
    assert.ok(durationMs >= 4950)
    assert.deepEqual(reply, { records: [], unavailable: [initial.record_id], complete: false })
  } else {
    assert.equal(sameFinishedDuringFirstHold, true, 'Same-store foreground recall could not finish during the background witness hold')
    assert.equal(sameFileLockedDuringWitness, false)
    assert.equal(sameFileLockedDuringIssuer, false)
    assert.equal(issuerPhaseFinishedBeforeRelease, true, 'Same-store foreground recall could not finish during the background issuer hold')
    assert.equal(newWitnessCallsBeforeRelease, 4)
    assert.deepEqual(reply, expected)
    evidence.watchRecovery = await lostWatchReply({ file, issuerFile, initialId: initial.record_id, watchHold, watchCalls, request, invoke,
      async publishAdditional(name) {
        const note = await callPortablePublisher(publisher.worker, owner, 'create_memory', { space_id: spaceId,
          path: `concurrency/${name}.md`, title: name, markdown: `Verified note for ${name}.`, type: 'note' })
        const artifact = await publishPortableNote(issuer, note.id, signing)
        const proof = verifyDerived(artifact.bundle, signing.publicKey)
        assert.equal(proof.record.revision, 1)
        assert.deepEqual(proof.receipts.map(({ record_id, revision }) => [record_id, revision]), [[note.id, 1]])
        for (const witness of witnesses) assert.equal(witness.accept(artifact.checkpoint), 1)
        return { record: proof.record, bundle: artifact.bundle }
      } })
    const memberKeys = members.map(({ public_key }) => createHash('sha256').update(Buffer.from(public_key, 'base64url')).digest('base64url')).sort()
    evidence.floorRace = await oldRecallRace({ recall, file, sourceHold, sourceId: source.id, memberKeys, signing, async publishReplacement() {
      const markdown = 'Revision two supersedes the original advice.'
      const edited = await callPortablePublisher(publisher.worker, owner, 'update_memory', { record_id: source.id, expected_revision: 1,
        patch: { markdown } })
      assert.equal(edited.revision, 2)
      const artifact = await publishPortableNote(issuer, source.id, signing)
      assert.equal(artifact.record_id, initial.record_id)
      assert.equal(artifact.revision, 2)
      for (const witness of witnesses) assert.equal(witness.accept(artifact.checkpoint), 1)
      return { artifact, markdown }
    } })
  }
  evidence.passed = true
} finally {
  await Promise.allSettled(resources.reverse().map((resource) => resource.close()))
  const path = join(directory, 'evidence.json')
  await writeFile(path, JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify({ evidence: path, ...evidence }))
}
