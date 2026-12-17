import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { request as httpsRequest } from 'node:https'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { makeFixture } from './fixture.mjs'
import { derivedCommitment, issuerFingerprint, signDerived, verifyDerived } from './portable-attestations.mjs'
import { portableAgentClients, runClaudeMemorySearch, runPortableAgent } from './portable-live-clients.mjs'
import { openOperatorReceiptTrial } from './portable-operator-receipt-trial.mjs'
import { signRevisionCheckpoint, verifyRevisionCheckpoint, verifyRevisionWitness } from './portable-revision-proof.mjs'
import { createPortableTestTls } from './portable-test-tls.mjs'
import { runTrialAdapter } from './portable-trial-adapter.mjs'
import { callPortablePublisher, openPortablePublisher, openPortableRecipient } from './portable-trial-fixture.mjs'
import { cookiesCorrectionPhases, cookiesPrompt } from './portable-trial-guidance.mjs'

const { values } = parseArgs({ options: { bundle: { type: 'string', default: '.generated/build' },
  'adapter-command': { type: 'string' }, 'adapter-arg': { type: 'string', multiple: true },
  'live-agent': { type: 'string' }, 'codex-home': { type: 'string' }, https: { type: 'boolean' },
  pull: { type: 'boolean' }, follow: { type: 'boolean' }, repair: { type: 'boolean' },
  'issuer-history': { type: 'boolean' }, 'bounded-search': { type: 'boolean' },
  'portable-text': { type: 'boolean' }, 'plain-copies': { type: 'boolean' }, 'memory-graph': { type: 'boolean' }, 'operator-receipts': { type: 'boolean' }, 'operator-receipt-kit': { type: 'string' } } })
const testHistory = values['issuer-history']
assert.ok(!testHistory || values['bounded-search'], '--issuer-history requires --bounded-search.')
assert.ok(!values['bounded-search'] || values['portable-text'], '--bounded-search requires --plain-copies --portable-text.')
assert.ok(!values['portable-text'] || values['plain-copies'], '--portable-text requires --plain-copies.')
const testGraph = values['memory-graph'] || values['plain-copies']
assert.ok(!testGraph || (values.follow && !values['adapter-command'] && !values['operator-receipts'] && !values.repair),
  'Use --memory-graph with --https --pull --follow and the installed receiver.')
const testExchange = values.https && values.pull && !values.follow && !values['adapter-command']
const client = values['live-agent']
assert.ok(!testGraph || !client || client === 'claude', 'The direct MCP graph test uses Claude Code.')
assert.ok(values['adapter-command'] || !values['adapter-arg'], 'Use --adapter-command with --adapter-arg.')
assert.ok(!values.follow || (values.https && values.pull), 'Use --follow with --https --pull.')
assert.ok(!values.repair || (values.https && values.pull && values.follow), 'Use --repair with --https --pull --follow.')
assert.ok(!values['operator-receipts'] || (values.follow && !values['adapter-command']),
  'Use --operator-receipts with --https --pull --follow and the installed receiver.')
assert.ok(!values['operator-receipt-kit'] || values['operator-receipts'], 'Use --operator-receipt-kit with --operator-receipts.')
assert.ok(!client || portableAgentClients.includes(client), 'Select codex or claude with --live-agent.')
assert.ok(client !== 'codex' || values['codex-home'], 'Codex requires a clean authenticated profile.')
const adapter = values['adapter-command'] ?? process.execPath
const standaloneAdapter = new URL('./portable-signed-interop-receiver.mjs', import.meta.url)
const host = fileURLToPath(new URL('./portable-signed-host.mjs', import.meta.url))
const inheritedEnvironment = Object.fromEntries(['PATH', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA',
  'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR'].filter((key) => process.env[key] !== undefined)
  .map((key) => [key, process.env[key]]))
const issuer = 'pilot-issuer'
const phases = cookiesCorrectionPhases()
if (values['portable-text']) phases[0].markdown = phases[0].markdown.replaceAll('\n', '\r\n')
const confidential = []
const resources = []
const evidence = { passed: false, scope: 'disposable publisher, separate local issuer and witness processes',
  adapter: values['adapter-command'] ? 'external' : 'independent-node', revisions: [], corrections: [] }

await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/portable-signed-service-'))

async function installAdapter() {
  const root = join(directory, 'operator')
  const bin = join(root, 'bin')
  const data = join(root, 'data')
  const filename = 'portable-signed-interop-receiver.mjs'
  const script = join(bin, filename)
  await mkdir(root)
  await Promise.all([mkdir(bin), mkdir(data)])
  await copyFile(standaloneAdapter, script)
  return { root, bin, data, filename, script }
}

function hiddenToken() {
  const token = randomBytes(32).toString('base64url')
  confidential.push(token)
  return token
}

function assertPublic(output) {
  assert.ok(!output.includes('-----BEGIN PRIVATE KEY-----') &&
    confidential.every((value) => !output.includes(value)), 'A hosted process exposed fixture credentials.')
}

function responseObject(text) {
  assertPublic(text)
  try {
    return JSON.parse(text)
  } catch {
    assert.fail('A hosted process did not emit valid JSON.')
  }
}

async function within(promise, message, milliseconds = 15_000) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), milliseconds)
    })])
  } finally {
    clearTimeout(timer)
  }
}

function launch(args, environment) {
  const child = spawn(process.execPath, [host, ...args], { env: { ...inheritedEnvironment, ...environment },
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const first = Promise.withResolvers()
  const closed = Promise.withResolvers()
  let stdout = ''
  let stderr = ''
  let bytes = 0
  let stopping
  function bounded(chunk) {
    bytes += Buffer.byteLength(chunk)
    if (bytes > 256 * 1024) {
      child.kill()
      return ''
    }
    return chunk
  }
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += bounded(chunk)
    const newline = stdout.indexOf('\n')
    if (newline >= 0) first.resolve(stdout.slice(0, newline))
  })
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += bounded(chunk) })
  child.once('error', () => closed.resolve(null))
  child.once('close', closed.resolve)

  return {
    pid: child.pid, first: first.promise, exited: closed.promise,
    output() {
      assert.ok(bytes <= 256 * 1024, 'A hosted process exceeded its output limit.')
      assertPublic(stdout)
      assertPublic(stderr)
      return stdout.trim()
    },
    close() {
      stopping ??= (async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill()
        try {
          await within(closed.promise, 'A hosted process did not stop.', 5_000)
        } catch {
          child.kill('SIGKILL')
          await within(closed.promise, 'A hosted process could not be reaped.', 5_000)
        }
      })()
      return stopping
    },
  }
}

