import { issuerFingerprint as fingerprintKey } from './portable-attestations.mjs'

const maxMembers = 16

export function normalizeWitnessRoster(config, issuerFingerprint) {
  const { members, maxFaults } = config ?? {}
  if (!Array.isArray(members) || !members.length || members.length > maxMembers ||
    !Number.isInteger(maxFaults) || maxFaults < 0 || maxFaults >= members.length ||
    typeof issuerFingerprint !== 'string' || issuerFingerprint.length !== 43 ||
    Buffer.from(issuerFingerprint, 'base64url').toString('base64url') !== issuerFingerprint) {
    throw new TypeError('Provide a valid issuer fingerprint and revision witness policy.')
  }
  const fingerprints = new Set([issuerFingerprint])
  const normalized = Array.from(members, (member) => {
    const key = member?.publicKey
    const publicKey = Buffer.isBuffer(key) ? key.toString('utf8') : key
    const fingerprint = fingerprintKey(publicKey)
    if (!fingerprint || fingerprints.has(fingerprint)) {
      throw new TypeError('Revision witnesses require distinct nonissuer Ed25519 keys.')
    }
    fingerprints.add(fingerprint)
    return { fingerprint, publicKey }
  })
  return {
    members: normalized,
    required: Math.floor((normalized.length + maxFaults) / 2) + 1,
    binding: JSON.stringify([normalized.map(({ fingerprint }) => fingerprint).sort(), maxFaults]),
  }
}

export function normalizeRevisionWitnesses(config, issuerFingerprint) {
  const policy = normalizeWitnessRoster(config, issuerFingerprint)
  const members = policy.members.map((member, index) => {
    const entry = config.members[index]
    if (typeof entry.check !== 'function') throw new TypeError('Each revision witness needs a check function.')
    return { ...member, check: entry.check.bind(entry) }
  })
  return { ...policy, members }
}

function validRevision(value) {
  return Number.isSafeInteger(value) && value > 0
}

function validCommitment(value) {
  return typeof value === 'string' && value.length === 64 && !/[^0-9a-f]/u.test(value)
}

function knownRow(rows, id) {
  const row = rows instanceof Map ? rows.get(id) : undefined
  return row && row.record_id === id && validRevision(row.revision) ? row : undefined
}

function matchesRef(rows, ref) {
  const row = knownRow(rows, ref.id)
  return row?.revision === ref.revision && row.commitment === ref.commitment && row.conflict === false
}

function canReachQuorum(observations, required) {
  return Array.isArray(observations) && Number.isSafeInteger(required) && required > 0 && required <= observations.length
}

export function witnessAgreement(refs, observations, required) {
  const references = Array.isArray(refs) ? Array.from(refs) : []
  if (!references.length || !canReachQuorum(observations, required) ||
    references.some((ref) => !ref || typeof ref.id !== 'string' || !ref.id || !validRevision(ref.revision))) {
    return { matches: false, superseded: false }
  }
  const superseded = references.some(({ id, revision }) => observations.filter((member) =>
    (knownRow(member?.retained, id)?.revision ?? 0) > revision).length >= required)
  const matches = references.every(({ commitment }) => validCommitment(commitment)) && observations.filter((member) =>
    references.every((ref) => matchesRef(member?.live, ref) && matchesRef(member?.retained, ref))).length >= required
  return { matches, superseded }
}

export function certifiedWitnessRows(observations, required) {
  if (!canReachQuorum(observations, required)) return []
  const byId = new Map()
  for (const member of observations) {
    if (!(member?.retained instanceof Map)) continue
    for (const [id, row] of member.retained) {
      if (typeof id !== 'string' || !id || row?.record_id !== id || !validRevision(row.revision)) continue
      if (!byId.has(id)) byId.set(id, [])
      byId.get(id).push(row)
    }
  }
  const certified = []
  for (const record_id of [...byId.keys()].sort()) {
    const rows = byId.get(record_id)
    if (rows.length < required) continue
    const revision = rows.map((row) => row.revision).sort((left, right) => right - left)[required - 1]
    const atFloor = rows.filter((row) => row.revision === revision)
    const conflict = atFloor.filter((row) => row.conflict === true).length >= required
    const candidates = Map.groupBy(atFloor.filter((row) => row.conflict === false && validCommitment(row.commitment)),
      (row) => row.commitment)
    const commitments = [...candidates].filter(([, matching]) => matching.length >= required)
    const commitment = !conflict && commitments.length === 1 ? commitments[0][0] : null
    certified.push({ record_id, revision, commitment, conflict })
  }
  return certified
}
