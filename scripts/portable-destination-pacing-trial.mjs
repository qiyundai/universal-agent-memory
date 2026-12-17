import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { makeFixture } from './fixture.mjs'
import { verifyDerived } from './portable-attestations.mjs'
import { PortableReceiver } from './portable-receiver.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { openSignedIssuerService } from './portable-signed-service.mjs'
import { openRevisionWitnessEndpoint } from './portable-signed-trial-fixture.mjs'
import { runTrialAdapter } from './portable-trial-adapter.mjs'
import { callPortablePublisher, openPortablePublisher } from './portable-trial-fixture.mjs'

const { values } = parseArgs({ options: { adapter: { type: 'string' }, bundle: { type: 'string', default: '.generated/build' } } })
const adapter = values.adapter ? resolve(values.adapter)
  : fileURLToPath(new URL('./portable-signed-interop-receiver.mjs', import.meta.url))
await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/portable-destination-pacing-'))
const fixture = makeFixture()
const { owner, reader, claude, secondOwner } = fixture.clients
for (const name of ['healthyIssuer', 'healthyDestination']) {
  fixture.clients[name] = { ...secondOwner, id: randomUUID(), label: name, role: 'agent', access: 'read',
    token: 'uam_' + randomBytes(32).toString('base64url') }
}
fixture.clients.rotatedDestination = { ...claude, id: randomUUID(), label: 'Rotated destination',
  token: 'uam_' + randomBytes(32).toString('base64url') }
const scopes = [
  { label: 'affected', owner, issuer: reader, destination: claude, rotated: fixture.clients.rotatedDestination },
  { label: 'healthy', owner: secondOwner, issuer: fixture.clients.healthyIssuer, destination: fixture.clients.healthyDestination },
]
const publisher = await openPortablePublisher(values.bundle, fixture)
const resources = [publisher]
const traffic = []
const issuerStatuses = []
const bundleTraffic = []
const retrySeconds = 5
let fault
let phase = 'setup'

function publicWire(key) {
  return key.export({ format: 'der', type: 'spki' }).toString('base64url')
}

