import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { makeFixture } from './fixture.mjs'
import { derivedCommitment, issuerFingerprint, verifyDerived } from './portable-attestations.mjs'
import { PortableReceiver } from './portable-receiver.mjs'
import { verifyRevisionCheckpoint, verifyRevisionWitness } from './portable-revision-proof.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { publishPortableNote } from './portable-signed-publisher.mjs'
import { openPublicationReconciler } from './portable-signed-reconcile.mjs'
import { openRevisionWitnessService } from './portable-signed-service.mjs'
import { callPortablePublisher, openPortablePublisher } from './portable-trial-fixture.mjs'

const { values } = parseArgs({ options: { bundle: { type: 'string', default: '.generated/build' } } })
const requestLimit = 20
const issuer = 'source-pacing-trial'
const signing = { issuer, ...generateKeyPairSync('ed25519') }
const witnessKeys = generateKeyPairSync('ed25519')
const readToken = randomBytes(32).toString('base64url')
const checkpointToken = randomBytes(32).toString('base64url')
const fixture = makeFixture()

await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/portable-source-pacing-'))
const issuerFile = join(directory, 'issuer.sqlite')
const publisherFile = join(directory, 'publication.sqlite')
const worker = await openPortablePublisher(values.bundle, fixture, { requestLimit })
const source = { endpoint: worker.endpoint, spaceId: fixture.space }
const sourceRequests = []
let address = '192.0.2.2'
let phase = 'prepare'
let lateResponse
let service
let reconciler

function workerClient(fixtureAddress) {
  return { fetch(url, options) {
    const headers = new Headers(options.headers)
    headers.set('CF-Connecting-IP', fixtureAddress)
    return worker.worker.fetch(url, { ...options, headers })
  } }
}

function createReceiver() {
  return new PortableReceiver({ ...source, file: issuerFile, token: fixture.clients.reader.token, paceSource: true,
    async fetch(url, options) {
      const { params: { name } } = JSON.parse(options.body)
      const response = await workerClient(address).fetch(url, options)
      const measured = { phase, tool: name, status: response.status, retryAfter: response.headers.get('retry-after') }
      sourceRequests.push(measured)
      const held = lateResponse
      if (held && name === 'read_memory_changes' && response.status === 200) {
        lateResponse = undefined
        held.entered.resolve(measured)
        await held.release.promise
      }
      return response
    } })
}

function withDatabase(file, action) {
  const db = new DatabaseSync(file)
  try {
    return action(db)
  } finally {
    db.close()
  }
}

