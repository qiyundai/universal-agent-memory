import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { issuerFingerprint, markdownDigest } from '../scripts/portable-attestations.mjs'
import { signRevisionCheckpoint, verifyRevisionWitness } from '../scripts/portable-revision-proof.mjs'
import { PortableRevisionWitness } from '../scripts/portable-revision-witness.mjs'
import { normalizeWitnessRoster } from '../scripts/portable-witness-agreement.mjs'
import { handoffHasQuorum, makeWitnessHandoff, verifyWitnessHandoff, witnessPolicyDigest } from '../scripts/portable-witness-handoff.mjs'
import { buildWitnessSnapshot } from '../scripts/portable-witness-snapshot.mjs'

function contentRow(record_id, revision, markdown) {
  return { record_id, revision, commitment: markdownDigest(markdown) }
}

test('witness rotation retires the old scope durably and carries exact revision evidence to the successor', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'uam-witness-epochs-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const issuer = 'trial-issuer'
  const authority = generateKeyPairSync('ed25519')
  const issuer_key = issuerFingerprint(authority.publicKey)
  const keys = Array.from({ length: 5 }, () => generateKeyPairSync('ed25519'))
  const roster = (epoch, members) => ({ epoch, members: members.map(({ publicKey }) => ({ publicKey })), maxFaults: 1 })
  const before = roster(0, keys.slice(0, 4))
  const after = roster(1, keys.slice(1))
  const previous = normalizeWitnessRoster(before, issuer_key)
  const successor = normalizeWitnessRoster(after, issuer_key)
  const from_policy = witnessPolicyDigest(previous.binding)
  const to_policy = witnessPolicyDigest(successor.binding)
  const open = (index, config) => new PortableRevisionWitness({
    file: join(directory, `witness-${index}.db`), issuers: { [issuer]: authority.publicKey },
    privateKey: keys[index].privateKey, policies: config ? { [issuer]: config } : {},
  })
  const checkpoint = (records, privateKey = authority.privateKey) => signRevisionCheckpoint({ issuer, records }, privateKey)
  const floor = checkpoint([{ record_id: 'floor', revision: 5 }])
  const branchA = checkpoint([contentRow('branch', 4, 'one branch')])
  const branchB = checkpoint([contentRow('branch', 4, 'another branch')])
  const correction = contentRow('branch', 5, 'corrected instructions')
  const corrected = checkpoint([correction])
  const epochless = new PortableRevisionWitness({ file: join(directory, 'epochless.db'), issuers: { [issuer]: authority.publicKey },
    privateKey: keys[0].privateKey })
  epochless.accept(floor)
  assert.throws(() => new PortableRevisionWitness({ file: join(directory, 'epochless.db'), issuers: { [issuer]: authority.publicKey },
    privateKey: keys[0].privateKey, policies: { [issuer]: before } }), /epochless witness history/u)
  const checkpoints = [floor, branchA, branchB]
  const handoff = (sources) => ({
    transition: makeWitnessHandoff({
      issuer, issuer_key, from_epoch: 0, from_policy, to_policy,
      snapshot: buildWitnessSnapshot(sources, { issuer, publicKey: authority.publicKey }).digest,
    }),
    checkpoints: sources,
  })
  const transfer = handoff(checkpoints)
  const old = keys.slice(0, 4).map((_, index) => open(index, before))
  const record_ids = ['floor', 'branch']
  const oldScope = { issuer, issuer_key, epoch: 0, policy: from_policy, nonce: randomBytes(16).toString('hex') }
  const newScope = { ...oldScope, epoch: 1, policy: to_policy, nonce: randomBytes(16).toString('hex') }
  const oldRequest = { ...oldScope, record_ids }
  const newRequest = { ...newScope, record_ids }
  const carried = [
    { record_id: 'floor', revision: 5, commitment: null, conflict: false },
    { record_id: 'branch', revision: 4, commitment: null, conflict: true },
  ]
  for (const witness of old) {
    for (const item of checkpoints) witness.accept(item)
  }
  const oldEnvelope = old[1].check(oldRequest)
  assert.deepEqual(verifyRevisionWitness(oldEnvelope, keys[1].publicKey), { version: 3, ...oldScope, records: carried })

  const fakeHigher = contentRow('branch', 99, 'unsupported revision')
  assert.throws(() => old[0].retire(issuer, after, { ...transfer, checkpoints: [...checkpoints, fakeHigher] }), /signed revision checkpoint/)
  assert.throws(() => old[0].retire(issuer, after, {
    ...transfer, checkpoints: [...checkpoints, checkpoint([fakeHigher], keys[0].privateKey)],
  }), /pinned issuer/)
  assert.throws(() => old[0].retire(issuer, after, { ...transfer, checkpoints: [floor, branchA] }), /match the handoff snapshot/)
  assert.throws(() => old[0].retire(issuer, after, handoff([floor, branchA])), /lose witnessed revision history/)
  assert.throws(() => old[0].retire(issuer, after, handoff([branchA, branchB])), /lose witnessed revision history/)

  const retired = old.slice(0, 3).map((witness) => witness.retire(issuer, after, transfer))
  assert.equal(handoffHasQuorum(retired, transfer.transition, 'retired', previous), true)
  assert.equal(verifyWitnessHandoff(retired[0].envelope, transfer.transition, 'installed', keys[0].publicKey), false)
  const former = open(0, before)
  assert.throws(() => former.check(oldRequest), /inactive/)
  assert.throws(() => former.accept(corrected), /inactive/)
  assert.throws(() => former.retire(issuer, after, handoff([...checkpoints, corrected])), /cannot retire for this handoff/)
  assert.deepEqual(former.retire(issuer, after, transfer), retired[0])

  const next = keys.slice(1).map((_, index) => open(index + 1, after))
  assert.throws(() => next[3].check(newRequest), /inactive/)
  assert.throws(() => next[3].install(issuer, before, transfer), /required distinct witness approvals/)
  assert.throws(() => next[3].install(issuer, before, { ...transfer, retirement: [retired[0], retired[0], retired[1]] }), /required distinct witness approvals/)
  const bundle = { ...transfer, retirement: retired }
  const installations = next.map((witness) => witness.install(issuer, before, bundle))
  assert.equal(handoffHasQuorum(installations, transfer.transition, 'installed', successor), true)
  assert.throws(() => open(1, before).check(oldRequest), /inactive/)
  assert.throws(() => open(1).check(oldRequest), /inactive/)

  for (let index = 1; index < keys.length; index++) {
    const witness = open(index, after)
    assert.throws(() => witness.check(oldRequest), /active witness epoch and policy/)
    const envelope = witness.check(newRequest)
    assert.deepEqual(verifyRevisionWitness(envelope, keys[index].publicKey), { version: 3, ...newScope, records: carried })
    assert.equal(verifyRevisionWitness(envelope, keys[0].publicKey), undefined)
    witness.accept(checkpoint([contentRow('floor', 4, 'obsolete instructions')]))
    witness.accept(corrected)
    assert.deepEqual(witness.install(issuer, before, bundle), installations[index - 1])
    const current = open(index, after).check({ ...newRequest, nonce: randomBytes(16).toString('hex') })
    assert.deepEqual(verifyRevisionWitness(current, keys[index].publicKey)?.records,
      [carried[0], { ...correction, conflict: false }])
  }
})
