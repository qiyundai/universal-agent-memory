import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { makeFixture } from './fixture.mjs'
import { inspectDerived, issuerFingerprint, markdownDigest } from './portable-attestations.mjs'
import { portableAgentClients, runPortableAgent } from './portable-live-clients.mjs'
import { PortableReceiver } from './portable-receiver.mjs'
import { signRevisionCheckpoint, signRevisionWitness, verifyRevisionWitness } from './portable-revision-proof.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { openRevisionWitnessEndpoint, openSignedIssuerEndpoint } from './portable-signed-trial-fixture.mjs'
import { runTrialAdapter } from './portable-trial-adapter.mjs'
import { callPortablePublisher, openPortablePublisher, openPortableRecipient } from './portable-trial-fixture.mjs'
import { cookiesCorrectionPhases, cookiesPrompt } from './portable-trial-guidance.mjs'
import { configuredWitnessEpoch } from './portable-witness-epochs.mjs'
import { makeWitnessHandoff } from './portable-witness-handoff.mjs'
import { buildWitnessSnapshot } from './portable-witness-snapshot.mjs'

const { values } = parseArgs({ options: { bundle: { type: 'string', default: '.generated/build' },
  'adapter-command': { type: 'string' }, 'adapter-arg': { type: 'string', multiple: true },
  'live-agent': { type: 'string' }, 'codex-home': { type: 'string' }, staged: { type: 'boolean' } } })
assert.ok(values['adapter-command'] || !values['adapter-arg'], 'Use --adapter-command with --adapter-arg.')
const client = values['live-agent']
assert.ok(!client || portableAgentClients.includes(client), 'Select codex or claude with --live-agent.')
assert.ok(client !== 'codex' || values['codex-home'], 'Codex requires a clean authenticated profile.')
const adapter = values['adapter-command'] ?? process.execPath
const adapterArgs = values['adapter-command'] ? values['adapter-arg'] ?? [] :
  [fileURLToPath(new URL('./portable-signed-interop-receiver.mjs', import.meta.url))]

await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/portable-witness-handoff-'))
const fixture = makeFixture()
const publisher = await openPortablePublisher(values.bundle, fixture)
const issuer = 'cookies-handoff'
const signing = { issuer, ...generateKeyPairSync('ed25519') }
const issuerKey = issuerFingerprint(signing.publicKey)
const keys = Array.from({ length: 5 }, () => generateKeyPairSync('ed25519'))
const policy = (epoch, slots) => ({ epoch, maxFaults: 1, members: slots.map((index) => ({ publicKey: keys[index].publicKey })) })
const oldSlots = [0, 1, 2, 3]
const newSlots = [0, 1, 2, 4]
const predecessor = policy(0, oldSlots)
const successor = policy(1, newSlots)
const from = configuredWitnessEpoch(predecessor, issuerKey)
const to = configuredWitnessEpoch(successor, issuerKey)
const witness = (index, configuration) => new PortableRevisionWitness({ file: join(directory, `witness-${index}.sqlite`),
  issuers: { [issuer]: signing.publicKey }, privateKey: keys[index].privateKey, policies: { [issuer]: configuration } })

let falseOldVote = false
function witnessReply(index, holder, request) {
  const proof = holder.check(request)
  if (!falseOldVote || index !== 0 || request.epoch !== 0) return proof
  const { version, records, ...scope } = verifyRevisionWitness(proof, keys[index].publicKey)
  assert.equal(version, 3)
  const higher = records.map((row) => ({ ...row, revision: 99, commitment: '9'.repeat(64), conflict: false }))
  return signRevisionWitness({ ...scope, records: higher }, keys[index].privateKey)
}

const connect = (file, client) => ({ file: join(directory, file), endpoint: publisher.endpoint,
  spaceId: fixture.space, token: fixture.clients[client].token,
  fetch: (url, options) => publisher.worker.fetch(url, options) })
