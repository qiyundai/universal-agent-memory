import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { issuerFingerprint } from '../scripts/portable-attestations.mjs'
import { collectPublicationChecks } from '../scripts/portable-publication-checks.mjs'
import { PortableReceiver } from '../scripts/portable-receiver.mjs'
import { verifyRevisionWitness } from '../scripts/portable-revision-proof.mjs'
import { PortableRevisionWitness } from '../scripts/portable-revision-witness.mjs'
import { openPublicationReconciler } from '../scripts/portable-signed-reconcile.mjs'
import { openRevisionWitnessService } from '../scripts/portable-signed-service.mjs'
import { callPortablePublisher, openPortablePublisher } from '../scripts/portable-trial-fixture.mjs'

async function fixtureFor(t, unavailable = []) {
  const directory = await mkdtemp(join(tmpdir(), 'uam-publication-coalescing-'))
  const hosts = []
  let publisher
  let service
  t.after(async () => {
    await Promise.all(hosts.map((host) => host.close()))
    await Promise.all([service?.close(), publisher?.close()])
    await rm(directory, { recursive: true, force: true })
  })
  publisher = await openPortablePublisher('.generated/build')
  const { fixture, worker, endpoint } = publisher
  const signing = { issuer: 'publication-coalescing-fixture', ...generateKeyPairSync('ed25519') }
  const witnessKeys = generateKeyPairSync('ed25519')
  const readToken = randomBytes(32).toString('base64url')
  const checkpointToken = randomBytes(32).toString('base64url')
  const witness = new PortableRevisionWitness({ file: join(directory, 'witness.sqlite'), privateKey: witnessKeys.privateKey,
    issuers: { [signing.issuer]: signing.publicKey } })
  service = await openRevisionWitnessService(witness, { readToken, checkpointToken })
  const recordIds = []
  for (let index = 0; index < 8; index++) {
    const memory = await callPortablePublisher(worker, fixture.clients.owner, 'create_memory', {
      space_id: fixture.space, path: 'coalescing/' + index + '.md', title: 'Selected note ' + index,
      type: 'note', markdown: 'Original selected body ' + index,
    })
    recordIds.push(memory.id)
  }
  const publicationFile = join(directory, 'publication.sqlite')
  const source = { endpoint, spaceId: fixture.space }
  const receiver = (fetch, token = fixture.clients.reader.token) => new PortableReceiver({
    ...source, file: join(directory, 'issuer.sqlite'), token, fetch, paceSource: true,
  })
  function reconciler(primary, createPublicationReceiver) {
    const host = openPublicationReconciler({ file: publicationFile, source, signing, recordIds: [...recordIds, ...unavailable],
      receiver: primary, createPublicationReceiver, batchPublications: true, filterSourceChanges: true,
      witnesses: [{ endpoint: service.endpoint + '/checkpoint', token: checkpointToken }] })
    hosts.push(host)
    return host
  }
  async function verifyFloors() {
    const db = new DatabaseSync(publicationFile, { readOnly: true })
    let copyIds
    try {
      copyIds = db.prepare('SELECT record_id FROM publication_work WHERE record_id IS NOT NULL ORDER BY record_id')
        .all().map(({ record_id }) => record_id)
    } finally {
      db.close()
    }
    const nonce = randomBytes(16).toString('hex')
    const issuerKey = issuerFingerprint(signing.publicKey)
    const response = await fetch(service.endpoint + '/check', { method: 'POST',
      headers: { Authorization: 'Bearer ' + readToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ issuer: signing.issuer, issuer_key: issuerKey, nonce, record_ids: copyIds }) })
    assert.equal(response.status, 200)
    const proof = verifyRevisionWitness(await response.json(), witnessKeys.publicKey)
    assert.equal(proof?.nonce, nonce)
    assert.equal(proof.issuer_key, issuerKey)
    assert.deepEqual(proof.records.map(({ record_id }) => record_id), copyIds)
    assert.equal(copyIds.length, recordIds.length)
    assert.ok(proof.records.every(({ revision, commitment, conflict }) => revision === 1 && commitment && conflict === false))
  }
  return { fixture, worker, recordIds, receiver, reconciler, verifyFloors }
}

async function checkEnvelope(response) {
  assert.equal(response.status, 200)
  const text = await response.text()
  return JSON.parse(response.headers.get('content-type')?.includes('text/event-stream')
    ? text.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : text)
}

