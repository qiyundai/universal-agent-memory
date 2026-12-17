import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { derivedCommitment, issuerFingerprint, signDerived } from './portable-attestations.mjs'
import { signRevisionCheckpoint, verifyRevisionCheckpoint, verifyRevisionWitness } from './portable-revision-proof.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { openPublicationReconciler } from './portable-signed-reconcile.mjs'
import { openRevisionWitnessService } from './portable-signed-service.mjs'

const issuer = 'batch-delivery-fixture'
const signing = { issuer, ...generateKeyPairSync('ed25519') }
const issuerKey = issuerFingerprint(signing.publicKey)
const source = { endpoint: 'http://127.0.0.1:1/mcp', spaceId: 'synthetic-batch-source' }
const digest = (value) => createHash('sha256').update(value).digest('hex')
const keyOf = ({ payload, signature }) => digest(payload + '.' + signature)
const token = () => randomBytes(32).toString('base64url')
const resources = []

await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/portable-signed-batch-delivery-'))

function job(sourceId, recordId, revision, commitment = digest(`${recordId}@${revision}`)) {
  const row = { record_id: recordId, revision, commitment }
  const checkpoint = signRevisionCheckpoint({ issuer, records: [row] }, signing.privateKey)
  return { sourceId, row, checkpoint, key: keyOf(checkpoint) }
}

function fixtureJobs(name, count) {
  return Array.from({ length: count }, (_, index) => {
    const suffix = String(index).padStart(4, '0')
    return job(`${name}-source-${suffix}`, `derived:${name}-${suffix}`, 3)
  })
}

function verifiedRows(envelope) {
  const proof = verifyRevisionCheckpoint(envelope, signing.publicKey)
  assert.equal(proof?.issuer, issuer)
  assert.equal(proof.issuer_key, issuerKey)
  return proof.records
}

function witnessRows(envelope, publicKey, { nonce, record_ids }) {
  const proof = verifyRevisionWitness(envelope, publicKey)
  assert.equal(proof?.version, 2)
  assert.equal(proof.issuer, issuer)
  assert.equal(proof.issuer_key, issuerKey)
  assert.equal(proof.nonce, nonce)
  assert.deepEqual(proof.records.map(({ record_id }) => record_id), record_ids)
  return proof.records
}

const batchRows = (jobs) => jobs.map(({ row }) => row)
const expectedWitnessRows = (jobs) => batchRows(jobs).map((row) => ({ ...row, conflict: false }))

async function post(endpoint, credential, wire) {
  return fetch(endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4_000),
    headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' }, body: wire })
}

