import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { derivedCommitment, issuerFingerprint, verifyDerived } from './portable-attestations.mjs'
import { PortableReceiver } from './portable-receiver.mjs'
import { verifyRevisionCheckpoint, verifyRevisionWitness } from './portable-revision-proof.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { openPublicationReconciler } from './portable-signed-reconcile.mjs'
import { openRevisionWitnessService } from './portable-signed-service.mjs'
import { callPortablePublisher, openPortablePublisher } from './portable-trial-fixture.mjs'

const { values } = parseArgs({ options: { bundle: { type: 'string', default: '.generated/build' }, baseline: { type: 'boolean' } } })
const requestLimit = 30
const quotaWindowMs = 60_000
const minimumQuietWindowMs = 10_000
const quietPolls = 9
const selectedCount = 1024
const signing = { issuer: 'quiet-selected-feed-trial', ...generateKeyPairSync('ed25519') }
const witnessKeys = generateKeyPairSync('ed25519')
const issuerKey = issuerFingerprint(signing.publicKey)
const readToken = randomBytes(32).toString('base64url')
const checkpointToken = randomBytes(32).toString('base64url')

await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/portable-quiet-feed-'))
const publisher = await openPortablePublisher(values.bundle, undefined, { requestLimit })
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

async function readFeed(response) {
  const body = await response.clone().text()
  const wire = response.headers.get('content-type')?.includes('text/event-stream')
    ? body.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : body
  return JSON.parse(wire).result?.structuredContent
}