function synchronizedReads({ fixture, worker }, { injectWrongRow = false, advanceWitness, metadataLimit = Infinity } = {}) {
  const requests = []
  const captureWindow = Promise.withResolvers()
  const shifted = Promise.withResolvers()
  let completedCaptures = 0
  let captureStarts = 0
  async function send(url, options, transport) {
    const { params: { name, arguments: args } } = JSON.parse(options.body)
    const body = name === 'check_memory_revisions' && Object.hasOwn(args, 'known_revisions')
    const ordinal = body ? ++captureStarts : 0
    if (advanceWitness && ordinal > 2) await shifted.promise
    const response = await worker.fetch(url, options)
    if (name !== 'check_memory_revisions') return response
    const bearer = options.headers.Authorization
    const grant = bearer === 'Bearer ' + fixture.clients.reader.token ? 'reader' : 'independent'
    const kind = body ? 'capture' : args.include_body_digests ? 'digest' : 'export'
    const reply = await checkEnvelope(response)
    const payload = reply.result.structuredContent
    const status = !body && args.record_ids.length > metadataLimit ? 413 : 200
    requests.push({ kind, ids: args.record_ids, prior: args.witness, cursor: payload.cursor, grant, transport, status })
    if (status === 413) return new Response(null, { status })
    if (body) {
      const finished = ++completedCaptures
      if (advanceWitness && finished === 2) {
        try {
          await advanceWitness()
        } finally {
          shifted.resolve()
        }
      }
      if (finished === 4) captureWindow.resolve()
      await Promise.race([captureWindow.promise, delay(3000, undefined, { ref: false }).then(() => {
        throw new Error('Four source body captures did not complete.')
      })])
    } else if (kind === 'digest' && injectWrongRow && args.record_ids.length > 2) {
      payload.records.push({ ...payload.records[0], record_id: fixture.stateId })
    }
    return Response.json(reply)
  }
  return { requests, primary: (url, options) => send(url, options, 'primary'),
    other: (url, options) => send(url, options, 'other') }
}

test('coalesced verification rejects a response outside the union and retries fresh', async (t) => {
  const trial = await fixtureFor(t)
  const corrupted = synchronizedReads(trial, { injectWrongRow: true })
  const first = trial.reconciler(trial.receiver(corrupted.primary), () => trial.receiver(corrupted.primary))
  const withheld = await first.run()
  assert.equal(withheld.published, 0)
  assert.equal(withheld.acknowledged, 0)
  assert.equal(withheld.pendingPublications, 8)
  assert.deepEqual(corrupted.requests.filter(({ kind }) => kind === 'capture').map(({ ids }) => ids.length), [2, 2, 2, 2])
  const malformed = corrupted.requests.filter(({ kind }) => kind === 'digest')
  assert.equal(malformed.length, 1)
  assert.deepEqual([...malformed[0].ids].sort(), [...trial.recordIds].sort())
  assert.ok(corrupted.requests.every(({ kind }) => kind !== 'export'))
  await first.close()

  const valid = synchronizedReads(trial)
  const again = trial.reconciler(trial.receiver(valid.primary), () => trial.receiver(valid.primary))
  const recovered = await again.run()
  assert.equal(recovered.published, 8)
  assert.equal(recovered.acknowledged, 8)
  assert.equal(recovered.pendingPublications, 0)
  assert.equal(valid.requests.filter(({ kind }) => kind === 'digest').length, 1)
  assert.equal(valid.requests.filter(({ kind }) => kind === 'export').length, 1)
  await trial.verifyFloors()
})

test('coalesced verification stays inside each source grant and transport', async (t) => {
  const trial = await fixtureFor(t)
  const wire = synchronizedReads(trial)
  const { token: separateGrant } = trial.fixture.clients.claude
  const clients = [trial.receiver(wire.primary), trial.receiver(wire.primary),
    trial.receiver(wire.primary, separateGrant), trial.receiver(wire.other)]
  let worker = 0
  const host = trial.reconciler(trial.receiver(wire.primary), () => clients[worker++])
  const result = await host.run()
  assert.equal(result.published, 8)
  assert.equal(result.acknowledged, 8)
  const captures = wire.requests.filter(({ kind }) => kind === 'capture')
  assert.equal(captures.length, 4)
  const assignment = new Map(captures.flatMap(({ ids, grant, transport }) => ids.map((id) => [id, [grant, transport]])))
  for (const kind of ['digest', 'export']) {
    const checks = wire.requests.filter((entry) => entry.kind === kind)
    assert.deepEqual(checks.map(({ ids }) => ids.length).sort((a, b) => a - b), [2, 2, 4])
    for (const { ids, grant, transport } of checks) {
      for (const id of ids) assert.deepEqual(assignment.get(id), [grant, transport])
    }
  }
  await trial.verifyFloors()
})