const origin = new PortableReceiver(connect('origin.sqlite', 'codex'))
let originChecks = 0
let pause
const check = async (ids, { signal } = {}) => {
  originChecks++
  const rows = await origin.checkDerivedExports(ids)
  if (pause) {
    const held = pause
    pause = undefined
    held.signal = signal
    held.entered.resolve()
    await held.release.promise
  }
  return rows
}

const receiver = (file, configuration, slots, workers, epochless = false) => new PortableReceiver({
  ...connect(file, 'claude'),
  issuers: { [issuer]: { publicKey: signing.publicKey, check,
    revisionWitnesses: { ...configuration, members: slots.map((index) => ({ publicKey: keys[index].publicKey,
      check(request) {
        const proof = witnessReply(index, workers.get(index), request)
        if (!epochless) return proof
        const { issuer, issuer_key, nonce, records } = verifyRevisionWitness(proof, keys[index].publicKey)
        return signRevisionWitness({ issuer, issuer_key, nonce, records }, keys[index].privateKey)
      },
    })) },
  } },
})

const phases = cookiesCorrectionPhases()
const sourceCall = (tool, args) => callPortablePublisher(publisher.worker, fixture.clients.owner, tool, args)
const publicKey = (key) => key.export({ type: 'spki', format: 'der' }).toString('base64url')
const resources = [publisher]
async function acquire(opened) {
  const resource = await opened
  resources.push(resource)
  return resource
}
async function wirePolicy(epoch, workers) {
  const members = await Promise.all([...workers].map(async ([index, worker]) => {
    const service = await acquire(openRevisionWitnessEndpoint((request) => witnessReply(index, worker, request)))
    return { endpoint: service.endpoint, bearer: service.token, public_key: publicKey(keys[index].publicKey) }
  }))
  return { members, max_faults: 1, epoch }
}

function handoffSnapshot(checkpoints) {
  const state = buildWitnessSnapshot(checkpoints, signing)
  const transition = makeWitnessHandoff({ issuer, issuer_key: issuerKey,
    from_epoch: from.epoch, from_policy: from.digest, to_policy: to.digest, snapshot: state.digest })
  return { transition, checkpoints }
}

function signedCheckpoint(records) {
  return signRevisionCheckpoint({ issuer, records }, signing.privateKey)
}

function stagedSnapshot(confirmed) {
  const rows = Array.from({ length: 20_000 }, (_, index) => ({
    record_id: `staged-origin-${String(index).padStart(6, '0')}`, revision: (index % 7) + 1,
    commitment: markdownDigest(`Synthetic staged origin ${index}`),
  }))
  const conflict = { record_id: 'staged-conflict', revision: 4, commitment: markdownDigest('Staged branch A') }
  const opposing = { ...conflict, commitment: markdownDigest('Staged branch B') }
  const competing = [signedCheckpoint([conflict]), signedCheckpoint([opposing])]
  const checkpoints = [confirmed.checkpoint, competing[0]]
  for (let offset = 0; offset < rows.length; offset += 100) checkpoints.push(signedCheckpoint(rows.slice(offset, offset + 100)))
  checkpoints.push(competing[1])
  const pages = []
  for (let offset = 0; offset < checkpoints.length; offset += 32) pages.push(checkpoints.slice(offset, offset + 32))
  const encodedBytes = (page) => page.reduce((sum, { payload }) => sum + payload.length, 0)
  const largestPageBytes = Math.max(...pages.map((page) => Buffer.byteLength(JSON.stringify({ checkpoints: page }))))
  const aggregateEncodedBytes = encodedBytes(checkpoints)
  const oversized = pages.slice(0, 2).flat()
  const oversizedPageBytes = encodedBytes(oversized)
  assert.ok(largestPageBytes < 1024 * 1024 && aggregateEncodedBytes > 2 * 1024 * 1024)
  assert.ok(oversizedPageBytes > 1024 * 1024 && Buffer.byteLength(JSON.stringify({ checkpoints: oversized })) < 2 * 1024 * 1024 - 16_384)
  const expected = [rows[0], rows.at(-1)].map((row) => ({ ...row, conflict: false }))
  expected.push({ ...conflict, commitment: null, conflict: true })
  const corrected = { ...conflict, revision: 5, commitment: markdownDigest('Staged conflict resolved') }
  const { transition } = handoffSnapshot(checkpoints)
  return { transition, staged: true, pages, oversized, competing, expected, corrected,
    metrics: { records: rows.length + 2, checkpoints: checkpoints.length, pages: pages.length,
      largestPageBytes, aggregateEncodedBytes, oversizedPageBytes } }
}

