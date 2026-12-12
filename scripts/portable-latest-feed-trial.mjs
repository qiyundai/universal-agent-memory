import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { derivedCommitment, issuerFingerprint, verifyDerived } from './portable-attestations.mjs'
import { PortableReceiver } from './portable-receiver.mjs'
import { verifyRevisionCheckpoint, verifyRevisionWitness } from './portable-revision-proof.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { openPublicationReconciler } from './portable-signed-reconcile.mjs'
import { openRevisionWitnessService } from './portable-signed-service.mjs'
import { callPortablePublisher, openPortablePublisher } from './portable-trial-fixture.mjs'

const { values } = parseArgs({ options: { bundle: { type: 'string', default: '.generated/build' },
  'legacy-bundle': { type: 'string' } } })
const legacy = Boolean(values['legacy-bundle'])
const requestLimit = 30
const burstEdits = 401
const signing = { issuer: 'latest-feed-trial', ...generateKeyPairSync('ed25519') }
const witnessKeys = generateKeyPairSync('ed25519')
const issuerKey = issuerFingerprint(signing.publicKey)
const readToken = randomBytes(32).toString('base64url')
const checkpointToken = randomBytes(32).toString('base64url')

await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/portable-latest-feed-'))
const publisher = await openPortablePublisher(values['legacy-bundle'] ?? values.bundle, undefined, { requestLimit })
const source = { endpoint: publisher.endpoint, spaceId: publisher.fixture.space }
const issuerFile = join(directory, 'issuer.sqlite')
const publicationFile = join(directory, 'publication.sqlite')
const requests = []
let address = '192.0.2.2'
let reconciler
let service

function database(file, action, readOnly = true) {
  const db = new DatabaseSync(file, { readOnly })
  try {
    return action(db)
  } finally {
    db.close()
  }
}

async function readEnvelope(response) {
  const body = await response.clone().text()
  const wire = response.headers.get('content-type')?.includes('text/event-stream')
    ? body.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : body
  return JSON.parse(wire)
}

function createReceiver() {
  return new PortableReceiver({ ...source, file: issuerFile, token: publisher.fixture.clients.reader.token, paceSource: true,
    async fetch(url, options) {
      const { params: { name: tool, arguments: args } } = JSON.parse(options.body)
      const headers = new Headers(options.headers)
      headers.set('CF-Connecting-IP', address)
      const response = await publisher.worker.fetch(url, { ...options, headers })
      const envelope = response.ok ? await readEnvelope(response) : undefined
      const payload = envelope?.result?.structuredContent
      const bodies = tool === 'check_memory_revisions'
        ? (payload?.records ?? []).flatMap(({ record }) => record ? [{ id: record.id, revision: record.revision }] : []) : []
      requests.push({ tool, status: response.status, ids: args.record_ids, groups: args.groups, latest: args.latest_per_record,
        page: tool.startsWith('read_memory_change') ? payload : undefined, bodies })
      return response
    } })
}

function open(recordIds) {
  return openPublicationReconciler({ file: publicationFile, source, signing, recordIds, receiver: createReceiver(),
    createPublicationReceiver: createReceiver, batchPublications: true, filterSourceChanges: true,
    witnesses: [{ endpoint: new URL('/checkpoint', service.endpoint).href, token: checkpointToken }] })
}

function owner(tool, args) {
  return callPortablePublisher(publisher.worker, publisher.fixture.clients.owner, tool, args)
}