async function readBody(request) {
  let size = 0
  const chunks = []
  for await (const chunk of request) {
    size += chunk.length
    if (size > 256 * 1024) throw new RangeError('The trial proxy request is too large.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

async function openWitness(name, { previous = [], lost = false, beforeDelivery, afterDelivery } = {}) {
  const keys = generateKeyPairSync('ed25519')
  const openStore = (file) => new PortableRevisionWitness({ file: join(directory, file), privateKey: keys.privateKey,
    issuers: { [issuer]: signing.publicKey } })
  const saved = openStore(`${name}.sqlite`)
  for (const { checkpoint } of previous) assert.equal(saved.accept(checkpoint), 1)
  const store = lost ? openStore(`${name}-replacement.sqlite`) : saved
  const writer = token()
  const reader = token()
  const service = await openRevisionWitnessService(store, { readToken: reader, checkpointToken: writer })
  resources.push(service)
  const deliveries = []
  const audits = []
  const errors = []

  async function forward(request, response) {
    const path = request.url
    const credential = path === '/checkpoint' ? writer : reader
    if (request.method !== 'POST' || !['/checkpoint', '/check'].includes(path) ||
      request.headers.authorization !== `Bearer ${credential}`) {
      response.writeHead(401).end()
      return
    }
    const wire = await readBody(request)
    const input = JSON.parse(wire)
    const delivery = path === '/checkpoint' ? { wire, rows: verifiedRows(input) } : undefined
    if (delivery) {
      deliveries.push(delivery)
      const rejection = await beforeDelivery?.(delivery)
      if (rejection) {
        response.writeHead(rejection.status, { 'Content-Type': 'application/json',
          ...(rejection.retryAfter === undefined ? {} : { 'Retry-After': rejection.retryAfter }) }).end('{"error":"delivery_delayed"}')
        return
      }
    }
    const reply = await post(new URL(path, service.endpoint), credential, wire)
    assert.equal(reply.status, 200)
    const output = await reply.json()
    let body = output
    if (delivery) {
      assert.equal(Number.isSafeInteger(output.accepted), true)
      delivery.witnessAccepted = output.accepted
      if (afterDelivery) body = await afterDelivery(delivery, output)
    } else {
      audits.push(witnessRows(output, keys.publicKey, input))
    }
    if (body === null) response.destroy()
    else response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
  }

  const server = createServer((request, response) => {
    void forward(request, response).catch((error) => {
      errors.push(error)
      if (!response.destroyed && !response.headersSent) response.writeHead(502).end()
    })
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  resources.push({ close: () => new Promise((resolveClose, reject) => {
    server.close((error) => error ? reject(error) : resolveClose())
    server.closeAllConnections()
  }) })
  const origin = `http://127.0.0.1:${server.address().port}`
  return { deliveries, audits, errors, config: { endpoint: `${origin}/checkpoint`, token: writer,
    audit: { endpoint: `${origin}/check`, token: reader, publicKey: keys.publicKey } }, async check(jobs) {
    const input = { issuer, issuer_key: issuerKey, nonce: randomBytes(16).toString('hex'), record_ids: batchRows(jobs).map(({ record_id }) => record_id) }
    const reply = await post(new URL('/check', service.endpoint), reader, JSON.stringify(input))
    assert.equal(reply.status, 200)
    return witnessRows(await reply.json(), keys.publicKey, input)
  } }
}

function inspectState(file, action) {
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA busy_timeout = 3000')
    return action(db)
  } finally {
    db.close()
  }
}

function replaceWork(db, { sourceId, row, checkpoint, key }) {
  assert.deepEqual(verifiedRows(checkpoint), [row])
  assert.equal(db.prepare(`UPDATE publication_work SET completed = requested, record_id = ?, revision = ?,
    checkpoint_key = ?, payload = ?, signature = ? WHERE source_id = ?`)
    .run(row.record_id, row.revision, key, checkpoint.payload, checkpoint.signature, sourceId).changes, 1)
}

function acknowledgments(file, target) {
  return inspectState(file, (db) => new Map(db.prepare(`SELECT source_id, checkpoint_key FROM publication_acks
    WHERE witness_key = ? ORDER BY source_id`).all(digest(target.config.endpoint)).map(({ source_id, checkpoint_key }) => [source_id, checkpoint_key])))
}

function persistedBatch(file, target) {
  const row = inspectState(file, (db) => db.prepare(`SELECT payload, signature FROM publication_delivery_batches
    WHERE witness_key = ?`).get(digest(target.config.endpoint)))
  return row && JSON.stringify({ payload: row.payload, signature: row.signature })
}

function emptyFeed() {
  return { changes: [], cursor: null, through: null, has_more: false }
}

async function seededState(name, jobs, targets, { legacyAcknowledgments = false, pending = [], receiver, createPublicationReceiver } = {}) {
  const file = join(directory, `${name}-publication.sqlite`)
  const options = { file, source, signing, createPublicationReceiver,
    recordIds: [...jobs.map(({ sourceId }) => sourceId), ...pending], witnessAuditIntervalMs: 60_000, receiver: receiver ?? {
      readSourceChanges: emptyFeed,
      async copyPublishedMarkdown() { assert.fail('A quiet source attempted to publish during the delivery trial.') },
    } }
  await openPublicationReconciler({ ...options, witnesses: targets.map(({ config: { endpoint, token } }) => ({ endpoint, token })) }).close()
  inspectState(file, (db) => {
    db.exec('BEGIN IMMEDIATE')
    db.exec('UPDATE publication_feed SET initialized = 1')
    const acknowledge = db.prepare('INSERT INTO publication_acks (source_id, witness_key, checkpoint_key) VALUES (?, ?, ?)')
    for (const item of jobs) {
      replaceWork(db, item)
      if (legacyAcknowledgments) for (const { config } of targets) acknowledge.run(item.sourceId, digest(config.endpoint), item.key)
    }
    db.exec('COMMIT')
    if (legacyAcknowledgments) {
      db.exec(`DROP INDEX publication_ack_due; ALTER TABLE publication_acks DROP COLUMN audit_due;
        ALTER TABLE publication_acks DROP COLUMN audit_claim; DROP TABLE publication_auditors`)
      assert.deepEqual(db.prepare('PRAGMA table_info(publication_acks)').all().map(({ name }) => name),
        ['source_id', 'witness_key', 'checkpoint_key'])
    }
  })
  return { file, open() {
    const reconciler = openPublicationReconciler({ ...options, witnesses: targets.map(({ config }) => config) })
    resources.push(reconciler)
    return reconciler
  } }
}

async function runScaling() {
  const jobs = fixtureJobs('scale', 205)
  const restored = await openWitness('scale-lost', { previous: jobs, lost: true })
  const healthy = await openWitness('scale-healthy', { previous: jobs })
  const targets = [restored, healthy]
  const state = await seededState('scale', jobs, targets, { legacyAcknowledgments: true })
  for (const target of targets) assert.equal(acknowledgments(state.file, target).size, jobs.length)
  let reconciler = state.open()
  const cycles = [await reconciler.run()]
  await reconciler.close()
  reconciler = state.open()
  for (let cycle = 1; cycle < 8 && (restored.deliveries.flatMap(({ rows }) => rows).length < jobs.length ||
    targets.some(({ audits }) => audits.flat().length < jobs.length)); cycle++) cycles.push(await reconciler.run())
  const quiet = await reconciler.run()
  await reconciler.close()
  for (const target of targets) {
    assert.deepEqual(target.errors, [])
    assert.deepEqual(target.audits.map(({ length }) => length), [100, 100, 5])
    assert.deepEqual(acknowledgments(state.file, target), new Map(jobs.map(({ sourceId, key }) => [sourceId, key])))
  }
  assert.deepEqual(restored.audits.flat().map(({ revision }) => revision), Array(jobs.length).fill(null))
  assert.deepEqual(healthy.audits.flat(), expectedWitnessRows(jobs))
  assert.deepEqual(restored.deliveries.map(({ rows }) => rows.length), [100, 100, 5])
  assert.deepEqual(restored.deliveries.flatMap(({ rows }) => rows), batchRows(jobs))
  assert.deepEqual(restored.deliveries.map(({ witnessAccepted }) => witnessAccepted), [100, 100, 5])
  assert.equal(healthy.deliveries.length, 0)
  for (let offset = 0; offset < jobs.length; offset += 100) {
    const slice = jobs.slice(offset, offset + 100)
    assert.deepEqual(await restored.check(slice), expectedWitnessRows(slice))
  }
  const published = cycles.reduce((sum, { published }) => sum + published, 0)
  assert.equal(published, 0)
  assert.equal(quiet.pendingDeliveries, 0)
  assert.equal(quiet.auditRequests, 0)
  return { records: jobs.length, migratedAcknowledgments: jobs.length * targets.length,
    readBatches: targets.map(({ audits }) => audits.map(({ length }) => length)),
    deliveryBatches: restored.deliveries.map(({ rows }) => rows.length), healthyPosts: healthy.deliveries.length, published }
}

async function bounded(promise, message) {
  let timeout
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error(message)), 3000)
    })])
  } finally {
    clearTimeout(timeout)
  }
}

