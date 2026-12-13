import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { test } from 'node:test'
import { derivedCommitment, signDerived } from '../scripts/portable-attestations.mjs'
import { signMarkdownHistory } from '../scripts/portable-markdown-history.mjs'
import { markdownFingerprint, maxMarkdownHistory, verifiedMarkdownHistory } from '../scripts/portable-signed-interop-receiver.mjs'
import { openSignedIssuerService } from '../scripts/portable-signed-service.mjs'

const signing = { issuer: 'team', ...generateKeyPairSync('ed25519') }
const authority = { name: signing.issuer, key: signing.publicKey }

function publish(revision, previous) {
  const record = { id: 'guide', space_id: 'space', path: 'guide.md', title: 'Guide',
    markdown: '\uFEFFStep ' + revision + '\r\nDetails\r\n', revision, status: 'active', derived: true }
  const source = { endpoint: 'https://publisher.example/mcp', space_id: 'source', record_id: 'entry', revision, witness: 'proof' }
  const value = { version: 2, issuer: signing.issuer, record, receipts: [source], ancestors: [] }
  const head = { id: record.id, revision, commitment: derivedCommitment(value) }
  const bundle = { ...head, ...signDerived(value, signing.privateKey) }
  const history = signMarkdownHistory(signing, head, previous?.bundle, previous?.history)
  return { head, bundle, history, record }
}

test('a publisher binds retired fingerprints to one signed version and rejects forked or corrupt predecessors', () => {
  const first = publish(1)
  const second = publish(4, first)
  assert.deepEqual(verifiedMarkdownHistory(first.history, authority, first.head), [])
  assert.deepEqual(verifiedMarkdownHistory(second.history, authority, second.head),
    [[1, markdownFingerprint(first.record.markdown).digest, markdownFingerprint('Step 1\nDetails').digest]])
  assert.deepEqual(publish(4, second).history, second.history)
  assert.throws(() => verifiedMarkdownHistory(first.history, authority, second.head))
  assert.throws(() => verifiedMarkdownHistory(second.history, { ...authority, name: 'different' }, second.head))
  assert.throws(() => verifiedMarkdownHistory(second.history, { ...authority, key: generateKeyPairSync('ed25519').publicKey }, second.head))
  assert.throws(() => verifiedMarkdownHistory(second.history, authority, { ...second.head, id: 'another' }))
  assert.throws(() => verifiedMarkdownHistory(second.history, authority, { ...second.head, commitment: 'a'.repeat(64) }))
  assert.throws(() => publish(3, second))
  assert.throws(() => publish(5, { ...second, history: first.history }))
  assert.throws(() => publish(5, { ...second, bundle: { ...second.bundle, signature: 'A'.repeat(86) } }))
})

test('even a signed history must contain only increasing past revisions and fixed-size hashes', () => {
  const { history, head } = publish(3, publish(1))
  const decoded = JSON.parse(Buffer.from(history.payload, 'base64url'))
  const [row] = decoded.prior
  for (const prior of [[row, row], [[0, row[1], row[2]]], [[3, row[1], row[2]]], [[2, row[1], row[2]], row],
    [[1, 'retired plaintext', row[2]]], [[...row, 'extra']]]) {
    const payload = Buffer.from(JSON.stringify({ ...decoded, prior })).toString('base64url')
    const signature = sign(null, Buffer.from('uam-markdown-history-v1.' + payload), signing.privateKey).toString('base64url')
    assert.throws(() => verifiedMarkdownHistory({ payload, signature }, authority, head))
  }
})

test('the rolling history keeps the last 256 prior publications in a bounded envelope', () => {
  let latest
  for (let i = 1; i <= 300; i++) latest = publish(i, latest)
  const prior = verifiedMarkdownHistory(latest.history, authority, latest.head)
  assert.equal(prior.length, maxMarkdownHistory)
  assert.equal(prior[0][0], 44)
  assert.equal(prior.at(-1)[0], 299)
  assert.ok(Buffer.byteLength(JSON.stringify(latest.history)) < 64 * 1024)
  assert.ok(!Buffer.from(latest.history.payload, 'base64url').toString().includes('Details'))
})

test('a history grant must be contained in the same reader’s bundle grant', async () => {
  await assert.rejects(openSignedIssuerService({}, { issuer: 'team', readers: [
    { principal: 'reader', token: 'token', bundleRecordIds: ['other'], historyRecordIds: ['guide'] },
  ] }))
})
