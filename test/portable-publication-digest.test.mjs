import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { derivedCommitment, verifyDerived } from '../scripts/portable-attestations.mjs'
import { PortableReceiver } from '../scripts/portable-receiver.mjs'
import { verifyRevisionCheckpoint } from '../scripts/portable-revision-proof.mjs'
import { publishPortableNotes } from '../scripts/portable-signed-publisher.mjs'
import { callPortablePublisher, openPortablePublisher } from '../scripts/portable-trial-fixture.mjs'

async function readReply(response) {
  assert.equal(response.status, 200)
  const body = await response.text()
  const json = response.headers.get('content-type')?.includes('text/event-stream')
    ? body.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : body
  return JSON.parse(json)
}

function recordDigest({ id, space_id, path, title, markdown, revision, status }) {
  return createHash('sha256').update(JSON.stringify([id, space_id, path, title, markdown, revision, status])).digest('base64url')
}

function checkPublication(published, note, signing) {
  const publication = published.get(note.id)
  const bundle = verifyDerived(publication.bundle, signing.publicKey)
  assert.equal(bundle.record.markdown, note.markdown)
  assert.deepEqual(bundle.receipts.map(({ record_id, revision }) => ({ record_id, revision })),
    [{ record_id: note.id, revision: note.revision }])
  assert.deepEqual(verifyRevisionCheckpoint(publication.checkpoint, signing.publicKey).records, [
    { record_id: publication.record_id, revision: bundle.record.revision, commitment: derivedCommitment(bundle) },
  ])
}