async function runLostAckRace() {
  const jobs = fixtureJobs('race', 3)
  const [older, ...unchanged] = jobs
  const newer = job(older.sourceId, older.row.record_id, older.row.revision + 1)
  const held = Promise.withResolvers()
  const releaseOld = Promise.withResolvers()
  const enteredNew = Promise.withResolvers()
  const releaseNew = Promise.withResolvers()
  let drop = true
  const witness = await openWitness('race-witness', {
    async beforeDelivery(delivery) {
      if (!delivery.rows.some(({ revision }) => revision === newer.row.revision)) return
      enteredNew.resolve(delivery)
      await releaseNew.promise
    },
    async afterDelivery(delivery, acknowledgment) {
      if (drop) return null
      if (!delivery.rows.some(({ revision }) => revision === newer.row.revision)) {
        held.resolve(delivery)
        await releaseOld.promise
      }
      return acknowledgment
    },
  })
  const state = await seededState('race', jobs, [witness])
  try {
    const first = state.open()
    const dropped = await first.run()
    await first.close()
    assert.equal(dropped.pendingDeliveries, jobs.length)
    assert.equal(acknowledgments(state.file, witness).size, 0)
    const [sent] = witness.deliveries
    assert.equal(witness.deliveries.length, 1)
    assert.equal(sent.witnessAccepted, jobs.length)
    assert.equal(persistedBatch(state.file, witness), sent.wire)
    assert.deepEqual(await witness.check(jobs), expectedWitnessRows(jobs))

    drop = false
    const reopened = state.open()
    let run = reopened.run()
    const replay = await bounded(Promise.race([held.promise, run.then(() => {
      assert.fail('The reconciler returned before retrying the persisted batch.')
    })]), 'The witness did not receive the retry.')
    assert.equal(replay.wire, sent.wire)
    assert.equal(replay.witnessAccepted, 0)

    inspectState(state.file, (db) => {
      db.exec('BEGIN IMMEDIATE')
      replaceWork(db, newer)
      db.prepare('DELETE FROM publication_acks WHERE source_id = ?').run(newer.sourceId)
      db.exec('COMMIT')
    })
    releaseOld.resolve()
    let newDelivery = await bounded(Promise.race([enteredNew.promise, run.then(() => undefined)]), 'The older acknowledgment stayed blocked.')
    if (!newDelivery) {
      run = reopened.run()
      newDelivery = await bounded(Promise.race([enteredNew.promise, run.then(() => {
        assert.fail('The reconciler returned before delivering the newer checkpoint.')
      })]), 'The witness did not receive the newer checkpoint.')
    }
    assert.deepEqual(newDelivery.rows, [newer.row])
    assert.deepEqual(acknowledgments(state.file, witness), new Map(unchanged.map(({ sourceId, key }) => [sourceId, key])))
    assert.deepEqual(await witness.check([older]), expectedWitnessRows([older]))
    releaseNew.resolve()
    assert.equal((await run).pendingDeliveries, 0)
    assert.deepEqual(acknowledgments(state.file, witness), new Map([newer, ...unchanged].map(({ sourceId, key }) => [sourceId, key])))
    assert.deepEqual(await witness.check([newer, ...unchanged]), expectedWitnessRows([newer, ...unchanged]))
    assert.equal(witness.deliveries.length, 3)
    assert.deepEqual(witness.errors, [])
    return { originalBatch: jobs.length, commitBeforeDroppedResponse: sent.witnessAccepted, identicalRetry: true,
      retryAccepted: replay.witnessAccepted, acknowledgedUnchangedMembersBeforeNewResponse: unchanged.length,
      oldAcknowledgmentCoveredNewMember: false, separateNewerRevision: newer.row.revision, newerAccepted: newDelivery.witnessAccepted }
  } finally {
    releaseOld.resolve()
    releaseNew.resolve()
  }
}

