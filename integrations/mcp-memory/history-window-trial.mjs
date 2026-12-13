import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { copyFile, mkdtemp, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { KnowledgeGraphManager } from '@modelcontextprotocol/server-memory/dist/index.js'
import { derivedCommitment, markdownDigest, signDerived } from '../../scripts/portable-attestations.mjs'
import { signRevisionCheckpoint } from '../../scripts/portable-revision-proof.mjs'
import { PortableRevisionWitness } from '../../scripts/portable-revision-witness.mjs'
import { markdownPageDigest, receiveSignedCopies } from '../../scripts/portable-signed-interop-receiver.mjs'
import { openSignedIssuerService } from '../../scripts/portable-signed-service.mjs'
import { openSignedReceiptRelay, openRevisionWitnessEndpoint } from '../../scripts/portable-signed-trial-fixture.mjs'
import { callPortablePublisher, openPortablePublisher } from '../../scripts/portable-trial-fixture.mjs'
import { openProjection } from './project.mjs'
import { searchCurrent } from './search.mjs'

const directory = await mkdtemp(resolve('.generated/history-window-'))
const publisher = await openPortablePublisher('.generated/build', undefined, { requestLimit: 5000 })
const resources = [publisher]
const { owner, reader, claude } = publisher.fixture.clients
const space_id = publisher.fixture.space
const issuer = 'window-trial'
const keys = generateKeyPairSync('ed25519')
const wire = (key) => key.export({ type: 'spki', format: 'der' }).toString('base64url')
const revision = 1087
const ids = Array.from({ length: 100 }, (_, i) => 'copy-' + i)
const text = (id, edition) => id + ' reference edition ' + edition + '.'
const fixtures = new Map()
const phases = []
const latency = process.argv.includes('--slow') ? 3000 : 25
let phase
let active = 0

function fixture(id, receipt) {
  const record = { id, space_id, path: id + '.md', title: id, markdown: text(id, revision), revision, status: 'active', derived: true }
  const value = { version: 2, issuer, record, receipts: [receipt], ancestors: [] }
  const commitment = derivedCommitment(value)
  const prior = Array.from({ length: revision - 1 }, (_, i) => {
    const digest = markdownDigest(text(id, i + 1))
    return [i + 1, digest, digest]
  })
  const bodies = new Map()
  const pages = []
  while (prior.length >= 64) {
    const rows = prior.splice(0, 64)
    const digest = markdownPageDigest(rows)
    bodies.set(digest, rows)
    pages.push([rows[0][0], rows.at(-1)[0], digest])
  }
  const head = { record_id: id, revision, commitment }
  const payload = Buffer.from(JSON.stringify({ version: 2, issuer, ...head, prior, pages })).toString('base64url')
  const signature = sign(null, Buffer.from('uam-markdown-history-v2.' + payload), keys.privateKey).toString('base64url')
  return { receipt, head, bundle: signDerived(value, keys.privateKey), bodies, envelope: { payload, signature } }
}

async function sourceCheck(record_ids) {
  if (phase) phase.sourceChecks++
  return callPortablePublisher(publisher.worker, reader, 'check_memory_revisions', { space_id, record_ids, include_cursor: true })
}

async function historyRequest(heads, pages) {
  const current = phase
  const sequence = pages ? ++current.pageRequests : ++current.manifests
  current.peak = Math.max(current.peak, ++active)
  try {
    const entries = heads.map(({ record_id }) => fixtures.get(record_id))
    const { records } = await sourceCheck(entries.map(({ receipt }) => receipt.record_id))
    const revisions = new Map(records.map((row) => [row.record_id, row.revision]))
    if (entries.some(({ receipt, head }, i) => revisions.get(receipt.record_id) !== receipt.revision ||
      head.commitment !== heads[i].commitment || head.revision !== heads[i].revision)) return null
    await delay(current.label === 'cold' ? latency : 25)
    if (pages && sequence === 9 && current.label === 'cold') {
      const unrelated = await callPortablePublisher(publisher.worker, owner, 'create_memory',
        { space_id, path: 'unrelated.md', title: 'Unrelated', markdown: 'Unrelated project', type: 'note' })
      current.unrelatedCreated = Boolean(unrelated.id)
    }
    if (pages && sequence === 9 && current.label === 'withdrawn') current.withdrawn = ids[0]
    if (pages && sequence === 9 && current.label === 'late-edit') {
      const { record_id } = fixtures.get(ids[0]).receipt
      const edit = await callPortablePublisher(publisher.worker, owner, 'update_memory',
        { record_id, expected_revision: 1, patch: { markdown: 'A correction while the next batch was in flight.' } })
      current.editedRevision = edit.revision
    }
    if (!pages) return entries.map(({ envelope }) => envelope)
    if (sequence === 1 && current.label === 'overloaded') throw new Error('Synthetic issuer outage')
    const rows = entries.flatMap(({ bodies }, i) => heads[i].digests.map((digest) => bodies.get(digest)))
    current.pages += rows.length
    return rows
  } finally {
    active--
  }
}

try {
  const relay = await openSignedReceiptRelay(publisher, { destination: claude }, { observe() { if (phase) phase.sourceChecks++ } })
  resources.push(relay)
  const sources = []
  for (const id of ids) {
    const note = await callPortablePublisher(publisher.worker, owner, 'create_memory',
      { space_id, path: 'window/' + id + '.md', title: id, markdown: text(id, revision), type: 'note' })
    sources.push(note.id)
  }
  const { cursor } = await sourceCheck(sources)
  for (const [i, id] of ids.entries()) {
    fixtures.set(id, fixture(id, { endpoint: relay.endpoint, space_id, record_id: sources[i], revision: 1, witness: cursor }))
  }
  const witnessKeys = generateKeyPairSync('ed25519')
  const witness = new PortableRevisionWitness({ file: join(directory, 'witness.sqlite'), issuers: { [issuer]: keys.publicKey },
    privateKey: witnessKeys.privateKey })
  witness.accept(signRevisionCheckpoint({ issuer, records: ids.map((id) => fixtures.get(id).head) }, keys.privateKey))
  const endpoint = await openRevisionWitnessEndpoint((body) => witness.check(body))
  resources.push(endpoint)
  const bearer = randomBytes(32).toString('base64url')
  const limited = randomBytes(32).toString('base64url')
  const grants = { bundleRecordIds: ids, historyRecordIds: ids }
  const site = await openSignedIssuerService({
    watchDerivedExportChanges({ subscription, record_ids }) {
      return { subscription, membership: 'scope', revisions: record_ids.map((record_id) => ({ record_id, revision })) }
    },
    readDerivedExportChanges() {
      return { changes: [], cursor: 'current', through: 'current', has_more: false }
    },
    async checkDerivedExports(selected) {
      await sourceCheck(selected.map((id) => fixtures.get(id).receipt.record_id))
      return selected.map((id) => phase?.withdrawn === id ? { record_id: id, status: 'unavailable' } :
        { ...fixtures.get(id).head, status: 'available', digest: markdownDigest(text(id, revision)) })
    },
    readPublishedHistories: (_, heads) => historyRequest(heads, false),
    readPublishedHistoryPages: (_, heads) => historyRequest(heads, true),
  }, { issuer, readers: [{ ...grants, token: bearer, principal: 'full', pagedHistoryRecordIds: ids },
    { ...grants, token: limited, principal: 'restricted', pagedHistoryRecordIds: ids.slice(1) }] })
  resources.push(site)
  const request = { api_version: 1, operation: 'recall', file: join(directory, 'recipient.sqlite'), record_ids: ids,
    issuer: { name: issuer, public_key: wire(keys.publicKey), endpoint: site.endpoint, bearer, pull: true },
    publishers: [{ endpoint: relay.endpoint, space_id, bearer: claude.token }],
    revision_witness: { endpoint: endpoint.endpoint, bearer: endpoint.token, public_key: wire(witnessKeys.publicKey) } }
  for (const id of ids) {
    const result = await receiveSignedCopies({ ...request, operation: 'import', record_ids: [id], bundle: fixtures.get(id).bundle }, directory)
    assert.equal(result.records[0]?.id, id)
  }
  const plainType = 'Guide'
  async function run(label, file, credential, available) {
    phase = { label, available, sourceChecks: 0, manifests: 0, pageRequests: 0, pages: 0, peak: 0 }
    const graphFile = join(directory, file + '.jsonl')
    if (label === file) {
      const graph = new KnowledgeGraphManager(graphFile)
      await graph.createEntities(ids.map((id) => ({ name: id, entityType: plainType, observations: [text(id, 43)] })))
    }
    const projection = await openProjection({ graphFile, storeRoot: directory, plainType, issuerHistory: true,
      request: { ...request, issuer: { ...request.issuer, bearer: credential } } })
    const started = performance.now()
    try {
      const search = projection.readCurrent((graph, lookup, count) =>
        searchCurrent(graph, lookup, { query: 'reference edition 43.', verifiedOnly: true }, count))
      if (!available) await assert.rejects(search)
      else {
        const { entities } = await search
        assert.deepEqual(entities.flatMap(({ observations }) => observations).sort(), ids.map((id) => text(id, revision)).sort())
      }
    } finally {
      projection.close()
    }
    phase.ms = Math.round(performance.now() - started)
    assert.equal(active, 0)
    assert.ok(phase.peak <= 8 && phase.sourceChecks <= 30)
    const db = new DatabaseSync(graphFile + '.uam.sqlite', { readOnly: true })
    try {
      assert.equal(db.prepare('SELECT count(*) AS n FROM markdown_heads').get().n, available ? 100 : 0)
      assert.equal(db.prepare('SELECT count(*) AS n FROM markdown_pages').get().n, available ? 1600 : 0)
    } finally {
      db.close()
    }
    phases.push(phase)
    return phase
  }

  const denied = await run('denied', 'denied', limited, false)
  assert.equal(denied.manifests, 7)
  assert.equal(denied.pageRequests, 0)
  const cold = await run('cold', 'cold', bearer, true)
  assert.equal(cold.manifests, 7)
  assert.equal(cold.pageRequests, 16)
  assert.equal(cold.pages, 1600)
  assert.ok(cold.peak > 1)
  assert.equal(cold.unrelatedCreated, true)
  assert.equal(cold.sourceChecks, 27)
  const repeat = await run('repeat', 'cold', bearer, true)
  assert.equal(repeat.sourceChecks, 2)
  assert.equal(repeat.manifests + repeat.pageRequests, 0)
  const original = request.file
  request.file = join(directory, 'overload.sqlite')
  await copyFile(original, request.file)
  const failed = await run('overloaded', 'overloaded', bearer, false)
  assert.equal(failed.pageRequests, 8)
  const paused = await run('paused', 'overloaded', bearer, false)
  assert.equal(paused.manifests + paused.pageRequests + paused.sourceChecks, 0)
  request.file = original
  const withdrawn = await run('withdrawn', 'withdrawn', bearer, false)
  assert.equal(withdrawn.withdrawn, ids[0])
  assert.equal(withdrawn.pageRequests, 16)
  assert.equal(withdrawn.sourceChecks, 26)
  const late = await run('late-edit', 'late-edit', bearer, false)
  assert.equal(late.editedRevision, 2)
  assert.equal(late.pageRequests, 16)
  assert.equal(late.sourceChecks, 27)
  const evidence = join(directory, 'evidence.json')
  const report = { scope: 'Synthetic signed history, live local source checks, receipt relay, witness and graph', latency, phases }
  await writeFile(evidence, JSON.stringify(report, null, 2))
  console.log(JSON.stringify({ evidence, ...report }))
} finally {
  await Promise.allSettled(resources.reverse().map((resource) => resource.close()))
}