test('different captured witnesses keep their body proofs separate', async (t) => {
  const trial = await fixtureFor(t)
  const { worker, fixture } = trial
  const owner = (tool, args) => callPortablePublisher(worker, fixture.clients.owner, tool, args)
  const wire = synchronizedReads(trial, {
    async advanceWitness() {
      const note = await owner('read_memory', { record_id: fixture.stateId })
      await owner('update_memory', { record_id: note.id, expected_revision: note.revision,
        patch: { markdown: 'An unselected edit between two groups of signed source captures.' } })
    },
  })
  const host = trial.reconciler(trial.receiver(wire.primary), () => trial.receiver(wire.primary))
  const result = await host.run()
  assert.equal(result.published, 8)
  assert.equal(result.acknowledged, 8)
  const captures = wire.requests.filter(({ kind }) => kind === 'capture')
  const captured = new Map(captures.flatMap(({ ids, cursor }) => ids.map((id) => [id, cursor])))
  const proofs = wire.requests.filter(({ kind }) => kind === 'digest')
  assert.equal(new Set(captured.values()).size, 2)
  assert.deepEqual(proofs.map(({ ids }) => ids.length), [4, 4])
  for (const { ids, prior } of proofs) {
    for (const id of ids) assert.equal(captured.get(id), prior)
  }
  await trial.verifyFloors()
})

test('an explicit merged size rejection retries only the original checks', async (t) => {
  const trial = await fixtureFor(t)
  const wire = synchronizedReads(trial, { metadataLimit: 2 })
  const host = trial.reconciler(trial.receiver(wire.primary), () => trial.receiver(wire.primary))
  const result = await host.run()
  assert.equal(result.published, 8)
  assert.equal(result.acknowledged, 8)
  for (const kind of ['digest', 'export']) {
    const requests = wire.requests.filter((entry) => entry.kind === kind)
    const [merged, ...individual] = requests
    assert.equal(merged.status, 413)
    assert.deepEqual([...merged.ids].sort(), [...trial.recordIds].sort())
    assert.deepEqual(individual.map(({ ids, status }) => [ids.length, status]), [[2, 200], [2, 200], [2, 200], [2, 200]])
    assert.deepEqual(individual.flatMap(({ ids }) => ids).sort(), [...trial.recordIds].sort())
    assert.ok(individual.every(({ prior }) => prior === merged.prior))
  }
  await trial.verifyFloors()
})

test('late callers do not join a started request and cancellation releases pending callers', async () => {
  const controller = new AbortController()
  const started = Promise.withResolvers()
  const finishFirst = Promise.withResolvers()
  const calls = []
  const { check } = collectPublicationChecks(controller.signal, async (ids) => {
    calls.push(ids)
    const first = calls.length === 1
    if (first) {
      started.resolve()
      await finishFirst.promise
    }
    return { cursor: first ? 'earlier-head' : 'later-head', rows: new Map(ids.map((id) =>
      [id, { record_id: id, status: 'available', revision: 2 }])) }
  })
  const held = check(['first-record'], 'captured-head', 'status')
  try {
    await started.promise
    const later = await check(['later-record'], 'captured-head', 'status')
    assert.deepEqual(later?.payload, { cursor: 'later-head', records: [
      { record_id: 'later-record', status: 'available', revision: 2 },
    ] })
    const queued = check(['pending-record'], 'captured-head', 'status')
    controller.abort()
    assert.equal(await held, undefined)
    assert.equal(await queued, undefined)
    assert.deepEqual(calls, [['first-record'], ['later-record']])
  } finally {
    controller.abort()
    finishFirst.resolve()
  }
})

test('ready proofs keep quota ahead of another unavailable capture', async (t) => {
  const missing = Array.from({ length: 72 }, (_, index) =>
    'ffffffff-ffff-4fff-bfff-' + index.toString(16).padStart(12, '0'))
  const trial = await fixtureFor(t, missing)
  const notes = new Set(trial.recordIds)
  assert.ok(trial.recordIds.every((id) => id < missing[0]))
  const healthyFrame = Promise.withResolvers()
  const checks = []
  const quota = 6
  async function sourceFetch(url, options) {
    const { params: { name, arguments: args } } = JSON.parse(options.body)
    if (name !== 'check_memory_revisions') return trial.worker.fetch(url, options)
    const body = Object.hasOwn(args, 'known_revisions')
    const healthyScope = args.record_ids.some((id) => notes.has(id))
    const found = body ? (healthyScope ? 'available body' : 'unavailable body')
      : args.include_body_digests ? 'digest' : 'export'
    checks.push(found)
    if (checks.length > quota) return new Response(null, { status: 429, headers: { 'Retry-After': '60' } })
    const response = await trial.worker.fetch(url, options)
    if (body && healthyScope) healthyFrame.resolve()
    if (body && !healthyScope) {
      await healthyFrame.promise
      await delay(10)
    }
    return response
  }
  const host = trial.reconciler(trial.receiver(sourceFetch), () => trial.receiver(sourceFetch))
  const result = await host.run()
  assert.equal(result.published, notes.size, JSON.stringify(checks))
  assert.equal(result.acknowledged, notes.size)
  assert.equal(result.pendingPublications, missing.length)
  assert.equal(checks[quota - 1], 'export')
  await trial.verifyFloors()
})