async function runExcessiveAck() {
  const jobs = fixtureJobs('invalid-ack', 2)
  let exaggerate = true
  const witness = await openWitness('invalid-ack-witness', {
    afterDelivery({ rows }, acknowledgment) { return exaggerate ? { accepted: rows.length + 1 } : acknowledgment },
  })
  const state = await seededState('invalid-ack', jobs, [witness])
  const reconciler = state.open()
  assert.equal((await reconciler.run()).pendingDeliveries, jobs.length)
  assert.equal(acknowledgments(state.file, witness).size, 0)
  assert.equal(witness.deliveries.length, 1)
  exaggerate = false
  assert.equal((await reconciler.run()).pendingDeliveries, 0)
  assert.equal(witness.deliveries.length, 2)
  assert.equal(witness.deliveries[0].wire, witness.deliveries[1].wire)
  assert.equal(witness.deliveries[1].witnessAccepted, 0)
  assert.deepEqual(await witness.check(jobs), expectedWitnessRows(jobs))
  assert.deepEqual(witness.errors, [])
  return { batchSize: jobs.length, excessiveAcceptedCount: jobs.length + 1, rejected: true, retryAccepted: 0 }
}

function retryDeadline(file, target) {
  return inspectState(file, (db) => db.prepare('SELECT retry_at FROM publication_delivery_pacing WHERE witness_key = ?')
    .get(digest(target.config.endpoint))?.retry_at)
}

