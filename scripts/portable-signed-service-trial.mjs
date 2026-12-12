import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { request as httpsRequest } from 'node:https'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { makeFixture } from './fixture.mjs'
import { derivedCommitment, issuerFingerprint, verifyDerived } from './portable-attestations.mjs'
import { portableAgentClients, runPortableAgent } from './portable-live-clients.mjs'
import { verifyRevisionCheckpoint, verifyRevisionWitness } from './portable-revision-proof.mjs'
import { createPortableTestTls } from './portable-test-tls.mjs'
import { runTrialAdapter } from './portable-trial-adapter.mjs'
import { callPortablePublisher, openPortablePublisher, openPortableRecipient } from './portable-trial-fixture.mjs'
import { cookiesCorrectionPhases, cookiesPrompt } from './portable-trial-guidance.mjs'

const { values } = parseArgs({ options: { bundle: { type: 'string', default: '.generated/build' },
  'adapter-command': { type: 'string' }, 'adapter-arg': { type: 'string', multiple: true },
  'live-agent': { type: 'string' }, 'codex-home': { type: 'string' }, https: { type: 'boolean' }, pull: { type: 'boolean' } } })
const client = values['live-agent']
assert.ok(values['adapter-command'] || !values['adapter-arg'], 'Use --adapter-command with --adapter-arg.')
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
    }, async restart() {
      await service.close()
      const next = await startService(filename, { ...config, port: Number(endpoint.port) }, environment)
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

async function witnessProof(post, witness, id, fingerprint, expected) {
  const nonce = randomBytes(16).toString('hex')
  const body = { issuer, issuer_key: fingerprint, nonce, record_ids: [id] }
  const response = await post(witness.endpoint, '/check', witness.reader, body)
  assert.equal(response.status, 200)
  const signed = responseObject(await response.text())
  const proof = verifyRevisionWitness(signed, witness.keys.publicKey)
  assert.equal(proof?.issuer, issuer)
  assert.equal(proof.issuer_key, fingerprint)
  assert.equal(proof.nonce, nonce)
  assert.deepEqual(proof.records, [{ record_id: id, revision: expected?.record.revision ?? null,
    commitment: expected ? derivedCommitment(expected) : null, conflict: false }])
}

async function rejected(response, status) {
  assert.equal(response.status, status, 'The hosted service did not reject an invalid request as expected.')
  assertPublic(await response.text())
}

async function assertServedBundle(post, endpoint, token, record_id, after_revision, bundle) {
  const reply = await post(endpoint, '/bundle', token, { record_id, after_revision })
  assert.equal(reply.status, 200)
  assert.deepEqual(responseObject(await reply.text()), { bundle })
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
  const publisher = await openPortablePublisher(values.bundle, fixture)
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
  const metadataReader = values.pull ? hiddenToken() : undefined
  const sourceToken = fixture.clients.codex.token
  confidential.push(sourceToken, fixture.clients.claude.token, fixture.clients.owner.token)
  const issuerEnvironment = { ...tlsEnvironment, PORTABLE_PILOT_SOURCE_TOKEN: sourceToken, PORTABLE_PILOT_ISSUER_TOKEN: readIssuer,
    ...(metadataReader ? { PORTABLE_PILOT_METADATA_TOKEN: metadataReader } : {}) }
  const issuerReader = { tokenEnv: 'PORTABLE_PILOT_ISSUER_TOKEN', principal: 'receiver-pilot' }
  const issuerConfig = { role: 'issuer', port: 0, database: 'issuer.sqlite',
    source: { endpoint: publisherEndpoint, spaceId: fixture.space, tokenEnv: 'PORTABLE_PILOT_SOURCE_TOKEN' },
    issuer, readers: [issuerReader] }
  const publishConfig = join(directory, 'issuer-publish.json')
  await writeFile(publishConfig, JSON.stringify({ ...issuerConfig, signingKeyFile: 'issuer.pem' }))
  let initial
  let other
  if (values.pull) {
    initial = await publish(publishConfig, source.id, issuerEnvironment)
    const unshared = await sourceCall('create_memory', { space_id: fixture.space, path: 'next/internal-example.md',
      title: 'Unshared publisher example', type: 'note', markdown: 'An unrelated note in the same issuer store.' })
    other = await publish(publishConfig, unshared.id, issuerEnvironment)
    assert.notEqual(other.record_id, initial.record_id)
    issuerConfig.readers = [{ ...issuerReader, bundleRecordIds: [initial.record_id] },
      { tokenEnv: 'PORTABLE_PILOT_METADATA_TOKEN', principal: 'metadata-only-pilot' }]
  }

  let serving = await startService('issuer.json', issuerConfig, issuerEnvironment)
  let bundleRequests = 0
  let substitutedResponse
  const issuerProxy = tls ? await openProxy(serving.endpoint, { respond(incoming) {
    if (incoming.url !== '/bundle' || incoming.headers.authorization !== 'Bearer ' + readIssuer) return undefined
    bundleRequests++
    return substitutedResponse
  } }) : undefined
  const issuerEndpoint = issuerProxy?.endpoint ?? serving.endpoint
  const pulls = []
  if (values.pull) {
    const status = await post(issuerEndpoint, '/check', metadataReader, { record_ids: [initial.record_id, other.record_id] })
    assert.equal(status.status, 200)
    assert.deepEqual(responseObject(await status.text()).map(({ record_id, status }) => ({ record_id, status })),
      [initial, other].map(({ record_id }) => ({ record_id, status: 'available' })))
    await assertServedBundle(post, issuerEndpoint, readIssuer, initial.record_id, 0, initial.bundle)
    await assertServedBundle(post, issuerEndpoint, readIssuer, initial.record_id, 1, null)
    await assertServedBundle(post, issuerEndpoint, metadataReader, initial.record_id, 0, null)
    await assertServedBundle(post, issuerEndpoint, readIssuer, other.record_id, 0, null)
  }

  const witnesses = []
  for (let index = 1; index <= 4; index++) {
    const keyFile = 'witness-' + index + '.pem'
    const keys = await saveKeyPair(keyFile)
    const reader = hiddenToken()
    const writer = hiddenToken()
    const service = await startService('witness-' + index + '.json', { role: 'witness', port: 0,
      database: 'witness-' + index + '.sqlite', signingKeyFile: keyFile, issuers: { [issuer]: 'issuer-public.pem' },
      readTokenEnv: 'PORTABLE_PILOT_WITNESS_READ', checkpointTokenEnv: 'PORTABLE_PILOT_WITNESS_WRITE' },
    { PORTABLE_PILOT_WITNESS_READ: reader, PORTABLE_PILOT_WITNESS_WRITE: writer })
    const proxy = tls ? await openProxy(service.endpoint) : undefined
    witnesses.push({ keys, reader, writer, service, proxy, endpoint: proxy?.endpoint ?? service.endpoint })
  }
  assert.equal(new Set([serving.pid, ...witnesses.map(({ service }) => service.pid), process.pid]).size, 6)

  let recordId = initial?.record_id
  let previous
  let current
  let importRequests = 0
  const invoke = (operation, bundle, { trusted = true, file = storeFile } = {}) => {
    if (operation === 'import') importRequests++
    return runTrialAdapter(adapter, adapterArgs,
      { operation, file, issuer: { name: issuer, endpoint: issuerEndpoint,
        bearer: readIssuer, public_key: publicWire(signer.publicKey), ...(values.pull ? { pull: true } : {}) }, publishers: [{ endpoint: publisherEndpoint,
        space_id: fixture.space, bearer: fixture.clients.claude.token }], revision_witnesses: {
        members: witnesses.map(({ endpoint, reader, keys }) => ({ endpoint: endpoint + '/check',
          bearer: reader, public_key: publicWire(keys.publicKey) })), max_faults: 1 },
      record_ids: [recordId], ...(bundle ? { bundle } : {}) }, { cwd: installation?.root, tlsCaFile: trusted ? tls?.caFile : undefined }).then((result) => {
      assertPublic(JSON.stringify(result))
      return result
    })
  }

  for (const [index, phase] of phases.entries()) {
    if (index) {
      await sourceCall('update_memory', { record_id: source.id, expected_revision: index,
        patch: { markdown: phase.markdown, sources: phase.sources } })
      assertWithheld(await invoke('recall'), recordId)
      if (values.pull) await assertServedBundle(post, issuerEndpoint, readIssuer, recordId, 0, null)
    }
    const artifact = index === 0 && initial ? initial : await publish(publishConfig, source.id, issuerEnvironment)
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
    const checkpoint = verifyRevisionCheckpoint(artifact.checkpoint, signer.publicKey)
    assert.equal(checkpoint?.issuer, issuer)
    assert.equal(checkpoint.issuer_key, fingerprint)
    assert.deepEqual(checkpoint.records, [{ record_id: recordId, revision: artifact.revision, commitment: derivedCommitment(proof) }])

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
    assertWithheld(values.pull ? await invoke('recall') : await invoke('import', artifact.bundle), recordId)
    for (const [slot, witness] of witnesses.entries()) {
      const posted = await post(witness.endpoint, '/checkpoint', witness.writer, artifact.checkpoint)
      assert.ok(posted.ok, 'The hosted witness rejected a signed checkpoint.')
      assertPublic(await posted.text())
      await witnessProof(post, witness, recordId, fingerprint, proof)
      if (!values.pull && index === 0 && slot === 1) assertWithheld(await invoke('import', artifact.bundle), recordId)
      if (!values.pull && index === 0 && slot === 2) assert.deepEqual(await invoke('import', artifact.bundle), exactCopy(proof.record))
    }
    if (previous) {
      if (!values.pull) assertWithheld(await invoke('import', previous.bundle), recordId)
      for (const witness of witnesses) {
        const replay = await post(witness.endpoint, '/checkpoint', witness.writer, previous.checkpoint)
        assertPublic(await replay.text())
        await witnessProof(post, witness, recordId, fingerprint, proof)
      }
      evidence.corrections.push({ before: previous.revision, after: artifact.revision, staleRecallWithheld: true,
        ...(values.pull ? { recallBeforeWitnessUpdatesWithheld: true } : { staleBundleWithheld: true }), staleCheckpointCannotRewind: true })
    }
    if (pullingReplacement) {
      const pull = { before: previous.revision, after: artifact.revision }
      if (issuerProxy) {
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
      const beforePull = bundleRequests
      assert.deepEqual(await invoke('recall'), exactCopy(proof.record))
      if (issuerProxy) {
        pull.bundleRequests = bundleRequests - beforePull
        assert.ok(pull.bundleRequests > 0, 'The replacement recall did not fetch a bundle from the issuer.')
      }
      pulls.push(pull)
    } else {
      assert.deepEqual(await invoke('import', artifact.bundle), exactCopy(proof.record))
    }
    const beforeQuiet = bundleRequests
    assert.deepEqual(await invoke('recall'), exactCopy(proof.record))
    if (values.pull && issuerProxy) assert.equal(bundleRequests, beforeQuiet, 'A quiet recall fetched another bundle.')
    evidence.revisions.push({ revision: artifact.revision, digest: derivedCommitment(proof) })
    previous = artifact
    current = proof

    if (index === 1) {
      serving = await serving.restart()
      for (const witness of witnesses) witness.service = await witness.service.restart()
      assert.deepEqual(await publish(publishConfig, source.id, issuerEnvironment), artifact)
      assert.deepEqual(await invoke('recall'), exactCopy(proof.record))
      for (const witness of witnesses) await witnessProof(post, witness, recordId, fingerprint, proof)
      evidence.restarted = { issuer: true, witnesses: witnesses.length, sameStore: true, publicationReplayIdentical: true }
    }
  }
  if (values.pull) {
    const beforeUnimported = bundleRequests
    assertWithheld(await invoke('recall', undefined, { file: join(installation?.data ?? directory, 'unimported.sqlite') }), recordId)
    if (issuerProxy) assert.equal(bundleRequests, beforeUnimported, 'A recall fetched a bundle for a record never imported into the store.')
    evidence.pull = { bootstrapRevision: initial.revision, replacements: pulls, bundleScope: { metadataReaderDenied: true,
      unsharedExistingRecordDenied: true, matchingRevisionReturnedNull: true, staleSourceReturnedNull: true }, unimportedWithheld: true,
      ...(issuerProxy ? { quietRecallBundleRequests: 0, unimportedBundleRequests: 0 } : {}) }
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
  if (client) {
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
