import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { derivedCommitment, issuerFingerprint, verifyDerived } from './portable-attestations.mjs'
import { PortableReceiver } from './portable-receiver.mjs'
import { verifyRevisionCheckpoint, verifyRevisionWitness } from './portable-revision-proof.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { openPublicationReconciler } from './portable-signed-reconcile.mjs'
import { openRevisionWitnessService } from './portable-signed-service.mjs'
import { callPortablePublisher, openPortablePublisher } from './portable-trial-fixture.mjs'

const { values } = parseArgs({ options: { bundle: { type: 'string', default: '.generated/build' }, baseline: { type: 'boolean' },
  'legacy-bundle': { type: 'string' } } })
const requestLimit = 30
const quotaWindowMs = 60_000
const minimumQuotaWindowMs = 12_000
const quietPolls = 3
const churnPolls = 9
const selectedCount = 1024
const signing = { issuer: 'multi-group-feed-trial', ...generateKeyPairSync('ed25519') }
const witnessKeys = generateKeyPairSync('ed25519')
const issuerKey = issuerFingerprint(signing.publicKey)
const readToken = randomBytes(32).toString('base64url')
const checkpointToken = randomBytes(32).toString('base64url')

await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/portable-multi-group-feed-'))
const publisher = await openPortablePublisher(values['legacy-bundle'] ?? values.bundle, undefined, { requestLimit })
const source = { endpoint: publisher.endpoint, spaceId: publisher.fixture.space }
const issuerFile = join(directory, 'issuer.sqlite')
let publicationFile = join(directory, 'publication.sqlite')
const unsupportedSource = createMcpHandler(() => {
  const server = new McpServer({ name: 'ordinary-source-fixture', version: '1.0.0' })
  server.registerTool('read_memory_changes', {}, async () => ({ content: [] }))
  return server
})
let emulateUnsupported = false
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
      const response = emulateUnsupported && tool === 'read_memory_change_groups'
        ? await unsupportedSource.fetch(new Request(url, { ...options, headers }))
        : await publisher.worker.fetch(url, { ...options, headers })
      const feed = tool.startsWith('read_memory_change')
      const digestCheck = tool === 'check_memory_revisions' && args.include_body_digests === true && !Object.hasOwn(args, 'known_revisions')
      const envelope = (feed || digestCheck) && response.ok ? await readEnvelope(response) : undefined
      requests.push({ tool, status: response.status, ids: args.record_ids, groups: args.groups,
        page: feed ? envelope?.result?.structuredContent : undefined, error: envelope?.error,
        digestVerified: digestCheck && envelope?.result?.structuredContent?.includes_body_digests === true })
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

function missingIds(count) {
  return Array.from({ length: count }, (_, index) =>
    '00000000-0000-4000-8000-' + index.toString(16).padStart(12, '0'))
}

function batchPages(attempts, previousHead) {
  const feeds = attempts.filter(({ tool }) => tool.startsWith('read_memory_change'))
  assert.equal(feeds.length, 1)
  const [feed] = feeds
  assert.equal(feed.tool, 'read_memory_change_groups')
  assert.equal(feed.status, 200)
  assert.equal(feed.groups.length, 4)
  assert.equal(feed.page.groups.length, 4)
  const ids = feed.groups.flatMap(({ record_ids }) => record_ids)
  assert.equal(new Set(ids).size, selectedCount)
  assert.deepEqual(feed.groups.map(({ after, through, record_ids }) => [after, through, record_ids.length]),
    Array.from({ length: 4 }, () => [previousHead, undefined, 256]))
  const through = feed.page.groups[0].through
  assert.ok(through)
  for (const [index, page] of feed.page.groups.entries()) {
    assert.deepEqual(page.record_ids, feed.groups[index].record_ids)
    assert.deepEqual([page.cursor, page.through, page.has_more], [through, through, false])
  }
  return { through, pages: feed.page.groups }
}

async function createTarget(name) {
  const markdown = 'Original synthetic selected source for ' + name + '.'
  const created = await owner('create_memory', { space_id: source.spaceId, path: `multi-group-feed/${name}.md`,
    title: 'Selected feed trial note', type: 'note', markdown })
  return { ...created, markdown }
}