function expireRetryDeadline(file, target) {
  inspectState(file, (db) => {
    assert.equal(db.prepare('UPDATE publication_delivery_pacing SET retry_at = ? WHERE witness_key = ?')
      .run(Date.now() - 1, digest(target.config.endpoint)).changes, 1)
  })
}

async function runDeliveryPacing() {
  const jobs = fixtureJobs('pacing', 100)
  const healthy = await openWitness('pacing-healthy')
  let rejection
  const limited = await openWitness('pacing-limited', { beforeDelivery: () => rejection })
  const state = await seededState('pacing', jobs, [limited, healthy])
  const cases = [
    { name: 'delta-seconds', status: 429, header: () => '60', delay: 60_000, polls: 5 },
    { name: 'http-date', status: 503, header: () => new Date(Date.now() + 90_000).toUTCString(), polls: 5 },
    { name: 'malformed', status: 429, header: () => 'invalid-delay', delay: 5000, polls: 1 },
    { name: 'missing', status: 503, header: () => undefined, delay: 5000, polls: 1 },
    { name: 'maximum', status: 429, header: () => '9007199254740991', polls: 1 },
  ]
  const expectedKeys = new Map(jobs.map(({ sourceId, key }) => [sourceId, key]))
  const results = []
  let reconciler = state.open()
  for (const { name, status, header, delay, polls } of cases) {
    const retryAfter = header()
    rejection = { status, retryAfter }
    const started = Date.now()
    const before = limited.deliveries.length
    assert.equal((await reconciler.run()).pendingDeliveries, jobs.length)
    const retryAt = retryDeadline(state.file, limited)
    if (delay) assert.ok(retryAt >= started + delay && retryAt <= Date.now() + delay, `${name} recorded the wrong retry delay.`)
    else assert.equal(retryAt, name === 'http-date' ? Date.parse(retryAfter) : Number.MAX_SAFE_INTEGER)
    assert.equal(limited.deliveries.length, before + 1)
    const [staged] = limited.deliveries
    assert.equal(staged.rows.length, jobs.length)
    assert.equal(limited.deliveries.at(-1).wire, staged.wire)
    assert.equal(persistedBatch(state.file, limited), staged.wire)
    assert.deepEqual(acknowledgments(state.file, healthy), expectedKeys)
    assert.equal(acknowledgments(state.file, limited).size, 0)
    assert.deepEqual(await limited.check(jobs), batchRows(jobs).map(({ record_id }) => ({ record_id, revision: null, commitment: null, conflict: false })))

    await reconciler.close()
    reconciler = state.open()
    for (let poll = 1; poll < polls; poll++) assert.equal((await reconciler.run()).pendingDeliveries, jobs.length)
    assert.equal(retryDeadline(state.file, limited), retryAt)
    assert.equal(limited.deliveries.length, before + 1)
    assert.equal(persistedBatch(state.file, limited), staged.wire)
    results.push({ header: name, status, polls, posts: limited.deliveries.length - before, elapsedMs: Date.now() - started,
      durableRetryAt: retryAt, reopened: true })
    expireRetryDeadline(state.file, limited)
  }

  rejection = undefined
  assert.equal((await reconciler.run()).pendingDeliveries, 0)
  const [staged] = limited.deliveries
  assert.equal(limited.deliveries.length, cases.length + 1)
  assert.ok(limited.deliveries.every(({ wire }) => wire === staged.wire))
  assert.equal(limited.deliveries.at(-1).witnessAccepted, jobs.length)
  assert.equal(healthy.deliveries.length, 1)
  assert.equal(healthy.deliveries[0].witnessAccepted, jobs.length)
  assert.equal(persistedBatch(state.file, limited), undefined)
  assert.deepEqual(acknowledgments(state.file, limited), expectedKeys)
  assert.deepEqual(await limited.check(jobs), expectedWitnessRows(jobs))
  assert.deepEqual(await healthy.check(jobs), expectedWitnessRows(jobs))
  assert.deepEqual(limited.errors, [])
  assert.deepEqual(healthy.errors, [])
  return { batchSize: jobs.length, results, healthyCheckpointPosts: healthy.deliveries.length,
    pendingWitnessAcceptedAfterExpiry: limited.deliveries.at(-1).witnessAccepted, identicalBatchAcrossRetries: true }
}

