import { createHash } from 'node:crypto'
import { issuerFingerprint } from './portable-attestations.mjs'
import { verifyRevisionCheckpoint } from './portable-revision-proof.mjs'

const domain = 'uam-witness-snapshot-v1.'
const maxEnvelopes = 1024
const maxEncodedBytes = 32 * 1024 * 1024

export function witnessSnapshotDigest(issuer, issuer_key, records) {
  const scope = JSON.stringify({ issuer, issuer_key }).slice(0, -1)
  const hash = createHash('sha256').update(domain).update(scope).update(',"records":[')
  let separator = ''
  for (const { record_id, revision, commitment, conflict } of records) {
    hash.update(separator + JSON.stringify({ record_id, revision, commitment, conflict }))
    separator = ','
  }
  return hash.update(']}').digest('hex')
}

function validText(value, maximum) {
  return typeof value === 'string' && value.length <= maximum && value.trim().length > 0 &&
    !value.includes('\0') && value.isWellFormed()
}

function validRevision(value) {
  return Number.isSafeInteger(value) && value > 0
}

function validCommitment(value) {
  return value === null || (typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value))
}

function absorb(merged, { record_id, revision, commitment = null }) {
  const existing = merged.get(record_id)
  if (!existing || revision > existing.revision) {
    merged.set(record_id, { record_id, revision, commitment, conflict: false })
  } else if (revision === existing.revision && commitment !== null && !existing.conflict && commitment !== existing.commitment) {
    const conflict = existing.commitment !== null
    merged.set(record_id, { record_id, revision, commitment: conflict ? null : commitment, conflict })
  }
}

export function buildWitnessSnapshot(envelopes, { issuer, publicKey } = {}) {
  const issuer_key = issuerFingerprint(publicKey)
  if (!validText(issuer, 256) || !issuer_key) throw new TypeError('Provide a pinned issuer name and Ed25519 public key.')
  if (!Array.isArray(envelopes)) throw new TypeError('Provide signed revision checkpoint envelopes as an array.')
  const count = envelopes.length
  if (count > maxEnvelopes) throw new RangeError('Too many signed checkpoints for one witness snapshot.')

  const merged = new Map()
  let bytes = 0
  for (let index = 0; index < count; index++) {
    const envelope = Object.getOwnPropertyDescriptor(envelopes, String(index))?.value
    const payload = envelope && Object.getOwnPropertyDescriptor(envelope, 'payload')?.value
    if (typeof payload !== 'string') throw new TypeError('Provide valid signed revision checkpoint envelopes.')
    bytes += payload.length
    if (bytes > maxEncodedBytes) throw new RangeError('The witness snapshot checkpoint payloads are too large.')
    const checkpoint = verifyRevisionCheckpoint(envelope, publicKey)
    if (!checkpoint || checkpoint.issuer !== issuer || checkpoint.issuer_key !== issuer_key) {
      throw new TypeError('The revision checkpoint does not match the pinned issuer.')
    }
    for (const row of checkpoint.records) absorb(merged, row)
  }

  const records = [...merged.values()].map((row) => ({ row, key: Buffer.from(row.record_id, 'utf8') }))
    .sort((left, right) => Buffer.compare(left.key, right.key)).map(({ row }) => row)
  const digest = witnessSnapshotDigest(issuer, issuer_key, records)
  return { issuer, issuer_key, digest, records }
}

function state(row) {
  if (!row || !validText(row.record_id, 128)) return undefined
  const { record_id, revision, commitment = null, conflict = false } = row
  if ((revision !== null && !validRevision(revision)) || !validCommitment(commitment) || typeof conflict !== 'boolean' ||
    (conflict && commitment !== null) || (revision === null && (commitment !== null || conflict))) return undefined
  return { record_id, revision, commitment, conflict }
}

export function snapshotCovers(records, retained) {
  if (!Array.isArray(records) || !Array.isArray(retained)) return false
  const snapshot = new Map()
  for (const row of records) {
    const current = state(row)
    if (!current || current.revision === null || snapshot.has(current.record_id)) return false
    snapshot.set(current.record_id, current)
  }
  for (const row of retained) {
    const previous = state(row)
    if (!previous) return false
    if (previous.revision === null) continue
    const current = snapshot.get(previous.record_id)
    if (!current || current.revision < previous.revision) return false
    if (current.revision === previous.revision && !current.conflict &&
      (previous.conflict || (previous.commitment !== null && previous.commitment !== current.commitment))) return false
  }
  return true
}