async function verifyPublication(note, revision) {
  const row = database(publicationFile, (db) => db.prepare('SELECT * FROM publication_work WHERE source_id = ?').get(note.id))
  assert.equal(row?.revision, revision)
  assert.equal(row.completed, row.requested)
  const saved = database(issuerFile, (db) => db.prepare(
    'SELECT payload, signature FROM receiver_published_bundles WHERE issuer = ? AND record_id = ?').get(signing.issuer, row.record_id))
  const bundle = verifyDerived(saved, signing.publicKey)
  assert.equal(bundle?.issuer, signing.issuer)
  assert.equal(bundle.record.id, row.record_id)
  assert.equal(bundle.record.revision, revision)
  assert.equal(bundle.record.markdown, note.markdown)
  assert.deepEqual(bundle.receipts.map(({ endpoint, space_id, record_id, revision }) => ({ endpoint, space_id, record_id, revision })),
    [{ endpoint: source.endpoint, space_id: source.spaceId, record_id: note.id, revision: note.revision }])
  const floor = { record_id: row.record_id, revision, commitment: derivedCommitment(bundle) }
  const checkpoint = verifyRevisionCheckpoint({ payload: row.payload, signature: row.signature }, signing.publicKey)
  assert.equal(checkpoint?.issuer, signing.issuer)
  assert.deepEqual(checkpoint.records, [floor])
  const receipts = database(publicationFile, (db) => db.prepare('SELECT checkpoint_key FROM publication_acks WHERE source_id = ?')
    .all(note.id).map(({ checkpoint_key }) => checkpoint_key))
  assert.deepEqual(receipts, [row.checkpoint_key])

  const nonce = randomBytes(16).toString('hex')
  const reply = await fetch(new URL('/check', service.endpoint), { method: 'POST', redirect: 'error',
    signal: AbortSignal.timeout(5000), headers: { Authorization: `Bearer ${readToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ issuer: signing.issuer, issuer_key: issuerKey, nonce, record_ids: [row.record_id] }) })
  assert.equal(reply.status, 200)
  const proof = verifyRevisionWitness(await reply.json(), witnessKeys.publicKey)
  assert.deepEqual([proof?.version, proof?.issuer, proof?.issuer_key, proof?.nonce], [2, signing.issuer, issuerKey, nonce])
  assert.deepEqual(proof.records, [{ ...floor, conflict: false }])
  return row.record_id
}

function settleFixtureWork() {
  const settled = database(publicationFile, (db) => db.prepare(
    'UPDATE publication_work SET completed = requested WHERE requested > completed').run().changes, false)
  assert.ok(settled > 0)
  database(issuerFile, (db) => db.prepare('UPDATE receiver_source_pacing SET retry_at = 0 WHERE retry_at > 0').run(), false)
  return settled
}

function configuredGroups(hot, target) {
  const groups = database(publicationFile, (db) => db.prepare(
    'SELECT record_ids, initialized, cursor, through FROM publication_feed_groups ORDER BY record_ids').all())
  const ids = groups.map(({ record_ids }) => JSON.parse(record_ids))
  assert.deepEqual(ids.map((entry) => entry.length), [256, 2])
  assert.deepEqual(ids[1], [hot.id, target.id].sort())
  const head = groups[0].cursor
  assert.ok(head && groups.every((group) => group.initialized === 1 && group.through === null && group.cursor === head))
  return { ids, head }
}

async function makeBurst(hot) {
  const markdown = (index) => 'Synthetic selected source edit ' + (index + 1) + '.'
  for (let start = 0; start < burstEdits; start += 32) {
    const updates = Array.from({ length: Math.min(32, burstEdits - start) }, (_, offset) =>
      publisher.db.prepare(`UPDATE records SET revision = revision + 1, updated_at = ?, markdown = ?
        WHERE id = ? AND revision = ?`).bind(new Date().toISOString(), markdown(start + offset), hot.id, hot.revision + start + offset))
    const applied = await publisher.db.batch(updates)
    assert.ok(applied.every(({ meta }) => meta.changes > 0))
  }
  const journal = await publisher.db.prepare('SELECT COUNT(*) AS count, MAX(revision) AS last FROM changes WHERE space_id = ? AND record_id = ? AND revision > ?')
    .bind(source.spaceId, hot.id, hot.revision).first()
  assert.deepEqual(journal, { count: burstEdits, last: hot.revision + burstEdits })
  return { ...hot, revision: journal.last, markdown: markdown(burstEdits - 1) }
}

function observedWire(log, target, hot) {
  assert.ok(log.every(({ status }) => status === 200))
  const feed = log.filter(({ tool }) => tool === 'read_memory_change_groups' || tool === 'read_memory_changes')
  const notices = feed.flatMap(({ page }) => page?.groups?.flatMap(({ changes }) => changes ?? []) ?? page?.changes ?? [])
  const noteChecks = log.filter(({ tool }) => tool === 'check_memory_revisions')
  const bodies = noteChecks.flatMap((entry) => entry.bodies)
  for (const { id, revision } of bodies) {
    assert.equal(revision, id === hot.id ? hot.revision : id === target.id ? target.revision : undefined)
  }
  return { feed, notices, bodies, requests: log.length,
    metrics: {
      feedRequests: feed.length, hotNotices: notices.filter(({ record_id }) => record_id === hot.id).length,
      targetNotices: notices.filter(({ record_id }) => record_id === target.id).length,
      hotRevisionChecks: noteChecks.filter(({ ids }) => ids?.includes(hot.id)).length,
      targetRevisionChecks: noteChecks.filter(({ ids }) => ids?.includes(target.id)).length,
      hotBodies: bodies.filter(({ id }) => id === hot.id).length, targetBodies: bodies.filter(({ id }) => id === target.id).length,
    } }
}

async function latestTrial() {
  const markdown = 'Original selected target before the high-churn source burst.'
  const created = await owner('create_memory', { space_id: source.spaceId, path: 'latest-feed/target.md',
    title: 'Selected target', type: 'note', markdown })
  const target = { ...created, markdown }
  const hot = await publisher.db.prepare('SELECT id, revision, markdown FROM records WHERE id = ?').bind(publisher.fixture.stateId).first()
  const missing = Array.from({ length: 256 }, (_, index) =>
    '00000000-0000-4000-8000-' + index.toString(16).padStart(12, '0'))
  assert.ok(target.id > missing.at(-1) && hot.id > missing.at(-1))

  reconciler = open([target.id, hot.id])
  const seed = await reconciler.run()
  assert.equal(seed.published, 2)
  assert.equal(seed.acknowledged, 2)
  const targetOrigin = await verifyPublication(target, 1)
  const hotOrigin = await verifyPublication(hot, 1)
  await reconciler.close()

  const selected = [...missing, target.id, hot.id]
  address = '192.0.2.3'
  reconciler = open(selected)
  assert.equal((await reconciler.run()).sourceComplete, true)
  await reconciler.close()
  const isolatedEnrollmentRows = settleFixtureWork()
  const before = configuredGroups(hot, target)
  const changedHot = await makeBurst(hot)
  const changedMarkdown = 'This authenticated target correction follows the selected 401-edit burst.'
  const edited = await owner('update_memory', { record_id: target.id, expected_revision: target.revision, patch: { markdown: changedMarkdown } })
  assert.equal(edited.revision, 2)
  const changedTarget = { ...target, markdown: changedMarkdown, revision: edited.revision }
  const { cursor: through } = await owner('read_memory_changes', { space_id: source.spaceId })
  assert.ok(through && through !== before.head)

  address = '192.0.2.4'
  requests.length = 0
  reconciler = open(selected)
  const first = await reconciler.run()
  const wire = observedWire(requests, changedTarget, changedHot)
  assert.deepEqual(wire.feed[0].groups.map(({ record_ids }) => record_ids), before.ids)
  assert.ok(wire.feed[0].groups.every(({ after, through }) => after === before.head && through === undefined))
  assert.equal(wire.feed[0].latest, true)
  assert.equal(await verifyPublication(changedHot, 2), hotOrigin)
  assert.equal(wire.metrics.hotRevisionChecks, legacy ? 4 : 3)
  assert.equal(wire.metrics.hotBodies, legacy ? 2 : 1)

  if (!legacy) {
    assert.equal(first.pages, 2)
    assert.equal(first.sourceComplete, true)
    assert.equal(first.published, 2)
    assert.equal(first.acknowledged, 2)
    assert.equal(first.pendingPublications, 0)
    assert.equal(first.pendingDeliveries, 0)
    assert.equal(wire.metrics.feedRequests, 1)
    const [{ page }] = wire.feed
    assert.equal(page.latest_per_record, true)
    assert.deepEqual(page.groups, [
      { record_ids: before.ids[0], changes: [], cursor: through, through, has_more: false },
      { record_ids: before.ids[1], changes: [{ record_id: hot.id, revision: changedHot.revision }, { record_id: target.id, revision: 2 }],
        cursor: through, through, has_more: false },
    ])
    assert.equal(wire.metrics.targetRevisionChecks, 3)
    assert.equal(wire.metrics.targetBodies, 1)
    assert.equal(await verifyPublication(changedTarget, 2), targetOrigin)
    assert.equal(configuredGroups(hot, target).head, through)
    return { isolatedEnrollmentRows, first: { result: first, applicationRequests: wire.requests, ...wire.metrics,
      hotSourceRevision: changedHot.revision, hotWitnessRevision: 2, targetWitnessRevision: 2 } }
  }

  assert.equal(first.pages, 8)
  assert.equal(first.sourceComplete, false)
  assert.equal(first.published, 1)
  assert.equal(first.acknowledged, 1)
  assert.ok(wire.feed.every(({ page }) => page && !Object.hasOwn(page, 'latest_per_record')))
  assert.ok(wire.metrics.hotNotices >= 240)
  assert.equal(wire.metrics.targetNotices, 0)
  assert.equal(wire.metrics.targetRevisionChecks, 0)
  assert.equal(await verifyPublication(target, 1), targetOrigin)
  await reconciler.close()
  address = '192.0.2.5'
  requests.length = 0
  reconciler = open(selected)
  const recovered = await reconciler.run()
  const resumed = observedWire(requests, changedTarget, changedHot)
  assert.equal(recovered.sourceComplete, true)
  assert.equal(recovered.published, 1)
  assert.equal(recovered.acknowledged, 1)
  assert.equal(recovered.pendingPublications, 0)
  assert.equal(resumed.metrics.targetNotices, 1)
  assert.equal(resumed.metrics.targetRevisionChecks, 4)
  assert.equal(resumed.metrics.targetBodies, 2)
  assert.equal(await verifyPublication(changedTarget, 2), targetOrigin)
  assert.equal(await verifyPublication(changedHot, 2), hotOrigin)
  assert.equal(configuredGroups(hot, target).head, through)
  return { isolatedEnrollmentRows, first: { result: first, applicationRequests: wire.requests, ...wire.metrics,
    hotSourceRevision: changedHot.revision, hotWitnessRevision: 2, targetWitnessRevision: 1 },
  resumed: { result: recovered, applicationRequests: resumed.requests, ...resumed.metrics, targetWitnessRevision: 2 } }
}

try {
  const witness = new PortableRevisionWitness({ file: join(directory, 'witness.sqlite'), privateKey: witnessKeys.privateKey,
    issuers: { [signing.issuer]: signing.publicKey } })
  service = await openRevisionWitnessService(witness, { readToken, checkpointToken })
  const trial = await latestTrial()
  const evidence = { passed: true, legacyGroupedHistory: legacy, selectedRecords: 258, sourceQuota: requestLimit,
    sameScopeBurstEdits: burstEdits, ...trial }
  const file = join(directory, 'evidence.json')
  await writeFile(file, JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify({ evidence: file, ...evidence }))
} finally {
  await reconciler?.close()
  await Promise.all([service?.close(), publisher.close()])
}
