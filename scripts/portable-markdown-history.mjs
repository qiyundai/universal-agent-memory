import { sign } from 'node:crypto'
import { derivedCommitment, verifyDerived } from './portable-attestations.mjs'
import { markdownFingerprint, markdownPageDigest, markdownPageSize, maxMarkdownHistory, maxMarkdownPages,
  verifiedMarkdownManifest, verifiedMarkdownPage } from './portable-signed-interop-receiver.mjs'

export function rotateMarkdownHistory({ issuer, privateKey, publicKey, retainMarkdownHistory }, head, existing, previous, loadPage) {
  const authority = { name: issuer, key: publicKey }
  const version = retainMarkdownHistory === 'paged' ? 2 : 1
  let prior = []
  let pages = []
  const added = []
  if (previous) {
    if (!existing) throw new Error('Missing published predecessor.')
    const signed = verifyDerived({ payload: existing.payload, signature: existing.signature }, publicKey)
    if (!signed || signed.issuer !== issuer || signed.record.id !== head.id || signed.record.revision !== existing.revision ||
      derivedCommitment(signed) !== existing.commitment || existing.revision > head.revision) {
      throw new Error('Invalid published predecessor.')
    }
    const manifest = verifiedMarkdownManifest(previous, authority, { id: head.id, revision: existing.revision, commitment: existing.commitment })
    prior = manifest.prior
    pages = manifest.pages ?? []
    if (existing.revision === head.revision) {
      if (existing.commitment !== head.commitment) throw new Error('Conflicting history head.')
      if (manifest.version === version) return { envelope: previous, pages, added }
    } else {
      const { revision, markdown } = signed.record
      prior.push([revision, markdownFingerprint(markdown).digest, markdownFingerprint(markdown, true).digest])
    }
  }
  if (version === 2) {
    while (prior.length >= markdownPageSize) {
      const rows = prior.splice(0, markdownPageSize)
      const digest = markdownPageDigest(rows)
      pages.push([rows[0][0], rows.at(-1)[0], digest])
      added.push({ digest, rows })
    }
    pages = pages.slice(-maxMarkdownPages)
  } else {
    while (pages.length && prior.length < maxMarkdownHistory) {
      const ref = pages.pop()
      prior.unshift(...verifiedMarkdownPage(loadPage(ref[2]), ref))
    }
    pages = []
    prior = prior.slice(-maxMarkdownHistory)
  }
  const bytes = JSON.stringify({ version, issuer, record_id: head.id, revision: head.revision,
    commitment: head.commitment, prior, ...(version === 2 ? { pages } : {}) })
  const payload = Buffer.from(bytes).toString('base64url')
  const signature = sign(null, Buffer.from('uam-markdown-history-v' + version + '.' + payload, 'ascii'), privateKey).toString('base64url')
  const envelope = { payload, signature }
  verifiedMarkdownManifest(envelope, authority, head)
  return { envelope, pages, added }
}

export function signMarkdownHistory(signing, head, existing, previous) {
  return rotateMarkdownHistory(signing, head, existing, previous).envelope
}
