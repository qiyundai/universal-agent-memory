import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs, promisify } from 'node:util'
import { derivedCommitment, issuerFingerprint, verifyDerived } from './portable-attestations.mjs'
import { makeFixture } from './fixture.mjs'
import { verifyRevisionCheckpoint, verifyRevisionWitness } from './portable-revision-proof.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { openRevisionWitnessService } from './portable-signed-service.mjs'
import { callPortablePublisher, openPortablePublisher } from './portable-trial-fixture.mjs'

const { values } = parseArgs({ options: { bundle: { type: 'string', default: '.generated/build' } } })
const invoke = promisify(execFile)
const requestLimit = 30
const quotaWindowMs = 60_000
const hostTimeoutMs = 30_000
const quotaWindowMarginMs = 500
const unavailable = Array.from({ length: 160 }, (_, index) => '00000000-0000-4000-8000-' + index.toString(16).padStart(12, '0'))
const issuer = 'publication-fairness-trial'
const signing = generateKeyPairSync('ed25519')
const witnessKeys = generateKeyPairSync('ed25519')
const issuerKey = issuerFingerprint(signing.publicKey)
const readToken = randomBytes(32).toString('base64url')
const checkpointToken = randomBytes(32).toString('base64url')
const fixture = { ...makeFixture(), stateId: unavailable[0] }

await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/portable-publication-fairness-'))
const issuerFile = join(directory, 'issuer.sqlite')
const publicationFile = join(directory, 'publication.sqlite')
const configFile = join(directory, 'issuer.json')
const worker = await openPortablePublisher(values.bundle, fixture, { requestLimit })
const requests = new Map()
let stage = 'initial'
let sourceAddress = '192.0.2.2'
let service
let proxy

const owner = { fetch(url, options) {
  const headers = new Headers(options.headers)
  headers.set('CF-Connecting-IP', '192.0.2.1')
  return worker.worker.fetch(url, { ...options, headers })
} }
const ownerCall = (tool, args) => callPortablePublisher(owner, fixture.clients.owner, tool, args)

function readDatabase(file, read) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return read(db)
  } finally {
    db.close()
  }
}

function queueSnapshot() {
  return readDatabase(publicationFile, (db) => ({
    feed: db.prepare('SELECT * FROM publication_feed').all(),
    work: db.prepare('SELECT * FROM publication_work ORDER BY source_id').all(),
  }))
}

function sourceDeadline() {
  return readDatabase(issuerFile, (db) => db.prepare('SELECT retry_at FROM receiver_source_pacing WHERE singleton = 1').get().retry_at)
}

function openFreshQuotaBucket(address) {
  const retryAt = sourceDeadline()
  if (retryAt > 0) {
    const db = new DatabaseSync(issuerFile)
    try {
      assert.equal(db.prepare('UPDATE receiver_source_pacing SET retry_at = 0 WHERE singleton = 1 AND retry_at = ?').run(retryAt).changes, 1)
    } finally {
      db.close()
    }
  }
  sourceAddress = address
}

function wireSummary(name, healthyIds) {
  const captured = requests.get(name) ?? []
  assert.ok(captured.every(({ status }) => status === 200 || status === 429))
  return { calls: captured.length, quotaResponses: captured.filter(({ status }) => status === 429).length,
    healthyRequests: captured.filter(({ ids }) => ids.some((id) => healthyIds.has(id))).length }
}

async function runHost(name) {
  stage = name
  requests.set(name, [])
  const { stdout } = await invoke(process.execPath, [resolve('scripts/portable-signed-host.mjs'), 'reconcile', configFile], {
    timeout: hostTimeoutMs, env: { ...process.env,
      PORTABLE_FAIRNESS_SOURCE: fixture.clients.reader.token, PORTABLE_FAIRNESS_READER: readToken, PORTABLE_FAIRNESS_CHECKPOINT: checkpointToken },
  })
  return JSON.parse(stdout)
}

