import { sign } from 'node:crypto'
import { derivedCommitment, verifyDerived } from './portable-attestations.mjs'
import { markdownFingerprint, maxMarkdownHistory, verifiedMarkdownHistory } from './portable-signed-interop-receiver.mjs'

export function signMarkdownHistory({ issuer, privateKey, publicKey }, head, existing, previous) {
  const authority = { name: issuer, key: publicKey }
  let prior = []
  if (previous) {
    if (!existing) throw new Error('Missing published predecessor.')
    const signed = verifyDerived({ payload: existing.payload, signature: existing.signature }, publicKey)
    if (!signed || signed.issuer !== issuer || signed.record.id !== head.id || signed.record.revision !== existing.revision ||
      derivedCommitment(signed) !== existing.commitment || existing.revision > head.revision) {
      throw new Error('Invalid published predecessor.')
    }
    prior = verifiedMarkdownHistory(previous, authority, { id: head.id, revision: existing.revision, commitment: existing.commitment })
    if (existing.revision === head.revision) {
      if (existing.commitment !== head.commitment) throw new Error('Conflicting history head.')
      return previous
    }
    const { revision, markdown } = signed.record
    prior.push([revision, markdownFingerprint(markdown).digest, markdownFingerprint(markdown, true).digest])
  }
  const bytes = JSON.stringify({ version: 1, issuer, record_id: head.id, revision: head.revision,
    commitment: head.commitment, prior: prior.slice(-maxMarkdownHistory) })
  const payload = Buffer.from(bytes).toString('base64url')
  const signature = sign(null, Buffer.from('uam-markdown-history-v1.' + payload, 'ascii'), privateKey).toString('base64url')
  const envelope = { payload, signature }
  verifiedMarkdownHistory(envelope, authority, head)
  return envelope
}
