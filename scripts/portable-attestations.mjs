import { createHash, createPrivateKey, createPublicKey, KeyObject, sign, verify } from 'node:crypto'

const domains = { 1: 'uam-derived-v1.', 2: 'uam-derived-v2.' }
const maxDependencies = 100
const maxEncodedPayload = 1024 * 1024
const signatureBytes = 64
const signatureCharacters = 86
const loopback = new Set(['localhost', '127.0.0.1', '[::1]'])
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

const envelopeFields = ['payload', 'signature']
const payloadFields = ['version', 'issuer', 'record', 'receipts', 'ancestors']
const recordFields = ['id', 'space_id', 'path', 'title', 'markdown', 'revision', 'status', 'derived']
const receiptFields = ['endpoint', 'space_id', 'record_id', 'revision', 'witness']
const ancestorFields = ['id', 'revision']
const committedAncestorFields = [...ancestorFields, 'commitment']

function orderedFields(value, names) {
  if (!value || typeof value !== 'object') return undefined
  const prototype = Object.getPrototypeOf(value)
  if ((prototype !== Object.prototype && prototype !== null) || Reflect.ownKeys(value).length !== names.length) return undefined
  const fields = {}
  for (const name of names) {
    const property = Object.getOwnPropertyDescriptor(value, name)
    if (!property?.enumerable || !Object.hasOwn(property, 'value')) return undefined
    fields[name] = property.value
  }
  return fields
}

function denseArray(value, minimum) {
  if (!Array.isArray(value) || value.length < minimum || value.length > maxDependencies ||
    Reflect.ownKeys(value).length !== value.length + 1) return undefined
  const items = []
  for (let index = 0; index < value.length; index++) {
    const property = Object.getOwnPropertyDescriptor(value, String(index))
    if (!property?.enumerable || !Object.hasOwn(property, 'value')) return undefined
    items.push(property.value)
  }
  return items
}

function validText(value, maximum) {
  return typeof value === 'string' && value.length <= maximum && value.trim().length > 0 &&
    !value.includes('\0') && value.isWellFormed()
}

function validRevision(value) {
  return Number.isSafeInteger(value) && value > 0
}

function validEndpoint(value) {
  if (!validText(value, 2048) || value.includes('?') || value.includes('#')) return false
  const url = URL.parse(value)
  return Boolean(url && url.href === value && !url.username && !url.password &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && loopback.has(url.hostname))))
}

function canonicalPayload(value) {
  const payload = orderedFields(value, payloadFields)
  if (!payload || (payload.version !== 1 && payload.version !== 2) || !validText(payload.issuer, 256)) return undefined
  const record = orderedFields(payload.record, recordFields)
  if (!record || !validText(record.id, 128) || !validText(record.space_id, 128) || !validText(record.path, 512) ||
    !validText(record.title, 256) || !validText(record.markdown, 24_000) || !validRevision(record.revision) ||
    record.status !== 'active' || record.derived !== true) return undefined

  const receiptValues = denseArray(payload.receipts, 1)
  const ancestorValues = denseArray(payload.ancestors, 0)
  if (!receiptValues || !ancestorValues) return undefined
  const receipts = []
  const authorityWitnesses = new Map()
  const receiptIds = new Set()
  for (const value of receiptValues) {
    const receipt = orderedFields(value, receiptFields)
    if (!receipt || !validEndpoint(receipt.endpoint) || !validText(receipt.space_id, 128) ||
      !validText(receipt.record_id, 128) || !validRevision(receipt.revision) || !validText(receipt.witness, 128)) return undefined
    const authority = JSON.stringify([receipt.endpoint, receipt.space_id])
    const receiptId = JSON.stringify([receipt.endpoint, receipt.space_id, receipt.record_id])
    if (receiptIds.has(receiptId) || (authorityWitnesses.has(authority) && authorityWitnesses.get(authority) !== receipt.witness)) {
      return undefined
    }
    authorityWitnesses.set(authority, receipt.witness)
    receiptIds.add(receiptId)
    receipts.push(receipt)
  }

  const ancestors = []
  const ancestorIds = new Set([record.id])
  const committed = payload.version === 2
  for (const value of ancestorValues) {
    const ancestor = orderedFields(value, committed ? committedAncestorFields : ancestorFields)
    if (!ancestor || !validText(ancestor.id, 128) || !validRevision(ancestor.revision) || ancestorIds.has(ancestor.id) ||
      (committed && (typeof ancestor.commitment !== 'string' || !/^[a-f0-9]{64}$/u.test(ancestor.commitment)))) return undefined
    ancestorIds.add(ancestor.id)
    ancestors.push(ancestor)
  }
  return { ...payload, record, receipts, ancestors }
}