async function jsonBody(request) {
  const chunks = []
  let length = 0
  for await (const chunk of request) {
    length += chunk.length
    assert.ok(length <= 128 * 1024)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function failureReply(now) {
  if (!fault.release) {
    fault.retryAfter = fault.format === 'date' ? new Date(now + (retrySeconds + 1) * 1000).toUTCString() : String(retrySeconds)
    fault.release = fault.format === 'date' ? Date.parse(fault.retryAfter) : now + retrySeconds * 1000
  }
  if (now >= fault.release) return undefined
  return new Response(JSON.stringify({ code: fault.status === 429 ? 'rate_limited' : 'temporarily_unavailable' }), {
    status: fault.status, headers: { 'Content-Type': 'application/json', 'Retry-After': fault.retryAfter },
  })
}

async function openRelay(forward, path = '') {
  const server = createServer((incoming, outgoing) => {
    forward(incoming, outgoing).catch(() => {
      if (!outgoing.headersSent) outgoing.writeHead(500)
      outgoing.end()
    })
  })
  await new Promise((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done))
  return { endpoint: `http://127.0.0.1:${server.address().port}${path}`, close: () => new Promise((done, fail) =>
    server.close((error) => error ? fail(error) : done())) }
}

function openSourceRelay() {
  const grants = new Map(scopes.flatMap(({ label, issuer, destination, rotated }) =>
    [['issuer', issuer], ['destination', destination], ...(rotated ? [['destination', rotated]] : [])]
      .map(([actor, client]) => [`Bearer ${client.token}`, { actor, label, spaceId: client.scope }])))
  async function forward(incoming, outgoing) {
    if (incoming.method !== 'POST' || incoming.url !== '/mcp') return outgoing.writeHead(404).end()
    const grant = grants.get(incoming.headers.authorization)
    if (!grant) return outgoing.writeHead(401).end()
    const body = await jsonBody(incoming)
    const { params } = JSON.parse(body)
    assert.equal(params.name, 'check_memory_revisions')
    assert.equal(params.arguments.space_id, grant.spaceId)
    const receivedAt = Date.now()
    const blocked = fault && fault.actor === grant.actor && grant.label === 'affected' ? failureReply(receivedAt) : undefined
    const response = blocked ?? await publisher.worker.fetch(publisher.endpoint, { method: 'POST', body,
      headers: { Authorization: incoming.headers.authorization, 'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream' } })
    const retryAfter = response.headers.get('Retry-After')
    traffic.push({ phase, scope: grant.label, actor: grant.actor, status: response.status, receivedAt,
      ...(retryAfter ? { retryAfter } : {}) })
    outgoing.writeHead(response.status, { 'Content-Type': response.headers.get('Content-Type'),
      ...(retryAfter ? { 'Retry-After': retryAfter } : {}) }).end(Buffer.from(await response.arrayBuffer()))
  }
  return openRelay(forward, '/mcp')
}

function openIssuerRelay(upstream) {
  return openRelay(async (incoming, outgoing) => {
    if (incoming.method !== 'POST' || !['/check', '/watch', '/changes', '/bundle'].includes(incoming.url)) {
      return outgoing.writeHead(404).end()
    }
    const body = await jsonBody(incoming)
    const response = await fetch(new URL(incoming.url, upstream), { method: 'POST', body, redirect: 'error',
      signal: AbortSignal.timeout(5000), headers: { Authorization: incoming.headers.authorization, 'Content-Type': 'application/json' } })
    const reply = Buffer.from(await response.arrayBuffer())
    if (incoming.url === '/bundle') {
      const { record_id, after_revision } = JSON.parse(body)
      const { bundle, retry_after_ms } = JSON.parse(reply)
      bundleTraffic.push({ phase, recordId: record_id, afterRevision: after_revision, status: response.status,
        hasBundle: Boolean(bundle), retryAfterMs: retry_after_ms ?? null })
    }
    outgoing.writeHead(response.status, { 'Content-Type': response.headers.get('Content-Type') }).end(reply)
  })
}

function phaseTraffic(label) {
  return traffic.filter((entry) => entry.phase === label)
}

function statusFor(calls, scope, actor) {
  return calls.filter((entry) => entry.scope === scope && entry.actor === actor).map(({ status }) => status)
}

function durableRetry(file, role) {
  const database = new DatabaseSync(file, { readOnly: true })
  try {
    const rows = database.prepare('SELECT scope, retry_at FROM recall_retry WHERE scope LIKE ? AND retry_at > ?')
      .all(role + ':%', Date.now())
    assert.equal(rows.length, 1)
    return rows[0]
  } finally {
    database.close()
  }
}

function exactReply(reply, available, unavailable, complete) {
  assert.deepEqual(reply.records.toSorted((a, b) => a.id.localeCompare(b.id)), available.toSorted((a, b) => a.id.localeCompare(b.id)))
  assert.deepEqual(reply.unavailable, unavailable)
  if (complete !== undefined) assert.equal(reply.complete, complete)
}

try {
  const relay = await openSourceRelay()
  resources.push(relay)
  const role = ({ label, issuer: grant }) => ({ file: join(directory, label + '-issuer.sqlite'), endpoint: relay.endpoint,
    spaceId: grant.scope, token: grant.token, paceSource: true })
  const healthyIssuer = new PortableReceiver(role(scopes[1]))
  const issuer = new PortableReceiver({ ...role(scopes[0]), publishers: { healthy: healthyIssuer } })
  const signing = { issuer: 'destination-pacing-trial', ...generateKeyPairSync('ed25519') }
  const articles = []
  for (const scope of scopes) {
    const path = `pacing/${scope.label}.md`
    const note = await callPortablePublisher(publisher.worker, scope.owner, 'create_memory', { space_id: scope.owner.scope,
      path, title: scope.label, markdown: `Current signed ${scope.label} Markdown.`, type: 'note' })
    const source = scope.label === 'affected' ? issuer : healthyIssuer
    assert.deepEqual((await source.importRecords([note.id])).records.map(({ id, revision }) => [id, revision]), [[note.id, 1]])
    const copy = await issuer.derive({ path, title: scope.label }, async ({ readCopiedNotes }) => {
      const [input] = await readCopiedNotes([note.id], scope.label === 'healthy' ? 'healthy' : undefined)
      return input.markdown
    })
    const bundle = await issuer.exportDerived(copy.id, signing)
    const proof = verifyDerived(bundle, signing.publicKey)
    assert.deepEqual(proof.record, copy)
    assert.deepEqual(proof.receipts.map(({ endpoint, space_id, record_id, revision }) => ({ endpoint, space_id, record_id, revision })),
      [{ endpoint: relay.endpoint, space_id: scope.owner.scope, record_id: note.id, revision: 1 }])
    articles.push({ note, copy, bundle })
  }
  const ids = articles.map(({ copy }) => copy.id)
  const copies = articles.map(({ copy }) => copy)
  const token = randomBytes(32).toString('base64url')
  const observedIssuer = Object.fromEntries(['watchDerivedExportChanges', 'readDerivedExportChanges']
    .map((name) => [name, (...args) => issuer[name](...args)]))
  observedIssuer.readPublishedBundle = (...args) => {
    if (phase === 'initial-bundle-429' && args[1] === ids[0] && args[2] === 1 && !fault) {
      fault = { actor: 'issuer', status: 429, format: 'seconds' }
    }
    return issuer.readPublishedBundle(...args)
  }
  observedIssuer.checkDerivedExports = async (...args) => {
    const rows = await issuer.checkDerivedExports(...args)
    issuerStatuses.push({ phase, rows })
    return rows
  }
  const site = await openSignedIssuerService(observedIssuer, { issuer: signing.issuer,
    readers: [{ token, principal: 'destination-pacing-trial', bundleRecordIds: ids }] })
  resources.push(site)
  const issuerRelay = await openIssuerRelay(site.endpoint)
  resources.push(issuerRelay)
  const checkpoint = issuer.exportDerivedRevisionCheckpoint(ids, signing)
  const members = []
  const witnesses = []
  for (let index = 0; index < 4; index++) {
    const keys = generateKeyPairSync('ed25519')
    const witness = new PortableRevisionWitness({ file: join(directory, `witness-${index}.sqlite`), privateKey: keys.privateKey,
      issuers: { [signing.issuer]: signing.publicKey } })
    witnesses.push(witness)
    witness.accept(checkpoint)
    const endpoint = await openRevisionWitnessEndpoint((request) => witness.check(request))
    resources.push(endpoint)
    members.push({ endpoint: endpoint.endpoint, bearer: endpoint.token, public_key: publicWire(keys.publicKey) })
  }
  const file = join(directory, 'destination.sqlite')
  const config = { file, issuer: { name: signing.issuer, endpoint: issuerRelay.endpoint, bearer: token,
    public_key: publicWire(signing.publicKey), pull: true }, publishers: scopes.map(({ destination }) => ({
    endpoint: relay.endpoint, space_id: destination.scope, bearer: destination.token,
  })), revision_witnesses: { members, max_faults: 1 } }
  const children = (request) => runTrialAdapter(process.execPath, [adapter, '--store-root', directory], { ...config, ...request })
  const recall = (publishers = config.publishers) => children({ operation: 'recall', record_ids: ids, publishers })
  const rotatedPublishers = [{ ...config.publishers[0], bearer: scopes[0].rotated.token }, config.publishers[1]]
  for (const { copy, bundle } of articles) {
    exactReply(await children({ operation: 'import', record_ids: [copy.id], bundle }), [copy], [], true)
  }
  phase = 'quiet'
  exactReply(await recall(), copies, [], true)

  const results = []
  let publisherScope
  for (const [actor, status, format, retryRole] of [
    ['destination', 429, 'seconds', 'publisher'], ['destination', 503, 'date', 'publisher'], ['issuer', 429, 'seconds', 'export'],
  ]) {
    const episode = `${actor}-${status}`
    phase = `initial-${episode}`
    fault = { actor, status, format }
    exactReply(await recall(), [copies[1]], [ids[0]], false)
    const first = phaseTraffic(phase)
    assert.deepEqual(statusFor(first, 'affected', actor), [status])
    assert.deepEqual(statusFor(first, 'healthy', 'destination'), [200])
    assert.deepEqual(statusFor(first, 'healthy', 'issuer'), [200])
    if (actor === 'issuer') {
      assert.deepEqual(statusFor(first, 'affected', 'destination'), [])
      const affected = issuerStatuses.filter((entry) => entry.phase === phase).flatMap(({ rows }) => rows)
        .find(({ record_id }) => record_id === ids[0])
      assert.equal(affected?.status, 'unavailable')
      assert.ok(Number.isSafeInteger(affected.retry_after_ms) && affected.retry_after_ms > 0)
    }
    phase = `paused-${episode}`
    for (let reopen = 0; reopen < 2; reopen++) {
      assert.ok(Date.now() < fault.release)
      exactReply(await recall(reopen === 1 && episode === 'destination-429' ? rotatedPublishers : config.publishers),
        [copies[1]], [ids[0]], false)
      assert.ok(Date.now() < fault.release, 'The paused checks must finish before the actual Retry-After deadline')
    }
    const paused = phaseTraffic(phase)
    assert.equal(paused.filter(({ scope }) => scope === 'affected').length, 0, 'A paused scope was contacted after reopening')
    assert.deepEqual(statusFor(paused, 'healthy', 'destination'), [200, 200])
    assert.deepEqual(statusFor(paused, 'healthy', 'issuer'), [200, 200])
    const { scope, retry_at: retryAt } = durableRetry(file, retryRole)
    assert.ok(Number.isSafeInteger(retryAt) && retryAt >= fault.release - 100 && retryAt <= fault.release + 1500,
      'The durable pause must follow the short Retry-After sent by the fixture')
    assert.ok(scopes.every(({ issuer, destination, rotated }) => [issuer, destination, rotated].filter(Boolean)
      .every(({ token }) => !scope.includes(token))))
    if (retryRole === 'publisher') {
      publisherScope ??= scope
      assert.equal(scope, publisherScope)
    }
    await delay(Math.max(0, Math.max(fault.release, retryAt) - Date.now() + 75))
    phase = `resumed-${episode}`
    exactReply(await recall(), copies, [], true)
    const resumed = phaseTraffic(phase)
    for (const { label } of scopes) {
      assert.deepEqual(statusFor(resumed, label, 'destination'), [200])
      assert.deepEqual(statusFor(resumed, label, 'issuer'), [200])
    }
    results.push({ episode, status, retryAfter: fault.retryAfter, retryAt, retryRole, reopenedBeforeDeadline: 2,
      rotatedAffectedBearerWhilePaused: episode === 'destination-429', affectedCallsWhilePaused: 0,
      healthyCallsWhilePaused: paused.length, recovered: true })
  }

  fault = undefined
  phase = 'prepare-bundle-429'
  const { note, copy } = articles[0]
  const markdown = 'Newly published affected revision, verified after the bundle pause.'
  const corrected = await callPortablePublisher(publisher.worker, owner, 'update_memory', { record_id: note.id, expected_revision: 1,
    patch: { markdown } })
  assert.equal(corrected.revision, 2)
  assert.deepEqual((await issuer.importRecords([note.id])).records.map(({ id, revision }) => [id, revision]), [[note.id, 2]])
  const replacement = await issuer.derive({ id: copy.id, path: copy.path, title: copy.title }, async ({ readCopiedNotes }) => {
    const [input] = await readCopiedNotes([note.id])
    return input.markdown
  })
  assert.equal(replacement.id, copy.id)
  assert.equal(replacement.revision, 2)
  assert.equal(replacement.markdown, markdown)
  const replacementBundle = await issuer.exportDerived(copy.id, signing)
  const proof = verifyDerived(replacementBundle, signing.publicKey)
  assert.deepEqual(proof.record, replacement)
  assert.deepEqual(proof.receipts.map(({ record_id, revision }) => [record_id, revision]), [[note.id, 2]])
  issuer.savePublishedBundle(replacementBundle, signing)
  const replacementCheckpoint = issuer.exportDerivedRevisionCheckpoint([copy.id], signing)
  for (const witness of witnesses) assert.equal(witness.accept(replacementCheckpoint), 1)

  phase = 'initial-bundle-429'
  exactReply(await recall(), [copies[1]], [ids[0]], false)
  assert.deepEqual(statusFor(phaseTraffic(phase), 'affected', 'issuer'), [429])
  assert.deepEqual(statusFor(phaseTraffic(phase), 'affected', 'destination'), [])
  const deferred = bundleTraffic.filter((entry) => entry.phase === phase)
  assert.equal(deferred.length, 1)
  const [{ recordId, afterRevision, status, hasBundle, retryAfterMs }] = deferred
  assert.deepEqual({ recordId, afterRevision, status, hasBundle }, { recordId: copy.id, afterRevision: 1, status: 200, hasBundle: false })
  assert.ok(Number.isSafeInteger(retryAfterMs) && retryAfterMs > 0)

  phase = 'paused-bundle-429'
  for (let reopen = 0; reopen < 2; reopen++) {
    assert.ok(Date.now() < fault.release)
    exactReply(await recall(), [copies[1]], [ids[0]], false)
    assert.ok(Date.now() < fault.release)
  }
  assert.deepEqual(bundleTraffic.filter((entry) => entry.phase === phase), [])
  assert.equal(phaseTraffic(phase).filter(({ scope }) => scope === 'affected').length, 0)
  assert.deepEqual(statusFor(phaseTraffic(phase), 'healthy', 'destination'), [200, 200])
  assert.deepEqual(statusFor(phaseTraffic(phase), 'healthy', 'issuer'), [200, 200])
  const { retry_at: retryAt } = durableRetry(file, 'export')
  assert.ok(Number.isSafeInteger(retryAt) && retryAt >= fault.release - 100 && retryAt <= fault.release + 1500)
  await delay(Math.max(0, Math.max(fault.release, retryAt) - Date.now() + 75))

  phase = 'resumed-bundle-429'
  exactReply(await recall(), [replacement, copies[1]], [], true)
  assert.deepEqual(bundleTraffic.filter((entry) => entry.phase === phase), [{ phase, recordId: copy.id, afterRevision: 1,
    status: 200, hasBundle: true, retryAfterMs: null }])
  assert.deepEqual(statusFor(phaseTraffic(phase), 'affected', 'destination'), [200])
  results.push({ episode: 'bundle-429', status: 429, retryAfter: fault.retryAfter, retryAfterMs, retryAt,
    retryRole: 'export', reopenedBeforeDeadline: 2, affectedBundleRequestsWhilePaused: 0, affectedCallsWhilePaused: 0,
    healthyCallsWhilePaused: 4, recovered: true, recoveredRevision: replacement.revision })
  const evidence = join(directory, 'evidence.json')
  await writeFile(evidence, JSON.stringify({ results, traffic, issuerStatuses, bundleTraffic }, null, 2) + '\n')
  console.log(JSON.stringify({ evidence, results }))
} finally {
  await Promise.allSettled(resources.reverse().map((resource) => resource.close()))
}