function stagePublication(note, published, cursor) {
  const { payload, signature } = published.checkpoint
  const key = createHash('sha256').update(`${payload}.${signature}`).digest('hex')
  withDatabase(publisherFile, (db) => {
    db.exec('BEGIN IMMEDIATE')
    try {
      assert.equal(db.prepare('UPDATE publication_feed SET initialized = 1, cursor = ? WHERE singleton = 1').run(cursor).changes, 1)
      assert.equal(db.prepare(`UPDATE publication_work SET completed = requested, record_id = ?, revision = ?,
        checkpoint_key = ?, payload = ?, signature = ? WHERE source_id = ?`)
        .run(published.record_id, published.revision, key, payload, signature, note.id).changes, 1)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  })
}

async function signedFloors(ids) {
  const nonce = randomBytes(16).toString('hex')
  const issuerKey = issuerFingerprint(signing.publicKey)
  const response = await fetch(new URL('/check', service.endpoint), { method: 'POST', redirect: 'error',
    signal: AbortSignal.timeout(5000), headers: { Authorization: `Bearer ${readToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ issuer, issuer_key: issuerKey, nonce, record_ids: ids }) })
  assert.equal(response.status, 200)
  const proof = verifyRevisionWitness(await response.json(), witnessKeys.publicKey)
  assert.equal(proof?.version, 2)
  assert.equal(proof.issuer, issuer)
  assert.equal(proof.issuer_key, issuerKey)
  assert.equal(proof.nonce, nonce)
  assert.deepEqual(proof.records.map(({ record_id }) => record_id), ids)
  return proof.records
}

async function bounded(promise, message) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), 5000) })])
  } finally {
    clearTimeout(timer)
  }
}

async function observeQuota() {
  address = '192.0.2.3'
  const quotaClient = workerClient(address)
  for (let index = 0; index < requestLimit - 1; index++) {
    await callPortablePublisher(quotaClient, fixture.clients.reader, 'check_memory_revisions',
      { space_id: fixture.space, record_ids: [fixture.stateId] })
  }
  phase = 'quota'
  const held = { entered: Promise.withResolvers(), release: Promise.withResolvers() }
  lateResponse = held
  const original = createReceiver()
  const late = original.readSourceChanges()
  try {
    const ok = await bounded(Promise.race([held.entered.promise, late.then(() => {
      assert.fail('The native Worker did not issue the last allowed response before quota exhaustion.')
    })]), 'The 200 response did not reach its gate.')
    assert.equal(ok.status, 200)
    const concurrent = createReceiver()
    await concurrent.readSourceChanges()
    assert.deepEqual(sourceRequests.filter(({ phase }) => phase === 'quota').map(({ tool, status, retryAfter }) => ({ tool, status, retryAfter })),
      [{ tool: 'read_memory_changes', status: 200, retryAfter: null }, { tool: 'read_memory_changes', status: 429, retryAfter: '60' }])
    const retryAt = concurrent.sourceRetryAt?.()
    held.release.resolve()
    await late
    return { retryAt, afterLate: original.sourceRetryAt?.() }
  } finally {
    held.release.resolve()
    await late
  }
}

function archivedCheckpoint(published) {
  const proof = verifyRevisionCheckpoint(published.checkpoint, signing.publicKey)
  const bundle = verifyDerived(published.bundle, signing.publicKey)
  assert.equal(proof?.issuer, issuer)
  const expected = { record_id: published.record_id, revision: published.revision, commitment: derivedCommitment(bundle) }
  assert.deepEqual(proof.records, [expected])
  return expected
}

function pendingRows() {
  return withDatabase(publisherFile, (db) => db.prepare(`SELECT source_id, record_id, revision, requested, completed, payload, signature
    FROM publication_work ORDER BY source_id`).all())
}

try {
  const notes = []
  for (let index = 0; index < 3; index++) {
    notes.push(await callPortablePublisher(workerClient('192.0.2.1'), fixture.clients.owner, 'create_memory', {
      space_id: fixture.space, path: `source-pacing/${index}.md`, title: `Fixture note ${index}`,
      type: 'note', markdown: `Synthetic Markdown for source pacing, item ${index}.`,
    }))
  }
  const [ready, ...deferred] = notes
  const preparer = createReceiver()
  const staged = await publishPortableNote(preparer, ready.id, signing)
  const expected = archivedCheckpoint(staged)
  assert.equal(expected.revision, 1)
  const anchor = await preparer.readSourceChanges()
  assert.ok(anchor?.cursor)

  const witness = new PortableRevisionWitness({ file: join(directory, 'witness.sqlite'),
    privateKey: witnessKeys.privateKey, issuers: { [issuer]: signing.publicKey } })
  service = await openRevisionWitnessService(witness, { readToken, checkpointToken })
  const options = { file: publisherFile, source, createPublicationReceiver: createReceiver, batchPublications: true, signing,
    recordIds: notes.map(({ id }) => id), witnesses: [{ endpoint: `${service.endpoint}/checkpoint`, token: checkpointToken }] }
  const open = () => openPublicationReconciler({ ...options, receiver: createReceiver() })
  reconciler = open()
  stagePublication(ready, staged, anchor.cursor)
  assert.deepEqual(await signedFloors([staged.record_id]),
    [{ record_id: staged.record_id, revision: null, commitment: null, conflict: false }])

  const { retryAt, afterLate } = await observeQuota()
  await reconciler.close()
  const reopened = createReceiver()
  reconciler = open()
  phase = 'paused'
  const beforePause = sourceRequests.length
  await reopened.readSourceChanges({ after: anchor.cursor })
  const copy = await reopened.importRecords([deferred[0].id])
  const paused = await reconciler.run()
  const quiet = await reconciler.run()
  assert.equal(sourceRequests.length - beforePause, 0, 'Source HTTP requests escaped the persisted quota pause after reopening.')
  assert.ok(Number.isSafeInteger(retryAt) && retryAt > Date.now() + 50_000, 'The real Retry-After did not become a durable deadline.')
  assert.equal(afterLate, retryAt, 'A late HTTP 200 cleared the newer source deadline.')
  assert.equal(reopened.sourceRetryAt(), retryAt)
  assert.deepEqual(copy.records, [])
  assert.equal(paused.sourceComplete, false)
  assert.equal(paused.pendingPublications, deferred.length)
  assert.equal(paused.published, 0)
  assert.equal(paused.acknowledged, 1)
  assert.equal(paused.pendingDeliveries, 0)
  assert.equal(quiet.acknowledged, 0)
  assert.equal(quiet.pendingPublications, deferred.length)
  assert.deepEqual(await signedFloors([staged.record_id]), [{ ...expected, conflict: false }])

  withDatabase(issuerFile, (db) => {
    assert.equal(db.prepare('UPDATE receiver_source_pacing SET retry_at = 0 WHERE singleton = 1 AND retry_at = ?').run(retryAt).changes, 1)
  })
  address = '192.0.2.4'
  phase = 'resumed'
  const resumed = await reconciler.run()
  assert.equal(resumed.sourceComplete, true)
  assert.equal(resumed.published, deferred.length)
  assert.equal(resumed.acknowledged, deferred.length)
  assert.equal(resumed.pendingPublications, 0)
  assert.equal(resumed.pendingDeliveries, 0)
  const rows = pendingRows()
  assert.equal(rows.length, notes.length)
  assert.ok(rows.every(({ requested, completed }) => requested === completed))
  const floors = []
  for (const { source_id, record_id, revision, payload, signature } of rows) {
    const bundle = await reopened.readPublishedBundle(issuer, record_id, 0)
    const proof = verifyDerived(bundle, signing.publicKey)
    assert.equal(proof?.record.markdown, notes.find(({ id }) => id === source_id).markdown)
    floors.push({ ...archivedCheckpoint({ bundle, record_id, revision, checkpoint: { payload, signature } }), conflict: false })
  }
  assert.deepEqual(await signedFloors(floors.map(({ record_id }) => record_id)), floors)
  const resumedRequests = sourceRequests.filter(({ phase }) => phase === 'resumed')
  assert.ok(resumedRequests.every(({ status }) => status === 200))
  assert.ok(resumedRequests.some(({ tool }) => tool === 'read_memory_changes'))
  assert.ok(resumedRequests.some(({ tool }) => tool === 'check_memory_revisions'))

  const evidence = { passed: true, sourceQuota: { status: 429, retryAfterSeconds: 60, deadline: retryAt, requestsPerWindow: requestLimit },
    sourceRequestsWhilePaused: 0, issuerAndPublisherReopened: true, lateSuccessPreservedDeadline: true,
    readyWitnessRevisionDuringPause: expected.revision, paused, quiet, resumed,
    expiry: 'Aged the issuer deadline and opened a fresh quota bucket on the same disposable Worker.',
    resumedFeedRequests: resumedRequests.filter(({ tool }) => tool === 'read_memory_changes').length,
    resumedNoteRequests: resumedRequests.filter(({ tool }) => tool === 'check_memory_revisions').length,
    verifiedWitnessFloors: floors.map(({ revision }) => revision) }
  const file = join(directory, 'evidence.json')
  await writeFile(file, JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify({ evidence: file, ...evidence }))
} finally {
  await reconciler?.close()
  await Promise.all([service?.close(), worker.close()])
}
