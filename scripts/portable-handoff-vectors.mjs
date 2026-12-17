import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { issuerFingerprint, markdownDigest } from './portable-attestations.mjs'
import { signRevisionCheckpoint, verifyRevisionWitness } from './portable-revision-proof.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { configuredWitnessEpoch } from './portable-witness-epochs.mjs'
import { handoffHasQuorum, makeWitnessHandoff, signWitnessHandoff } from './portable-witness-handoff.mjs'
import { buildWitnessSnapshot } from './portable-witness-snapshot.mjs'

const issuer = 'Ère 証人 🧪'
const oldSlots = [0, 1, 2, 3]
const newSlots = [2, 3, 4, 5]
const retiring = [0, 1, 2]
const installing = [2, 4, 5]

function checkpointPages(privateKey) {
  const checkpoint = (records) => signRevisionCheckpoint({ issuer, records }, privateKey)
  const fork = { record_id: 'note:𐀀🧪', revision: 7, commitment: markdownDigest('first branch') }
  const privateUse = { record_id: 'note:\uE000é', revision: 5, commitment: markdownDigest('private use') }
  const decomposed = { record_id: 'note:e\u0301', revision: 8, commitment: markdownDigest('decomposed') }
  const numeric = { record_id: 'note:é', revision: 6 }
  const first = checkpoint([fork, privateUse, decomposed])
  const legacy = checkpoint([numeric, { record_id: fork.record_id, revision: fork.revision }])
  const opposing = checkpoint([{ ...fork, commitment: markdownDigest('second branch') }, { ...privateUse, revision: 4 }])
  return [[opposing], [legacy, first], [checkpoint([fork]), first]]
}

function stage(member, transition, pages) {
  const counts = pages.map((page) => member.stageHandoff(issuer, transition, page))
  assert.equal(counts.reduce((sum, count) => sum + count, 0), 4)
  assert.equal(member.stageHandoff(issuer, transition, pages[0]), 0)
}

function publicKeyWire(key) {
  return key.export({ type: 'spki', format: 'der' }).toString('base64url')
}

function noncanonicalCheckpoint(envelope, privateKey) {
  const { version, issuer, issuer_key, records } = JSON.parse(Buffer.from(envelope.payload, 'base64url').toString('utf8'))
  const payload = Buffer.from(JSON.stringify({ version, issuer_key, issuer, records }), 'utf8').toString('base64url')
  const signature = sign(null, Buffer.from(`uam-revision-checkpoint-v${version}.${payload}`, 'ascii'), privateKey).toString('base64url')
  return { payload, signature }
}

