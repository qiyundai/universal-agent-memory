import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { makeFixture } from './fixture.mjs'
import { derivedCommitment, inspectDerived, issuerFingerprint } from './portable-attestations.mjs'
import { portableAgentClients, runPortableAgent } from './portable-live-clients.mjs'
import { PortableReceiver } from './portable-receiver.mjs'
import { verifyRevisionWitness } from './portable-revision-proof.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { openRevisionWitnessEndpoint, openSignedIssuerEndpoint, openSignedReceiptRelay } from './portable-signed-trial-fixture.mjs'
import { runTrialAdapter } from './portable-trial-adapter.mjs'
import { callPortablePublisher, openPortablePublisher, openPortableRecipient } from './portable-trial-fixture.mjs'
import { cookiesCorrectionPhases, cookiesPrompt } from './portable-trial-guidance.mjs'

const { values } = parseArgs({ options: {
  bundle: { type: 'string', default: '.generated/build' }, 'adapter-command': { type: 'string' },
  'adapter-arg': { type: 'string', multiple: true }, 'live-agent': { type: 'string' }, 'codex-home': { type: 'string' },
  'revision-witness': { type: 'boolean' },
} })
assert.ok(values['adapter-command'] || !values['adapter-arg'], 'Use --adapter-command with --adapter-arg.')
assert.ok(!values['live-agent'] || portableAgentClients.includes(values['live-agent']), 'Select codex or claude with --live-agent.')
assert.ok(values['live-agent'] !== 'codex' || values['codex-home'], 'Codex requires a clean authenticated profile.')
const adapter = values['adapter-command'] ?? process.execPath
const adapterArgs = values['adapter-command'] ? values['adapter-arg'] ?? [] :
  [fileURLToPath(new URL('./portable-signed-interop-receiver.mjs', import.meta.url))]
const phases = cookiesCorrectionPhases()
const policyMarkdown = 'For app migrations, cite the versioned document in the handoff. Archive design mockups separately. ☕'

function exact(actual, expected, message) {
  assert.ok(isDeepStrictEqual(actual, expected), message)
}

function signer(issuer) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return { issuer, privateKey, publicKey }
}

function versioned(options, id) {
  return id ? { ...options, id } : options
}

function copyOptions({ publisher, relay, file, token }) {
  return { file, endpoint: relay.endpoint, spaceId: publisher.fixture.space, token,
    fetch: (_url, init) => publisher.worker.fetch(publisher.endpoint, init) }
}

function expectCopy(result, record, label) {
  exact(result, { records: [record], unavailable: [], complete: true }, `${label} did not return the exact verified signed copy ` +
    `(${Array.isArray(result?.records) ? result.records.length : 'missing'} records, complete ${result?.complete === true}).`)
}

function expectWithheld(result, id, label, complete = true) {
  exact(result, { records: [], unavailable: [id], complete }, `${label} returned a superseded or unverified copy.`)
}