function decodeCanonical(value, maximum) {
  if (typeof value !== 'string' || value.length > maximum || !/^[A-Za-z0-9_-]+$/u.test(value)) return undefined
  const decoded = Buffer.from(value, 'base64url')
  return decoded.toString('base64url') === value ? decoded : undefined
}

function readEnvelope(value) {
  const envelope = orderedFields(value, envelopeFields)
  if (!envelope) return undefined
  const bytes = decodeCanonical(envelope.payload, maxEncodedPayload)
  const signature = decodeCanonical(envelope.signature, signatureCharacters)
  if (!bytes || signature?.length !== signatureBytes) return undefined
  const json = utf8.decode(bytes)
  const payload = canonicalPayload(JSON.parse(json))
  if (!payload || JSON.stringify(payload) !== json) return undefined
  return { payload, signature, wire: envelope.payload }
}

function ed25519Key(value, type) {
  let key = value
  if (!(key instanceof KeyObject)) {
    const pem = Buffer.isBuffer(key) ? key.toString('utf8') : key
    if (typeof pem !== 'string' || !pem.trimStart().startsWith(`-----BEGIN ${type.toUpperCase()} KEY-----`)) {
      throw new TypeError(`Provide an Ed25519 ${type} key.`)
    }
    key = type === 'private' ? createPrivateKey(pem) : createPublicKey(pem)
  }
  if (key.type !== type || key.asymmetricKeyType !== 'ed25519') throw new TypeError(`Provide an Ed25519 ${type} key.`)
  return key
}

export function signDerived(payload, privateKey) {
  const canonical = canonicalPayload(payload)
  if (!canonical) throw new TypeError('Provide a valid derived attestation payload.')
  const wire = Buffer.from(JSON.stringify(canonical), 'utf8').toString('base64url')
  if (wire.length > maxEncodedPayload) throw new RangeError('The derived attestation payload is too large.')
  const signature = sign(null, Buffer.from(domains[canonical.version] + wire, 'ascii'), ed25519Key(privateKey, 'private')).toString('base64url')
  return { payload: wire, signature }
}

export function inspectDerived(envelope) {
  try {
    return readEnvelope(envelope)?.payload
  } catch {
    return undefined
  }
}

export function verifyDerived(envelope, publicKey) {
  try {
    const parsed = readEnvelope(envelope)
    if (parsed && verify(null, Buffer.from(domains[parsed.payload.version] + parsed.wire, 'ascii'), ed25519Key(publicKey, 'public'), parsed.signature)) {
      return parsed.payload
    }
  } catch {
    return undefined
  }
  return undefined
}

export function issuerFingerprint(publicKey) {
  try {
    const key = ed25519Key(publicKey, 'public')
    return createHash('sha256').update(key.export({ format: 'der', type: 'spki' })).digest('base64url')
  } catch {
    return undefined
  }
}

export function markdownDigest(markdown) {
  if (typeof markdown !== 'string' || !markdown.isWellFormed()) throw new TypeError('Provide valid UTF-8 Markdown text.')
  return createHash('sha256').update(markdown, 'utf8').digest('hex')
}

export function derivedCommitment(payload) {
  const canonical = canonicalPayload(payload)
  if (!canonical) return undefined
  const { version, record, receipts, ancestors } = canonical
  return createHash('sha256').update(JSON.stringify({ version, record, receipts, ancestors }), 'utf8').digest('hex')
}