async function signedFloors(notes, queue) {
  const work = new Map(queue.work.map((row) => [row.source_id, row]))
  const saved = readDatabase(issuerFile, (db) => new Map(db.prepare(
    'SELECT record_id, payload, signature FROM receiver_published_bundles WHERE issuer = ?').all(issuer)
    .map(({ record_id, payload, signature }) => [record_id, { payload, signature }])))
  const expected = notes.map((note) => {
    const row = work.get(note.id)
    assert.ok(row?.record_id && row.requested === row.completed)
    const bundle = verifyDerived(saved.get(row.record_id), signing.publicKey)
    assert.equal(bundle?.issuer, issuer)
    assert.equal(bundle.record.markdown, note.markdown)
    assert.equal(bundle.record.id, row.record_id)
    assert.equal(bundle.record.revision, row.revision)
    assert.equal(bundle.receipts.length, 1)
    assert.equal(bundle.receipts[0].endpoint, 'http://127.0.0.1:' + proxy.address().port + '/mcp')
    assert.equal(bundle.receipts[0].space_id, fixture.space)
    assert.equal(bundle.receipts[0].record_id, note.id)
    assert.equal(bundle.receipts[0].revision, note.revision)
    const proof = verifyRevisionCheckpoint({ payload: row.payload, signature: row.signature }, signing.publicKey)
    assert.equal(proof?.issuer, issuer)
    const floor = { record_id: row.record_id, revision: row.revision, commitment: derivedCommitment(bundle) }
    assert.deepEqual(proof.records, [floor])
    return { ...floor, conflict: false }
  })
  const nonce = randomBytes(16).toString('hex')
  const response = await fetch(new URL('/check', service.endpoint), { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { Authorization: 'Bearer ' + readToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ issuer, issuer_key: issuerKey, nonce, record_ids: expected.map(({ record_id }) => record_id) }) })
  assert.equal(response.status, 200)
  const published = verifyRevisionWitness(await response.json(), witnessKeys.publicKey)
  assert.equal(published?.version, 2)
  assert.equal(published.issuer, issuer)
  assert.equal(published.issuer_key, issuerKey)
  assert.equal(published.nonce, nonce)
  assert.deepEqual(published.records, expected)
  return expected.map(({ revision }) => revision)
}

async function restoreEarlierNote() {
  const unarchived = await worker.db.prepare(`UPDATE records SET status = 'active', revision = revision + 1
    WHERE id = ? AND status = 'archived' RETURNING revision`).bind(fixture.stateId).first()
  assert.equal(unarchived?.revision, 3)
  const markdown = 'The earlier source becomes available again to the fixture reader.'
  const restored = await ownerCall('update_memory', { record_id: fixture.stateId, expected_revision: 3, patch: { markdown } })
  assert.equal(restored.revision, 4)
  for (let window = 0; window < 6; window++) {
    const name = 'restored-' + (window + 1)
    openFreshQuotaBucket('192.0.2.' + (window + 4))
    const result = await runHost(name)
    const queue = queueSnapshot()
    const restoredWork = queue.work.find(({ source_id }) => source_id === restored.id)
    if (!restoredWork.record_id) {
      assert.equal(result.published, 0)
      continue
    }
    assert.equal(result.published, 1)
    assert.equal(result.acknowledged, 1)
    assert.equal(result.pendingPublications, unavailable.length - 1)
    assert.equal(result.pendingDeliveries, 0)
    const revisions = await signedFloors([{ ...restored, markdown }], queue)
    return { windows: window + 1, sourceRevision: restored.revision, witnessRevision: revisions[0], result }
  }
  assert.fail('A previously unavailable early record did not publish after access returned.')
}

