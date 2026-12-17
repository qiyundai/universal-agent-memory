import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { markdownFingerprint, receiveSignedCopies } from './portable-signed-interop-receiver.mjs'
import { PortableReceiver } from './portable-receiver.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { publishPortableNotes } from './portable-signed-publisher.mjs'
import { openSignedReceiptRelay, openRevisionWitnessEndpoint } from './portable-signed-trial-fixture.mjs'
import { openSignedIssuerService } from './portable-signed-service.mjs'
import { runTrialAdapter } from './portable-trial-adapter.mjs'
import { callPortablePublisher, openPortablePublisher } from './portable-trial-fixture.mjs'

const historyTrial = process.argv.includes('--issuer-history')
const requestLimit = 30
await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/portable-destination-refresh-'))
const standalone = fileURLToPath(new URL('./portable-signed-interop-receiver.mjs', import.meta.url))
const publisher = await openPortablePublisher('.generated/build', undefined, { requestLimit })
const resources = [publisher]
const { owner, reader, claude } = publisher.fixture.clients
const spaceId = publisher.fixture.space
const sourceRequests = []
const issuerRequests = []
const witnessRequests = []
let phase = 'setup'
let setupRequests = 0
let lateEdit
let driftChecks = 0

async function fetchSource(actor, url, options) {
  const { params: { name, arguments: args }, ...envelope } = JSON.parse(options.body)
  const headers = new Headers(options.headers)
  const address = phase === 'setup' ? '198.51.100.' + (1 + Math.floor(setupRequests++ / 18)) : '192.0.2.200'
  headers.set('CF-Connecting-IP', address)
  if (actor === 'destination' && phase === 'late-edit' && lateEdit) {
    const { id, revision } = lateEdit
    lateEdit = undefined
    const edited = await ownerCall('update_memory', { record_id: id, expected_revision: revision,
      patch: { markdown: 'New source content not yet published.' } })
    assert.equal(edited.revision, revision + 1)
  }
  if (actor === 'destination' && phase === 'legacy-drift' && args.witness && ++driftChecks === 2) {
    await createNote('cursor-drift')
  }
  const legacy = actor === 'destination' && (phase === 'legacy' || phase === 'legacy-drift')
  const body = legacy && args.witnesses?.length
    ? JSON.stringify({ ...envelope, params: { name, arguments: { ...args, witnesses: undefined, witness: args.witnesses[0] } } })
    : options.body
  const response = await publisher.worker.fetch(url, { ...options, body, headers })
  sourceRequests.push({ phase, actor, status: response.status, records: args.record_ids?.length ?? 0,
    witnesses: args.witnesses?.length ?? Number(args.witness !== undefined) })
  if (actor === 'destination' && phase === 'legacy-drift' && args.witness && driftChecks === 2) {
    const wire = await response.text()
    const data = response.headers.get('Content-Type')?.includes('text/event-stream')
      ? wire.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : wire
    const shifted = JSON.parse(data)
    assert.equal(shifted.result.structuredContent.records.length, args.record_ids.length)
    shifted.result.structuredContent.records.pop()
    return Response.json(shifted, { status: response.status })
  }
  return response
}

function ownerCall(tool, args) {
  return callPortablePublisher({ fetch: (url, options) => fetchSource('owner', url, options) }, owner, tool, args)
}

function createNote(index) {
  return ownerCall('create_memory', { space_id: spaceId, path: 'refresh/' + index + '.md', title: 'Note ' + index,
    markdown: 'Verified source Markdown for note ' + index, type: 'note' })
}

function publicWire(key) {
  return key.export({ format: 'der', type: 'spki' }).toString('base64url')
}