function postProof(endpoint, token) {
  return async (body, { signal }) => {
    const response = await fetch(endpoint, { method: 'POST', signal,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    if (!response.ok) throw new Error('The fixture proof authority was unavailable.')
    return response.json()
  }
}

async function observeAgent(client, directory, expected, answer, recall, sessions) {
  let witnessed = false
  const recipient = await openPortableRecipient(new Map([[client, async () => {
    const result = await recall()
    expectCopy(result, expected, `${client} tool receipt`)
    witnessed = true
    return { records: [expected], unavailable: [] }
  }]]))
  try {
    const result = await runPortableAgent(client, { endpoint: recipient.url(client), token: recipient.token(client), directory,
      prompt: cookiesPrompt, codexHome: values['codex-home'] })
    assert.ok(result.exitCode === 0 && result.session && witnessed && !sessions.has(result.session),
      `${client} did not read from a fresh verified session. ${result.failure}`)
    sessions.add(result.session)
    let parsed
    try {
      parsed = JSON.parse(result.answer.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/iu, '$1'))
    } catch {
      throw new Error(`${client} did not return the requested JSON answer.`)
    }
    exact(parsed, answer, `${client} did not give the correct versioned advice and verification code.`)
    return { client, session: result.session, answer: parsed, receivedRevision: expected.revision }
  } finally {
    await recipient.close()
  }
}

await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/portable-signed-interop-'))
const evidence = { adapter: values['adapter-command'] ? 'external' : 'independent-node', scope: 'disposable local publishers', phases: [] }
const resources = []
const journalTraffic = []
const publisherTraffic = []
const fixtureSecrets = []
const acquire = async (promise) => {
  const resource = await promise
  resources.push(resource)
  return resource
}

try {
  const frameworkFixture = makeFixture()
  frameworkFixture.clients.codex.access = 'read'
  const framework = await acquire(openPortablePublisher(values.bundle, frameworkFixture))
  const spaceId = framework.fixture.space
  const sourceCall = (tool, args) => callPortablePublisher(framework.worker, framework.fixture.clients.owner, tool, args)
  const source = await sourceCall('create_memory', { space_id: spaceId, path: 'next/request-cookies.md',
    title: 'Next.js request cookies', type: 'note', markdown: phases[0].markdown, sources: phases[0].sources })
  const policyFixture = makeFixture()
  const priorSpace = policyFixture.space
  policyFixture.space = spaceId
  policyFixture.stateId = source.id
  policyFixture.clients.codex.access = 'read'
  for (const client of Object.values(policyFixture.clients)) if (client.scope === priorSpace) client.scope = spaceId
  const policy = await acquire(openPortablePublisher(values.bundle, policyFixture))
  const policyRecord = await callPortablePublisher(policy.worker, policy.fixture.clients.owner, 'update_memory', {
    record_id: source.id, expected_revision: 1, patch: { markdown: policyMarkdown },
  })
  const publishers = await Promise.all([framework, policy].map(async (publisher, index) => {
    const label = index ? 'policy' : 'framework'
    const relay = await acquire(openSignedReceiptRelay(publisher, { destination: publisher.fixture.clients.claude },
      { observe: (trace) => publisherTraffic.push({ publisher: label, ...trace }) }))
    return { publisher, relay, label }
  }))
  assert.notEqual(publishers[0].relay.endpoint, publishers[1].relay.endpoint, 'The two publisher endpoints must be independent.')
  exact([policyRecord.id, policyRecord.space_id], [source.id, spaceId], 'The fixture did not force an ID and space collision.')

  const connectsTo = (prefix, entry, client) => copyOptions({ ...entry, token: entry.publisher.fixture.clients[client].token,
    file: join(directory, `${prefix}-${entry.label}.sqlite`) })
  const sourcePolicy = new PortableReceiver(connectsTo('origin', publishers[1], 'reader'))
  const origin = new PortableReceiver({ ...connectsTo('origin', publishers[0], 'reader'), publishers: { policy: sourcePolicy } })
  await origin.importRecords([source.id])
  await sourcePolicy.importRecords([source.id])
  const signA = signer('first-issuer')
  const signB = signer('relay-issuer')
  const middleOptions = { ...connectsTo('relay', publishers[0], 'codex'),
    publishers: { policy: new PortableReceiver(connectsTo('relay', publishers[1], 'codex')) },
    issuers: { [signA.issuer]: { publicKey: signA.publicKey, check: (ids) => origin.checkDerivedExports(ids) } } }
  const middle = new PortableReceiver(middleOptions)
  const originArtifact = { path: 'guidance/request-cookies.md', title: 'Version-scoped cookie guidance' }
  const middleArtifact = { path: 'handoff/request-cookies.md', title: 'App Router cookie migration handoff' }
  const renderOrigin = (id, tail = '') => origin.derive(versioned(originArtifact, id), async ({ readCopiedNotes }) => {
    const [guidance] = await readCopiedNotes([source.id])
    const [rule] = await readCopiedNotes([source.id], 'policy')
    return `${guidance.markdown}\n\nPolicy: ${rule.markdown}${tail}`
  })
  const renderMiddle = (id, ancestor) => middle.derive(versioned(middleArtifact, id), async ({ readDerivedNote }) =>
    (await readDerivedNote(ancestor)).markdown)
  let upstream = await renderOrigin()
  let tracked = await middle.importDerived(await origin.exportDerived(upstream.id, signA))
  const importedAncestor = tracked.id
  await assert.rejects(() => middle.exportDerived(importedAncestor, signB), /unavailable/u)
  let child = await renderMiddle(undefined, importedAncestor)
  const target = child.id
  let visibleIssuer = middle
  let restoredStatus
  const issuerEndpoint = await acquire(openSignedIssuerEndpoint({
    checkDerivedExports: (ids) => restoredStatus ? ids.map((id) => restoredStatus.get(id) ?? { record_id: id, status: 'unavailable' }) :
      visibleIssuer.checkDerivedExports(ids),
    watchDerivedExportChanges: (request, context) => visibleIssuer.watchDerivedExportChanges(request, context),
    readDerivedExportChanges: (request, context) => visibleIssuer.readDerivedExportChanges(request, context),
  }, { observe: (trace) => journalTraffic.push(trace) }))
  const issuer = { name: signB.issuer, endpoint: issuerEndpoint.endpoint, bearer: issuerEndpoint.token,
    public_key: signB.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') }
  fixtureSecrets.push(issuer.bearer, ...publishers.flatMap(({ publisher }) => Object.values(publisher.fixture.clients).map(({ token }) => token)))
  const unscoped = await fetch(`${issuer.endpoint}/changes`, { method: 'POST',
    headers: { Authorization: `Bearer ${issuer.bearer}`, 'Content-Type': 'application/json' }, body: '{}' })
  await unscoped.body?.cancel()
  assert.equal(unscoped.status, 400, 'The scoped issuer grant exposed the legacy full journal.')
  evidence.scopeGuard = unscoped.status
  const granted = publishers.map(({ publisher, relay }) => ({ endpoint: relay.endpoint, space_id: spaceId, bearer: publisher.fixture.clients.claude.token }))
  const invoke = (operation, bundle, file = 'independent.sqlite', revisionWitness) => runTrialAdapter(adapter, adapterArgs,
    { operation, file: join(directory, file), issuer, publishers: granted, record_ids: [target], ...(bundle ? { bundle } : {}),
      ...(revisionWitness ? { revision_witness: revisionWitness } : {}) })
  const recall = () => invoke('recall')
  const sessions = new Set()
  let bundle

  for (const [index, phase] of phases.entries()) {
    if (index) {
      const updated = await sourceCall('update_memory', { record_id: source.id, expected_revision: index,
        patch: { markdown: phase.markdown, sources: phase.sources } })
      assert.equal(updated.revision, index + 1)
      upstream = await renderOrigin(upstream.id)
      tracked = await middle.importDerived(await origin.exportDerived(upstream.id, signA))
      assert.equal(tracked.id, importedAncestor, 'The relay changed the imported ancestor ID on refresh.')
      journalTraffic.length = 0
      expectWithheld(await recall(), target, 'Recall before the corrected handoff was issued')
      assert.ok(journalTraffic.some((row) => row.operation === 'changes' && row.result?.changes?.some((change) =>
        change.record_id === importedAncestor && change.revision === tracked.revision)), 'The scoped journal did not deliver the local ancestor update.')
      child = await renderMiddle(target, importedAncestor)
    }
    bundle = await middle.exportDerived(target, signB)
    const signed = inspectDerived(bundle)
    const parentCommitment = derivedCommitment(inspectDerived(await origin.exportDerived(upstream.id, signA)))
    exact(signed.ancestors, [{ id: importedAncestor, revision: index + 1, commitment: parentCommitment }], 'The handoff lost its imported ancestry or content commitment.')
    exact(signed.receipts.map(({ endpoint, space_id, record_id, revision }) => ({ endpoint, space_id, record_id, revision }))
      .sort((a, b) => a.endpoint.localeCompare(b.endpoint)),
    publishers.map(({ relay }, slot) => ({ endpoint: relay.endpoint, space_id: spaceId, record_id: source.id,
      revision: slot ? policyRecord.revision : index + 1 })).sort((a, b) => a.endpoint.localeCompare(b.endpoint)),
    'The handoff lost an authority-qualified receipt for the shared record ID.')
    assert.ok(signed.record.id === target && signed.record.revision === index + 1 &&
      signed.record.markdown === `${phase.markdown}\n\nPolicy: ${policyMarkdown}`, 'The issuer did not sign the expected version-specific Markdown.')

    journalTraffic.length = 0
    publisherTraffic.length = 0
    expectCopy(await invoke('import', bundle), signed.record, 'Independent import')
    expectCopy(await recall(), signed.record, 'Fresh independent recall')
    for (const { label } of publishers) {
      assert.ok(publisherTraffic.some((row) => row.publisher === label && row.actor === 'destination' && row.status === 200 &&
        row.request?.record_ids?.includes(source.id) && row.request?.space_id === spaceId && row.request?.witnessPresent && row.result?.bodyCount === 0),
      `The receiver did not independently verify the ${label} source receipt without fetching its body.`)
    }
    const witnessed = (operation) => new Set(journalTraffic.filter((row) => row.operation === operation)
      .flatMap((row) => row.request?.record_ids ?? []))
    if (index === 0) assert.ok([target, importedAncestor].every((id) => witnessed('watch').has(id)), 'Independent import did not enroll both signed IDs.')
    assert.ok([target, importedAncestor].every((id) => witnessed('check').has(id)), 'The receiver did not check both issuer revisions.')

    const entry = { originRevision: source.revision + index, handoffRevision: child.revision, ancestorRevision: tracked.revision,
      record: signed.record, receipts: signed.receipts.map(({ endpoint, space_id, record_id, revision }) => ({ endpoint, space_id, record_id, revision })),
      wire: { issuer: [...journalTraffic], publishers: [...publisherTraffic] } }
    if (values['live-agent']) entry.agent = await observeAgent(values['live-agent'], directory, signed.record, phase.answer, recall, sessions)
    evidence.phases.push(entry)
  }

  const { results: history } = await framework.db.prepare('SELECT revision FROM revisions WHERE record_id = ? ORDER BY revision').bind(source.id).all()
  exact(history.map(({ revision }) => revision), [1, 2, 3], 'The publisher did not write exactly two corrections after copy.')
  const currentSigned = inspectDerived(bundle).record
  publisherTraffic.length = 0
  journalTraffic.length = 0
  const badSignature = `${bundle.signature[0] === 'A' ? 'B' : 'A'}${bundle.signature.slice(1)}`
  const invalid = await invoke('import', { ...bundle, signature: badSignature })
  exact(invalid.records, [], 'An invalid attestation was served.')
  exact(invalid.unavailable, [target], 'An invalid attestation was not marked unavailable.')
  exact(journalTraffic, [], 'A signature failure initiated an issuer request.')
  exact(publisherTraffic, [], 'A signature failure initiated a publisher request.')

  await policy.db.prepare('UPDATE connections SET revoked_at = ? WHERE id = ?').bind(policy.fixture.now, policy.fixture.clients.claude.id).run()
  try {
    publisherTraffic.length = 0
    expectWithheld(await recall(), target, 'Revoked destination publisher grant', false)
    assert.ok(publisherTraffic.some((row) => row.publisher === 'policy' && row.status === 401), 'The independent publisher revocation was not observed on the wire.')
    assert.equal((await middle.checkDerivedExports([target]))[0].status, 'available', 'Revocation unexpectedly affected the relay’s own grant.')
    evidence.revocation = [...publisherTraffic]
  } finally {
    await policy.db.prepare('UPDATE connections SET revoked_at = NULL WHERE id = ?').bind(policy.fixture.clients.claude.id).run()
  }

  expectCopy(await recall(), currentSigned, 'Recall after restoring the destination grant')
  const checkpointIds = [target, importedAncestor]
  let witnessed
  if (values['revision-witness']) {
    const key = signer('independent-revision-witness')
    const options = { file: join(directory, 'revision-witness.sqlite'), issuers: { [signB.issuer]: signB.publicKey }, privateKey: key.privateKey }
    const checkpoint = middle.exportDerivedRevisionCheckpoint(checkpointIds, signB)
    witnessed = { options, holder: new PortableRevisionWitness(options), checkpoint, traffic: [], down: false }
    assert.equal(witnessed.holder.accept(checkpoint), 2, 'The independent witness did not store the initial signed revisions.')
    const service = await acquire(openRevisionWitnessEndpoint((request) => {
      if (witnessed.down) throw new Error('The fixture witness is offline.')
      return witnessed.replay ?? witnessed.holder.check(request)
    }, { observe: (request) => witnessed.traffic.push(request) }))
    witnessed.descriptor = { endpoint: service.endpoint, bearer: service.token,
      public_key: key.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') }
    fixtureSecrets.push(service.token)
    const remoteProof = { publicKey: key.publicKey, check: postProof(service.endpoint, service.token) }
    const relayStatus = postProof(`${issuer.endpoint}/check`, issuer.bearer)
    const sourceOptions = (index, file) => ({ file: join(directory, file), endpoint: granted[index].endpoint,
      spaceId: granted[index].space_id, token: granted[index].bearer })
    witnessed.reference = (pin = true, file = 'reference-witnessed.sqlite') => new PortableReceiver({ ...sourceOptions(0, file),
      publishers: { policy: new PortableReceiver(sourceOptions(1, 'reference-witnessed-policy.sqlite')) }, issuers: {
        [signB.issuer]: { publicKey: signB.publicKey, check: (ids, options) => relayStatus({ record_ids: ids }, options),
          ...(pin ? { revisionWitness: remoteProof } : {}) },
      } })
    const before = await invoke('import', bundle, 'witness-before.sqlite', witnessed.descriptor)
    expectCopy(before, currentSigned, 'Witnessed import before the correction')
    witnessed.oldProof = witnessed.holder.check({ issuer: signB.issuer, issuer_key: issuerFingerprint(signB.publicKey),
      nonce: witnessed.traffic[0].request.nonce, record_ids: checkpointIds })
  }
  const snapshot = join(directory, 'relay-before-rollback.sqlite')
  await copyFile(middleOptions.file, snapshot)
  const statusAtSnapshot = await middle.checkDerivedExports([target, importedAncestor])
  upstream = await renderOrigin(upstream.id, '\n\nIssuer-only correction for the handoff. The source receipts are unchanged.')
  journalTraffic.length = 0
  expectWithheld(await recall(), target, 'Recall before the relay picked up the upstream correction')
  assert.ok(journalTraffic.some((row) => row.operation === 'changes' && row.result?.changes?.length === 0),
    'The delayed relay did not exhibit the expected empty journal page.')
  assert.ok(journalTraffic.some((row) => row.operation === 'check' && row.result?.some((status) =>
    status.record_id === target && status.status === 'unavailable')), 'The relay did not withhold its handoff during upstream catch-up.')
  evidence.delayedRelay = { result: 'withheld', wire: [...journalTraffic] }
  tracked = await middle.importDerived(await origin.exportDerived(upstream.id, signA))
  assert.equal(tracked.revision, 4)
  journalTraffic.length = 0
  expectWithheld(await recall(), target, 'Recall after the issuer-only ancestor correction')
  assert.ok(journalTraffic.some((row) => row.operation === 'changes' && row.result?.changes?.some((change) =>
    change.record_id === importedAncestor && change.revision === tracked.revision)), 'The receiver did not observe the ancestor revision before the rollback.')
  if (witnessed) {
    assert.equal(witnessed.holder.accept(middle.exportDerivedRevisionCheckpoint(checkpointIds, signB)), 1,
      'The witness did not record the issuer-only advance.')
    witnessed.holder = new PortableRevisionWitness(witnessed.options)
    assert.equal(witnessed.holder.accept(witnessed.checkpoint), 0, 'Replaying an older valid checkpoint advanced the witness.')
    const wrong = middle.exportDerivedRevisionCheckpoint(checkpointIds, { issuer: signB.issuer, privateKey: signA.privateKey })
    assert.throws(() => witnessed.holder.accept(wrong), 'A different issuer key could write to the witness.')
  }
  visibleIssuer = new PortableReceiver({ ...middleOptions, file: snapshot })
  restoredStatus = new Map(statusAtSnapshot.map((row) => [row.record_id, row]))
  journalTraffic.length = 0
  expectWithheld(await recall(), target, 'First recall after the issuer rolled back', false)
  assert.ok(journalTraffic.some((row) => row.operation === 'changes' && row.result?.error === 'cursor_reset_required'),
    'The issuer rollback did not invalidate the active subscription cursor.')
  expectWithheld(await recall(), target, 'Fresh recall after the issuer re-enrolled the surviving scope')
  const fresh = await invoke('import', bundle, 'unseeded-comparison.sqlite')
  if (!values['adapter-command'] || fresh.records?.length) {
    expectCopy(fresh, currentSigned, 'New receiver comparison under the old issuer state')
  } else {
    exact(fresh.records, [], 'The new receiver returned unexpected Markdown.')
    exact(fresh.unavailable, [target], 'The new receiver did not account for the signed handoff.')
  }
  evidence.rollback = { observedAncestorRevision: tracked.revision, originalRecordRevision: currentSigned.revision,
    protectedCopyWithheld: true, newReceiverAcceptedRestoredIssuer: fresh.records.length === 1, wire: [...journalTraffic] }
  if (witnessed) {
    journalTraffic.length = 0
    publisherTraffic.length = 0
    expectWithheld(await invoke('import', bundle, 'witness-fresh.sqlite', witnessed.descriptor), target,
      'Fresh independent receiver with a separate witness')
    await assert.rejects(witnessed.reference().importDerived(bundle), /unavailable/iu)
    exact(journalTraffic, [], 'The witnessed stale import reached the rolled-back issuer.')
    exact(publisherTraffic, [], 'The witnessed stale import reached the leaf publishers.')

    witnessed.replay = witnessed.oldProof
    expectWithheld(await invoke('import', bundle, 'witness-replay.sqlite', witnessed.descriptor), target,
      'Fresh import with replayed witness response', false)
    await assert.rejects(witnessed.reference(true, 'reference-replay.sqlite').importDerived(bundle), /unavailable/iu)
    witnessed.replay = undefined

    restoredStatus = undefined
    visibleIssuer = middle
    const replacement = await renderMiddle(target, importedAncestor)
    const replacementBundle = await middle.exportDerived(replacement.id, signB)
    const replacementRecord = inspectDerived(replacementBundle).record
    expectWithheld(await invoke('import', replacementBundle, 'witness-fresh.sqlite', witnessed.descriptor), target,
      'Replacement before its revision reached the witness', false)
    assert.equal(witnessed.holder.accept(middle.exportDerivedRevisionCheckpoint(checkpointIds, signB)), 1,
      'The witness did not record the corrected handoff.')
    expectCopy(await invoke('import', replacementBundle, 'witness-fresh.sqlite', witnessed.descriptor), replacementRecord,
      'Independent witnessed replacement')
    const local = await witnessed.reference().importDerived(replacementBundle)
    assert.equal(local.markdown, replacementRecord.markdown, 'Native receiver did not admit the witnessed replacement.')
    exact((await witnessed.reference(false).recall([local.id])).records, [], 'Removing the required witness exposed a copy.')

    witnessed.down = true
    expectWithheld(await invoke('recall', undefined, 'witness-fresh.sqlite', witnessed.descriptor), target,
      'Independent recall with the required witness unavailable', false)
    exact((await witnessed.reference().recall([local.id])).records, [], 'Native receiver exposed a copy while its required witness was unavailable.')
    witnessed.down = false
    expectCopy(await invoke('recall', undefined, 'witness-fresh.sqlite', witnessed.descriptor), replacementRecord,
      'Independent recall after witness recovery')
    const forkFile = join(directory, 'relay-equal-revision-fork.sqlite')
    await copyFile(snapshot, forkFile)
    const fork = new PortableReceiver({ ...middleOptions, file: forkFile })
    const forkAncestor = await fork.importDerived(await origin.exportDerived(upstream.id, signA))
    exact([forkAncestor.id, forkAncestor.revision], [tracked.id, tracked.revision], 'The fork changed the ancestor coordinates.')
    const competing = await fork.derive(versioned(middleArtifact, target), async ({ readDerivedNote }) =>
      `${(await readDerivedNote(importedAncestor)).markdown}\n\nThis handoff was independently re-rendered after restoring the issuer.`)
    const competingBundle = await fork.exportDerived(competing.id, signB)
    const competingRecord = inspectDerived(competingBundle).record
    exact([competingRecord.id, competingRecord.revision], [replacementRecord.id, replacementRecord.revision],
      'The fork did not reuse the exact origin ID and revision.')
    assert.notEqual(competingRecord.markdown, replacementRecord.markdown, 'The fork did not produce competing Markdown.')
    visibleIssuer = fork
    const existingAtFork = await invoke('import', competingBundle, 'witness-fresh.sqlite', witnessed.descriptor)
    exact(existingAtFork.records, [], 'A receiver overwrote its existing copy with conflicting same-revision Markdown.')
    await assert.rejects(witnessed.reference().importDerived(competingBundle), /unavailable/iu)
    expectWithheld(await invoke('import', competingBundle, 'witness-equal-revision-fork.sqlite', witnessed.descriptor), target,
      'Fresh witnessed receiver at an equal-revision fork')
    await assert.rejects(witnessed.reference(true, 'reference-equal-revision-fork.sqlite').importDerived(competingBundle), /unavailable/iu)
    const unwitnessedFork = await invoke('import', competingBundle, 'unwitnessed-equal-revision-fork.sqlite')
    if (!values['adapter-command'] || unwitnessedFork.records?.length) {
      expectCopy(unwitnessedFork, competingRecord, 'Comparison receiver without a content witness')
    } else exact(unwitnessedFork.unavailable, [target], 'The comparison adapter did not account for the competing handoff.')

    const conflictingCheckpoint = fork.exportDerivedRevisionCheckpoint(checkpointIds, signB)
    const otherKey = signer('separate-revision-witness')
    const otherWitness = new PortableRevisionWitness({ file: join(directory, 'separate-witness.sqlite'),
      issuers: { [signB.issuer]: signB.publicKey }, privateKey: otherKey.privateKey })
    assert.equal(otherWitness.accept(conflictingCheckpoint), 2, 'The separate witness did not record its first publication.')
    const otherService = await acquire(openRevisionWitnessEndpoint((request) => otherWitness.check(request)))
    fixtureSecrets.push(otherService.token)
    const otherDescriptor = { endpoint: otherService.endpoint, bearer: otherService.token,
      public_key: otherKey.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') }
    const separateView = await invoke('import', competingBundle, 'separate-witness-view.sqlite', otherDescriptor)
    if (!values['adapter-command'] || separateView.records?.length) {
      expectCopy(separateView, competingRecord, 'Fresh receiver trusting the separate first-seen witness')
    } else exact(separateView.unavailable, [target], 'The separate-view adapter did not account for the competing handoff.')

    const beforeConflict = join(directory, 'witness-before-conflict.sqlite')
    await copyFile(witnessed.options.file, beforeConflict)
    assert.equal(witnessed.holder.accept(conflictingCheckpoint), 1, 'The witness did not record a same-revision conflict.')
    witnessed.holder = new PortableRevisionWitness(witnessed.options)
    visibleIssuer = middle
    const originalCheckpoint = middle.exportDerivedRevisionCheckpoint(checkpointIds, signB)
    assert.equal(witnessed.holder.accept(originalCheckpoint), 0,
      'Replaying the original checkpoint cleared a same-revision conflict.')
    assert.equal(otherWitness.accept(originalCheckpoint), 1, 'The separate witness did not record the competing publication.')
    const challenge = { issuer: signB.issuer, issuer_key: issuerFingerprint(signB.publicKey), nonce: randomBytes(16).toString('hex'), record_ids: [target] }
    const otherObserved = verifyRevisionWitness(otherWitness.check(challenge), otherKey.publicKey)
    exact(otherObserved?.records, [{ record_id: target, revision: replacementRecord.revision, commitment: null, conflict: true }],
      'Exchanging the signed checkpoint did not reconcile the witnesses to a conflict.')
    expectWithheld(await invoke('recall', undefined, 'witness-fresh.sqlite', witnessed.descriptor), target,
      'Previously admitted copy after the witness observed both versions')
    expectWithheld(await invoke('import', replacementBundle, 'witness-conflict.sqlite', witnessed.descriptor), target,
      'Fresh receiver after the witness observed both versions')
    exact((await witnessed.reference().recall([local.id])).records, [], 'Reference recall exposed a witnessed conflict.')
    witnessed.holder = new PortableRevisionWitness({ ...witnessed.options, file: beforeConflict })
    expectWithheld(await invoke('recall', undefined, 'witness-fresh.sqlite', witnessed.descriptor), target,
      'Recall after the witness itself rolled back before the conflict')
    exact((await witnessed.reference().recall([local.id])).records, [], 'Reference recall forgot its observed conflict after witness rollback.')
    witnessed.holder = new PortableRevisionWitness(witnessed.options)

    const recovered = await renderMiddle(target, importedAncestor)
    assert.equal(recovered.revision, replacementRecord.revision + 1, 'The issuer did not advance beyond the conflict.')
    const recoveredBundle = await middle.exportDerived(recovered.id, signB)
    const recoveredRecord = inspectDerived(recoveredBundle).record
    assert.equal(witnessed.holder.accept(middle.exportDerivedRevisionCheckpoint(checkpointIds, signB)), 1,
      'The witness did not accept a newer content checkpoint after the conflict.')
    expectCopy(await invoke('import', recoveredBundle, 'witness-fresh.sqlite', witnessed.descriptor), recoveredRecord,
      'Witnessed recovery above the conflicting revision')
    const recoveredLocal = await witnessed.reference().importDerived(recoveredBundle)
    assert.equal(recoveredLocal.markdown, recovered.markdown, 'Reference recovery did not admit the newly witnessed content.')
    const witnessedAgent = values['live-agent'] ? await observeAgent(values['live-agent'], directory, recoveredRecord,
      phases.at(-1).answer, () => invoke('recall', undefined, 'witness-fresh.sqlite', witnessed.descriptor), sessions) : undefined
    evidence.revisionWitness = { freshReceiverWithheld: true, nativeReceiverWithheld: true, replayRejected: true,
      validAfterPublication: replacementRecord.revision, outageWithheld: true, existingReceiverRejectedEqualRevisionFork: true,
      witnessedFreshReceiverRejectedEqualRevisionFork: true, unwitnessedFreshReceiverAcceptedEqualRevisionFork: unwitnessedFork.records.length === 1,
      separateWitnessAcceptedItsFirstCheckpoint: separateView.records.length === 1, bothWitnessesRecordedConflict: otherObserved.records[0].conflict,
      witnessedConflictRetained: true, conflictSurvivedWitnessRollback: true, recoveredRevision: recovered.revision,
      agent: witnessedAgent, wire: witnessed.traffic }
  }
  evidence.passed = true
} catch (error) {
  evidence.passed = false
  evidence.lastWire = { issuer: [...journalTraffic], publishers: [...publisherTraffic] }
  throw error
} finally {
  await Promise.allSettled(resources.reverse().map((resource) => resource.close()))
  const path = join(directory, 'evidence.json')
  let output = JSON.stringify(evidence, null, 2)
  for (const secret of fixtureSecrets) output = output.replaceAll(secret, '[redacted]')
  await writeFile(path, `${output}\n`)
  console.log(JSON.stringify({ evidence: path, passed: evidence.passed, revisions: evidence.phases.map(({ handoffRevision }) => handoffRevision),
    liveAgent: values['live-agent'] ?? null }))
}