async function editTarget(target, markdown) {
  const edited = await owner('update_memory', { record_id: target.id, expected_revision: target.revision, patch: { markdown } })
  assert.equal(edited.revision, target.revision + 1)
  return { ...target, markdown, revision: edited.revision }
}

async function initialize(target, selected, addressSuffix) {
  address = '192.0.2.' + addressSuffix
  reconciler = open([target.id])
  assert.equal((await reconciler.run()).acknowledged, 1)
  const originId = await verifyPublication(target, 1)
  await reconciler.close()

  address = '192.0.2.' + (addressSuffix + 1)
  reconciler = open(selected)
  assert.equal((await reconciler.run()).sourceComplete, true)
  await reconciler.close()
  return { originId, isolatedEnrollmentRows: settleFixtureWork() }
}

async function measureChurn() {
  const target = await createTarget('churn-target')
  const missing = missingIds(selectedCount - 1)
  assert.ok(target.id > missing.at(-1))
  const selected = [...missing, target.id]
  const { originId, isolatedEnrollmentRows } = await initialize(target, selected, 2)
  let head = findSettledHead(target)
  const remaining = quotaWindowMs - Date.now() % quotaWindowMs
  if (remaining <= minimumQuotaWindowMs) await delay(remaining + 250)
  address = '192.0.2.4'
  reconciler = open(selected)
  const quiet = []
  for (let poll = 0; poll < quietPolls; poll++) {
    requests.length = 0
    const result = await reconciler.run()
    assert.equal(result.sourceComplete, true)
    assert.equal(result.pendingPublications, 0)
    assert.equal(result.published, 0)
    assert.equal(requests.length, 1)
    if (values.baseline) assert.equal(requests[0].tool, 'read_memory_changes')
    else {
      const confirmed = batchPages(requests, head)
      assert.equal(confirmed.through, head)
      assert.ok(confirmed.pages.every(({ changes }) => changes.length === 0))
    }
    quiet.push({ applicationRequests: requests.length, pages: result.pages })
  }

  const stateId = publisher.fixture.stateId
  let { revision: decoyRevision } = await publisher.db.prepare('SELECT revision FROM records WHERE id = ?').bind(stateId).first()
  const churn = []
  let rateLimited = 0
  for (let poll = 0; poll < churnPolls; poll++) {
    if (poll === 4) {
      await reconciler.close()
      reconciler = open(selected)
    }
    const edited = await owner('update_memory', { record_id: stateId, expected_revision: decoyRevision,
      patch: { markdown: 'Authenticated unrelated source edit ' + (poll + 1) } })
    assert.equal(edited.revision, decoyRevision + 1)
    decoyRevision = edited.revision
    requests.length = 0
    const result = await reconciler.run()
    assert.equal(result.pendingPublications, 0)
    assert.equal(result.published, 0)
    assert.equal(result.acknowledged, 0)
    assert.ok(requests.every(({ tool }) => tool.startsWith('read_memory_change')))
    rateLimited += requests.filter(({ status }) => status === 429).length
    if (!values.baseline) {
      assert.equal(result.sourceComplete, true)
      assert.equal(result.pages, 4)
      const confirmed = batchPages(requests, head)
      assert.ok(confirmed.through !== head)
      assert.ok(confirmed.pages.every(({ changes }) => changes.length === 0))
      head = confirmed.through
      assert.equal(findSettledHead(target), head)
    } else {
      assert.ok(requests.every(({ tool }) => tool === 'read_memory_changes'))
    }
    churn.push({ applicationRequests: requests.length, pages: result.pages, complete: result.sourceComplete })
  }
  const churnRequests = churn.reduce((count, cycle) => count + cycle.applicationRequests, 0)
  assert.equal(churnRequests, values.baseline ? 28 : 9)
  assert.equal(rateLimited, values.baseline ? 1 : 0)

  const correction = await editTarget(target, 'This selected correction arrived after nine unrelated edits.')
  requests.length = 0
  const result = await reconciler.run()
  let edit
  if (values.baseline) {
    assert.equal(requests.length, 0)
    assert.equal(result.sourceComplete, false)
    assert.equal(result.published, 0)
    assert.equal(result.acknowledged, 0)
    assert.equal(await verifyPublication(target, 1), originId)
    edit = { result, applicationRequests: 0, witnessedRevision: 1 }
  } else {
    const confirmed = batchPages(requests, head)
    assert.ok(confirmed.through !== head)
    assert.deepEqual(confirmed.pages.flatMap(({ changes }) => changes), [{ record_id: target.id, revision: 2 }])
    assert.ok(confirmed.pages.find(({ record_ids }) => record_ids.includes(target.id)).changes.length)
    assert.equal(findSettledHead(target), confirmed.through)
    assert.equal(result.sourceComplete, true)
    assert.equal(result.published, 1)
    assert.equal(result.acknowledged, 1)
    assert.equal(result.pendingPublications, 0)
    const noteChecks = requests.filter(({ tool }) => tool === 'check_memory_revisions')
    const digestChecks = noteChecks.filter(({ digestVerified }) => digestVerified).length
    assert.ok(digestChecks <= 1)
    assert.equal(noteChecks.length, 4 - digestChecks)
    assert.ok(noteChecks.every(({ ids, status }) => status === 200 && ids.length === 1 && ids[0] === target.id))
    assert.ok(requests.every(({ status }) => status === 200))
    assert.equal(await verifyPublication(correction, 2), originId)
    edit = { result, applicationRequests: requests.length, feedRequests: 1, noteChecks: noteChecks.length, digestChecks, witnessedRevision: 2 }
  }
  await reconciler.close()
  return { selected: selected.length, isolatedEnrollmentRows, quiet, churn, churnRequests, rateLimited, noteChecksDuringChurn: 0, edit }
}