function sourceGate() {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  return { entered: entered.promise, release: release.resolve, hold() {
    entered.resolve()
    return release.promise
  } }
}

function beforeSourceRelease(event, run, message) {
  return bounded(Promise.race([event, run.then(() => assert.fail(message))]), message)
}

async function runFeedStall() {
  const jobs = fixtureJobs('stalled-feed', 1)
  const gate = sourceGate()
  const delivered = Promise.withResolvers()
  const witness = await openWitness('stalled-feed-witness', { afterDelivery(_delivery, acknowledgment) {
    delivered.resolve(acknowledgment)
    return acknowledgment
  } })
  const receiver = { async readSourceChanges() {
    await gate.hold()
    return emptyFeed()
  } }
  const state = await seededState('stalled-feed', jobs, [witness], { receiver })
  const reconciler = state.open()
  const run = reconciler.run()
  try {
    await beforeSourceRelease(gate.entered, run, 'The source feed did not reach its gate.')
    assert.deepEqual(await beforeSourceRelease(delivered.promise, run, 'Ready delivery waited for the source feed.'), { accepted: 1 })
    const proof = await witness.check(jobs)
    assert.deepEqual(proof, expectedWitnessRows(jobs))
    gate.release()
    const summary = await bounded(run, 'Feed reconciliation did not finish after release.')
    assert.equal(summary.sourceComplete, true)
    assert.equal(summary.pendingDeliveries, 0)
    assert.equal(summary.acknowledged, 1)
    assert.equal(witness.deliveries.length, 1)
    assert.deepEqual(witness.errors, [])
    return { signedFloorBeforeSourceRelease: proof[0].revision, checkpointPosts: witness.deliveries.length }
  } finally {
    gate.release()
  }
}

function fastPublication(sourceId, recordId) {
  const record = { id: recordId, space_id: source.spaceId, path: '/fast.md', title: 'Fast synthetic publication',
    markdown: 'The synthetic publisher completed this record before the other source returned.', revision: 1, status: 'active', derived: true }
  const payload = { version: 1, issuer, record, receipts: [{ endpoint: source.endpoint, space_id: source.spaceId,
    record_id: sourceId, revision: 1, witness: 'synthetic-source-cursor' }], ancestors: [] }
  const bundle = signDerived(payload, signing.privateKey)
  const publication = job(sourceId, record.id, record.revision, derivedCommitment(payload))
  return { ...publication, bundle }
}