try {
  const relay = await openSignedReceiptRelay({ worker: { fetch: (url, options) => fetchSource('destination', url, options) } },
    { destination: claude })
  resources.push(relay)
  const notes = []
  for (let index = 0; index < 64; index++) notes.push(await createNote(index))

  const signing = { retainMarkdownHistory: historyTrial, issuer: 'destination-refresh-trial', ...generateKeyPairSync('ed25519') }
  const issuer = new PortableReceiver({ file: join(directory, 'issuer.sqlite'), endpoint: relay.endpoint, spaceId,
    token: reader.token, fetch: (url, options) => fetchSource('issuer', url, options) })
  const expectedHistory = new Map()
  if (historyTrial) {
    const prior = await publishPortableNotes(issuer, notes.map(({ id }) => id), signing)
    assert.equal(prior.size, notes.length)
    for (const note of notes) {
      expectedHistory.set(prior.get(note.id).record_id, markdownFingerprint(note.markdown).digest)
      const markdown = note.markdown + ' corrected'
      const updated = await ownerCall('update_memory', { record_id: note.id, expected_revision: note.revision, patch: { markdown } })
      Object.assign(note, { markdown, revision: updated.revision })
    }
  }
  const first = await publishPortableNotes(issuer, notes.slice(0, 32).map(({ id }) => id), signing)
  await createNote('unrelated')
  const second = await publishPortableNotes(issuer, notes.slice(32).map(({ id }) => id), signing)
  const articles = [...first.values(), ...second.values()]
  assert.equal(articles.length, notes.length)
  const ids = articles.map(({ record_id }) => record_id)

  const token = randomBytes(32).toString('base64url')
  const observedIssuer = Object.fromEntries(['watchDerivedExportChanges', 'readDerivedExportChanges', 'checkDerivedExports',
    'readPublishedHistories', 'readPublishedBundle'].map((method) => [method, (...args) => {
      issuerRequests.push({ phase, method, records: Array.isArray(args[0]) ? args[0].length : undefined })
      return issuer[method](...args)
    }]))
  const site = await openSignedIssuerService(observedIssuer, { issuer: signing.issuer,
    readers: [{ token, principal: 'refresh-recipient', bundleRecordIds: ids, historyRecordIds: historyTrial ? ids : undefined }] })
  resources.push(site)

  const members = []
  for (let index = 0; index < 4; index++) {
    const keys = generateKeyPairSync('ed25519')
    const witness = new PortableRevisionWitness({ file: join(directory, 'witness-' + index + '.sqlite'),
      issuers: { [signing.issuer]: signing.publicKey }, privateKey: keys.privateKey })
    for (const { checkpoint } of articles) witness.accept(checkpoint)
    const endpoint = await openRevisionWitnessEndpoint((body) => witness.check(body), {
      observe: ({ status, request }) => witnessRequests.push({ phase, status, records: request?.record_ids?.length }),
    })
    resources.push(endpoint)
    members.push({ endpoint: endpoint.endpoint, bearer: endpoint.token, public_key: publicWire(keys.publicKey) })
  }

  const recipient = { file: join(directory, 'recipient.sqlite'),
    issuer: { name: signing.issuer, endpoint: site.endpoint, bearer: token, public_key: publicWire(signing.publicKey), pull: true },
    publishers: [{ endpoint: relay.endpoint, space_id: spaceId, bearer: claude.token }],
    revision_witnesses: { members, max_faults: 1 } }
  function invoke(request) {
    return runTrialAdapter(process.execPath, [standalone, '--store-root', directory], { ...recipient, ...request })
  }

  for (const { record_id, bundle } of articles) {
    const imported = await invoke({ operation: 'import', record_ids: [record_id], bundle })
    assert.equal(imported.complete, true)
    assert.equal(imported.records[0]?.id, record_id)
  }

  const output = []
  if (historyTrial) {
    const cache = new Map()
    const history = {
      has: (id, commitment) => cache.get(id) === commitment,
      save(entries) {
        for (const { id, commitment, digests } of entries) {
          assert.deepEqual(digests, [expectedHistory.get(id)])
          cache.set(id, commitment)
        }
      },
    }
    for (const [label, expected] of [['history', 4], ['cached', 0]]) {
      phase = label
      const result = await receiveSignedCopies({ api_version: 1, ...recipient, operation: 'recall', record_ids: ids },
        directory, { history })
      assert.equal(result.complete, true)
      assert.equal(result.records.length, ids.length)
      assert.equal(cache.size, ids.length)
      const calls = issuerRequests.filter((row) => row.phase === phase && row.method === 'readPublishedHistories')
      const source = sourceRequests.filter((row) => row.phase === phase)
      assert.equal(calls.length, expected)
      assert.equal(source.length, expected ? expected + 4 : 2)
      assert.ok(source.every(({ status }) => status === 200))
      output.push({ phase, available: result.records.length, historyRequests: calls.length, sourceRequests: source.length })
    }
  }
  for (const [label, available, expectedDestination, complete] of [
    ['quiet', ids, [64], true], ['legacy', ids, [64, 32, 32], true],
    ['legacy-drift', [], [64, 32, 32], false], ['late-edit', ids.slice(1), [64], true],
  ]) {
    phase = label
    if (label === 'late-edit') lateEdit = notes[0]
    const refreshed = await invoke({ operation: 'recall', record_ids: ids })
    assert.equal(refreshed.complete, complete)
    assert.deepEqual(refreshed.records.map(({ id }) => id), available)
    assert.deepEqual(refreshed.unavailable, ids.filter((id) => !available.includes(id)))
    assert.ok(refreshed.records.every(({ revision, markdown, id }) => revision === (historyTrial ? 2 : 1) && markdown === notes[ids.indexOf(id)].markdown))

    const observedSource = sourceRequests.filter((entry) => entry.phase === phase && entry.actor !== 'owner')
    assert.ok(observedSource.every(({ status }) => status === 200))
    const destination = observedSource.filter(({ actor }) => actor === 'destination')
    assert.deepEqual(destination.map(({ records }) => records), expectedDestination)
    assert.deepEqual(destination.map(({ witnesses }) => witnesses), label.startsWith('legacy') ? [2, 1, 1] : [2])
    assert.equal(observedSource.filter(({ actor }) => actor === 'issuer').length, 1)
    assert.deepEqual(issuerRequests.filter((entry) => entry.phase === phase).map(({ method, records }) => [method, records]), [
      ['readDerivedExportChanges', undefined], ['checkDerivedExports', 64],
    ])
    assert.deepEqual(witnessRequests.filter((entry) => entry.phase === phase).map(({ records }) => records), [64, 64, 64, 64])
    output.push({ phase, available: available.length, unavailable: refreshed.unavailable.length, complete,
      sourceRequests: observedSource.length,
      destinationRequests: destination.map(({ records, witnesses }) => ({ records, witnesses })), issuerRequests: 2, witnessRequests: 4 })
  }
  assert.equal(lateEdit, undefined)
  assert.equal(driftChecks, 2)
  const evidence = join(directory, 'evidence.json')
  await writeFile(evidence, JSON.stringify({ requestLimit, imported: ids.length, phases: output }, null, 2))
  console.log(JSON.stringify({ evidence, requestLimit, imported: ids.length, phases: output }))
} finally {
  await Promise.allSettled(resources.reverse().map((resource) => resource.close()))
}