async function legacyFallback() {
  publicationFile = join(directory, 'legacy-publication.sqlite')
  emulateUnsupported = !values['legacy-bundle']
  const target = await createTarget('fallback-target')
  const selected = [...missingIds(256), target.id].sort()
  const { originId } = await initialize(target, selected, 5)
  const correction = await editTarget(target, 'This correction uses the single-group fallback.')
  address = '192.0.2.7'
  requests.length = 0
  reconciler = open(selected)
  const result = await reconciler.run()
  const [probe, ...rest] = requests
  assert.equal(probe.tool, 'read_memory_change_groups')
  assert.equal(probe.status, 200)
  assert.equal(probe.error?.code, -32602)
  assert.equal(probe.error.message, 'Tool read_memory_change_groups not found')
  assert.equal(rest.filter(({ tool }) => tool === 'read_memory_change_groups').length, 0)
  const single = rest.filter(({ tool }) => tool === 'read_memory_changes')
  assert.equal(single.length, 2)
  assert.ok(single.every(({ ids, page }) => ids?.length > 0 && ids.length <= 256 && Array.isArray(page?.record_ids)))
  assert.deepEqual(single.flatMap(({ page }) => page.changes), [{ record_id: target.id, revision: 2 }])
  assert.equal(result.sourceComplete, true)
  assert.equal(result.acknowledged, 1)
  assert.equal(await verifyPublication(correction, 2), originId)
  return { olderWorker: Boolean(values['legacy-bundle']), recognizedActualUnknownTool: true,
    singleGroupRequests: single.length, witnessedRevision: 2 }
}

try {
  const witness = new PortableRevisionWitness({ file: join(directory, 'witness.sqlite'), privateKey: witnessKeys.privateKey,
    issuers: { [signing.issuer]: signing.publicKey } })
  service = await openRevisionWitnessService(witness, { readToken, checkpointToken })
  const churn = values['legacy-bundle'] ? undefined : await measureChurn()
  const legacy = values.baseline ? undefined : await legacyFallback()
  const evidence = { passed: true, baseline: Boolean(values.baseline), sourceQuota: requestLimit, churn, legacy }
  const file = join(directory, 'evidence.json')
  await writeFile(file, JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify({ evidence: file, ...evidence }))
} finally {
  await reconciler?.close()
  await Promise.all([service?.close(), publisher.close()])
}
