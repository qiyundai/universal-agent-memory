import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { derivedCommitment, verifyDerived } from '../scripts/portable-attestations.mjs'
import { PortableReceiver } from '../scripts/portable-receiver.mjs'
import { verifyRevisionCheckpoint } from '../scripts/portable-revision-proof.mjs'
import { publishPortableNotes } from '../scripts/portable-signed-publisher.mjs'
import { callPortablePublisher, openPortablePublisher } from '../scripts/portable-trial-fixture.mjs'

test('a source size rejection splits body reads without weakening signed note verification', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'uam-publication-size-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const publisher = await openPortablePublisher('.generated/build')
  t.after(() => publisher.close())
  const { fixture, worker, endpoint } = publisher
  const signing = { issuer: 'publication-size-fixture', ...generateKeyPairSync('ed25519') }
  const recordCount = 16
  const gatewayLimit = 2 * 1024 * 1024
  const notes = []
  for (let index = 0; index < recordCount; index++) {
    const markdown = 'Selected example ' + index + '\n' + '\u0001'.repeat(23_950)
    const note = await callPortablePublisher(worker, fixture.clients.owner, 'create_memory', {
      space_id: fixture.space, path: 'publication-size/' + index + '.md', title: 'Selected example ' + index,
      type: 'note', markdown,
    })
    notes.push({ id: note.id, markdown })
  }
  const sourceIds = notes.map(({ id }) => id)
  const requests = []
  const receiver = new PortableReceiver({ endpoint, spaceId: fixture.space, token: fixture.clients.reader.token,
    file: join(directory, 'issuer.sqlite'),
    async fetch(url, options) {
      const { params } = JSON.parse(options.body)
      assert.equal(params.name, 'check_memory_revisions')
      assert.ok(params.arguments.record_ids.every((id) => sourceIds.includes(id)))
      const response = await worker.fetch(url, options)
      assert.equal(response.status, 200)
      const bytes = (await response.clone().arrayBuffer()).byteLength
      const status = bytes > gatewayLimit ? 413 : 200
      requests.push({ ids: params.arguments.record_ids, bytes, status })
      if (status === 200) return response
      void response.body?.cancel().catch(() => {})
      return new Response(null, { status })
    },
  })
  const published = await publishPortableNotes(receiver, sourceIds, signing)
  assert.deepEqual(requests.filter(({ status }) => status === 413).map(({ ids }) => ids.length), [16, 8, 8])
  assert.ok(requests.some(({ ids, status, bytes }) => ids.length === 4 && status === 200 && bytes > 1024 * 1024))
  assert.equal(published.size, notes.length)
  for (const { id, markdown } of notes) {
    const publication = published.get(id)
    const bundle = verifyDerived(publication.bundle, signing.publicKey)
    assert.equal(bundle.record.markdown, markdown)
    assert.deepEqual(bundle.receipts.map(({ record_id, revision }) => ({ record_id, revision })), [{ record_id: id, revision: 1 }])
    assert.deepEqual(verifyRevisionCheckpoint(publication.checkpoint, signing.publicKey).records, [
      { record_id: publication.record_id, revision: 1, commitment: derivedCommitment(bundle) },
    ])
  }
})

test('authorization and quota responses leave a publication batch unresolved without splitting', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'uam-publication-size-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const sourceIds = ['selected-first', 'selected-second']
  for (const status of [401, 429]) {
    await t.test(String(status), async () => {
      const calls = []
      const receiver = new PortableReceiver({ endpoint: 'https://memory.test/mcp', spaceId: 'test-space', token: 'local-test',
        file: join(directory, String(status) + '.sqlite'), paceSource: true,
        async fetch(_url, options) {
          calls.push(JSON.parse(options.body).params.arguments.record_ids)
          return new Response(null, { status, headers: { 'Retry-After': '60' } })
        },
      })
      assert.equal((await receiver.copyPublishedMarkdownBatch(sourceIds)).size, 0)
      assert.deepEqual(calls, [sourceIds])
      if (status === 429) assert.ok(receiver.sourceRetryAt() > Date.now())
    })
  }
})

test('repeated IDs do not turn one oversized note into repeated source requests', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'uam-publication-size-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const calls = []
  const receiver = new PortableReceiver({ endpoint: 'https://memory.test/mcp', spaceId: 'test-space', token: 'local-test',
    file: join(directory, 'issuer.sqlite'),
    async fetch(_url, options) {
      calls.push(JSON.parse(options.body).params.arguments.record_ids)
      return new Response(null, { status: 413 })
    },
  })
  assert.equal((await receiver.copyPublishedMarkdownBatch(Array(200).fill('oversized-note'))).size, 0)
  assert.deepEqual(calls, [['oversized-note']])
})