function attestStagedRows(witness, expected) {
  const reply = witness.check({ issuer, issuer_key: issuerKey, epoch: to.epoch, policy: to.digest,
    nonce: randomBytes(16).toString('hex'), record_ids: expected.map(({ record_id }) => record_id) })
  const proof = verifyRevisionWitness(reply, keys[4].publicKey)
  assert.equal(proof.version, 3)
  assert.deepEqual(proof.records, expected)
}

let inFlight
let unpause
const evidence = { passed: false, scope: 'disposable publisher and local witness stores',
  adapter: values['adapter-command'] ? 'external' : 'independent-node' }
try {
  const source = await sourceCall('create_memory', { space_id: fixture.space, path: 'next/request-cookies.md',
    title: 'Next.js request cookies', type: 'note', markdown: phases[0].markdown, sources: phases[0].sources })
  let target
  async function publish(index, workers) {
    if (index) await sourceCall('update_memory', { record_id: source.id, expected_revision: index,
      patch: { markdown: phases[index].markdown, sources: phases[index].sources } })
    await origin.importRecords([source.id])
    const rendered = await origin.derive({ ...(target ? { id: target } : {}),
      path: 'handoff/request-cookies.md', title: 'Versioned cookie migration' }, async ({ readCopiedNotes }) => {
      const [record] = await readCopiedNotes([source.id])
      return record.markdown
    })
    target = rendered.id
    const bundle = await origin.exportDerived(target, signing)
    const { record } = inspectDerived(bundle)
    const checkpoint = origin.exportDerivedRevisionCheckpoint([target], signing)
    for (const worker of workers.values()) worker.accept(checkpoint)
    assert.equal(record.revision, index + 1)
    assert.equal(record.markdown, phases[index].markdown)
    return { bundle, checkpoint, record }
  }

  const oldWorkers = new Map(oldSlots.map((index) => [index, witness(index, predecessor)]))
  const service = await acquire(openSignedIssuerEndpoint({ checkDerivedExports: check,
    watchDerivedExportChanges: (request, context) => origin.watchDerivedExportChanges(request, context),
    readDerivedExportChanges: (request, context) => origin.readDerivedExportChanges(request, context) }))
  const invoke = (file, revision_witnesses, operation, details = {}) => runTrialAdapter(adapter, adapterArgs, {
    file: join(directory, file), issuer: { name: issuer, endpoint: service.endpoint, bearer: service.token,
      public_key: publicKey(signing.publicKey) },
    publishers: [{ endpoint: publisher.endpoint, space_id: fixture.space, bearer: fixture.clients.claude.token }],
    revision_witnesses, operation, record_ids: operation.endsWith('_witness_handoff') ? [] : [target], ...details,
  })
  const oldWire = await wirePolicy(0, oldWorkers)
  const importWire = (file, current, { bundle, record }) => invoke(file, current, 'import', { bundle }).then((output) => {
    assert.deepEqual(output, { records: [record], unavailable: [], complete: true })
  })
  const old = receiver('active.sqlite', predecessor, oldSlots, oldWorkers)
  const first = await publish(0, oldWorkers)
  const initial = await old.importDerived(first.bundle)
  await importWire('independent.sqlite', oldWire, first)
  const confirmed = await publish(1, oldWorkers)
  const saved = await old.importDerived(confirmed.bundle)
  assert.equal(saved.id, initial.id)
  assert.equal(saved.markdown, confirmed.record.markdown)
  await importWire('independent.sqlite', oldWire, confirmed)
  falseOldVote = true
  assert.deepEqual((await old.recall([saved.id])).records, [saved])
  assert.deepEqual(await invoke('independent.sqlite', oldWire, 'recall'), { records: [confirmed.record], unavailable: [], complete: true })
  falseOldVote = false
  await copyFile(join(directory, 'active.sqlite'), join(directory, 'copied.sqlite'))

  const staged = values.staged ? stagedSnapshot(confirmed) : undefined
  const handoff = staged ? { transition: staged.transition, staged: true } : handoffSnapshot([confirmed.checkpoint])
  const newWorkers = new Map(newSlots.map((index) => [index, witness(index, successor)]))
  const newWire = await wirePolicy(1, newWorkers)
  const activeWorkers = new Map([0, 1, 4].map((index) => [index, newWorkers.get(index)]))
  const next = receiver('active.sqlite', successor, newSlots, newWorkers)
  const copied = receiver('copied.sqlite', successor, newSlots, newWorkers)
  const fresh = receiver('fresh.sqlite', successor, newSlots, newWorkers)
  const epochless = receiver('epochless.sqlite', successor, newSlots, newWorkers, true)
  const predecessorWire = { ...oldWire, members: oldWire.members.map(({ public_key }) => ({ public_key })) }
  const independent = ['independent.sqlite', 'independent-fresh.sqlite']
  const independentCopy = 'independent-copied.sqlite'
  const stageWire = (file, operation, details, complete = true) => invoke(file, newWire, operation,
    { witness_handoff: { predecessor: predecessorWire, transition: handoff.transition, ...details } }).then((output) => {
    assert.deepEqual(output, { records: [], unavailable: [], complete })
  })
  const stageReceived = (recipient, checkpoints) => recipient.stageWitnessHandoff(issuer, predecessor, { transition: handoff.transition, checkpoints })

  if (staged) {
    const { transition, pages, oversized, competing } = staged
    const [withheld, ...remaining] = pages
    await copyFile(join(directory, independent[0]), join(directory, independentCopy))
    const previouslyUnpinned = 'independent-unpinned.sqlite'
    await importWire(previouslyUnpinned, undefined, confirmed)
    independent.push(previouslyUnpinned)
    for (const worker of oldWorkers.values()) for (const item of competing) worker.accept(item)
    const firstWorker = oldWorkers.get(0)
    assert.throws(() => firstWorker.stageHandoff(issuer, transition, oversized), /page|large|limit/u)
    await stageWire(independent[0], 'stage_witness_handoff', { checkpoints: oversized }, false)
    for (const page of remaining.toReversed()) assert.equal(firstWorker.stageHandoff(issuer, transition, page), page.length)
    assert.equal(firstWorker.stageHandoff(issuer, transition, remaining[0]), 0)
    assert.throws(() => firstWorker.retire(issuer, successor, handoff), /snapshot/u)
    assert.deepEqual((await old.recall([saved.id])).records, [saved], 'Missing staged data retired the old witnesses.')
    assert.deepEqual(await invoke(independent[0], oldWire, 'recall'), { records: [confirmed.record], unavailable: [], complete: true })
    assert.equal(firstWorker.stageHandoff(issuer, transition, withheld), withheld.length)
    const replacement = newWorkers.get(4)
    assert.equal(replacement.stageHandoff(issuer, transition, withheld), withheld.length)
    assert.equal(replacement.discardHandoff(issuer, transition), true)
    for (const worker of [oldWorkers.get(1), oldWorkers.get(2), replacement]) {
      for (const page of pages.toReversed()) assert.equal(worker.stageHandoff(issuer, transition, page), page.length)
    }
    assert.equal(await stageReceived(fresh, withheld), withheld.length)
    assert.equal(await fresh.discardWitnessHandoff(issuer, predecessor, { transition }), true)
    await stageWire(independent[1], 'stage_witness_handoff', { checkpoints: withheld })
    await stageWire(independent[1], 'discard_witness_handoff', {})
    for (const page of pages.toReversed()) {
      for (const recipient of [next, fresh, epochless]) assert.equal(await stageReceived(recipient, page), page.length)
      await Promise.all(independent.map((file) => stageWire(file, 'stage_witness_handoff', { checkpoints: page })))
      if (page === withheld) continue
      assert.equal(await stageReceived(copied, page), page.length)
      await stageWire(independentCopy, 'stage_witness_handoff', { checkpoints: page })
    }
    assert.equal(await stageReceived(next, withheld), 0)
    await stageWire(independent[0], 'stage_witness_handoff', { checkpoints: withheld })
    independent.push(independentCopy)
  }

  const held = { entered: Promise.withResolvers(), release: Promise.withResolvers() }
  pause = held
  unpause = held.release.resolve
  inFlight = old.recall([saved.id])
  await Promise.race([held.entered.promise, inFlight.then(() => assert.fail('The old read did not reach the live issuer.'))])
  const heldAt = performance.now()

  assert.throws(() => oldWorkers.get(0).retire(issuer, successor, handoffSnapshot([first.checkpoint])), /lose witnessed/u)
  handoff.retirement = [0, 1, 2].map((index) => oldWorkers.get(index).retire(issuer, successor, handoff))
  handoff.installation = [...activeWorkers.values()].map((worker) => worker.install(issuer, predecessor, handoff))

  await assert.rejects(next.adoptWitnessHandoff(issuer, predecessor, { ...handoff, installation: handoff.installation.slice(0, 2) }), /distinct witness/u)
  assert.equal(await next.adoptWitnessHandoff(issuer, predecessor, handoff), true)
  unpause()
  assert.deepEqual((await inFlight).records, [], 'An in-flight old proof crossed the receiver cutover.')
  assert.equal(held.signal?.aborted, false, 'The issuer request timed out before the cutover could fence it.')
  const oldReadHeldMs = Math.round(performance.now() - heldAt)
  assert.equal(await next.adoptWitnessHandoff(issuer, predecessor, handoff), false)

  const copiedOld = receiver('copied.sqlite', predecessor, oldSlots, oldWorkers)
  assert.deepEqual((await copiedOld.recall([saved.id])).records, [], 'A copied pre-cutover store served an old proof.')
  assert.deepEqual((await copied.recall([saved.id])).records, [], 'Changing configuration silently migrated a copied store.')
  if (staged) {
    await assert.rejects(copied.adoptWitnessHandoff(issuer, predecessor, handoff), /snapshot/u)
    assert.deepEqual((await copied.recall([saved.id])).records, [])
    assert.equal(await stageReceived(copied, staged.pages[0]), staged.pages[0].length)
    attestStagedRows(newWorkers.get(4), staged.expected)
  }
  assert.equal(await copied.adoptWitnessHandoff(issuer, predecessor, handoff), true)
  assert.deepEqual((await copied.recall([saved.id])).records, [saved])
  assert.deepEqual((await next.recall([saved.id])).records, [saved])

  await assert.rejects(fresh.importDerived(confirmed.bundle), /unavailable/u)
  assert.equal(await fresh.adoptWitnessHandoff(issuer, predecessor, handoff), true)
  const beforeStale = originChecks
  await assert.rejects(fresh.importDerived(first.bundle), /unavailable/u)
  assert.equal(originChecks, beforeStale, 'A pre-handoff revision reached the issuer before rejection.')
  const freshCopy = await fresh.importDerived(confirmed.bundle)
  assert.equal(freshCopy.markdown, saved.markdown)

  const beforeHandoff = await invoke('independent.sqlite', oldWire, 'recall')
  assert.deepEqual(beforeHandoff.records, [])
  const swapped = await invoke('independent.sqlite', newWire, 'recall')
  assert.deepEqual(swapped, { records: [], unavailable: [target], complete: false })
  const transfer = { ...handoff, predecessor: predecessorWire }
  for (const file of independent) {
    const bad = await invoke(file, newWire, 'adopt_witness_handoff',
      { witness_handoff: { ...transfer, retirement: transfer.retirement.slice(0, 2) } })
    assert.deepEqual(bad, { records: [], unavailable: [], complete: false })
    if (staged && file === independentCopy) {
      await stageWire(file, 'adopt_witness_handoff', transfer, false)
      assert.deepEqual(await invoke(file, newWire, 'recall'), { records: [], unavailable: [target], complete: false })
      await stageWire(file, 'stage_witness_handoff', { checkpoints: staged.pages[0] })
    }
    const adopted = await invoke(file, newWire, 'adopt_witness_handoff', { witness_handoff: transfer })
    assert.deepEqual(adopted, { records: [], unavailable: [], complete: true })
    if (staged && file !== independent[1]) {
      assert.deepEqual(await invoke(file, newWire, 'recall'), { records: [confirmed.record], unavailable: [], complete: true })
    }
  }
  const stale = await invoke('independent-fresh.sqlite', newWire, 'import', { bundle: first.bundle })
  assert.deepEqual(stale.records, [])
  await importWire('independent-fresh.sqlite', newWire, confirmed)

  assert.equal(await epochless.adoptWitnessHandoff(issuer, predecessor, handoff), true)
  await assert.rejects(epochless.importDerived(confirmed.bundle), /unavailable/u)

  const corrected = await publish(2, activeWorkers)
  if (staged) {
    const checkpoint = signedCheckpoint([staged.corrected])
    for (const worker of activeWorkers.values()) worker.accept(checkpoint)
    attestStagedRows(newWorkers.get(4), [...staged.expected.slice(0, 2), { ...staged.corrected, conflict: false }])
    evidence.staging = { ...staged.metrics, omittedPageRejected: { retirement: true, nativeAdoption: true, independentAdoption: true },
      oversizedPageRejected: true, reverseOrderAndReplay: true, discardAndRestart: true, independentCopiedStoreMigrated: true,
      previouslyUnpinnedStoreAdopted: true, crossPageConflictCarriedAndCorrected: true, oldReadHeldMs,
      sourceRevisions: [first.record.revision, confirmed.record.revision, corrected.record.revision] }
  }
  assert.deepEqual((await copied.recall([saved.id])).records, [])
  for (const current of [next, copied, fresh]) {
    const copy = await current.importDerived(corrected.bundle)
    assert.equal(copy.markdown, corrected.record.markdown)
    assert.deepEqual((await current.recall([copy.id])).records, [copy])
  }
  for (const file of independent) {
    await importWire(file, newWire, corrected)
    assert.deepEqual(await invoke(file, newWire, 'recall'), { records: [corrected.record], unavailable: [], complete: true })
  }
  if (client) {
    let observed = false
    const recipient = await acquire(openPortableRecipient(new Map([[client, async () => {
      const recall = await invoke('independent-fresh.sqlite', newWire, 'recall')
      assert.deepEqual(recall, { records: [corrected.record], unavailable: [], complete: true })
      observed = true
      return recall
    }]])))
    const model = await runPortableAgent(client, { endpoint: recipient.url(client), token: recipient.token(client), directory,
      prompt: cookiesPrompt, codexHome: values['codex-home'] })
    assert.ok(model.exitCode === 0 && model.session && observed, `${client} did not read the migrated store in a fresh session.`)
    const answer = JSON.parse(model.answer.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/iu, '$1'))
    assert.deepEqual(answer, phases[2].answer)
    evidence.agent = { client, receivedRevision: corrected.record.revision, answer }
  }
  Object.assign(evidence, { passed: true, epochs: [from.epoch, to.epoch], members: 4, required: 3, replaced: 1,
    handoffRevision: confirmed.record.revision, correctedRevision: corrected.record.revision, lossOfHistoryRejected: true,
    incompleteInstallationRejected: true, oldInFlightReadWithheld: true, copiedStoreRequiresHandoff: true,
    freshStaleImportRejectedBeforeIssuer: true, epochlessProofRejected: true, independentAdapterHandoff: true,
    oldMinorityDidNotPoisonNewEpoch: true })
} finally {
  unpause?.()
  if (inFlight) await Promise.allSettled([inFlight])
  await Promise.allSettled(resources.reverse().map((resource) => resource.close()))
  const file = join(directory, 'evidence.json')
  await writeFile(file, `${JSON.stringify(evidence, null, 2)}\n`)
  console.log(JSON.stringify({ evidence: file, ...evidence }))
}
