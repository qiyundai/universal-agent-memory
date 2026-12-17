import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { issuerFingerprint } from '../scripts/portable-attestations.mjs'
import { signRevisionCheckpoint } from '../scripts/portable-revision-proof.mjs'
import { PortableRevisionWitness } from '../scripts/portable-revision-witness.mjs'
import { openRevisionWitnessService } from '../scripts/portable-signed-service.mjs'
import { maxExchangeBytes } from '../scripts/portable-witness-evidence.mjs'
import { exchangeWitnessEvidence } from '../scripts/portable-witness-exchange.mjs'

const issuer = 'shared-markdown'
const token = () => randomBytes(32).toString('base64url')

async function fixture(t, count) {
  const directory = await mkdtemp(join(tmpdir(), 'uam-exchange-'))
  const signing = generateKeyPairSync('ed25519')
  const recordIds = Array.from({ length: count }, (_, index) => 'copy-' + index)
  const peers = []
  t.after(async () => {
    await Promise.all(peers.map(({ service }) => service.close()))
    await rm(directory, { recursive: true, force: true })
  })
  for (let index = 0; index < 4; index++) {
    const key = generateKeyPairSync('ed25519')
    const file = join(directory, index + '.sqlite')
    const witness = new PortableRevisionWitness({ issuers: { [issuer]: signing.publicKey }, privateKey: key.privateKey,
      file, exchange: true })
    const exchangeToken = token()
    const service = await openRevisionWitnessService(witness, { readToken: token(), checkpointToken: token(), exchangeToken })
    peers.push({ file, witness, service, token: exchangeToken, publicKey: key.publicKey, endpoint: service.endpoint })
  }
  const exchange = () => exchangeWitnessEvidence({ issuer, publicKey: signing.publicKey, recordIds, witnesses: peers })
  const sign = (revision, value, selected = recordIds) => signRevisionCheckpoint({ issuer, records: selected.map((record_id, index) => ({
    record_id, revision: revision + index, commitment: value.repeat(64),
  })) }, signing.privateKey)
  return { peers, sign, exchange, recordIds, issuerKey: issuerFingerprint(signing.publicKey) }
}

function retained(peer) {
  const db = new DatabaseSync(peer.file, { readOnly: true })
  try {
    return ['witness_envelopes', 'witness_evidence'].map((name) => db.prepare('SELECT count(*) AS n FROM ' + name).get().n)
  } finally {
    db.close()
  }
}

test('two signed batches with 100 competing revisions propagate only the differing claims and release obsolete proofs', async (t) => {
  const { peers, sign, exchange } = await fixture(t, 100)
  const primary = sign(1, 'a')
  const other = sign(1, 'b')
  for (const [index, peer] of peers.entries()) {
    peer.witness.accept(index === 3 ? other : primary)
    assert.deepEqual(retained(peer), [1, 100])
  }
  const result = await exchange()
  t.diagnostic(JSON.stringify({ records: result.disputes.length, proofRequests: result.proofRequests, submissions: result.submissions }))
  assert.equal(result.complete, true)
  assert.equal(result.disputes.length, 100)
  assert.ok(result.disputes.every(({ proven, confirmed }) => proven && confirmed === 4))
  assert.equal(result.proofRequests, 4)
  assert.equal(result.submissions, 4)
  const next = sign(2, 'c')
  for (const peer of peers) {
    assert.deepEqual(retained(peer), [2, 200])
    assert.equal(peer.witness.accept(next), 100)
    assert.equal(peer.witness.accept(primary), 0)
    assert.equal(peer.witness.accept(other), 0)
    assert.deepEqual(retained(peer), [1, 100])
  }
  assert.deepEqual(await exchange(), { reachable: 4, proofRequests: 0, submissions: 0, disputes: [], complete: true })
})

test('one unsupported witness report cannot turn an ordinary correction into a conflict', async (t) => {
  const { peers, sign, exchange, recordIds, issuerKey } = await fixture(t, 1)
  const checkpoint = sign(1, 'a')
  for (const peer of peers.slice(0, 3)) peer.witness.accept(checkpoint)
  const { witness } = peers[3]
  witness.accept(sign(1, 'b'))
  witness.evidence = () => [{ ...checkpoint, signature: randomBytes(64).toString('base64url') }]
  const report = await exchange()
  assert.equal(report.complete, false)
  assert.equal(report.submissions, 0)
  assert.deepEqual(report.disputes, [{ record_id: recordIds[0], revision: 1, proven: false, confirmed: 0, advanced: 0 }])
  const scope = { issuer, issuer_key: issuerKey, record_ids: recordIds, record_id: recordIds[0], revision: 1 }
  for (const peer of peers.slice(0, 3)) assert.deepEqual(peer.witness.evidence(scope), [checkpoint])
})

