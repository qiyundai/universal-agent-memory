import { createHash, createPrivateKey, KeyObject, sign, verify } from 'node:crypto'
import { issuerFingerprint } from './portable-attestations.mjs'

const inputFields = ['issuer', 'issuer_key', 'from_epoch', 'from_policy', 'to_policy', 'snapshot']
const transitionFields = ['version', 'issuer', 'issuer_key', 'from_epoch', 'to_epoch', 'from_policy', 'to_policy', 'snapshot']
const envelopeFields = ['payload', 'signature']
const proofFields = ['fingerprint', 'envelope']
const domains = new Map([
  ['retired', 'uam-witness-handoff-retired-v1.'],
  ['installed', 'uam-witness-handoff-installed-v1.'],
])
const maxMembers = 16
const maxBindingCharacters = maxMembers * 46 + 8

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

function decodeBase64url(value, length, characters) {
  if (typeof value !== 'string' || value.length !== characters || /[^A-Za-z0-9_-]/u.test(value)) return undefined
  const bytes = Buffer.from(value, 'base64url')
  return bytes.length === length && bytes.toString('base64url') === value ? bytes : undefined
}

function validDigest(value) {
  return typeof value === 'string' && value.length === 64 && !/[^0-9a-f]/u.test(value)
}

export function canonicalWitnessHandoff(value) {
  const transition = exactFields(value, transitionFields)
  if (!transition || transition.version !== 1) return undefined
  const { issuer, issuer_key, from_epoch, to_epoch, from_policy, to_policy, snapshot } = transition
  if (typeof issuer !== 'string' || issuer.length > 256 || !issuer.trim() || issuer.includes('\0') || !issuer.isWellFormed() ||
    !decodeBase64url(issuer_key, 32, 43) || !Number.isSafeInteger(from_epoch) || from_epoch < 0 || Object.is(from_epoch, -0) ||
    !Number.isSafeInteger(to_epoch) || to_epoch !== from_epoch + 1 || !validDigest(from_policy) || !validDigest(to_policy) ||
    from_policy === to_policy || !validDigest(snapshot)) return undefined
  return transition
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

function encodeTransition(transition) {
  return Buffer.from(JSON.stringify(transition), 'utf8').toString('base64url')
}

function proofSignature(envelope, payload) {
  const value = exactFields(envelope, envelopeFields)
  return value?.payload === payload ? decodeBase64url(value.signature, 64, 86) : undefined
}

function publicKeyValue(value) {
  return Buffer.isBuffer(value) ? value.toString('utf8') : value
}

export function witnessPolicyDigest(binding) {
  if (typeof binding !== 'string' || !binding.isWellFormed()) throw new TypeError('Provide a valid witness policy binding.')
  return createHash('sha256').update(binding, 'utf8').digest('hex')
}

export function makeWitnessHandoff(value) {
  const input = exactFields(value, inputFields)
  const transition = Number.isSafeInteger(input?.from_epoch) &&
    canonicalWitnessHandoff({ version: 1, ...input, to_epoch: input.from_epoch + 1 })
  if (!transition) throw new TypeError('Provide a valid witness handoff transition.')
  return transition
}

export function signWitnessHandoff(value, role, privateKey) {
  const transition = canonicalWitnessHandoff(value)
  const domain = domains.get(role)
  if (!transition || !domain) throw new TypeError('Provide a valid witness handoff and role.')
  const payload = encodeTransition(transition)
  const signature = sign(null, Buffer.from(domain + payload, 'ascii'), privateEd25519(privateKey)).toString('base64url')
  return { payload, signature }
}

export function verifyWitnessHandoff(envelope, value, role, publicKey) {
  try {
    const transition = canonicalWitnessHandoff(value)
    const domain = domains.get(role)
    if (!transition || !domain) return false
    const payload = encodeTransition(transition)
    const signature = proofSignature(envelope, payload)
    const key = publicKeyValue(publicKey)
    return Boolean(signature && issuerFingerprint(key) && verify(null, Buffer.from(domain + payload, 'ascii'), key, signature))
  } catch {
    return false
  }
}

function handoffMembers(policy, transition, policyDigest) {
  const { binding, members, required } = policy ?? {}
  if (!Array.isArray(members) || !members.length || members.length > maxMembers ||
    typeof binding !== 'string' || binding.length > maxBindingCharacters || witnessPolicyDigest(binding) !== policyDigest) return undefined
  const parsed = JSON.parse(binding)
  if (!Array.isArray(parsed)) return undefined
  const maxFaults = parsed[1]
  if (!Number.isInteger(maxFaults) || maxFaults < 0 || maxFaults >= members.length ||
    required !== Math.floor((members.length + maxFaults) / 2) + 1) return undefined
  const keys = new Map()
  for (let index = 0; index < members.length; index++) {
    const member = members[index]
    const key = publicKeyValue(member?.publicKey)
    const fingerprint = issuerFingerprint(key)
    if (!fingerprint || fingerprint !== member.fingerprint || fingerprint === transition.issuer_key || keys.has(fingerprint)) return undefined
    keys.set(fingerprint, key)
  }
  return binding === JSON.stringify([[...keys.keys()].sort(), maxFaults]) ? { keys, required } : undefined
}

export function handoffHasQuorum(proofs, value, role, policy) {
  try {
    const transition = canonicalWitnessHandoff(value)
    const domain = domains.get(role)
    if (!transition || !domain || !Array.isArray(proofs) || !proofs.length || proofs.length > maxMembers) return false
    const policyDigest = role === 'retired' ? transition.from_policy : transition.to_policy
    const roster = handoffMembers(policy, transition, policyDigest)
    if (!roster || proofs.length < roster.required) return false
    const payload = encodeTransition(transition)
    const message = Buffer.from(domain + payload, 'ascii')
    const verified = new Set()
    for (let index = 0; index < proofs.length; index++) {
      const entry = Object.getOwnPropertyDescriptor(proofs, String(index))
      const proof = exactFields(entry?.value, proofFields)
      if (!proof || verified.has(proof.fingerprint)) continue
      const key = roster.keys.get(proof.fingerprint)
      const signature = proofSignature(proof.envelope, payload)
      if (key && signature && verify(null, message, key, signature)) verified.add(proof.fingerprint)
    }
    return verified.size >= roster.required
  } catch {
    return false
  }
}