async function saveKeyPair(filename) {
  const keys = generateKeyPairSync('ed25519')
  const privateKey = keys.privateKey.export({ format: 'pem', type: 'pkcs8' })
  confidential.push(keys.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'))
  await writeFile(join(directory, filename), privateKey, { mode: 0o600 })
  return keys
}

const publicPem = (key) => key.export({ format: 'pem', type: 'spki' })
const publicWire = (key) => key.export({ format: 'der', type: 'spki' }).toString('base64url')

async function startService(filename, config, environment) {
  const path = join(directory, filename)
  await writeFile(path, JSON.stringify(config))
  const running = launch(['serve', path], environment)
  try {
    const ready = await within(Promise.race([running.first, running.exited.then(() => {
      running.output()
      assert.fail('A hosted process stopped before listening.')
    })]), 'A hosted process did not start.')
    const address = responseObject(ready)
    assert.deepEqual(Object.keys(address).sort(), ['endpoint', 'role'])
    assert.equal(address.role, config.role)
    const endpoint = new URL(address.endpoint)
    assert.equal(endpoint.origin, address.endpoint)
    assert.equal(endpoint.protocol, 'http:')
    assert.equal(endpoint.hostname, '127.0.0.1')
    assert.ok(Number(endpoint.port) > 0)
    const service = { endpoint: address.endpoint, pid: running.pid, async close() {
      await running.close()
      assert.equal(running.output() === ready.trim(), true, 'The service emitted data after its startup envelope.')
    }, async restart(overrides = {}) {
      await service.close()
      const next = await startService(filename, { ...config, ...overrides, port: Number(endpoint.port) }, environment)
      assert.equal(next.endpoint, service.endpoint)
      return next
    } }
    resources.push(service)
    return service
  } catch (error) {
    await running.close()
    running.output()
    throw error
  }
}

async function publish(config, id, environment) {
  const running = launch(['publish', config, id], environment)
  try {
    assert.equal(await within(running.exited, 'The issuer publish command did not finish.'), 0, 'The issuer publish command failed.')
    const result = responseObject(running.output())
    assert.deepEqual(Object.keys(result).sort(), ['bundle', 'checkpoint', 'record_id', 'revision'])
    return result
  } finally {
    await running.close()
    running.output()
  }
}

async function startFollower(path, environment) {
  const running = launch(['follow', path], environment)
  const follower = { pid: running.pid, async close() {
    await running.close()
    running.output()
  } }
  resources.push(follower)
  const ready = await within(Promise.race([running.first, running.exited.then(() => {
    running.output()
    assert.fail('The publication follower stopped before startup.')
  })]), 'The publication follower did not start.')
  assertPublic(ready)
  assert.equal(ready, '{"role":"publisher"}')
  return follower
}

async function until(probe, message) {
  const deadline = performance.now() + 20_000
  do {
    const result = await probe()
    if (result) return result
    await delay(150)
  } while (performance.now() < deadline)
  assert.fail(message)
}

function publicationSnapshot(file, sourceId) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    const work = db.prepare('SELECT revision, requested, completed, checkpoint_key FROM publication_work WHERE source_id = ?').get(sourceId)
    if (!work) return undefined
    const { count } = db.prepare('SELECT count(*) AS count FROM publication_acks WHERE source_id = ? AND checkpoint_key = ?')
      .get(sourceId, work.checkpoint_key)
    return { ...work, acknowledged: count }
  } finally {
    db.close()
  }
}

