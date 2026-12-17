import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'
import { issuerFingerprint } from '../scripts/portable-attestations.mjs'
import { certifiedWitnessRows, normalizeRevisionWitnesses, witnessAgreement } from '../scripts/portable-witness-agreement.mjs'

const root = { id: 'root', revision: 4, commitment: 'a'.repeat(64) }
const ancestor = { id: 'ancestor', revision: 2, commitment: 'b'.repeat(64) }

function row({ id, revision, commitment }) {
  return { record_id: id, revision, commitment, conflict: false }
}

function observation(...refs) {
  const rows = new Map(refs.map((ref) => [ref.id, row(ref)]))
  return { live: rows, retained: rows }
}

function member() {
  return { publicKey: generateKeyPairSync('ed25519').publicKey, check() {} }
}

test('pins the fault bound and distinct keys, and requires intersecting majorities', () => {
  const authority = member()
  const issuer = issuerFingerprint(authority.publicKey)
  const members = Array.from({ length: 4 }, member)
  const policy = normalizeRevisionWitnesses({ members, maxFaults: 1 }, issuer)
  assert.equal(policy.required, 3)
  assert.equal(normalizeRevisionWitnesses({ members: members.slice(0, 3), maxFaults: 1 }, issuer).required, 3)
  assert.equal(normalizeRevisionWitnesses({ members: members.toReversed(), maxFaults: 1 }, issuer).binding, policy.binding)
  assert.notEqual(normalizeRevisionWitnesses({ members, maxFaults: 0 }, issuer).binding, policy.binding)
  assert.throws(() => normalizeRevisionWitnesses({ members: [members[0], members[0]], maxFaults: 0 }, issuer), TypeError)
  assert.throws(() => normalizeRevisionWitnesses({ members: [authority], maxFaults: 0 }, issuer), TypeError)
})

test('separate majorities for the root and ancestor cannot release a copy', () => {
  const both = observation(root, ancestor)
  const refs = [root, ancestor]
  assert.deepEqual(witnessAgreement(refs, [both, both, observation(root), observation(ancestor)], 3),
    { matches: false, superseded: false })
  assert.deepEqual(witnessAgreement(refs, [both, both, both, observation()], 3), { matches: true, superseded: false })
})

test('one higher witness cannot veto or raise a certified floor', () => {
  const valid = observation(root)
  const falseHigher = observation({ ...root, revision: 99 })
  const minority = [valid, valid, valid, falseHigher]
  assert.deepEqual(certifiedWitnessRows(minority, 3), [row(root)])
  assert.deepEqual(witnessAgreement([root], minority, 3), { matches: true, superseded: false })
  const corrected = { ...root, revision: 5, commitment: 'c'.repeat(64) }
  const higher = observation(corrected)
  const majority = [valid, higher, higher, higher]
  assert.deepEqual(certifiedWitnessRows(majority, 3), [row(corrected)])
  assert.deepEqual(witnessAgreement([root], majority, 3), { matches: false, superseded: true })
})
