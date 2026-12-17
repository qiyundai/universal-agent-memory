import { createPrivateKey, createPublicKey, KeyObject, sign, verify } from 'node:crypto'
import { issuerFingerprint } from './portable-attestations.mjs'

const checkpoint = {
  domain: 'uam-revision-checkpoint-',
  versions: [1, 2],
  input: ['issuer', 'records'],
  payload: ['version', 'issuer', 'issuer_key', 'records'],
  contentRow: ['record_id', 'revision', 'commitment'],
  hasNonce: false,
}
const witness = {
  domain: 'uam-revision-witness-',
  versions: [1, 2],
  input: ['issuer', 'issuer_key', 'nonce', 'records'],
  payload: ['version', 'issuer', 'issuer_key', 'nonce', 'records'],
  contentRow: ['record_id', 'revision', 'commitment', 'conflict'],
  hasNonce: true,
}
const epochWitness = {
  ...witness,
  versions: [3],
  input: ['issuer', 'issuer_key', 'epoch', 'policy', 'nonce', 'records'],
  payload: ['version', 'issuer', 'issuer_key', 'epoch', 'policy', 'nonce', 'records'],
}
const envelopeFields = ['payload', 'signature']
const revisionRow = ['record_id', 'revision']
const maxRecords = 100
const maxEncodedPayload = 128 * 1024
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function exactFields(value, names) {
  if (!value || typeof value !== 'object') return undefined
  const prototype = Object.getPrototypeOf(value)
  if ((prototype !== Object.prototype && prototype !== null) || Reflect.ownKeys(value).length !== names.length) return undefined
  const result = {}
  for (const name of names) {
    const field = Object.getOwnPropertyDescriptor(value, name)
    if (!field?.enumerable || !Object.hasOwn(field, 'value')) return undefined
    result[name] = field.value
  }
  return result
}

function decodeBase64url(value, limit) {
  if (typeof value !== 'string' || value.length > limit || !/^[a-zA-Z0-9_-]+$/u.test(value)) return undefined
  const bytes = Buffer.from(value, 'base64url')
  return bytes.toString('base64url') === value ? bytes : undefined
}

function validText(value, limit) {
  return typeof value === 'string' && value.length <= limit && value.trim().length > 0 && !value.includes('\0') && value.isWellFormed()
}

function validContent(row, kind) {
  const { commitment, conflict, revision } = row
  if (commitment !== null && (typeof commitment !== 'string' || commitment.length !== 64 || /[^0-9a-f]/u.test(commitment))) return false
  if (!kind.hasNonce) return true
  if (revision === null) return commitment === null && conflict === false
  return typeof conflict === 'boolean' && (!conflict || commitment === null)
}

function canonicalPayload(value, kind) {
  const payload = exactFields(value, kind.payload)
  if (!payload || !kind.versions.includes(payload.version) || !validText(payload.issuer, 256) ||
    decodeBase64url(payload.issuer_key, 43)?.length !== 32) {
    return undefined
  }
  if (kind === epochWitness && (!Number.isSafeInteger(payload.epoch) || payload.epoch < 0 ||
    typeof payload.policy !== 'string' || payload.policy.length !== 64 || /[^0-9a-f]/u.test(payload.policy))) {
    return undefined
  }
  if (kind.hasNonce && (typeof payload.nonce !== 'string' || payload.nonce.length !== 32 || /[^0-9a-f]/u.test(payload.nonce))) {
    return undefined
  }
  const { records } = payload
  if (!Array.isArray(records) || records.length < 1 || records.length > maxRecords || Reflect.ownKeys(records).length !== records.length + 1) {
    return undefined
  }
  const result = []
  const ids = new Set()
  const hasContent = payload.version !== 1
  const rowFields = hasContent ? kind.contentRow : revisionRow
  for (let index = 0; index < records.length; index++) {
    const item = Object.getOwnPropertyDescriptor(records, String(index))
    if (!item?.enumerable || !Object.hasOwn(item, 'value')) return undefined
    const row = exactFields(item.value, rowFields)
    if (!row || !validText(row.record_id, 128) || ids.has(row.record_id)) return undefined
    if (!(kind.hasNonce && row.revision === null) && (!Number.isSafeInteger(row.revision) || row.revision < 1)) return undefined
    if (hasContent && !validContent(row, kind)) return undefined
    ids.add(row.record_id)
    result.push(row)
  }
  return { ...payload, records: result }
}

