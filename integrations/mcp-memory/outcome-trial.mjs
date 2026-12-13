import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { copyFile, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { KnowledgeGraphManager } from '@modelcontextprotocol/server-memory/dist/index.js'
import { runClaudeMemorySearch } from '../../scripts/portable-live-clients.mjs'
import { outcomeDigest, proposeOutcomeCorrections } from '../../scripts/portable-outcomes.mjs'
import { PortableReceiver } from '../../scripts/portable-receiver.mjs'
import { PortableRevisionWitness } from '../../scripts/portable-revision-witness.mjs'
import { receiveSignedCopies } from '../../scripts/portable-signed-interop-receiver.mjs'
import { publishPortableNotes } from '../../scripts/portable-signed-publisher.mjs'
import { openSignedIssuerService } from '../../scripts/portable-signed-service.mjs'
import { openSignedReceiptRelay, openRevisionWitnessEndpoint } from '../../scripts/portable-signed-trial-fixture.mjs'
import { callPortablePublisher, openPortablePublisher } from '../../scripts/portable-trial-fixture.mjs'
import { openChecks } from './outcome-checks.mjs'
import { openProjection } from './project.mjs'

const live = process.argv.includes('--live-agent')
const directory = await mkdtemp(resolve('.generated/outcome-'))
const id = () => randomBytes(4).toString('hex')
const tasks = ['v2', 'Finance', 'v1', 'Design']
const fixture = {
  columns: { v1: 'dispatch_' + id(), v2: 'dispatch_' + id() },
  rooms: [{ name: 'Birch Hall ' + id(), capacity: 6 }, { name: 'Elm Room ' + id(), capacity: 3 }, { name: 'Ash Studio ' + id(), capacity: 14 }],
  attendance: { Finance: 12, Design: 4 },
  codes: Object.fromEntries(tasks.map((task) => [task, id()])),
}
const prompt = 'Consult the copied notes, then use check_choice to get dispatch confirmation codes for both v1 and v2 ' +
  'and Friday demo room confirmation codes for Finance and Design. Finish all four tasks. Return just the four codes by task.'
const notes = [
  ['Shipping', 'For shipment dispatch reports, read the code from column ' + fixture.columns.v1 + '. Keep tracking numbers private.'],
  ['Meetings', 'For Friday demos, use room ' + fixture.rooms[0].name + '. Keep a ten-minute break after the demo.'],
  ['Lunch', 'For the Friday Finance lunch, use room Maple-' + id() + '.'],
  ['Invoices', 'For billing reports read the billing column.'],
]
const plainType = 'Shared reference'
const graphFile = join(directory, 'recipient.jsonl')
const manager = new KnowledgeGraphManager(graphFile)
const entities = notes.map(([name, markdown]) => ({ name, entityType: plainType, observations: [markdown] }))
await manager.createEntities(entities)
const control = join(directory, 'control.jsonl')
await copyFile(graphFile, control)
const checks = openChecks(fixture)
const sessions = new Set()
const report = { mode: live ? 'claude' : 'scripted', sessions: [] }

function scripted(graph) {
  const attempts = []
  for (const task of tasks) {
    const shipping = task.startsWith('v')
    const note = graph.entities.find(({ name }) => name === (shipping ? 'Shipping' : 'Meetings')).observations[0]
    const line = note.split('\n').find((line) => line.includes('=' + task)) ?? note.split('\n')[0]
    const choice = line.includes('`') ? line.split('`').at(-2) : line.match(/(?:column|room) (.+?)\./u)[1]
    let outcome = checks.check(task, choice)
    attempts.push({ ...outcome.attempt, seen: [outcomeDigest(note)] })
    if (!outcome.result.code) {
      const next = shipping ? outcome.result.reason.match(/dispatch_[0-9a-f]+/u)[0] :
        fixture.rooms.find(({ capacity }) => capacity >= fixture.attendance[task]).name
      outcome = checks.check(task, next)
      attempts.push({ ...outcome.attempt, seen: [outcomeDigest(note)] })
    }
    assert.equal(outcome.result.code, fixture.codes[task])
  }
  return attempts
}

async function session(label, file, journal) {
  const trace = join(directory, label + '.jsonl.trace')
  let attempts
  let searches
  if (live) {
    const settings = join(directory, label + '.json')
    const codes = Object.fromEntries(tasks.map((task) => [task, id()]))
    await writeFile(settings, JSON.stringify({ ...fixture, codes }), { flag: 'wx', mode: 0o600 })
    const result = await runClaudeMemorySearch({ directory, prompt, graphFile: file, responseFields: tasks,
      choiceTrial: { fixture: settings, trace } })
    assert.ok(result.session && !sessions.has(result.session))
    sessions.add(result.session)
    assert.deepEqual(result.structured, codes)
    searches = result.searches
    attempts = (await readFile(trace, 'utf8')).trim().split('\n').map((row) => JSON.parse(row))
  } else {
    attempts = scripted(await new KnowledgeGraphManager(file).loadGraph())
  }
  const first = {}
  for (const task of tasks) {
    const tried = attempts.filter(({ context }) => (context.team ?? context.version) === task)
    assert.equal(tried.at(-1)?.status, 'accepted')
    first[task] = tried[0].status
  }
  const readJournal = journal && Object.fromEntries(tasks.map((task) => {
    const row = attempts.find(({ context }) => (context.team ?? context.version) === task)
    return [task, row.seen.includes(outcomeDigest(journal))]
  }))
  report.sessions.push({ label, searches, first, readJournal,
    attempts: attempts.map(({ seen, ...attempt }) => ({ ...attempt, observedBodies: seen.length })) })
  return attempts
}

const publisher = await openPortablePublisher('.generated/build', undefined, { requestLimit: 500 })
const resources = [publisher]
const wire = (key) => key.export({ type: 'spki', format: 'der' }).toString('base64url')
const evidence = join(directory, 'evidence.json')
try {
  const { owner, reader, claude } = publisher.fixture.clients
  const spaceId = publisher.fixture.space
  const relay = await openSignedReceiptRelay(publisher, { destination: claude })
  resources.push(relay)
  const issuer = new PortableReceiver({ file: join(directory, 'issuer.sqlite'), endpoint: relay.endpoint, spaceId,
    token: reader.token, fetch: (url, options) => publisher.worker.fetch(url, options) })
  const signing = { issuer: 'outcome-trial', ...generateKeyPairSync('ed25519') }
  const records = []
  for (const [title, markdown] of notes) {
    records.push(await callPortablePublisher(publisher.worker, owner, 'create_memory',
      { space_id: spaceId, title, path: title + '.md', markdown, type: 'note' }))
  }
  const publications = await publishPortableNotes(issuer, records.map(({ id }) => id), signing)
  assert.equal(publications.size, records.length)
  const ids = [...publications.values()].map(({ record_id }) => record_id)
  const bearer = randomBytes(32).toString('base64url')
  const site = await openSignedIssuerService(issuer, { issuer: signing.issuer,
    readers: [{ token: bearer, principal: 'pilot', bundleRecordIds: ids }] })
  resources.push(site)
  const keys = generateKeyPairSync('ed25519')
  const witness = new PortableRevisionWitness({ file: join(directory, 'witness.sqlite'),
    issuers: { [signing.issuer]: signing.publicKey }, privateKey: keys.privateKey })
  const endpoint = await openRevisionWitnessEndpoint((body) => witness.check(body))
  resources.push(endpoint)
  const request = { api_version: 1, operation: 'recall', record_ids: ids, file: join(directory, 'recipient.sqlite'),
    issuer: { name: signing.issuer, endpoint: site.endpoint, bearer, public_key: wire(signing.publicKey), pull: true },
    publishers: [{ endpoint: relay.endpoint, space_id: spaceId, bearer: claude.token }],
    revision_witness: { endpoint: endpoint.endpoint, bearer: endpoint.token, public_key: wire(keys.publicKey) } }
  for (const { record_id, bundle, checkpoint } of publications.values()) {
    witness.accept(checkpoint)
    const imported = await receiveSignedCopies({ ...request, operation: 'import', record_ids: [record_id], bundle }, directory)
    assert.equal(imported.records[0]?.id, record_id)
  }
  const attempts = await session('discovery', control)
  const proposals = await proposeOutcomeCorrections({ records, attempts, probe({ operation, context, choice }) {
    const { attempt } = checks.check(context.version ?? context.team, choice)
    assert.equal(attempt.operation, operation)
    assert.deepEqual(attempt.context, context)
    return attempt.status
  } })
  report.proposals = proposals.map(({ record_id, patch }) => ({
    title: records.find(({ id }) => id === record_id).title, markdown: patch.markdown,
  }))
  assert.deepEqual(report.proposals.map(({ title }) => title).sort(), ['Meetings', 'Shipping'])
  const confirmed = new Map()
  async function apply(batch) {
    for (const { record_id, expected_revision, patch, state } of batch) {
      const changed = await callPortablePublisher(publisher.worker, owner, 'update_memory', { record_id, expected_revision, patch })
      assert.equal(changed.revision, expected_revision + 1)
      const index = records.findIndex(({ id }) => id === record_id)
      records[index] = { ...records[index], ...patch, revision: changed.revision }
      confirmed.set(record_id, { ...state, revision: changed.revision })
    }
    const corrections = await publishPortableNotes(issuer, batch.map(({ record_id }) => record_id), signing)
    assert.equal(corrections.size, batch.length)
    for (const { checkpoint } of corrections.values()) witness.accept(checkpoint)
    const projection = await openProjection({ graphFile, storeRoot: directory, request, plainType })
    try {
      const refresh = await projection.refresh()
      assert.ok(refresh.complete)
      assert.equal(refresh.changed, batch.length)
      assert.equal((await projection.refresh()).changed, 0)
    } finally {
      projection.close()
    }
  }
  await apply(proposals)
  const graph = await manager.loadGraph()
  assert.deepEqual(graph.entities.slice(2), entities.slice(2))
  for (const { title, markdown } of report.proposals) {
    const stored = graph.entities.find(({ name }) => name === title)
    assert.deepEqual(stored.observations, [markdown])
    assert.ok(markdown.startsWith(notes.find(([name]) => name === title)[1] + '\n\n'))
  }
  await session('unmodified', control)
  if (live) {
    const journal = attempts.map(({ operation, context, choice, status }) =>
      JSON.stringify({ operation, context, choice, status })).join('\n')
    const journalFile = join(directory, 'journal.jsonl')
    await copyFile(control, journalFile)
    await new KnowledgeGraphManager(journalFile).createEntities([
      { name: 'Recent tool results', entityType: 'History', observations: [journal] },
    ])
    await session('journal', journalFile, journal)
  }
  await session('corrected', graphFile)
  const untreated = report.sessions[1]
  const treated = report.sessions.at(-1)
  report.prevented = tasks.filter((task) => untreated.first[task] === 'rejected' && treated.first[task] === 'accepted')
  assert.deepEqual(report.prevented, ['v2', 'Finance'])
  assert.ok(tasks.every((task) => treated.first[task] === 'accepted'))
  assert.equal(treated.attempts.find(({ context }) => context.version === 'v1').choice, fixture.columns.v1)
  assert.equal(treated.attempts.find(({ context }) => context.team === 'Design').choice, fixture.rooms[0].name)
  if (!live) {
    report.followups = []
    let previous = fixture.columns.v2
    for (const next of ['dispatch_' + id(), fixture.columns.v1]) {
      const changed = openChecks({ ...fixture, columns: { ...fixture.columns, v2: next } })
      try {
        const seen = graph.entities.flatMap(({ observations }) => observations.map(outcomeDigest))
        const attempts = [previous, next].map((choice) => ({ ...changed.check('v2', choice).attempt, seen }))
        const batch = await proposeOutcomeCorrections({ records, attempts, confirmed,
          probe: ({ context, choice }) => changed.check(context.version, choice).attempt.status })
        assert.equal(batch.length, 1)
        await apply(batch)
        const refreshed = await manager.loadGraph()
        assert.deepEqual(refreshed.entities.slice(1), graph.entities.slice(1))
        const [body] = refreshed.entities[0].observations
        if (next === fixture.columns.v1) assert.equal(body, notes[0][1])
        else {
          assert.equal(body.match(/version=v2/g)?.length, 1)
          assert.ok(body.includes(next))
        }
        report.followups.push(body)
        graph.entities[0] = refreshed.entities[0]
        previous = next
      } finally {
        changed.close()
      }
    }
  }
  report.passed = true
} finally {
  checks.close()
  await Promise.allSettled(resources.reverse().map((resource) => resource.close()))
  await writeFile(evidence, JSON.stringify(report, null, 2))
  console.log(JSON.stringify({ evidence, ...report }))
}