test('a newer disagreement arising during delivery keeps the comparison incomplete', async (t) => {
  const { peers, sign, exchange } = await fixture(t, 1)
  for (const [index, peer] of peers.entries()) {
    peer.witness.accept(sign(1, index === 0 ? 'a' : 'b'))
    const report = peer.witness.reportConflict.bind(peer.witness)
    peer.witness.reportConflict = (request) => {
      const result = report(request)
      peer.witness.accept(sign(2, index === 0 ? 'c' : 'd'))
      return result
    }
  }
  const changed = await exchange()
  assert.equal(changed.complete, false)
  assert.deepEqual(changed.disputes.map(({ revision, advanced }) => [revision, advanced]), [[1, 4], [2, 0]])
  const retry = await exchange()
  assert.equal(retry.complete, true)
  assert.equal(retry.disputes[0].confirmed, 4)
})

test('conflict reports require every selected claim and cannot roll back a later correction', async (t) => {
  const { peers, sign, exchange, recordIds, issuerKey } = await fixture(t, 2)
  const record_id = recordIds[0]
  const first = sign(1, 'a')
  const different = sign(1, 'b', [record_id])
  const claim = { record_id, revision: 1 }
  const request = { issuer, issuer_key: issuerKey, record_ids: recordIds, claims: [claim], checkpoints: [first, different] }
  const { witness } = peers[0]
  witness.accept(first)
  assert.throws(() => witness.reportConflict({ ...request, claims: [claim, { record_id: recordIds[1], revision: 2 }] }))
  assert.throws(() => witness.reportConflict({ ...request, record_ids: [record_id] }))
  assert.deepEqual(retained(peers[0]), [1, 2])
  assert.equal(witness.reportConflict(request), 1)
  assert.equal(witness.reportConflict(request), 0)
  assert.deepEqual(retained(peers[0]), [2, 3])
  const corrected = sign(2, 'c')
  for (const peer of peers) peer.witness.accept(corrected)
  assert.equal(witness.reportConflict(request), 0)
  assert.deepEqual(retained(peers[0]), [1, 2])
  assert.deepEqual((await exchange()).disputes, [])
})

function seedSeparate({ peers, sign, recordIds }, selected = recordIds, siblings = []) {
  for (const [index, id] of selected.entries()) {
    const primary = sign(2, 'a', [id, ...siblings])
    const other = sign(2, 'b', [id, ...siblings])
    for (const [slot, peer] of peers.entries()) peer.witness.accept(index % peers.length === slot ? other : primary)
  }
}

test('100 separate proof pairs isolate a bad signature and recover after losing a committed response', async (t) => {
  const setup = await fixture(t, 100)
  const { peers, exchange, recordIds } = setup
  seedSeparate(setup)
  const damaged = peers[0].witness
  const lost = peers[1].witness
  const submit = damaged.reportConflicts.bind(damaged)
  const commit = lost.reportConflicts.bind(lost)
  let outcomes
  damaged.reportConflicts = (request) => {
    request.reports[37].checkpoints[1].signature = randomBytes(64).toString('base64url')
    outcomes = submit(request)
    return outcomes
  }
  let committed
  lost.reportConflicts = (request) => {
    committed = commit(request)
    throw new Error('Lost response')
  }
  const partial = await exchange()
  assert.equal(partial.complete, false)
  assert.equal(partial.proofRequests, 4)
  assert.equal(partial.submissions, 4)
  assert.deepEqual(committed, Array(100).fill(1))
  assert.deepEqual(outcomes, Array(100).fill(1).with(37, null))
  assert.deepEqual(partial.disputes.map(({ confirmed }) => confirmed), Array(100).fill(4).with(37, 3))
  assert.equal(partial.disputes[37].record_id, recordIds[37])
  assert.deepEqual(retained(peers[0]), [199, 199])
  damaged.reportConflicts = submit
  lost.reportConflicts = commit
  const retry = await exchange()
  assert.equal(retry.complete, true)
  assert.equal(retry.proofRequests, 4)
  assert.equal(retry.submissions, 1)
  assert.ok(retry.disputes.every(({ confirmed }) => confirmed === 4))
  for (const peer of peers) assert.deepEqual(retained(peer), [200, 200])
  const settled = await exchange()
  assert.ok(settled.complete)
  assert.deepEqual([settled.proofRequests, settled.submissions], [0, 0])
})