function privateEd25519(value) {
  let key = value
  if (!(key instanceof KeyObject)) {
    const pem = Buffer.isBuffer(key) ? key.toString('utf8') : key
    if (typeof pem !== 'string' || !pem.trimStart().startsWith('-----BEGIN PRIVATE KEY-----')) {
      throw new TypeError('Provide an Ed25519 private key.')
    }
    key = createPrivateKey(pem)
  }
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') throw new TypeError('Provide an Ed25519 private key.')
  return key
}

function signingVersion(records) {
  const first = Array.isArray(records) ? Object.getOwnPropertyDescriptor(records, '0')?.value : undefined
  return first && typeof first === 'object' && (Object.hasOwn(first, 'commitment') || Object.hasOwn(first, 'conflict')) ? 2 : 1
}

function signingBytes(kind, version, wire) {
  return Buffer.from(`${kind.domain}v${version}.${wire}`, 'ascii')
}

function signProof(value, privateKey, kind) {
  const input = exactFields(value, kind.input)
  if (!input) throw new TypeError('Provide a revision proof payload.')
  const key = privateEd25519(privateKey)
  const issuerKey = kind.hasNonce ? input.issuer_key : issuerFingerprint(createPublicKey(key))
  const version = kind === epochWitness ? 3 : signingVersion(input.records)
  const payload = canonicalPayload({ version, ...input, issuer_key: issuerKey }, kind)
  if (!payload) throw new TypeError('Provide a valid revision proof payload.')
  const wire = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  if (wire.length > maxEncodedPayload) throw new RangeError('The revision proof is too large.')
  return { payload: wire, signature: sign(null, signingBytes(kind, payload.version, wire), key).toString('base64url') }
}

function readEnvelope(envelope, kind) {
  try {
    const value = exactFields(envelope, envelopeFields)
    if (!value) return undefined
    const payloadBytes = decodeBase64url(value.payload, maxEncodedPayload)
    const signature = decodeBase64url(value.signature, 86)
    if (!payloadBytes || signature?.length !== 64) return undefined
    const json = utf8.decode(payloadBytes)
    const decoded = JSON.parse(json)
    const payload = canonicalPayload(decoded, kind === witness && decoded?.version === 3 ? epochWitness : kind)
    if (!payload || JSON.stringify(payload) !== json) return undefined
    return { payload, wire: value.payload, signature }
  } catch {
    return undefined
  }
}

function verifyProof(envelope, publicKey, kind) {
  try {
    const proof = readEnvelope(envelope, kind)
    if (!proof) return undefined
    const key = Buffer.isBuffer(publicKey) ? publicKey.toString('utf8') : publicKey
    const fingerprint = issuerFingerprint(key)
    if (!fingerprint || (!kind.hasNonce && fingerprint !== proof.payload.issuer_key)) return undefined
    return verify(null, signingBytes(kind, proof.payload.version, proof.wire), key, proof.signature) ? proof.payload : undefined
  } catch {
    return undefined
  }
}

export function signRevisionCheckpoint(payload, privateKey) {
  return signProof(payload, privateKey, checkpoint)
}

export function inspectRevisionCheckpoint(envelope) {
  return readEnvelope(envelope, checkpoint)?.payload
}

export function verifyRevisionCheckpoint(envelope, publicKey) {
  return verifyProof(envelope, publicKey, checkpoint)
}

export function signRevisionWitness(payload, privateKey) {
  const bound = payload && (Object.hasOwn(payload, 'epoch') || Object.hasOwn(payload, 'policy'))
  return signProof(payload, privateKey, bound ? epochWitness : witness)
}

export function verifyRevisionWitness(envelope, publicKey) {
  return verifyProof(envelope, publicKey, witness)
}