try {
  const archived = await worker.db.prepare(`UPDATE records SET status = 'archived', revision = revision + 1
    WHERE id = ? RETURNING revision`).bind(fixture.stateId).first()
  assert.equal(archived?.revision, 2)
  const notes = []
  for (let index = 0; index < 2; index++) {
    const markdown = 'A healthy synthetic note beyond the unavailable prefix, item ' + index + '.'
    const note = await ownerCall('create_memory', { space_id: fixture.space, path: 'fairness/' + index + '.md',
      title: 'Healthy trial note', type: 'note', markdown })
    assert.ok(note.id > unavailable.at(-1))
    notes.push({ ...note, markdown })
  }
  const healthyIds = new Set(notes.map(({ id }) => id))
  const witness = new PortableRevisionWitness({ file: join(directory, 'witness.sqlite'), privateKey: witnessKeys.privateKey,
    issuers: { [issuer]: signing.publicKey } })
  service = await openRevisionWitnessService(witness, { readToken, checkpointToken })
  proxy = createServer(async (request, response) => {
    const bucket = requests.get(stage)
    try {
      assert.equal(request.method, 'POST')
      assert.equal(request.url, '/mcp')
      const headers = new Headers()
      for (const name of ['authorization', 'content-type', 'accept']) headers.set(name, request.headers[name])
      headers.set('CF-Connecting-IP', sourceAddress)
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      const { params } = JSON.parse(body)
      const remote = await worker.worker.fetch(worker.endpoint, { method: 'POST', headers, body })
      const forwarded = new Headers()
      for (const name of ['content-type', 'retry-after']) {
        const value = remote.headers.get(name)
        if (value !== null) forwarded.set(name, value)
      }
      bucket.push({ status: remote.status, ids: params.arguments.record_ids ?? [], retryAfter: remote.headers.get('retry-after') })
      response.writeHead(remote.status, Object.fromEntries(forwarded))
      response.end(Buffer.from(await remote.arrayBuffer()))
    } catch {
      bucket.push({ status: 502, ids: [] })
      response.writeHead(502).end()
    }
  })
  await once(proxy.listen(0, '127.0.0.1'), 'listening')

  await writeFile(join(directory, 'issuer.pem'), signing.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 })
  await writeFile(configFile, JSON.stringify({
    role: 'issuer', port: 0, database: 'issuer.sqlite', signingKeyFile: 'issuer.pem', issuer,
    source: { endpoint: 'http://127.0.0.1:' + proxy.address().port + '/mcp', spaceId: fixture.space, tokenEnv: 'PORTABLE_FAIRNESS_SOURCE' },
    readers: [{ tokenEnv: 'PORTABLE_FAIRNESS_READER', principal: 'fixture' }],
    publication: { stateFile: 'publication.sqlite', sourceRecordIds: [...unavailable, ...healthyIds],
      witnesses: [{ endpoint: new URL('/checkpoint', service.endpoint).href, tokenEnv: 'PORTABLE_FAIRNESS_CHECKPOINT' }] },
  }))

  const initialWindowRemainingMs = quotaWindowMs - Date.now() % quotaWindowMs
  if (initialWindowRemainingMs <= hostTimeoutMs + quotaWindowMarginMs) await delay(initialWindowRemainingMs + quotaWindowMarginMs)
  const first = await runHost('initial')
  const beforePause = queueSnapshot()
  const firstWire = wireSummary('initial', healthyIds)
  assert.equal(first.published, 0)
  assert.equal(first.acknowledged, 0)
  assert.equal(first.pendingPublications, unavailable.length + notes.length)
  assert.equal(firstWire.healthyRequests, 0)
  assert.ok(firstWire.quotaResponses > 0)
  assert.ok(requests.get('initial').filter(({ status }) => status === 429).every(({ retryAfter }) => retryAfter === '60'))
  const retryAt = sourceDeadline()
  assert.ok(Number.isSafeInteger(retryAt) && retryAt > Date.now())

  const paused = await runHost('paused')
  const pausedWire = wireSummary('paused', healthyIds)
  assert.equal(pausedWire.calls, 0)
  assert.equal(paused.pendingPublications, first.pendingPublications)
  assert.equal(paused.published, 0)
  assert.equal(paused.acknowledged, 0)
  assert.equal(sourceDeadline(), retryAt)
  assert.deepEqual(queueSnapshot(), beforePause)

  openFreshQuotaBucket('192.0.2.3')
  const resumed = await runHost('resumed')
  const resumedWire = wireSummary('resumed', healthyIds)
  assert.equal(resumed.published, notes.length, 'Healthy notes remained behind the unavailable prefix in the fresh quota window.')
  assert.equal(resumed.acknowledged, notes.length)
  assert.equal(resumed.pendingPublications, unavailable.length)
  assert.equal(resumed.pendingDeliveries, 0)
  assert.ok(resumedWire.healthyRequests > 0)
  const afterResume = queueSnapshot()
  assert.equal(beforePause.work.length, unavailable.length + notes.length)
  const originalOrders = new Set(beforePause.work.filter(({ source_id }) => healthyIds.has(source_id)).map(({ dispatch_order }) => dispatch_order))
  assert.equal(originalOrders.size, 1)
  const [originalOrder] = originalOrders
  const rotatedRows = beforePause.work.filter(({ dispatch_order }) => dispatch_order > originalOrder).length
  assert.ok(rotatedRows > 0 && rotatedRows < unavailable.length)
  assert.ok(afterResume.work.every(({ dispatch_claim, dispatch_lease_until }) => dispatch_claim === null && dispatch_lease_until === 0))
  const pending = afterResume.work.filter(({ requested, completed }) => requested > completed)
  assert.deepEqual(pending.map(({ source_id }) => source_id), unavailable)
  assert.ok(pending.every(({ record_id }) => record_id === null))
  const witnessRevisions = await signedFloors(notes, afterResume)
  assert.deepEqual(witnessRevisions, [1, 1])

  const restored = await restoreEarlierNote()
  const evidence = { passed: true, scope: 'Disposable Worker source quota, fresh native issuer processes and signed SQLite witness',
    requestLimit, unavailable: unavailable.length, healthy: notes.length, quotaHintSeconds: 60,
    freshQuotaBuckets: 2 + restored.windows, expiry: 'Reset only the source retry deadline and used a fresh isolated quota bucket.',
    freshHostProcesses: 3 + restored.windows, rotatedRows,
    queueUnchangedWhilePaused: true, first, paused, resumed, firstWire, pausedWire, resumedWire, witnessRevisions, restored }
  const file = join(directory, 'evidence.json')
  await writeFile(file, JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify({ evidence: file, ...evidence }))
} finally {
  proxy?.closeAllConnections()
  await Promise.all([proxy && new Promise((done) => proxy.close(done)), service?.close(), worker.close()])
}
