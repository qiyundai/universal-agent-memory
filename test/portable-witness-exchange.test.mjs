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