async function openDigestTrial(t) {
  const directory = await mkdtemp(join(tmpdir(), 'uam-publication-digest-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const publisher = await openPortablePublisher('.generated/build')
  t.after(() => publisher.close())
  return { ...publisher, directory }
}

test('source body digests isolate a mismatched peer and a real edit after capture', async (t) => {
  const publisher = await openDigestTrial(t)
  const { directory } = publisher
  const { fixture, worker, endpoint } = publisher
  const signing = { issuer: 'publication-digest-fixture', ...generateKeyPairSync('ed25519') }
  const owner = (tool, args) => callPortablePublisher(worker, fixture.clients.owner, tool, args)
  const notes = []
  for (const title of ['Matching', 'Digest mismatch', 'Edited after capture']) {
    const markdown = '# ' + title + '\n\n"É, 🧪, 雨"\\\u0001'
    const note = await owner('create_memory', { space_id: fixture.space, path: 'digest/' + notes.length + '.md',
      title, type: 'note', markdown })
    notes.push({ id: note.id, revision: note.revision, markdown })
  }
  const [matching, mismatch, changed] = notes
  let later
  let tamper = true
  const calls = []
  const receiver = new PortableReceiver({ endpoint, spaceId: fixture.space, token: fixture.clients.reader.token,
    file: join(directory, 'issuer.sqlite'),
    async fetch(url, options) {
      const { params } = JSON.parse(options.body)
      assert.equal(params.name, 'check_memory_revisions')
      const args = params.arguments
      const reply = await readReply(await worker.fetch(url, options))
      assert.equal(reply.error, undefined)
      const payload = reply.result.structuredContent
      calls.push({ args, payload })
      if (tamper && args.include_body_digests && Object.hasOwn(args, 'known_revisions') && !later) {
        const markdown = 'Corrected revision committed after the authenticated body capture.'
        const note = await owner('update_memory', { record_id: changed.id, expected_revision: changed.revision, patch: { markdown } })
        later = { id: changed.id, markdown, revision: note.revision }
      }
      if (tamper && args.include_body_digests && !Object.hasOwn(args, 'known_revisions')) {
        const row = payload.records.find(({ record_id }) => record_id === mismatch.id)
        row.body_digest = createHash('sha256').update('different canonical body').digest('base64url')
      }
      return Response.json(reply)
    },
  })

  const first = await publishPortableNotes(receiver, notes.map(({ id }) => id), signing)
  assert.deepEqual([...first.keys()], [matching.id])
  checkPublication(first, matching, signing)
  assert.equal(later.revision, 2)
  assert.equal(calls.length, 3)
  const [capture, proof, exporting] = calls
  assert.equal(capture.args.include_body_digests, true)
  assert.equal(capture.args.include_cursor, true)
  assert.deepEqual(capture.args.known_revisions, [])
  assert.equal(capture.payload.includes_body_digests, true)
  assert.equal(capture.payload.records.length, 3)
  for (const { record, body_digest } of capture.payload.records) assert.equal(body_digest, recordDigest(record))
  assert.equal(proof.args.witness, capture.payload.cursor)
  assert.equal(proof.args.include_body_digests, true)
  assert.ok(proof.payload.records.every((row) => row.record === undefined))
  assert.ok(proof.payload.records.some(({ record_id, revision }) => record_id === changed.id && revision === 2))
  assert.deepEqual(exporting.args.record_ids, [matching.id])

  tamper = false
  const recovered = await publishPortableNotes(receiver, [mismatch.id, changed.id], signing)
  assert.equal(recovered.size, 2)
  checkPublication(recovered, mismatch, signing)
  checkPublication(recovered, later, signing)
})

test('a poisoned capture cannot enter the cache and a missing proof echo cannot fall back', async (t) => {
  const { fixture, worker, endpoint, directory } = await openDigestTrial(t)
  const signing = { issuer: 'publication-digest-echo-fixture', ...generateKeyPairSync('ed25519') }
  const note = await callPortablePublisher(worker, fixture.clients.owner, 'create_memory', {
    space_id: fixture.space, path: 'digest/echo.md', title: 'Echo shape', type: 'note', markdown: 'Exact original body.',
  })
  const calls = []
  let failure = 'capture'
  const receiver = new PortableReceiver({ endpoint, spaceId: fixture.space, token: fixture.clients.reader.token,
    file: join(directory, 'issuer.sqlite'),
    async fetch(url, options) {
      const { params: { arguments: args } } = JSON.parse(options.body)
      const reply = await readReply(await worker.fetch(url, options))
      const payload = reply.result.structuredContent
      calls.push(args)
      if (failure === 'capture' && calls.length === 1) payload.records[0].record.markdown = 'Different body at the same revision.'
      if (failure === 'echo' && calls.length === 2) delete payload.includes_body_digests
      return Response.json(reply)
    },
  })
  assert.equal((await publishPortableNotes(receiver, [note.id], signing)).size, 0)
  assert.equal(calls.length, 1)

  calls.length = 0
  failure = 'echo'
  assert.equal((await publishPortableNotes(receiver, [note.id], signing)).size, 0)
  assert.equal(calls.length, 2)
  assert.ok(calls.every(({ include_body_digests }) => include_body_digests === true))

  failure = null
  const recovered = await publishPortableNotes(receiver, [note.id], signing)
  assert.equal(recovered.size, 1)
  checkPublication(recovered, { ...note, markdown: 'Exact original body.' }, signing)
})

test('a malformed legacy reply cannot disable digest negotiation for later captures', async (t) => {
  const { fixture, worker, endpoint, directory } = await openDigestTrial(t)
  const signing = { issuer: 'publication-digest-fallback-fixture', ...generateKeyPairSync('ed25519') }
  const notes = []
  for (const title of ['Good peer', 'Malformed peer']) {
    const markdown = 'Exact body for ' + title
    const source = await callPortablePublisher(worker, fixture.clients.owner, 'create_memory', {
      space_id: fixture.space, path: 'digest/fallback-' + notes.length + '.md', title, type: 'note', markdown,
    })
    notes.push({ id: source.id, revision: source.revision, markdown })
  }
  const calls = []
  const receiver = new PortableReceiver({ endpoint, spaceId: fixture.space, token: fixture.clients.reader.token,
    file: join(directory, 'issuer.sqlite'),
    async fetch(url, options) {
      const { id, params: { arguments: args } } = JSON.parse(options.body)
      calls.push(args)
      if (calls.length === 1) {
        return Response.json({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid parameters' } })
      }
      const reply = await readReply(await worker.fetch(url, options))
      if (calls.length === 2) reply.result.structuredContent.records[1].record.title = null
      return Response.json(reply)
    },
  })
  const [matching, malformed] = notes
  const first = await publishPortableNotes(receiver, notes.map(({ id }) => id), signing)
  assert.deepEqual([...first.keys()], [matching.id])
  checkPublication(first, matching, signing)
  assert.equal(calls.length, 5)
  assert.deepEqual(calls[0], { ...calls[1], include_body_digests: true })

  const second = await publishPortableNotes(receiver, [malformed.id], signing)
  assert.equal(second.size, 1)
  assert.equal(calls[5].include_body_digests, true)
  assert.equal(calls[6].include_body_digests, true)
  assert.equal(calls.length, 8)
  checkPublication(second, malformed, signing)
})

test('publication restart reuses matching bytes, fetches an edit, and withholds a damaged copy', async (t) => {
  const { fixture, worker, endpoint, directory } = await openDigestTrial(t)
  const file = join(directory, 'issuer.sqlite')
  const signing = { issuer: 'publication-reuse-fixture', ...generateKeyPairSync('ed25519') }
  const owner = (tool, args) => callPortablePublisher(worker, fixture.clients.owner, tool, args)
  const notes = []
  for (const title of ['unchanged', 'edited while waiting', 'damaged local copy']) {
    const markdown = 'Exact captured bytes for ' + title + ' 🧪.'
    const note = await owner('create_memory', { space_id: fixture.space, path: 'reuse/' + notes.length + '.md',
      title, type: 'note', markdown })
    notes.push({ id: note.id, revision: note.revision, markdown })
  }
  const [unchanged, edited, corrupted] = notes
  const ids = notes.map(({ id }) => id)
  let blockProof = true
  const calls = []
  const receiver = () => new PortableReceiver({ endpoint, spaceId: fixture.space, token: fixture.clients.reader.token, file,
    async fetch(url, options) {
      const { params: { arguments: args } } = JSON.parse(options.body)
      if (blockProof && args.include_body_digests && !Object.hasOwn(args, 'known_revisions')) {
        return new Response(null, { status: 503 })
      }
      const reply = await readReply(await worker.fetch(url, options))
      calls.push({ args, payload: reply.result.structuredContent })
      return Response.json(reply)
    },
  })
  assert.equal((await publishPortableNotes(receiver(), ids, signing)).size, 0)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].payload.records.every(({ record, body_digest }) => record && body_digest === recordDigest(record)))

  const markdown = 'The publisher corrected this Markdown after the first capture.'
  const latest = await owner('update_memory', { record_id: edited.id, expected_revision: edited.revision, patch: { markdown } })
  const db = new DatabaseSync(file)
  try {
    const damage = db.prepare('UPDATE receiver_records SET markdown = ? WHERE id = ? AND revision = ?')
    assert.equal(damage.run('Different bytes at the same revision.', corrupted.id, corrupted.revision).changes, 1)
  } finally {
    db.close()
  }
  blockProof = false
  calls.length = 0

  const published = await publishPortableNotes(receiver(), ids, signing)
  assert.deepEqual([...published.keys()].sort(), [unchanged.id, edited.id].sort())
  checkPublication(published, unchanged, signing)
  checkPublication(published, { id: edited.id, revision: latest.revision, markdown }, signing)
  assert.equal(calls.length, 3)
  const [capture, proof] = calls
  assert.deepEqual(capture.args.known_revisions, notes.map(({ id, revision }) => ({ record_id: id, revision })))
  assert.equal(capture.payload.includes_body_digests, true)
  assert.deepEqual(capture.payload.records.filter(({ record }) => record).map(({ record_id }) => record_id), [edited.id])
  assert.deepEqual([...proof.args.record_ids].sort(), [unchanged.id, edited.id].sort())
  assert.equal(proof.args.witness, capture.payload.cursor)
})

test('a legacy omitted body requires two full reads before a cached note can be signed', async (t) => {
  const { fixture, worker, endpoint, directory } = await openDigestTrial(t)
  const file = join(directory, 'issuer.sqlite')
  const signing = { issuer: 'publication-reuse-legacy-fixture', ...generateKeyPairSync('ed25519') }
  const markdown = 'Legacy publication still needs the exact body twice.'
  const note = await callPortablePublisher(worker, fixture.clients.owner, 'create_memory', {
    space_id: fixture.space, path: 'reuse/history.md', title: 'Legacy note', type: 'note', markdown,
  })
  const config = { endpoint, spaceId: fixture.space, token: fixture.clients.reader.token, file }
  const original = new PortableReceiver({ ...config, fetch: (url, options) => worker.fetch(url, options) })
  const imported = await original.importRecords([note.id])
  assert.equal(imported.records[0]?.markdown, markdown)
  const calls = []
  const historical = new PortableReceiver({ ...config,
    async fetch(url, options) {
      const request = JSON.parse(options.body)
      const args = { ...request.params.arguments }
      delete request.params.arguments.include_body_digests
      const reply = await readReply(await worker.fetch(url, { ...options, body: JSON.stringify(request) }))
      calls.push({ args, payload: reply.result.structuredContent })
      return Response.json(reply)
    },
  })
  const published = await publishPortableNotes(historical, [note.id], signing)
  assert.equal(published.size, 1)
  checkPublication(published, { ...note, markdown }, signing)
  assert.equal(calls.length, 5)
  assert.equal(calls[0].args.include_body_digests, true)
  assert.deepEqual(calls[0].args.known_revisions, [{ record_id: note.id, revision: note.revision }])
  assert.equal(calls[0].payload.records[0].record, undefined)
  assert.ok(calls.every(({ args, payload }) => args.space_id === fixture.space && args.record_ids.length === 1 &&
    args.record_ids[0] === note.id && !Object.hasOwn(payload, 'includes_body_digests')))
  assert.deepEqual(calls.filter(({ payload }) => payload.records[0].record).map(({ payload }) => payload.records[0].record.markdown),
    [markdown, markdown])
})