async function runPublicationStall() {
  const [ready, audited] = fixtureJobs('stalled-publication', 2)
  const fast = fastPublication('stall-a-fast-source', 'derived:stall-fast')
  const stalledId = 'stall-b-held-source'
  const gate = sourceGate()
  const readyDelivered = Promise.withResolvers()
  const finishFast = Promise.withResolvers()
  const fastDelivered = Promise.withResolvers()
  const witness = await openWitness('stalled-publication-witness', { previous: [audited], afterDelivery(delivery, acknowledgment) {
    const ids = delivery.rows.map(({ record_id }) => record_id)
    if (ids.includes(ready.row.record_id)) readyDelivered.resolve(acknowledgment)
    if (ids.includes(fast.row.record_id)) fastDelivered.resolve(acknowledgment)
    return acknowledgment
  } })
  const sourceCalls = []
  const receiver = {
    readSourceChanges: emptyFeed,
    async copyPublishedMarkdown(sourceId) {
      sourceCalls.push(sourceId)
      if (sourceId === fast.sourceId) {
        await finishFast.promise
        return fast.row.record_id
      }
      assert.equal(sourceId, stalledId)
      await gate.hold()
      throw new Error('The synthetic source stalled and then became unavailable.')
    },
    async exportDerived(id) {
      assert.equal(id, fast.row.record_id)
      return fast.bundle
    },
    exportDerivedRevisionCheckpoint(ids) {
      assert.deepEqual(ids, [fast.row.record_id])
      return fast.checkpoint
    },
    savePublishedBundle(bundle) { assert.deepEqual(bundle, fast.bundle) },
  }
  const state = await seededState('stalled-publication', [ready, audited], [witness], { receiver, pending: [fast.sourceId, stalledId] })
  inspectState(state.file, (db) => db.prepare('INSERT INTO publication_acks (source_id, witness_key, checkpoint_key) VALUES (?, ?, ?)')
    .run(audited.sourceId, digest(witness.config.endpoint), audited.key))
  const reconciler = state.open()
  const run = reconciler.run()
  try {
    assert.deepEqual(await beforeSourceRelease(readyDelivered.promise, run, 'Ready delivery waited for pending publication.'), { accepted: 1 })
    assert.deepEqual(await witness.check([ready]), expectedWitnessRows([ready]))
    finishFast.resolve()
    await beforeSourceRelease(gate.entered, run, 'The second selected publication did not reach its gate.')
    assert.deepEqual(await beforeSourceRelease(fastDelivered.promise, run, 'A newly committed publication did not wake delivery.'), { accepted: 1 })
    const floors = await witness.check([ready, fast])
    assert.deepEqual(floors, expectedWitnessRows([ready, fast]))
    gate.release()
    const summary = await bounded(run, 'Publication reconciliation did not finish after release.')
    assert.deepEqual(sourceCalls, [fast.sourceId, stalledId])
    assert.deepEqual(witness.deliveries.map(({ rows }) => rows), [batchRows([ready]), batchRows([fast])])
    assert.deepEqual(witness.audits, [expectedWitnessRows([audited])])
    assert.equal(summary.auditRequests, 1)
    assert.equal(summary.published, 1)
    assert.equal(summary.acknowledged, 2)
    assert.equal(summary.pendingPublications, 1)
    assert.equal(summary.pendingDeliveries, 0)
    assert.deepEqual(witness.errors, [])
    return { readySignedFloorBeforeSourceRelease: floors[0].revision, newSignedFloorBeforeSourceRelease: floors[1].revision,
      checkpointPosts: witness.deliveries.length, auditRequests: summary.auditRequests, pendingPublications: summary.pendingPublications }
  } finally {
    finishFast.resolve()
    gate.release()
  }
}