function createReceiver() {
  return new PortableReceiver({ ...source, file: issuerFile, token: publisher.fixture.clients.reader.token, paceSource: true,
    async fetch(url, options) {
      const { params: { name: tool, arguments: args } } = JSON.parse(options.body)
      const headers = new Headers(options.headers)
      headers.set('CF-Connecting-IP', address)
      const response = await publisher.worker.fetch(url, { ...options, headers })
      const grouped = tool === 'read_memory_change_groups'
      const scopes = grouped ? args.groups : tool === 'read_memory_changes' ? [args] : []
      const result = scopes.length && response.ok ? await readFeed(response) : undefined
      requests.push({ tool, status: response.status, ids: args.record_ids,
        scopes: scopes.map(({ record_ids, after }, index) => ({ ids: record_ids, after,
          page: grouped ? result?.groups?.[index] : result })) })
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
  assert.ok(settled >= selectedCount - 1)
  database(issuerFile, (db) => db.prepare('UPDATE receiver_source_pacing SET retry_at = 0 WHERE retry_at > 0').run(), false)
  return settled
}

function findSettledHead(target) {
  const groups = database(publicationFile, (db) => db.prepare(
    'SELECT record_ids, initialized, cursor, through FROM publication_feed_groups ORDER BY record_ids').all())
  assert.equal(groups.length, 4)
  assert.ok(groups.every((group) => group.initialized === 1 && group.through === null && JSON.parse(group.record_ids).length === 256))
  const head = groups[0].cursor
  assert.ok(head && groups.every(({ cursor }) => cursor === head))
  assert.deepEqual(groups.map(({ record_ids }) => JSON.parse(record_ids).includes(target.id)), [false, false, false, true])
  return head
}

async function measureQuiet(selected) {
  const remaining = quotaWindowMs - Date.now() % quotaWindowMs
  if (remaining <= minimumQuietWindowMs) await delay(remaining + 250)
  address = '192.0.2.4'
  requests.length = 0
  reconciler = open(selected)
  const cycles = []
  for (let poll = 0; poll < quietPolls; poll++) {
    if (poll === 4) {
      await reconciler.close()
      reconciler = open(selected)
    }
    const start = requests.length
    const result = await reconciler.run()
    assert.equal(result.published, 0)
    assert.equal(result.acknowledged, 0)
    assert.equal(result.pendingPublications, 0)
    const count = requests.length - start
    if (!values.baseline) {
      assert.equal(count, 1)
      assert.equal(result.pages, 1)
      assert.equal(result.sourceComplete, true)
    }
    cycles.push({ feedRequests: count, pages: result.pages, sourceComplete: result.sourceComplete })
  }
  const wire = [...requests]
  assert.ok(wire.every(({ scopes }) => scopes.length === (values.baseline ? 1 : 4) &&
    scopes.every(({ ids }) => ids?.length === 256)))
  assert.equal(new Set(wire.map(({ scopes }) => scopes[0].ids[0])).size, 4)
  const rateLimited = wire.filter(({ status }) => status === 429).length
  assert.equal(wire.length, values.baseline ? 31 : 9)
  assert.equal(rateLimited, values.baseline ? 1 : 0)
  assert.ok(wire.every(({ status }) => status === 200 || status === 429))
  return { cycles, wireRequests: wire.length, rateLimited, noteChecks: 0, reopenedAfterPoll: 4 }
}

async function observeEdit(target, settledHead, originId) {
  const markdown = 'An authenticated correction changes the last selected group after nine quiet polls.'
  const edited = await owner('update_memory', { record_id: target.id, expected_revision: target.revision, patch: { markdown } })
  assert.equal(edited.revision, 2)
  requests.length = 0
  const result = await reconciler.run()
  if (values.baseline) {
    assert.equal(requests.length, 0)
    assert.equal(result.sourceComplete, false)
    assert.equal(result.published, 0)
    assert.equal(result.acknowledged, 0)
    assert.equal(await verifyPublication(target, 1), originId)
    return { result, feedRequests: 0, noteChecks: 0, witnessedRevision: 1 }
  }

  const feedWire = requests.filter(({ scopes }) => scopes.length)
  const feeds = feedWire.flatMap(({ scopes }) => scopes)
  const checks = requests.filter(({ tool }) => tool === 'check_memory_revisions')
  assert.ok(requests.every(({ status }) => status === 200))
  assert.equal(feedWire.length, 1)
  assert.equal(feeds.length, 4)
  const first = feeds[0]
  assert.ok(first.ids?.length === 256 && !first.ids.includes(target.id))
  assert.equal(first.after, settledHead)
  const changedHead = first.page?.through
  assert.ok(changedHead && changedHead !== settledHead)
  assert.deepEqual(first.page, { changes: [], cursor: changedHead, through: changedHead, has_more: false, record_ids: first.ids })
  const matched = feeds.filter(({ page }) => page?.changes?.length)
  assert.equal(matched.length, 1)
  assert.ok(matched[0].ids.includes(target.id))
  assert.deepEqual(matched[0].page.record_ids, matched[0].ids)
  assert.deepEqual(matched[0].page.changes, [{ record_id: target.id, revision: 2 }])
  assert.equal(matched[0].page.through, changedHead)

  assert.ok(checks.length > 0 && checks.every(({ ids }) => ids?.length === 1 && ids[0] === target.id))
  assert.equal(result.sourceComplete, true)
  assert.equal(result.published, 1)
  assert.equal(result.acknowledged, 1)
  assert.equal(result.pendingPublications, 0)
  assert.equal(result.pendingDeliveries, 0)
  assert.equal(await verifyPublication({ ...target, markdown, revision: edited.revision }, 2), originId)
  return { result, feedRequests: feedWire.length, groupPages: feeds.length, noteChecks: checks.length,
    firstUnrelatedGroupNotices: first.page.changes.length, confirmedHeadAdvanced: true, witnessedRevision: 2 }
}

try {
  const witness = new PortableRevisionWitness({ file: join(directory, 'witness.sqlite'), privateKey: witnessKeys.privateKey,
    issuers: { [signing.issuer]: signing.publicKey } })
  service = await openRevisionWitnessService(witness, { readToken, checkpointToken })
  const markdown = 'The original synthetic selected note.'
  const created = await owner('create_memory', { space_id: source.spaceId, path: 'quiet-selected-feed/target.md',
    title: 'Quiet selected note', type: 'note', markdown })
  const target = { ...created, markdown }
  const missing = Array.from({ length: selectedCount - 1 }, (_, index) =>
    '00000000-0000-4000-8000-' + index.toString(16).padStart(12, '0'))
  assert.ok(target.id > missing.at(-1))
  const selected = [...missing, target.id]
  reconciler = open([target.id])
  assert.equal((await reconciler.run()).acknowledged, 1)
  const originId = await verifyPublication(target, 1)
  await reconciler.close()

  address = '192.0.2.3'
  reconciler = open(selected)
  assert.equal((await reconciler.run()).sourceComplete, true)
  await reconciler.close()
  const isolatedEnrollmentRows = settleFixtureWork()
  const quiet = await measureQuiet(selected)
  const settledHead = findSettledHead(target)
  const edit = await observeEdit(target, settledHead, originId)
  const evidence = { passed: true, baseline: Boolean(values.baseline), selectedRecords: selected.length, groups: 4,
    sourceQuota: requestLimit, isolatedEnrollmentRows, quiet, edit }
  const file = join(directory, 'evidence.json')
  await writeFile(file, JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify({ evidence: file, ...evidence }))
} finally {
  await reconciler?.close()
  await Promise.all([service?.close(), publisher.close()])
}
