import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from '../scripts/bundle.mjs'
import { fixtureSql, makeFixture } from '../scripts/fixture.mjs'

const fixture = makeFixture()
const emulator = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1',
  cf: false,
  telemetry: { enabled: false },
  workers: [{
    name: 'seed-test',
    modules: true,
    compatibilityDate: '2026-12-01',
    compatibilityFlags: ['nodejs_compat'],
    ...memoryBundle(),
    d1Databases: ['DB'],
    bindings: { TRIAL_MODE: 'enabled' },
    ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 120, period: 60 } } },
  }],
}))
let worker
let database
let nextId = 1

before(async () => {
  worker = await emulator.getWorker('seed-test')
  database = await emulator.getD1Database('DB', 'seed-test')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const name of (await readdir(migrations)).sort()) {
    const sql = await readFile(new URL(name, migrations), 'utf8')
    await database.batch(sql.trim().split(/\r?\n\s*\r?\n/).map((statement) => database.prepare(statement)))
  }
  await database.batch(fixtureSql(fixture).trim().split(/;\n/).map((statement) => database.prepare(statement)))
})

after(() => emulator.dispose())

async function call(client, name, args) {
  const id = nextId++
  const reply = await worker.fetch('https://memory.test/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${fixture.clients[client].token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  })
  assert.equal(reply.status, 200, await reply.clone().text())
  const envelope = reply.headers.get('Content-Type')?.includes('text/event-stream')
    ? JSON.parse((await reply.text()).split('\n').find((line) => line.startsWith('data: ')).slice(6))
    : await reply.json()
  assert.equal(envelope.id, id, JSON.stringify(envelope))
  assert.equal(envelope.error, undefined, JSON.stringify(envelope.error))
  return envelope.result.structuredContent
}

const source = 'Fictional assistant memory'
const refs = [{ label: 'Trial checklist', url: 'https://example.invalid/trial' }]
const dock = { entry_id: 'dock', title: 'Preferred dock signal', markdown: 'Use the green signal for the test door.', sources: refs }
const batch = (run_id, entries, batch_id = 'first') => ({ space_id: fixture.space, run_id, batch_id, source, entries })
const receiptKey = ({ space_id, run_id, batch_id }) => ({ space_id, run_id, batch_id })
const seed = (input, client = 'codex') => call(client, 'seed_memory', input)
const read = (record_id, revision, client = 'reader') => call(client, 'read_memory', { record_id, revision })

test('replays an identical concurrent seed once and resumes a run by stable entry IDs', async () => {
  const input = batch('resume', [dock])
  const [first, replay] = await Promise.all([seed(input), seed(input, 'claude')])
  assert.ok(first.results, JSON.stringify(first))
  assert.deepEqual(replay, first)
  const [saved] = first.results
  assert.equal(saved.status, 'created')
  assert.equal(saved.created, true)
  assert.equal(saved.available, true)
  assert.equal(saved.revision, 1)
  const original = await read(saved.record_id, saved.revision)
  assert.deepEqual(original.sources, refs)
  assert.deepEqual(original.seeded_from, { source, run_id: 'resume', batch_id: 'first', entry_id: 'dock', seeded_at: first.created_at })
  assert.deepEqual(await call('reader', 'read_seed_receipt', receiptKey(input)), first)

  const lamp = { entry_id: 'lamp', title: 'Test key location', markdown: 'Keep the key under the portable test lamp.' }
  const continued = await seed(batch('resume', [dock, lamp], 'next'), 'claude')
  assert.deepEqual(continued.results[0], { ...saved, status: 'duplicate', created: false, reused: true })
  assert.equal(continued.results[1].status, 'created')
  assert.notEqual(continued.results[1].record_id, saved.record_id)
  assert.equal((await database.prepare('SELECT count(*) AS count FROM records WHERE seed_origin IS NOT NULL').first()).count, 2)
  assert.equal((await seed(batch('resume', [lamp]))).code, 'seed_batch_conflict')
  assert.equal((await seed(batch('resume', [{ ...dock, markdown: 'New claim.' }], 'third'))).code, 'seed_entry_conflict')
  assert.equal((await seed({ ...input, batch_id: 'later', source: 'Different source' })).code, 'seed_source_conflict')
})

test('deduplicates normalized exact Markdown across runs and records explicit duplicate provenance', async () => {
  const normalized = { ...dock, entry_id: 'same', title: 'Same note from another source', markdown: `${dock.markdown}\r\n` }
  const input = { ...batch('other-source', [normalized]), source: 'Second fictional assistant' }
  const exact = (await seed(input)).results[0]
  assert.equal(exact.status, 'duplicate')
  assert.equal(exact.created, false)
  assert.equal(exact.source, input.source)
  assert.deepEqual(exact.sources, refs)
  assert.equal((await read(exact.record_id, exact.revision)).seeded_from.source, source)
  const same = { ...dock, entry_id: 'equivalent', title: 'Green test door signal', markdown: 'The test door uses green as its signal.',
    duplicate: { record_id: exact.record_id, expected_revision: exact.revision, evidence: 'Both statements prescribe a green test door signal.' } }
  const explicitInput = batch('equivalent-check', [same])
  const explicit = (await seed(explicitInput)).results[0]
  assert.equal(explicit.status, 'duplicate')
  assert.equal(explicit.record_id, exact.record_id)
  assert.deepEqual(explicit.association, { kind: 'duplicate', ...same.duplicate })
  assert.equal((await read(exact.record_id, exact.revision)).markdown, dock.markdown)

  const sameClaim = { entry_id: 'door', title: 'Trial charging order', markdown: 'Charge the red test battery before the blue one.' }
  const [left, right] = await Promise.all([
    seed(batch('parallel-codex', [sameClaim])),
    seed(batch('parallel-claude', [{ ...sameClaim, markdown: `${sameClaim.markdown}\r\n\r\n` }]), 'claude'),
  ])
  assert.equal(left.results[0].record_id, right.results[0].record_id)
  assert.deepEqual([left.results[0].status, right.results[0].status].sort(), ['created', 'duplicate'])
})

test('requires a write grant and rejects an unavailable or stale association without partial writes', async () => {
  const input = batch('denied', [dock])
  assert.equal((await seed(input, 'reader')).code, 'read_only')
  assert.equal((await seed(input, 'outsider')).code, 'not_found')
  assert.equal((await call('outsider', 'read_seed_receipt', receiptKey(input))).code, 'not_found')
  const evidence = 'Different sources disagree about the latch.'
  const raw = { entry_id: 'unknown', title: 'Latch conflict', markdown: 'The brass latch sticks.' }
  const novel = { entry_id: 'novel', title: 'Do not partially write', markdown: 'Use the backup paper tag.' }
  const missing = batch('bad-target', [novel, { ...raw,
    conflict: { record_id: fixture.privateId, expected_revision: 1, evidence } }])
  const stale = batch('stale-target', [novel, { ...raw,
    conflict: { record_id: fixture.stateId, expected_revision: 2, evidence } }])
  assert.equal((await seed(missing)).code, 'not_found')
  assert.equal((await seed(stale)).code, 'revision_conflict')
  for (const rejected of [input, missing, stale]) {
    assert.equal((await call('reader', 'read_seed_receipt', receiptKey(rejected))).code, 'not_found')
  }
  assert.equal((await call('reader', 'search_memory', { space_id: fixture.space, query: 'backup paper tag' })).records.length, 0)
})

test('keeps contradictory candidate evidence unresolved and leaves the existing revision intact', async () => {
  const existing = await read(fixture.stateId, 1)
  const evidence = 'The existing state says planning. The selected log says the display is installed.'
  const conflict = { record_id: existing.id, expected_revision: existing.revision, evidence }
  const unknown = { entry_id: 'update', title: 'Harbor display status', markdown: 'The fluorescent sign is fully installed.',
    sources: refs, type: 'state', conflict }
  const decision = { entry_id: 'decision', title: 'Proposed timing', type: 'decision',
    markdown: 'The agreed trial proposes one turn each minute.' }
  const input = batch('conflicting-claims', [unknown, decision])
  const [result, retry] = await Promise.all([seed(input), seed(input)])
  assert.deepEqual(retry, result)
  const [candidate, proposal] = result.results
  assert.equal(candidate.status, 'conflict')
  assert.equal(candidate.created, true)
  assert.notEqual(candidate.record_id, existing.id)
  const flagged = await database.prepare('SELECT kind, status, reason FROM issues WHERE id = ?').bind(candidate.issue_id).first()
  assert.equal(flagged.kind, 'ambiguous')
  assert.equal(flagged.status, 'open')
  assert.ok(flagged.reason.startsWith(evidence))
  const { results: affected } = await database.prepare(`
    SELECT record_id, revision FROM issue_record_revisions WHERE issue_id = ? ORDER BY record_id
  `).bind(candidate.issue_id).all()
  assert.deepEqual(affected, [existing.id, candidate.record_id].sort().map((record_id) => ({ record_id, revision: 1 })))
  assert.deepEqual(await read(existing.id, existing.revision), existing)
  const pending = await read(candidate.record_id, candidate.revision)
  assert.equal(pending.markdown, unknown.markdown)
  assert.equal(pending.status, 'archived')
  assert.deepEqual(pending.seeded_from.conflict, { record_id: existing.id, revision: existing.revision })
  assert.equal((await call('reader', 'search_memory', { space_id: fixture.space, query: 'fluorescent sign' })).records.length, 0)
  assert.equal((await read(proposal.record_id, proposal.revision)).status, 'proposed')

  const update = await call('codex', 'update_memory', {
    record_id: existing.id, expected_revision: 1, patch: { markdown: 'The production launch date is still being reviewed.' },
  })
  assert.equal(update.revision, 2)
  assert.deepEqual(await seed(input), result)
  assert.equal((await read(existing.id, 1)).markdown, existing.markdown)
})

test('redacts only receipts tied to a deleted record while preserving stable tombstones', async () => {
  const original = { entry_id: 'personal', title: 'Trial yellow marker', markdown: 'Keep the yellow marker on the trial shelf.', sources: refs }
  const unrelated = { entry_id: 'other', title: 'Retained context', markdown: 'Keep the socket wrench in its black case.', sources: refs }
  const initial = batch('redaction', [original, unrelated])
  const [target, retained] = (await seed(initial)).results
  const conflict = { record_id: target.record_id, expected_revision: target.revision, evidence: 'The selected note gives a conflicting marker location.' }
  const input = batch('redaction', [{ entry_id: 'candidate', title: 'Conflicting marker claim',
    markdown: 'Keep the yellow marker in the trial drawer.', sources: refs, conflict }], 'second')
  const [candidate] = (await seed(input)).results
  const deletion = await worker.fetch('http://localhost/vault/action', {
    method: 'POST', redirect: 'manual',
    headers: { Origin: 'http://localhost', Cookie: `uam_trial=${fixture.clients.owner.token}` },
    body: new URLSearchParams({ intent: 'delete', space: fixture.space, record: target.record_id,
      revision: String(target.revision), confirmed: 'yes' }),
  })
  assert.equal(deletion.status, 303, await deletion.text())
  const receipt = await call('reader', 'read_seed_receipt', receiptKey(initial))
  const [removed, unaffected] = receipt.results
  assert.equal(removed.record_id, target.record_id)
  assert.equal(removed.status, target.status)
  assert.equal(removed.available, false)
  assert.equal(removed.redacted, true)
  assert.equal(removed.title, '')
  assert.equal(removed.source, '')
  assert.deepEqual(removed.sources, [])
  assert.deepEqual(unaffected, retained)
  const redacted = await seed(input)
  assert.equal(redacted.source, null)
  assert.equal(redacted.results[0].record_id, candidate.record_id)
  assert.equal(redacted.results[0].available, true)
  assert.equal(redacted.results[0].redacted, true)
  assert.equal(redacted.results[0].title, '')
  assert.deepEqual(redacted.results[0].sources, [])
  assert.equal(redacted.results[0].association, undefined)
  assert.equal((await read(target.record_id, target.revision)).code, 'not_found')
  assert.equal(await database.prepare('SELECT id FROM issues WHERE id = ?').bind(candidate.issue_id).first(), null)
})