async function runPublicationConcurrency() {
  const heldSources = ['a', 'c', 'd', 'e'].map((letter) => `concurrent-${letter}-held`)
  const [firstHeld, releasedJob] = heldSources
  const early = fastPublication('concurrent-b-fast', 'derived:concurrent-early')
  const later = fastPublication('concurrent-f-fast', 'derived:concurrent-later')
  const signed = new Map([early, later].map((item) => [item.sourceId, item]))
  const holds = new Map(heldSources.map((id) => [id, sourceGate()]))
  const delivered = new Map([early, later].map(({ row }) => [row.record_id, Promise.withResolvers()]))
  const witness = await openWitness('concurrent-publication-witness', { afterDelivery(delivery, acknowledgment) {
    for (const { record_id } of delivery.rows) delivered.get(record_id)?.resolve(acknowledgment)
    return acknowledgment
  } })
  const started = new Set()
  const active = new Map()
  let receivers = 0
  let peakActive = 0

  function createPublicationReceiver() {
    const worker = ++receivers
    let current
    function finish() {
      assert.equal(active.delete(current), true)
      current = undefined
    }
    return {
      async copyPublishedMarkdown(id) {
        assert.equal(current, undefined, 'A receiver was reused while its publication was active.')
        assert.equal(started.has(id), false, 'A source publication started twice in one pass.')
        started.add(id)
        current = id
        active.set(id, worker)
        peakActive = Math.max(peakActive, active.size)
        const hold = holds.get(id)
        if (hold) {
          await hold.hold()
          finish()
          throw new Error('The gated synthetic source is unavailable.')
        }
        return signed.get(id).row.record_id
      },
      async exportDerived(id) {
        const publication = signed.get(current)
        assert.equal(id, publication.row.record_id)
        return publication.bundle
      },
      exportDerivedRevisionCheckpoint(ids) {
        const publication = signed.get(current)
        assert.deepEqual(ids, [publication.row.record_id])
        return publication.checkpoint
      },
      savePublishedBundle(bundle) {
        assert.deepEqual(bundle, signed.get(current).bundle)
        finish()
      },
    }
  }

  const state = await seededState('concurrent-publication', [], [witness], {
    pending: [...heldSources, ...signed.keys()], createPublicationReceiver,
    receiver: { readSourceChanges: emptyFeed, async copyPublishedMarkdown() { assert.fail('The shared feed receiver was used for publication.') } },
  })
  const reconciler = state.open()
  const run = reconciler.run()
  try {
    await beforeSourceRelease(holds.get(firstHeld).entered, run, 'The first selected publication did not reach its gate.')
    const earlyAck = await beforeSourceRelease(delivered.get(early.row.record_id).promise, run, 'The first stalled source blocked independent publication.')
    assert.deepEqual(earlyAck, { accepted: 1 })
    await beforeSourceRelease(Promise.all([...holds.values()].map(({ entered }) => entered)), run, 'Four sources did not occupy the publication slots.')
    const beforeRelease = await witness.check([early, later])
    assert.deepEqual(beforeRelease, [...expectedWitnessRows([early]),
      { record_id: later.row.record_id, revision: null, commitment: null, conflict: false }])
    assert.deepEqual([...active.keys()].sort(), heldSources)
    assert.equal(new Set(active.values()).size, 4)
    assert.equal(started.has(later.sourceId), false, 'A fifth outstanding publication started before a slot was released.')

    holds.get(releasedJob).release()
    const laterAck = await beforeSourceRelease(delivered.get(later.row.record_id).promise, run, 'The waiting source did not use the released slot.')
    assert.deepEqual(laterAck, { accepted: 1 })
    const whileFirstHeld = await witness.check([early, later])
    assert.deepEqual(whileFirstHeld, expectedWitnessRows([early, later]))
    assert.deepEqual([...active.keys()].sort(), heldSources.filter((id) => id !== releasedJob))
    for (const hold of holds.values()) hold.release()
    const summary = await bounded(run, 'Publication workers did not finish after releasing the held sources.')
    assert.equal(active.size, 0)
    assert.equal(started.size, 6)
    assert.equal(receivers, 4)
    assert.equal(peakActive, 4)
    assert.equal(summary.published, 2)
    assert.equal(summary.acknowledged, 2)
    assert.equal(summary.pendingPublications, heldSources.length)
    assert.equal(summary.pendingDeliveries, 0)
    assert.deepEqual(witness.errors, [])
    return { selected: started.size, independentReceivers: receivers, peakActive, waitingSourceBeforeRelease: beforeRelease[1].revision,
      signedFloorsWhileFirstSourceHeld: whileFirstHeld.map(({ revision }) => revision), checkpointPosts: witness.deliveries.length,
      pendingPublications: summary.pendingPublications }
  } finally {
    for (const hold of holds.values()) hold.release()
  }
}

try {
  const scaling = await runScaling()
  const lostAcknowledgment = await runLostAckRace()
  const invalidAcknowledgment = await runExcessiveAck()
  const deliveryPacing = await runDeliveryPacing()
  const stalledFeed = await runFeedStall()
  const stalledPublication = await runPublicationStall()
  const publicationConcurrency = await runPublicationConcurrency()
  const evidence = { passed: true, scope: 'Synthetic signed publication work and real loopback SQLite witnesses',
    scaling, lostAcknowledgment, invalidAcknowledgment, deliveryPacing, stalledFeed, stalledPublication, publicationConcurrency }
  const file = join(directory, 'evidence.json')
  await writeFile(file, JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify({ evidence: file, ...evidence }))
} finally {
  for (const resource of resources.reverse()) await resource.close()
}