function postHttp(origin, path, token, body) {
  return fetch(new URL(path, origin), { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5_000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
}

function untrustedTlsError(origin) {
  return new Promise((resolve, reject) => {
    const request = httpsRequest(new URL('/check', origin), { method: 'POST', rejectUnauthorized: true,
      signal: AbortSignal.timeout(5_000) }, (response) => {
      response.resume()
      reject(new Error('The test HTTPS endpoint accepted a connection without its CA.'))
    })
    request.once('error', ({ code }) => resolve(code))
    request.end()
  })
}

function proxyTraffic(proxy) {
  const { requests, tlsConnections } = proxy
  assert.ok(requests > 0 && tlsConnections > 0, 'The service did not receive HTTPS traffic.')
  return { requests, tlsConnections }
}

async function witnessedReply(post, witness, id, fingerprint) {
  const nonce = randomBytes(16).toString('hex')
  const body = { issuer, issuer_key: fingerprint, nonce, record_ids: [id] }
  const response = await post(witness.endpoint, '/check', witness.reader, body)
  assert.equal(response.status, 200)
  const signed = responseObject(await response.text())
  const proof = verifyRevisionWitness(signed, witness.keys.publicKey)
  assert.equal(proof?.issuer, issuer)
  assert.equal(proof.issuer_key, fingerprint)
  assert.equal(proof.nonce, nonce)
  assert.deepEqual(proof.records.map(({ record_id }) => record_id), [id])
  return { signed, record: proof.records[0] }
}

async function witnessStatus(post, witness, id, fingerprint) {
  return (await witnessedReply(post, witness, id, fingerprint)).record
}

async function witnessProof(post, witness, id, fingerprint, expected) {
  assert.deepEqual(await witnessStatus(post, witness, id, fingerprint), { record_id: id, revision: expected?.record.revision ?? null,
    commitment: expected ? derivedCommitment(expected) : null, conflict: false })
}

async function rejected(response, status) {
  assert.equal(response.status, status, 'The hosted service did not reject an invalid request as expected.')
  assertPublic(await response.text())
}

async function servedBundle(post, endpoint, token, record_id, after_revision) {
  const reply = await post(endpoint, '/bundle', token, { record_id, after_revision })
  assert.equal(reply.status, 200)
  const payload = responseObject(await reply.text())
  assert.deepEqual(Object.keys(payload), ['bundle'])
  return payload.bundle
}

async function assertServedBundle(post, endpoint, token, recordId, afterRevision, expected) {
  assert.deepEqual(await servedBundle(post, endpoint, token, recordId, afterRevision), expected)
}

function exactCopy(record) {
  return { records: [record], unavailable: [], complete: true }
}

function assertWithheld(result, id) {
  assert.deepEqual(result.records, [])
  assert.deepEqual(result.unavailable, [id])
}

try {
  const tls = values.https ? await createPortableTestTls(directory) : undefined
  const installation = tls && !values['adapter-command'] ? await installAdapter() : undefined
  const adapterArgs = values['adapter-command'] ? values['adapter-arg'] ?? [] : installation
    ? [installation.script, '--store-root', installation.data] : [fileURLToPath(standaloneAdapter)]
  const storeFile = join(installation?.data ?? directory, 'independent.sqlite')
  const post = tls?.post ?? postHttp
  const tlsEnvironment = tls ? { NODE_EXTRA_CA_CERTS: tls.caFile } : {}
  async function openProxy(upstream, options) {
    const proxy = await tls.openProxy(upstream, options)
    resources.push(proxy)
    return proxy
  }
  const fixture = makeFixture()
  fixture.clients.codex.access = 'read'
  const publisher = await openPortablePublisher(values.bundle, fixture, values.follow ? { requestLimit: 1200 } : undefined)
  resources.push(publisher)
  let redirectTarget
  let redirectReplies = 0
  const publisherProxy = tls ? await openProxy(publisher.endpoint, { redirect(request) {
    if (!redirectTarget || request.url !== '/mcp' || request.headers.authorization !== 'Bearer ' + fixture.clients.claude.token) return undefined
    redirectReplies++
    return redirectTarget
  } }) : undefined
  const publisherEndpoint = publisherProxy ? new URL('/mcp', publisherProxy.endpoint).href : publisher.endpoint
  const publisherTransport = publisherProxy ? { fetch: (_url, { body }) =>
    post(publisherProxy.endpoint, '/mcp', fixture.clients.owner.token, body) } : publisher.worker
  const sourceCall = (tool, args) => callPortablePublisher(publisherTransport, fixture.clients.owner, tool, args)
  const source = await sourceCall('create_memory', { space_id: fixture.space, path: 'next/request-cookies.md',
    title: 'Next.js request cookies', type: 'note', markdown: phases[0].markdown, sources: phases[0].sources })
  const signer = await saveKeyPair('issuer.pem')
  await writeFile(join(directory, 'issuer-public.pem'), publicPem(signer.publicKey))
  const fingerprint = issuerFingerprint(signer.publicKey)
  const readIssuer = hiddenToken()
  const bundleReader = testHistory ? hiddenToken() : undefined
  const metadataReader = values.pull ? hiddenToken() : undefined
  const sourceToken = fixture.clients.codex.token
  confidential.push(sourceToken, fixture.clients.claude.token, fixture.clients.owner.token)
  const issuerEnvironment = { ...tlsEnvironment, PORTABLE_PILOT_SOURCE_TOKEN: sourceToken, PORTABLE_PILOT_ISSUER_TOKEN: readIssuer,
    ...(testHistory ? { PORTABLE_PILOT_BUNDLE_TOKEN: bundleReader } : {}),
    ...(metadataReader ? { PORTABLE_PILOT_METADATA_TOKEN: metadataReader } : {}) }
  const issuerReader = { tokenEnv: 'PORTABLE_PILOT_ISSUER_TOKEN', principal: 'receiver-pilot' }
  const issuerConfig = { role: 'issuer', port: 0, database: 'issuer.sqlite',
    source: { endpoint: publisherEndpoint, spaceId: fixture.space, tokenEnv: 'PORTABLE_PILOT_SOURCE_TOKEN' },
    issuer, retainMarkdownHistory: testHistory, readers: [issuerReader] }
  const publishConfig = join(directory, 'issuer-publish.json')
  await writeFile(publishConfig, JSON.stringify({ ...issuerConfig, signingKeyFile: 'issuer.pem' }))
  let manualPublications = 0
  const manualPublish = (sourceId) => {
    manualPublications++
    return publish(publishConfig, sourceId, issuerEnvironment)
  }
  let initial
  let other
  if (values.pull) {
    initial = await manualPublish(source.id)
    if (!values.follow) {
      const unshared = await sourceCall('create_memory', { space_id: fixture.space, path: 'next/internal-example.md',
        title: 'Unshared publisher example', type: 'note', markdown: 'An unrelated note in the same issuer store.' })
      other = await manualPublish(unshared.id)
      assert.notEqual(other.record_id, initial.record_id)
    }
    issuerConfig.readers = [{ ...issuerReader, bundleRecordIds: [initial.record_id],
      ...(testHistory ? { historyRecordIds: [initial.record_id] } : {}) },
      ...(testHistory ? [{ tokenEnv: 'PORTABLE_PILOT_BUNDLE_TOKEN', principal: 'bundle-reader', bundleRecordIds: [initial.record_id] }] : []),
      { tokenEnv: 'PORTABLE_PILOT_METADATA_TOKEN', principal: 'metadata-only-pilot' }]
  }

  let serving = await startService('issuer.json', issuerConfig, issuerEnvironment)
  let bundleRequests = 0
  const historyProbe = testHistory ? { calls: [], signed: [], substitution: undefined } : undefined
  let substitutedResponse
  const issuerProxy = tls ? await openProxy(serving.endpoint, { respond(incoming) {
    if (historyProbe && incoming.url === '/history') {
      const chunks = []
      incoming.on('data', (part) => chunks.push(part))
      incoming.on('end', () => historyProbe.calls.push(Buffer.concat(chunks).toString('utf8')))
      return historyProbe.substitution
    }
    if (incoming.url !== '/bundle' || incoming.headers.authorization !== 'Bearer ' + readIssuer) return undefined
    bundleRequests++
    return substitutedResponse
  } }) : undefined
  const issuerEndpoint = issuerProxy?.endpoint ?? serving.endpoint
  const pulls = []
  if (values.pull) {
    const published = other ? [initial, other] : [initial]
    const status = await post(issuerEndpoint, '/check', metadataReader, { record_ids: published.map(({ record_id }) => record_id) })
    assert.equal(status.status, 200)
    assert.deepEqual(responseObject(await status.text()).map(({ record_id, status }) => ({ record_id, status })),
      published.map(({ record_id }) => ({ record_id, status: 'available' })))
    await assertServedBundle(post, issuerEndpoint, readIssuer, initial.record_id, 0, initial.bundle)
    await assertServedBundle(post, issuerEndpoint, readIssuer, initial.record_id, 1, null)
    await assertServedBundle(post, issuerEndpoint, metadataReader, initial.record_id, 0, null)
    if (other) await assertServedBundle(post, issuerEndpoint, readIssuer, other.record_id, 0, null)
  }

  const witnesses = []
  const deliveryRequests = [0, 0, 0, 0]
  const auditRequests = [0, 0, 0, 0]
  const auditOverrides = new Map()
  let pauseDelivery = false
  for (let index = 1; index <= 4; index++) {
    const keyFile = 'witness-' + index + '.pem'
    const keys = await saveKeyPair(keyFile)
    const reader = hiddenToken()
    const writer = hiddenToken()
    const exchange = testExchange ? hiddenToken() : undefined
    const service = await startService('witness-' + index + '.json', { role: 'witness', port: 0,
      database: 'witness-' + index + '.sqlite', signingKeyFile: keyFile, issuers: { [issuer]: 'issuer-public.pem' },
      ...(exchange ? { exchangeTokenEnv: 'PILOT_EXCHANGE' } : {}),
      readTokenEnv: 'PORTABLE_PILOT_WITNESS_READ', checkpointTokenEnv: 'PORTABLE_PILOT_WITNESS_WRITE' },
    { ...(exchange ? { PILOT_EXCHANGE: exchange } : {}), PORTABLE_PILOT_WITNESS_READ: reader, PORTABLE_PILOT_WITNESS_WRITE: writer })
    const proxy = tls ? await openProxy(service.endpoint, values.follow ? { respond(incoming) {
      if (incoming.url !== '/checkpoint' || incoming.headers.authorization !== 'Bearer ' + writer) return undefined
      deliveryRequests[index - 1]++
      return pauseDelivery && index > 2 ? { error: 'checkpoint_delivery_paused' } : undefined
    } } : undefined) : undefined
    const audit = values.repair ? await openProxy(service.endpoint, { respond(incoming) {
      if (incoming.url !== '/check' || incoming.headers.authorization !== 'Bearer ' + reader) return undefined
      auditRequests[index - 1]++
      return auditOverrides.get(index - 1)
    } }) : undefined
    const publicKeyFile = 'witness-' + index + '-public.pem'
    if (audit || exchange) await writeFile(join(directory, publicKeyFile), publicPem(keys.publicKey))
    witnesses.push({ keys, reader, writer, exchange, service, proxy, audit, publicKeyFile, endpoint: proxy?.endpoint ?? service.endpoint })
  }
  assert.equal(new Set([serving.pid, ...witnesses.map(({ service }) => service.pid), process.pid]).size, 6)

  let receiptTrial
  if (values['operator-receipts']) {
    const bearerEnvironment = { UAM_RECEIPT_ISSUER: readIssuer }
    const members = witnesses.map(({ endpoint, reader }, index) => {
      const bearer_env = 'UAM_RECEIPT_WITNESS_' + index
      bearerEnvironment[bearer_env] = reader
      return { endpoint: endpoint + '/check', bearer_env }
    })
    const kit = values['operator-receipt-kit'] ? resolve(values['operator-receipt-kit']) : undefined
    receiptTrial = await openOperatorReceiptTrial({ cwd: join(directory, 'operator-receipts'), tls, assertPublic,
      kit, initial: { bundle: initial.bundle, revision: 1 }, inheritedEnvironment, bearerEnvironment,
      pins: { issuer: publicWire(signer.publicKey), issuer_name: issuer,
        witnesses: witnesses.map(({ keys }) => publicWire(keys.publicKey)), min_approval: 3, record_id: initial.record_id,
        receiver_sha256: createHash('sha256').update(await readFile(installation.script)).digest('hex') },
      services: { issuer: { endpoint: issuerEndpoint + '/bundle', bearer_env: 'UAM_RECEIPT_ISSUER' }, witnesses: members } })
    resources.push(receiptTrial)
  }

  const followConfig = join(directory, 'issuer-follow.json')
  const publicationState = 'publication.sqlite'
  const followerEnvironment = { ...tlsEnvironment, PORTABLE_PILOT_SOURCE_TOKEN: sourceToken }
  if (values.follow) {
    const destinations = witnesses.map(({ endpoint, writer, audit, reader, publicKeyFile }, index) => {
      const tokenEnv = 'PORTABLE_PILOT_DELIVERY_TOKEN_' + index
      followerEnvironment[tokenEnv] = writer
      const destination = { endpoint: endpoint + '/checkpoint', tokenEnv }
      if (audit) {
        const tokenEnv = 'PORTABLE_PILOT_AUDIT_TOKEN_' + index
        followerEnvironment[tokenEnv] = reader
        destination.audit = { endpoint: audit.endpoint + '/check', tokenEnv, publicKeyFile }
      }
      return destination
    })
    await writeFile(followConfig, JSON.stringify({ ...issuerConfig, signingKeyFile: 'issuer.pem', publication: {
      stateFile: publicationState, sourceRecordIds: [source.id], pollIntervalMs: 100, witnesses: destinations,
      ...(values.repair ? { witnessAuditIntervalMs: 1000 } : {}),
    } }))
  }

  let recordId = initial?.record_id
  let previous
  let current
  let follower
  let deliveryRestart
  let importRequests = 0
  let graph
  const graphSessions = new Set()
  const graphAnswers = []
  const receiverRequest = (operation, bundle, file = storeFile) => ({
    operation, file, issuer: { name: issuer, endpoint: issuerEndpoint,
      bearer: readIssuer, public_key: publicWire(signer.publicKey), ...(values.pull ? { pull: true } : {}) },
    publishers: [{ endpoint: publisherEndpoint, space_id: fixture.space, bearer: fixture.clients.claude.token }],
    revision_witnesses: { members: witnesses.map(({ endpoint, reader, keys }) => ({ endpoint: endpoint + '/check',
      bearer: reader, public_key: publicWire(keys.publicKey) })), max_faults: 1 },
    record_ids: [recordId], ...(bundle ? { bundle } : {}),
  })
  const invoke = (operation, bundle, { trusted = true, file = storeFile } = {}) => {
    if (operation === 'import' && file === storeFile) importRequests++
    return runTrialAdapter(adapter, adapterArgs,
      receiverRequest(operation, bundle, file), { cwd: installation?.root, tlsCaFile: trusted ? tls?.caFile : undefined }).then((result) => {
      assertPublic(JSON.stringify(result))
      return result
    })
  }

  const witnessStatuses = () => Promise.all(witnesses.map((witness) => witnessStatus(post, witness, recordId, fingerprint)))
  const exchange = async (recordIds, { absent = -1, complete = true, duringFollow } = {}) => {
    const environment = { ...tlsEnvironment }
    const peers = witnesses.map(({ endpoint, exchange, publicKeyFile }, index) => {
      const tokenEnv = 'PILOT_PEER_' + index
      environment[tokenEnv] = index === absent ? hiddenToken() : exchange
      return { endpoint, tokenEnv, publicKeyFile }
    })
    const path = join(directory, 'exchange.json')
    await writeFile(path, JSON.stringify({ role: 'exchange', issuer, publicKeyFile: 'issuer-public.pem', recordIds,
      witnesses: peers, pollIntervalMs: 1000 }))
    const running = launch([duringFollow ? 'follow' : 'exchange', path], environment)
    try {
      if (duringFollow) {
        const ready = responseObject(await within(running.first, 'The exchange monitor did not start.'))
        assert.equal(ready.complete, true)
        assert.equal(ready.submissions, 0)
        await duringFollow()
        await until(() => running.output().split('\n').some((line) => {
          const report = responseObject(line)
          return report.complete && report.submissions === 1 && report.disputes[0].confirmed === 4
        }), 'The exchange monitor did not restore the missing conflict.')
        return
      }
      assert.equal(await within(running.exited, 'The witness comparison did not finish.'), complete ? 0 : 2)
      const report = responseObject(running.output())
      assert.equal(report.complete, complete)
      return report
    } finally {
      await running.close()
    }
  }

  async function splitWitnesses(artifact, proof) {
    const revision = artifact.revision
    const quiet = await exchange([recordId])
    assert.deepEqual(quiet, { reachable: 4, proofRequests: 0, submissions: 0, disputes: [], complete: true })
    const differing = signDerived({ ...proof, record: { ...proof.record, markdown: 'Competing guidance at the same revision.' } },
      signer.privateKey)
    const commitment = derivedCommitment(verifyDerived(differing, signer.publicKey))
    assert.notEqual(commitment, derivedCommitment(proof))
    const sibling = other.record_id
    const recordIds = [recordId, sibling]
    const competing = signRevisionCheckpoint({ issuer, records: [{ record_id: recordId, revision, commitment },
      ...verifyRevisionCheckpoint(other.checkpoint, signer.publicKey).records] }, signer.privateKey)
    const last = witnesses[3]
    last.service = await last.service.restart({ database: 'alternative.sqlite' })
    const accepted = await post(last.endpoint, '/checkpoint', last.writer, competing)
    assert.deepEqual(responseObject(await accepted.text()), { accepted: 2 })
    assert.deepEqual((await witnessStatuses()).map((row) => row.commitment),
      [derivedCommitment(proof), derivedCommitment(proof), derivedCommitment(proof), commitment])
    assert.deepEqual(await invoke('recall'), exactCopy(proof.record))
    const scope = { issuer, issuer_key: fingerprint, record_ids: recordIds }
    const claim = { record_id: recordId, revision }
    const first = witnesses[0]
    const submit = (checkpoints, token = first.exchange) => post(first.endpoint, '/conflict', token, { ...scope, claims: [claim], checkpoints })
    const pair = [artifact.checkpoint, competing]
    await rejected(await post(last.endpoint, '/evidence', last.reader, { ...scope, ...claim }), 401)
    await rejected(await post(last.endpoint, '/checkpoint', last.exchange, competing), 401)
    await rejected(await submit(pair, first.writer), 401)
    await rejected(await submit([artifact.checkpoint, artifact.checkpoint]), 400)
    await rejected(await submit([artifact.checkpoint, initial.checkpoint]), 400)
    await rejected(await submit([artifact.checkpoint, { ...competing, signature: randomBytes(64).toString('base64url') }]), 400)
    const narrow = await post(last.endpoint, '/evidence', last.exchange, { ...scope, record_ids: [recordId], ...claim })
    assert.equal(narrow.status, 200)
    assert.deepEqual(responseObject(await narrow.text()), [])
    const restricted = await exchange([recordId], { complete: false })
    assert.equal(restricted.submissions, 0)
    assert.equal(restricted.disputes[0].proven, false)
    assert.deepEqual(await invoke('recall'), exactCopy(proof.record))
    const partial = await exchange(recordIds, { absent: 0, complete: false })
    assert.equal(partial.disputes[0].proven, true)
    assert.equal(partial.disputes[0].confirmed, 3)
    assert.deepEqual((await witnessStatuses()).map((row) => row.conflict), [false, true, true, true])
    assertWithheld(await invoke('recall'), recordId)
    for (const witness of witnesses) witness.service = await witness.service.restart()
    const resumed = await exchange(recordIds)
    assert.equal(resumed.submissions, 1)
    assert.equal(resumed.disputes[0].confirmed, 4)
    assert.deepEqual((await witnessStatuses()).map((row) => row.conflict), [true, true, true, true])
    assertWithheld(await invoke('recall'), recordId)
    const fresh = join(installation.data, 'conflict.sqlite')
    assertWithheld(await invoke('import', artifact.bundle, { file: fresh }), recordId)
    const replay = await exchange(recordIds)
    assert.equal(replay.submissions, 0)
    assert.equal(replay.proofRequests, 0)
    await exchange(recordIds, { duringFollow: async () => {
      first.service = await first.service.restart({ database: 'empty-replacement.sqlite' })
    } })
    assert.deepEqual((await witnessStatuses()).map((row) => row.conflict), [true, true, true, true])
    const siblingRows = await Promise.all(witnesses.map((peer) => witnessStatus(post, peer, sibling, fingerprint)))
    assert.deepEqual(siblingRows.map((row) => row.revision), [null, null, null, 1])
    evidence.exchange = { split: [3, 1], admittedBeforeExchange: true, limitedScopeSubmissions: restricted.submissions,
      partialConfirmations: partial.disputes[0].confirmed, resumedSubmissions: resumed.submissions,
      confirmed: resumed.disputes[0].confirmed, automaticallyRestored: true, existingAndFreshWithheld: true, unrelatedRowsPreserved: true }
  }

  const waitForWitnesses = (proof) => until(async () => {
    const states = await witnessStatuses()
    return states.every(({ revision, commitment, conflict }) =>
      revision === proof.record.revision && commitment === derivedCommitment(proof) && !conflict)
  }, 'The publication follower did not deliver the checkpoint to every witness.')
  const followedArtifact = (afterRevision) => until(async () => {
    const bundle = await servedBundle(post, issuerEndpoint, readIssuer, recordId, afterRevision)
    if (bundle === null) return undefined
    const proof = verifyDerived(bundle, signer.publicKey)
    assert.equal(proof?.record.id, recordId)
    return { bundle, record_id: proof.record.id, revision: proof.record.revision }
  }, 'The source edit did not produce a new signed bundle through the follower.')

  for (const [index, phase] of phases.entries()) {
    const deliveryBeforeEdit = [...deliveryRequests]
    let staleRecall = null
    if (values.follow && index === 1) pauseDelivery = true
    if (receiptTrial && index === 2) await follower.close()
    if (index) {
      await sourceCall('update_memory', { record_id: source.id, expected_revision: index,
        patch: { markdown: phase.markdown, sources: phase.sources } })
      if (receiptTrial && index === 2) {
        staleRecall = await invoke('recall')
        assertWithheld(staleRecall, recordId)
        follower = await startFollower(followConfig, followerEnvironment)
      }
      if (!values.follow) {
        assertWithheld(await invoke('recall'), recordId)
        if (values.pull) await assertServedBundle(post, issuerEndpoint, readIssuer, recordId, 0, null)
      }
    }
    const artifact = index === 0 && initial ? initial : values.follow
      ? await followedArtifact(index) : await manualPublish(source.id)
    recordId ??= artifact.record_id
    assert.equal(artifact.record_id, recordId)
    const proof = verifyDerived(artifact.bundle, signer.publicKey)
    assert.equal(proof?.issuer, issuer)
    assert.equal(proof.record.id, recordId)
    assert.equal(artifact.revision, index + 1)
    assert.equal(proof.record.revision, artifact.revision)
    assert.equal(proof.record.markdown, phase.markdown)
    assert.equal(proof.receipts.length, 1)
    assert.equal(proof.receipts[0].endpoint, publisherEndpoint)
    assert.equal(proof.receipts[0].record_id, source.id)
    assert.equal(proof.receipts[0].revision, index + 1)
    if (artifact.checkpoint) {
      const checkpoint = verifyRevisionCheckpoint(artifact.checkpoint, signer.publicKey)
      assert.equal(checkpoint?.issuer, issuer)
      assert.equal(checkpoint.issuer_key, fingerprint)
      assert.deepEqual(checkpoint.records, [{ record_id: recordId, revision: artifact.revision, commitment: derivedCommitment(proof) }])
    }

    if (index === 0) {
      const [witness] = witnesses
      const invalidSignature = randomBytes(64).toString('base64url')
      await rejected(await post(witness.endpoint, '/checkpoint', witness.writer,
        { ...artifact.checkpoint, signature: invalidSignature }), 400)
      await rejected(await post(witness.endpoint, '/checkpoint', witness.reader, artifact.checkpoint), 401)
      await rejected(await post(witness.endpoint, '/check', witness.writer,
        { issuer, issuer_key: fingerprint, nonce: randomBytes(16).toString('hex'), record_ids: [recordId] }), 401)
      await rejected(await post(issuerEndpoint, '/check', witness.reader, { record_ids: [recordId] }), 401)
      await witnessProof(post, witness, recordId, fingerprint)
      evidence.rejected = { invalidSignature: true, readGrantAsWriter: true, writeGrantAsReader: true, otherServiceGrant: true }
    }

    const pullingReplacement = values.pull && index > 0
    if (values.follow) {
      if (index === 0) {
        assertWithheld(await invoke('recall'), recordId)
        follower = await startFollower(followConfig, followerEnvironment)
      }
      if (index === 1) {
        await until(() => deliveryRequests.slice(2).every((count, offset) => count - deliveryBeforeEdit[offset + 2] >= 2),
          'The follower did not retry both paused witness destinations.')
        const status = await witnessStatuses()
        assert.deepEqual(status.map(({ revision }) => revision), [2, 2, 1, 1])
        assert.deepEqual(status.map(({ commitment }) => commitment), [proof, proof, current, current].map(derivedCommitment))
        if (graph) await graph.observe(null)
        staleRecall = await invoke('recall')
        assertWithheld(staleRecall, recordId)
        await follower.close()
        assert.ok((await stat(join(directory, publicationState))).isFile())
        const beforeRestart = [...deliveryRequests]
        const oldPid = follower.pid
        pauseDelivery = false
        follower = await startFollower(followConfig, followerEnvironment)
        assert.notEqual(follower.pid, oldPid)
        await waitForWitnesses(proof)
        assert.deepEqual(deliveryRequests.slice(0, 2), beforeRestart.slice(0, 2), 'The follower resent a checkpoint after recording its acknowledgment.')
        const resumedAttempts = deliveryRequests.slice(2).map((count, offset) => count - beforeRestart[offset + 2])
        assert.ok(resumedAttempts.every((count) => count > 0))
        deliveryRestart = { sameStateFile: true, preRestartWitnessRevisions: status.map(({ revision }) => revision),
          pausedAttempts: beforeRestart.slice(2).map((count, offset) => count - deliveryBeforeEdit[offset + 2]),
          resumedAttempts, priorAcknowledgmentsResent: 0, recallWithheldWithoutQuorum: true }
      } else {
        await waitForWitnesses(proof)
      }
    } else {
      assertWithheld(values.pull ? await invoke('recall') : await invoke('import', artifact.bundle), recordId)
      for (const [slot, witness] of witnesses.entries()) {
        const posted = await post(witness.endpoint, '/checkpoint', witness.writer, artifact.checkpoint)
        assert.ok(posted.ok, 'The hosted witness rejected a signed checkpoint.')
        assertPublic(await posted.text())
        await witnessProof(post, witness, recordId, fingerprint, proof)
        if (!values.pull && index === 0 && slot === 1) assertWithheld(await invoke('import', artifact.bundle), recordId)
        if (!values.pull && index === 0 && slot === 2) assert.deepEqual(await invoke('import', artifact.bundle), exactCopy(proof.record))
      }
    }
    if (previous && !values.follow) {
      if (!values.pull) assertWithheld(await invoke('import', previous.bundle), recordId)
      for (const witness of witnesses) {
        const replay = await post(witness.endpoint, '/checkpoint', witness.writer, previous.checkpoint)
        assertPublic(await replay.text())
        await witnessProof(post, witness, recordId, fingerprint, proof)
      }
      evidence.corrections.push({ before: previous.revision, after: artifact.revision, staleRecallWithheld: true,
        ...(values.pull ? { recallBeforeWitnessUpdatesWithheld: true } : { staleBundleWithheld: true }), staleCheckpointCannotRewind: true })
    }
    if (previous && values.follow) evidence.corrections.push({ before: previous.revision, after: artifact.revision, sourceEditTriggeredPublication: true })
    if (pullingReplacement) {
      const pull = { before: previous.revision, after: artifact.revision }
      if (issuerProxy && !values.follow) {
        const beforeSubstitution = bundleRequests
        substitutedResponse = { bundle: index === 1 ? previous.bundle : { ...artifact.bundle, signature: randomBytes(64).toString('base64url') } }
        try {
          assertWithheld(await invoke('recall'), recordId)
          assert.ok(bundleRequests > beforeSubstitution, 'The adapter did not fetch the substituted bundle.')
        } finally {
          substitutedResponse = undefined
        }
        pull.rejectedResponse = index === 1 ? 'older-signed-bundle' : 'tampered-signature'
      }
      if (graph) await graph.observe(proof.record)
      const beforePull = bundleRequests
      assert.deepEqual(await invoke('recall'), exactCopy(proof.record))
      if (issuerProxy) {
        pull.bundleRequests = bundleRequests - beforePull
        if (graph) assert.equal(pull.bundleRequests, 0, 'The graph trial did not pick up the correction before foreground recall.')
        else assert.ok(pull.bundleRequests > 0, 'The replacement recall did not fetch a bundle from the issuer.')
      }
      pulls.push(pull)
    } else {
      assert.deepEqual(await invoke('import', artifact.bundle), exactCopy(proof.record))
      if (testGraph) {
        const { startGraphTrial } = await import('../integrations/mcp-memory/trial.mjs')
        graph = await startGraphTrial({ directory, storeRoot: installation.data, request: receiverRequest('recall'),
          historyProbe, initialBundle: artifact.bundle, boundedSearch: values['bounded-search'], portableText: values['portable-text'], original: values['plain-copies'] ? proof.record.markdown : undefined,
          env: { ...inheritedEnvironment, ...tlsEnvironment }, until, assertPublic })
        resources.push(graph)
        await graph.observe(proof.record)
      }
    }
    if (historyProbe) {
      const head = { record_id: recordId, revision: artifact.revision, commitment: derivedCommitment(proof) }
      for (const token of [metadataReader, bundleReader, readIssuer]) {
        const reply = await post(issuerEndpoint, '/history', token, { records: [head] })
        assert.equal(reply.status, 200)
        const { histories } = responseObject(await reply.text())
        if (token !== readIssuer) {
          assert.equal(histories, null)
          continue
        }
        assert.equal(histories.length, 1)
        const [history] = histories
        const payload = JSON.parse(Buffer.from(history.payload, 'base64url'))
        assert.equal(payload.prior.length, index)
        assert.ok(payload.prior.every(([revision, exact, portable], i) =>
          revision === i + 1 && /^[a-f0-9]{64}$/u.test(exact) && /^[a-f0-9]{64}$/u.test(portable)))
        assert.ok(!JSON.stringify(payload).includes('cookies'))
        historyProbe.signed.push(history)
      }
    }
    if (graph && client) {
      const model = await runClaudeMemorySearch({ directory, prompt: cookiesPrompt, graphFile: graph.file, searchServer: graph.searchServer,
        responseFields: ['14', '15', '16', 'verification'] })
      assert.ok(model.session && !graphSessions.has(model.session))
      graphSessions.add(model.session)
      const raw = model.answer.trim()
      assertPublic(raw)
      const exact = raw.replace(/^\x60{3}(?:json)?\s*\n([\s\S]*?)\n\x60{3}$/iu, '$1')
      try {
        const answer = responseObject(exact)
        assert.deepEqual(answer, model.structured)
        assert.deepEqual(answer, phase.answer)
        graphAnswers.push({ revision: proof.record.revision, searches: model.searches, answer })
      } catch (error) {
        evidence.graphFailure = { revision: proof.record.revision, searches: model.searches,
          containedCurrentCode: raw.includes(phase.answer.verification),
          containedPriorCode: phases.slice(0, index).some(({ answer }) => raw.includes(answer.verification)),
          response: raw.slice(0, 1024) }
        throw error
      }
    }
    const beforeQuiet = bundleRequests
    const recall = await invoke('recall')
    assert.deepEqual(recall, exactCopy(proof.record))
    if (values.pull && issuerProxy) assert.equal(bundleRequests, beforeQuiet, 'A quiet recall fetched another bundle.')
    if (receiptTrial) await receiptTrial.capture({ recall, staleRecall, applicability: phase.answer, bundle: artifact.bundle,
      sourceRevision: proof.receipts[0].revision, commitment: derivedCommitment(proof) })
    if (testExchange && index === 2) {
      const recovered = await exchange([recordId])
      assert.deepEqual(recovered.disputes, [])
      evidence.exchange.recoveredRevision = proof.record.revision
    }
    evidence.revisions.push({ revision: artifact.revision, digest: derivedCommitment(proof) })
    previous = artifact
    current = proof

    if (index === 1) {
      serving = await serving.restart()
      for (const witness of witnesses) witness.service = await witness.service.restart()
      if (values.follow) await assertServedBundle(post, issuerEndpoint, readIssuer, recordId, index, artifact.bundle)
      else assert.deepEqual(await manualPublish(source.id), artifact)
      assert.deepEqual(await invoke('recall'), exactCopy(proof.record))
      for (const witness of witnesses) await witnessProof(post, witness, recordId, fingerprint, proof)
      if (testExchange) await splitWitnesses(artifact, proof)
      evidence.restarted = { issuer: true, witnesses: witnesses.length, sameStore: true,
        ...(values.follow ? { servedBundleIdentical: true } : { publicationReplayIdentical: true }) }
    }
  }
  if (graph) {
    evidence.memoryGraph = await graph.finish()
    if (historyProbe) {
      const requests = evidence.revisions.map(({revision, digest}) => JSON.stringify({ records: [{ record_id: recordId, revision, commitment: digest }] }))
      assert.ok(historyProbe.calls.length >= 9 && historyProbe.calls.every((call) => requests.includes(call)))
      evidence.memoryGraph.historyRequests = { total: historyProbe.calls.length, onlyApprovedHeads: true, bundleOnlyDenied: true }
    }
    if (client) evidence.memoryGraph.direct = { client, sessions: graphSessions.size, answers: graphAnswers }
  }
  if (receiptTrial) evidence.operatorReceipts = await receiptTrial.verify()
  if (values.pull) {
    const beforeUnimported = bundleRequests
    assertWithheld(await invoke('recall', undefined, { file: join(installation?.data ?? directory, 'unimported.sqlite') }), recordId)
    if (issuerProxy) assert.equal(bundleRequests, beforeUnimported, 'A recall fetched a bundle for a record never imported into the store.')
    evidence.pull = { bootstrapRevision: initial.revision, replacements: pulls, bundleScope: { metadataReaderDenied: true,
      matchingRevisionReturnedNull: true, ...(!values.follow ? { unsharedExistingRecordDenied: true, staleSourceReturnedNull: true } : {}) }, unimportedWithheld: true,
      ...(issuerProxy ? { quietRecallBundleRequests: 0, unimportedBundleRequests: 0 } : {}) }
  }
  if (values.repair) {
    const revision = current.record.revision
    const stateFile = join(directory, publicationState)
    const settled = await until(() => {
      const state = publicationSnapshot(stateFile, source.id)
      return state?.revision === revision && state.requested === state.completed && state.acknowledged === witnesses.length ? state : undefined
    }, 'The follower did not durably acknowledge every checkpoint before witness replacement.')
    const lost = [2, 3]
    const originals = lost.map((index) => witnesses[index].service)
    const hashOriginal = async (index) => createHash('sha256')
      .update(await readFile(join(directory, 'witness-' + (index + 1) + '.sqlite'))).digest('hex')
    const originalHashes = await Promise.all(lost.map(hashOriginal))
    assert.deepEqual((await witnessStatuses()).map((status) => status.revision), [revision, revision, revision, revision])
    const deliveriesBeforeLoss = [...deliveryRequests]

    for (const index of lost) auditOverrides.set(index, { error: 'audit_paused_for_replacement' })
    for (const [position, index] of lost.entries()) {
      const replacement = await originals[position].restart({ database: 'repair-witness-' + (index + 1) + '.sqlite' })
      assert.notEqual(replacement.pid, originals[position].pid)
      witnesses[index].service = replacement
    }
    const beforeRepair = (await witnessStatuses()).map((status) => status.revision)
    assert.deepEqual(beforeRepair, [revision, revision, null, null])
    const withheld = await invoke('recall')
    assertWithheld(withheld, recordId)
    assert.equal(withheld.complete, false)

    for (const index of lost) {
      const { signed, record } = await witnessedReply(post, witnesses[index], recordId, fingerprint)
      assert.equal(record.revision, null)
      auditOverrides.set(index, signed)
    }
    const beforeReplays = [...auditRequests]
    await until(() => lost.every((index) => auditRequests[index] - beforeReplays[index] >= 2),
      'The witness auditor did not receive the replayed nonce replies.')
    assert.deepEqual(deliveryRequests, deliveriesBeforeLoss, 'A replayed witness audit caused a checkpoint POST.')
    assert.deepEqual(publicationSnapshot(stateFile, source.id), settled)
    assert.deepEqual((await witnessStatuses()).map((status) => status.revision), beforeRepair)
    const replayedAuditRequests = lost.map((index) => auditRequests[index] - beforeReplays[index])

    const beforeAuthenticAudits = [...auditRequests]
    for (const index of lost) auditOverrides.delete(index)
    await waitForWitnesses(current)
    await until(() => publicationSnapshot(stateFile, source.id)?.acknowledged === witnesses.length,
      'The follower did not durably acknowledge the repaired witnesses.')
    const repairPosts = deliveryRequests.map((count, index) => count - deliveriesBeforeLoss[index])
    assert.deepEqual(repairPosts, [0, 0, 1, 1], 'Repair did not target only the two witnesses that lost their databases.')
    const authenticatedAuditRequests = lost.map((index) => auditRequests[index] - beforeAuthenticAudits[index])
    assert.ok(authenticatedAuditRequests.every((count) => count > 0))
    assert.deepEqual(publicationSnapshot(stateFile, source.id), settled)
    assert.deepEqual(await Promise.all(lost.map(hashOriginal)), originalHashes)
    await assertServedBundle(post, issuerEndpoint, readIssuer, recordId, revision - 1, previous.bundle)
    await assertServedBundle(post, issuerEndpoint, readIssuer, recordId, revision, null)
    const sourceState = await sourceCall('check_memory_revisions', { space_id: fixture.space, record_ids: [source.id] })
    assert.deepEqual(sourceState.records, [{ record_id: source.id, status: 'available', revision }])
    const beforeRecoveredRecall = bundleRequests
    assert.deepEqual(await invoke('recall'), exactCopy(current.record))
    assert.equal(bundleRequests, beforeRecoveredRecall, 'The repaired store fetched a replacement for its existing revision.')
    evidence.repair = { sourceRevision: revision, publishedRevision: settled.revision, beforeRepair,
      acknowledgedBeforeAndAfter: settled.acknowledged, replayedAuditRequests, authenticatedAuditRequests,
      replayedNonceRejected: true, repairPosts, originalsPreserved: true, sameEndpointsAndKeys: true,
      recallWithheldBeforeRepair: true, sameStoreRecallRestored: true, issuerBundleUnchanged: true }
  }
  if (values.follow) {
    await follower.close()
    assert.equal(manualPublications, 1, 'Following requires only the initial manual publication.')
    evidence.follow = { manualPublications, automaticallyPublished: pulls.map(({ after }) => after), deliveryRestart }
  }
  if (tls) {
    const witnessProxies = witnesses.map(({ proxy }) => proxy)
    const proxies = [publisherProxy, issuerProxy, ...witnessProxies]
    const trustedTraffic = proxies.map(proxyTraffic)
    const untrusted = await invoke('recall', undefined, { trusted: false })
    assertWithheld(untrusted, recordId)
    assert.equal(untrusted.complete, false)
    assert.deepEqual(proxies.map(({ requests }) => requests), trustedTraffic.map(({ requests }) => requests),
      'A request crossed the certificate validation boundary.')
    const untrustedWitnessConnections = witnessProxies.map(({ tlsConnections }, index) => tlsConnections - trustedTraffic[index + 2].tlsConnections)
    assert.ok(untrustedWitnessConnections.every((connections) => connections > 0), 'The untrusted child did not reach every witness TLS endpoint.')
    const certificateError = await untrustedTlsError(witnesses[0].endpoint)
    assert.ok(['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT']
      .includes(certificateError), 'The certificate probe did not fail due to missing trust.')
    assert.deepEqual(await invoke('recall'), exactCopy(current.record))

    const trap = await openProxy(publisher.endpoint)
    redirectTarget = new URL('/mcp', trap.endpoint).href
    const redirectsBeforeRecall = redirectReplies
    try {
      const redirected = await invoke('recall')
      assertWithheld(redirected, recordId)
      assert.equal(redirected.complete, false)
      assert.ok(redirectReplies > redirectsBeforeRecall, 'The adapter did not receive the source HTTPS redirect.')
      const response = await post(publisherProxy.endpoint, '/mcp', fixture.clients.claude.token, {})
      assert.equal(response.status, 307)
      await response.text()
      assert.equal(trap.requests, 0, 'A client followed the source redirect to the trap.')
      assert.equal(trap.tlsConnections, 0, 'A client connected to the redirect trap.')
    } finally {
      redirectTarget = undefined
    }
    assert.deepEqual(await invoke('recall'), exactCopy(current.record))
    evidence.https = { publisher: proxyTraffic(publisherProxy), issuer: proxyTraffic(issuerProxy), witnesses: witnessProxies.map(proxyTraffic),
      untrusted: { certificateError, httpRequests: 0, witnessConnections: untrustedWitnessConnections, withheld: true },
      redirect: { status: 307, responses: redirectReplies, trapRequests: trap.requests, trapConnections: trap.tlsConnections, withheld: true },
      trustedRecallRestored: true }
    if (installation) {
      const beforeEscape = proxies.map(({ requests }) => requests)
      const outOfRoot = { file: join(installation.root, 'outside.sqlite') }
      const escaped = values.pull ? await invoke('recall', undefined, outOfRoot) : await invoke('import', previous.bundle, outOfRoot)
      assertWithheld(escaped, recordId)
      assert.equal(escaped.complete, false)
      assert.deepEqual(proxies.map(({ requests }) => requests), beforeEscape, 'The rejected store escape reached a hosted service.')
      assert.deepEqual((await readdir(installation.root)).sort(), ['bin', 'data'])
      assert.deepEqual(await readdir(installation.bin), [installation.filename])
      assert.ok((await stat(storeFile)).isFile(), 'The installed adapter did not persist its configured database.')
      assert.deepEqual(await invoke('recall'), exactCopy(current.record))
      evidence.adapterInstallation = { moduleSha256: createHash('sha256').update(await readFile(installation.script)).digest('hex'),
        standaloneModule: true, explicitStoreRoot: true, adjacentGenerated: false, sameDatabaseReopened: true,
        ...(values.pull ? { outOfRootRecallWithheld: true } : { outOfRootImportWithheld: true }), outOfRootFileCreated: false, outOfRootHttpRequests: 0 }
    }
  }
  if (client && !graph) {
    let observed = false
    const recipient = await openPortableRecipient(new Map([[client, async () => {
      const recall = await invoke('recall')
      assert.deepEqual(recall, exactCopy(current.record))
      observed = true
      return recall
    }]]))
    resources.push(recipient)
    confidential.push(recipient.token(client))
    const model = await runPortableAgent(client, { endpoint: recipient.url(client), token: recipient.token(client),
      directory, prompt: cookiesPrompt, codexHome: values['codex-home'] })
    assert.ok(model.exitCode === 0 && model.session && observed, 'The fresh agent did not read the hosted correction.')
    const answer = responseObject(model.answer.trim().replace(/^\x60{3}(?:json)?\s*\n([\s\S]*?)\n\x60{3}$/iu, '$1'))
    assert.deepEqual(answer, phases.at(-1).answer)
    evidence.agent = { client, receivedRevision: current.record.revision, answer }
  }
  if (values.pull) {
    assert.equal(importRequests, 1, 'Automatic correction must follow exactly one bootstrap import.')
    evidence.pull.importRequests = importRequests
  }
  Object.assign(evidence, { passed: true, witnessProcesses: witnesses.length, approvalsRequired: 3,
    insufficientWitnessesWithheld: true, issuerServerDidNotRequireSigningKey: true, processOutputChecked: true })
} finally {
  const cleaned = await Promise.allSettled(resources.reverse().map((resource) => resource.close()))
  if (cleaned.some(({ status }) => status !== 'fulfilled') && evidence.passed) {
    evidence.passed = false
    evidence.cleanupFailed = true
  }
  const file = join(directory, 'evidence.json')
  const summary = JSON.stringify(evidence, null, 2)
  assertPublic(summary)
  await writeFile(file, summary + '\n')
  console.log(JSON.stringify({ evidence: file, ...evidence }))
  assert.ok(!evidence.cleanupFailed, 'A hosted trial resource did not shut down cleanly.')
}