test('large signed siblings page by bytes and a failed page is repairable without replaying completed claims', async (t) => {
  const setup = await fixture(t, 100)
  const { peers, exchange, recordIds, sign } = setup
  recordIds.forEach((id, index) => { recordIds[index] = id + '\u754c'.repeat(115) })
  const siblings = recordIds.slice(12)
  const newer = sign(1000, 'c', siblings)
  for (const peer of peers) peer.witness.accept(newer)
  seedSeparate(setup, recordIds.slice(0, 12), siblings)
  const witness = peers[2].witness
  const report = witness.reportConflicts.bind(witness)
  const read = witness.evidenceBatch.bind(witness)
  const pages = []
  const sent = []
  witness.evidenceBatch = (request) => {
    const page = read(request)
    pages.push([page.processed, Buffer.byteLength(JSON.stringify(page))])
    return page
  }
  witness.reportConflicts = (request) => {
    sent.push([request.reports.length, Buffer.byteLength(JSON.stringify(request))])
    if (sent.length === 2) throw new Error('Unavailable before commit')
    return report(request)
  }
  const partial = await exchange()
  assert.equal(partial.complete, false)
  assert.ok(pages.length > 1 && sent.length > 1)
  assert.ok([...pages, ...sent].every(([count, bytes]) => count > 0 && bytes <= maxExchangeBytes))
  assert.equal(partial.disputes.length, 12)
  const missing = partial.disputes.filter(({ confirmed }) => confirmed < 4)
  assert.equal(missing.length, sent[1][0])
  const retry = await exchange()
  assert.equal(retry.complete, true)
  assert.equal(retry.submissions, 1)
  assert.equal(sent.at(-1)[0], missing.length)
  assert.ok(retry.disputes.every(({ confirmed }) => confirmed === 4))
})

test('a missing batch route falls back once per peer while bad pages and authorization failures do not', async (t) => {
  const setup = await fixture(t, 3)
  const { peers, exchange } = setup
  seedSeparate(setup)
  const actual = globalThis.fetch
  let mode = 'denied'
  const paths = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.startsWith(peers[0].endpoint + '/')) {
      const path = new URL(url).pathname
      paths.push(path)
      if (path.endsWith('-batch')) {
        if (mode === 'stalled') return Response.json({ processed: 0, checkpoints: [] })
        return new Response(null, { status: mode === 'denied' ? 403 : 404 })
      }
    }
    return actual(url, options)
  })
  for (const failure of ['denied', 'stalled']) {
    mode = failure
    const result = await exchange()
    assert.equal(result.complete, false)
    assert.equal(result.disputes[0].proven, false)
    assert.ok(!paths.includes('/evidence') && !paths.includes('/conflict'))
  }
  mode = 'legacy'
  paths.length = 0
  const result = await exchange()
  assert.ok(result.complete)
  assert.deepEqual(paths, ['/check', '/evidence-batch', '/evidence', '/evidence', '/evidence',
    '/conflict-batch', '/conflict', '/conflict', '/conflict', '/check'])
  assert.equal(result.proofRequests, 7)
  assert.equal(result.submissions, 7)
})

test('a storage failure rolls back the entire page including retained evidence', async (t) => {
  const { peers, issuerKey, sign, recordIds } = await fixture(t, 2)
  const [peer] = peers
  const reports = recordIds.map((record_id) => ({
    claims: [{ record_id, revision: 2 }], checkpoints: [sign(2, 'a', [record_id]), sign(2, 'b', [record_id])],
  }))
  const request = { issuer, issuer_key: issuerKey, record_ids: recordIds, reports }
  const db = new DatabaseSync(peer.file)
  try {
    db.exec(`CREATE TRIGGER interrupt_page BEFORE INSERT ON witness_evidence WHEN NEW.record_id = 'copy-1'
      BEGIN SELECT RAISE(ABORT, 'simulated interruption'); END;`)
    assert.throws(() => peer.witness.reportConflicts(request), /simulated interruption/u)
    assert.deepEqual(retained(peer), [0, 0])
    assert.equal(db.prepare('SELECT count(*) AS n FROM witnessed_revisions').get().n, 0)
    db.exec('DROP TRIGGER interrupt_page')
    assert.deepEqual(peer.witness.reportConflicts(request), [1, 1])
    assert.deepEqual(peer.witness.reportConflicts(request), [0, 0])
    assert.deepEqual(retained(peer), [4, 4])
  } finally {
    db.close()
  }
})