function makeVectors(databaseDirectory) {
  const signing = generateKeyPairSync('ed25519')
  const issuer_key = issuerFingerprint(signing.publicKey)
  const keys = Array.from({ length: 6 }, () => generateKeyPairSync('ed25519'))
  const config = (epoch, slots) => ({ epoch, maxFaults: 1, members: slots.map((slot) => ({ publicKey: keys[slot].publicKey })) })
  const predecessor = config(0, oldSlots)
  const successor = config(1, newSlots)
  const from = configuredWitnessEpoch(predecessor, issuer_key)
  const to = configuredWitnessEpoch(successor, issuer_key)
  const witness = (slot, policy) => new PortableRevisionWitness({ file: join(databaseDirectory, `member-${slot}.sqlite`),
    issuers: { [issuer]: signing.publicKey }, privateKey: keys[slot].privateKey, policies: { [issuer]: policy } })

  const pages = checkpointPages(signing.privateKey)
  const allCheckpoints = pages.flat()
  const snapshot = buildWitnessSnapshot(allCheckpoints, { issuer, publicKey: signing.publicKey })
  assert.deepEqual(snapshot.records.map(({ record_id }) => record_id), ['note:e\u0301', 'note:é', 'note:\uE000é', 'note:𐀀🧪'])
  assert.deepEqual(snapshot.records[1], { record_id: 'note:é', revision: 6, commitment: null, conflict: false })
  assert.deepEqual(snapshot.records[3], { record_id: 'note:𐀀🧪', revision: 7, commitment: null, conflict: true })
  const transitionInput = { issuer, issuer_key, from_epoch: from.epoch, from_policy: from.digest, to_policy: to.digest, snapshot: snapshot.digest }
  const transition = makeWitnessHandoff(transitionInput)
  const staged = { transition, staged: true }
  const retirement = retiring.map((slot) => {
    const member = witness(slot, predecessor)
    for (const checkpoint of allCheckpoints) member.accept(checkpoint)
    stage(member, transition, pages)
    return member.retire(issuer, successor, staged)
  })
  const reordered = pages.toReversed().map((page) => page.toReversed())
  const installation = installing.map((slot) => {
    const member = witness(slot, successor)
    if (!retiring.includes(slot)) stage(member, transition, reordered)
    const proof = member.install(issuer, predecessor, { ...staged, retirement })
    const reopened = witness(slot, successor)
    const status = reopened.check({ issuer, issuer_key, epoch: to.epoch, policy: to.digest, nonce: '0'.repeat(32),
      record_ids: snapshot.records.map(({ record_id }) => record_id) })
    assert.deepEqual(verifyRevisionWitness(status, keys[slot].publicKey)?.records, snapshot.records)
    return proof
  })
  assert.equal(handoffHasQuorum(retirement, transition, 'retired', from), true)
  assert.equal(handoffHasQuorum(installation, transition, 'installed', to), true)
  const pinned = (epoch, slots) => ({ epoch, max_faults: 1, public_keys: slots.map((slot) => publicKeyWire(keys[slot].publicKey)) })
  const pins = { issuer, issuer_spki: publicKeyWire(signing.publicKey), from: pinned(from.epoch, oldSlots), to: pinned(to.epoch, newSlots) }
  const base = { transition, pages, retirement, installation }

  const wrongScope = makeWitnessHandoff({ ...transitionInput, from_epoch: 1 })
  const approvals = (slots, role) => slots.map((slot) => ({ fingerprint: issuerFingerprint(keys[slot].publicKey),
    envelope: signWitnessHandoff(wrongScope, role, keys[slot].privateKey) }))
  const invalidSignature = { ...pages[0][0], signature: pages[1][0].signature }
  const noncanonical = noncanonicalCheckpoint(pages[1][1], signing.privateKey)
  return { pins, snapshot, vectors: [
    ['valid', true, base],
    ['reordered-pages', true, { ...base, pages: reordered }],
    ['duplicate-pages', true, { ...base, pages: [...pages, pages[0]] }],
    ['omitted-fork-page', false, { ...base, pages: pages.slice(1) }],
    ['invalid-checkpoint-signature', false, { ...base, pages: [[invalidSignature], ...pages.slice(1)] }],
    ['duplicate-signer', false, { ...base, installation: [...installation.slice(0, 2), installation[0]] }],
    ['wrong-role', false, { ...base, installation: [retirement.at(-1), ...installation.slice(1)] }],
    ['insufficient-retirement', false, { ...base, retirement: retirement.slice(0, 2) }],
    ['wrong-scope', false, { ...base, transition: wrongScope, retirement: approvals(retiring, 'retired'), installation: approvals(installing, 'installed') }],
    ['noncanonical-checkpoint', false, { ...base, pages: [...pages, [noncanonical]] }],
  ] }
}

export async function writeWitnessHandoffVectors(directory) {
  const databaseDirectory = await mkdtemp(join(tmpdir(), 'uam-handoff-vectors-'))
  let generated
  try {
    generated = makeVectors(databaseDirectory)
  } finally {
    await rm(databaseDirectory, { recursive: true, force: true })
  }

  await mkdir(directory, { recursive: true })
  const { pins, snapshot, vectors } = generated
  const write = (file, value) => writeFile(join(directory, file), `${JSON.stringify(value)}\n`, 'utf8')
  await write('pins.json', pins)
  const cases = await Promise.all(vectors.map(async ([id, accepted, handoff]) => {
    const file = `${id}.json`
    await write(file, handoff)
    const entry = { id, file, accepted }
    return accepted ? { ...entry, snapshot: snapshot.digest, records: snapshot.records.length } : entry
  }))
  const suite = { version: 1, protocol: 'uam-witness-handoff-v1', pins: 'pins.json', cases }
  await write('suite.json', suite)
  return suite
}
