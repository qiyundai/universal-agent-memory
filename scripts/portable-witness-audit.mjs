import { randomBytes } from 'node:crypto'
import { verifyRevisionWitness } from './portable-revision-proof.mjs'

const auditTimeout = 5_000
const maxAuditBytes = 129 * 1024
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export async function readAuditResponse(response, limit = maxAuditBytes) {
  const mediaType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
  if (response.status !== 200 || mediaType !== 'application/json' ||
    Number(response.headers.get('content-length')) > limit || !response.body) {
    await response.body?.cancel()
    return undefined
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > limit) return undefined
    chunks.push(chunk)
  }
  return JSON.parse(utf8.decode(Buffer.concat(chunks, size)))
}

function validRecordId(id) {
  return typeof id === 'string' && id.length <= 128 && id.trim().length > 0 && !id.includes('\0') && id.isWellFormed()
}

export async function readWitnessAudit({ endpoint, token, publicKey }, { issuer, issuerKey, recordIds, signal }) {
  if (!Array.isArray(recordIds) || recordIds.length < 1 || recordIds.length > 100) return undefined
  const requested = new Set(recordIds)
  if (requested.size !== recordIds.length || [...requested].some((id) => !validRecordId(id))) return undefined
  try {
    const nonce = randomBytes(16).toString('hex')
    const timeout = AbortSignal.timeout(auditTimeout)
    const response = await fetch(endpoint, { method: 'POST', redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ issuer, issuer_key: issuerKey, nonce, record_ids: [...requested] }) })
    const proof = verifyRevisionWitness(await readAuditResponse(response), publicKey)
    if (proof?.version !== 2 || proof.issuer !== issuer || proof.issuer_key !== issuerKey || proof.nonce !== nonce ||
      proof.records.length !== requested.size || proof.records.some(({ record_id }) => !requested.has(record_id))) return undefined
    return new Map(proof.records.map((row) => [row.record_id, row]))
  } catch {
    return undefined
  }
}
