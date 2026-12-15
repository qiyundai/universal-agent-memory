import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from '../scripts/bundle.mjs'
import { fixtureSql, makeFixture } from '../scripts/fixture.mjs'

const fixture = makeFixture()
const workerOptions = {
  modules: true,
  compatibilityDate: '2026-12-01',
  compatibilityFlags: ['nodejs_compat'],
}
const emulator = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1',
  cf: false,
  telemetry: { enabled: false },
  workers: [
    {
      ...workerOptions,
      name: 'memory',
      ...memoryBundle(),
      d1Databases: ['DB'],
      bindings: { TRIAL_MODE: 'enabled' },
      ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 240, period: 60 } } },
    },
    {
      ...workerOptions,
      name: 'site',
      scriptPath: 'integrations/chatgpt-sites/dist/server/index.js',
      bindings: {
        VAULT_MCP_URL: 'https://memory.test/mcp',
        VAULT_TOKEN: fixture.clients.chatgpt.token,
        OWNER_EMAIL: 'owner@example.invalid',
      },
      outboundService: 'memory',
    },
  ],
}))

let memory
let site
let database
let nextId = 1

before(async () => {
  memory = await emulator.getWorker('memory')
  site = await emulator.getWorker('site')
  database = await emulator.getD1Database('DB', 'memory')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const entry of (await readdir(migrations)).sort()) {
    const migration = await readFile(new URL(entry, migrations), 'utf8')
    await database.batch(migration.trim().split(/\r?\n\s*\r?\n/).map((sql) => database.prepare(sql)))
  }
  await database.batch(fixtureSql(fixture).trim().split(/;\n/).map((sql) => database.prepare(sql)))
})

after(async () => {
  await emulator.dispose()
})

const jsonHeaders = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
const auth = (client) => ({ Authorization: `Bearer ${fixture.clients[client].token}` })

async function wire(reply, id) {
  const data = reply.headers.get('Content-Type')?.includes('text/event-stream')
    ? JSON.parse((await reply.text()).split('\n').find((line) => line.startsWith('data: ')).slice(6))
    : await reply.json()
  assert.equal(data.id, id, JSON.stringify(data))
  return data
}

async function call(client, name, args = {}) {
  const id = nextId++
  const reply = await memory.fetch('https://memory.test/mcp', {
    method: 'POST',
    headers: { ...jsonHeaders, ...auth(client) },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  })
  assert.equal(reply.status, 200, await reply.clone().text())
  const { result, error } = await wire(reply, id)
  assert.equal(error, undefined, JSON.stringify(error))
  return result.structuredContent
}

async function owner(path, body) {
  const reply = await memory.fetch(`https://memory.test/trial/${path}`, {
    method: 'POST',
    headers: { ...jsonHeaders, ...auth('owner') },
    body: JSON.stringify(body),
  })
  assert.ok(reply.ok, await reply.clone().text())
  return reply.json()
}

async function checkup(delegate = 'codex') {
  return owner('checkups', { space_id: fixture.space, delegate_id: fixture.clients[delegate].id })
}

function changeEntry({ sequence, record_id, revision }) {
  return { sequence, record_id, revision }
}

test('authenticates both protocol envelopes and rejects expired credentials', async () => {
  const request = { method: 'POST', headers: jsonHeaders, body: '{}' }
  for (const headers of [jsonHeaders, { ...jsonHeaders, ...auth('expired') }]) {
    const reply = await memory.fetch('https://memory.test/mcp', { ...request, headers })
    assert.equal(reply.status, 401)
  }
  const origin = await memory.fetch('https://memory.test/mcp', {
    ...request, headers: { ...jsonHeaders, ...auth('codex'), Origin: 'https://unrelated.example.invalid' },
  })
  assert.equal(origin.status, 403)
  const response = await memory.fetch('https://memory.test/mcp', {
    ...request,
    headers: {
      ...jsonHeaders, ...auth('codex'), 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/list',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 50, method: 'tools/list', params: { _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0.1.0' },
      'io.modelcontextprotocol/clientCapabilities': {},
    } } }),
  })
  const { result } = await wire(response, 50)
  assert.ok(result.tools.some((tool) => tool.name === 'read_memory' && tool.annotations.readOnlyHint))
})

test('isolates projects and accounts in discovery, search, and direct reads', async () => {
  assert.deepEqual((await call('codex', 'list_spaces')).spaces.map(({ id }) => id), [fixture.space])
  assert.equal((await call('codex', 'search_memory', { space_id: fixture.space, query: 'ultramarine' })).records.length, 0)
  assert.equal((await call('codex', 'search_memory', { space_id: fixture.privateSpace, query: '' })).code, 'not_found')
  assert.equal((await call('codex', 'read_memory', { record_id: fixture.otherId })).code, 'not_found')
  assert.equal((await call('outsider', 'read_memory', { record_id: fixture.stateId })).code, 'not_found')
  assert.equal((await call('secondOwner', 'read_memory', { record_id: fixture.stateId })).code, 'not_found')
  const visible = await call('codex', 'search_memory', { space_id: fixture.space, query: 'lighthouse display' })
  assert.equal(visible.records[0].id, fixture.stateId)
})

test('hands off a decision and preserves approvals, provenance, and prior revisions', async () => {
  const decisionInput = {
    space_id: fixture.space, path: 'decisions/timing.md', title: 'Lantern timing', type: 'decision',
    markdown: 'One turn every 37 seconds.',
    sources: [{ label: 'Trial decision', url: 'https://example.invalid/decision' }],
  }
  const decision = await call('codex', 'create_memory', decisionInput)
  assert.equal(decision.status, 'proposed')
  assert.equal((await call('claude', 'create_memory', { ...decisionInput, path: 'decisions/TIMING.md' })).code, 'path_taken')
  const approval = await owner('approvals', { record_id: decision.id, expected_revision: decision.revision })
  assert.equal(approval.status, 'approved')
  const recall = await call('claude', 'read_memory', { record_id: decision.id })
  assert.equal(recall.markdown, decision.markdown)
  assert.deepEqual(recall.sources, decisionInput.sources)
  assert.equal((await call('claude', 'update_memory', {
    record_id: decision.id, expected_revision: approval.revision, patch: { markdown: 'Changed the decision.' },
  })).code, 'protected_status')
  const proposal = await call('codex', 'read_memory', { record_id: decision.id, revision: 1 })
  assert.equal(proposal.status, 'proposed')
  assert.equal(proposal.writer, 'Codex')
})

test('ranks direct search evidence and labels one-word fallbacks', async () => {
  const create = (path, title, markdown) => call('codex', 'create_memory', {
    space_id: fixture.space, path, title, markdown, type: 'note',
  })
  const near = await create('notes/intake.md', 'Intake test', 'The violet gasket pressure stabilizes at eight bars.')
  const scattered = await create('notes/review.md', 'Review journal',
    `A violet marker fell from the shelf. ${'The visit lasted a full afternoon. '.repeat(8)}A gasket was left by the bench.`)
  const exact = await create('notes/bench.md', 'Violet gasket', 'The equipment passed the inspection.')

  const search = (query) => call('codex', 'search_memory', { space_id: fixture.space, query })
  const direct = await search('violet gasket')
  assert.deepEqual(direct.records.map(({ id }) => id), [exact.id, near.id, scattered.id])
  assert.equal(direct.match_mode, undefined)
  assert.equal((await search('notes/intake.md')).records[0].id, near.id)

  const partial = await search('violet VIOLET gasket pressure readings')
  assert.deepEqual(partial.records.map(({ id }) => id), [near.id])
  assert.equal(partial.match_mode, 'partial')
  assert.deepEqual(partial.related, [])
  assert.deepEqual((await search('violet readings')).records, [])
  assert.deepEqual((await search('violet readings warranty')).records, [])
})

test('rejects concurrent stale edits and enforces read-only and revocation', async () => {
  const payload = { record_id: fixture.stateId, expected_revision: 1, patch: { markdown: 'Glow test recorded.' } }
  assert.equal((await call('reader', 'update_memory', payload)).code, 'read_only')
  const results = await Promise.all([call('codex', 'update_memory', payload), call('claude', 'update_memory', payload)])
  assert.equal(results.filter((item) => item.revision === 2).length, 1)
  assert.deepEqual(results.filter((item) => item.code === 'revision_conflict').map((item) => item.current_revision), [2])
  const history = await call('claude', 'read_memory', { record_id: fixture.stateId, revision: 1 })
  assert.match(history.markdown, /lighthouse display/)
  await database.prepare('UPDATE connections SET revoked_at = ? WHERE id = ?')
    .bind(new Date().toISOString(), fixture.clients.reader.id).run()
  const reply = await memory.fetch('https://memory.test/mcp', {
    method: 'POST', headers: { ...jsonHeaders, ...auth('reader') }, body: '{}',
  })
  assert.equal(reply.status, 401)
})

test('acknowledges exact examined revisions and carries concurrent changes and deferred issues forward', async () => {
  const report = { space_id: fixture.space, kind: 'ambiguous', record_ids: [fixture.stateId], reason: 'Which display was tested?' }
  const open = await call('codex', 'flag_issue', report)
  assert.equal((await call('codex', 'flag_issue', report)).issue_id, open.issue_id)
  const session = await checkup()
  assert.equal((await call('claude', 'get_checkup', { session_id: session.id })).code, 'not_found')
  const page = await call('codex', 'get_checkup', { session_id: session.id, limit: 1 })
  assert.equal(page.changes.length, 1)
  assert.equal(page.next_after, page.changes[0].sequence)
  const later = await call('claude', 'create_memory', {
    space_id: fixture.space, path: 'notes/new-during-review.md', title: 'Later note', type: 'note',
    markdown: 'This change arrived after the checkup opened.',
  })
  const examined = page.changes.map(changeEntry)
  assert.equal((await call('codex', 'complete_checkup', {
    session_id: session.id, examined: [{ ...examined[0], revision: examined[0].revision + 1 }], summary: 'Invalid test.',
  })).code, 'invalid_review')
  const partial = {
    session_id: session.id, examined, issue_outcomes: [{ issue_id: open.issue_id, status: 'deferred' }],
    summary: 'Examined the first state and deferred the question.',
  }
  assert.equal((await call('codex', 'complete_checkup', partial)).completed, false)
  assert.equal((await call('codex', 'complete_checkup', partial)).replayed, true)
  const resumed = await call('codex', 'get_checkup', { session_id: session.id })
  assert.ok(resumed.changes.length > 0)
  assert.equal(resumed.changes.some((entry) => entry.record_id === later.id || entry.sequence === examined[0].sequence), false)
  assert.equal(resumed.issues.find((issue) => issue.id === open.issue_id).status, 'deferred')
  assert.equal((await call('codex', 'complete_checkup', {
    session_id: session.id, examined: resumed.changes.map(changeEntry), summary: 'Read the remaining revisions.',
  })).completed, true)
  const next = await checkup()
  const pending = await call('codex', 'get_checkup', { session_id: next.id })
  assert.deepEqual(pending.changes.map((entry) => entry.record_id), [later.id])
  assert.equal(pending.issues[0].status, 'deferred')
})

test('proxies Site discovery and authorized calls to the same vault', async () => {
  const send = (id, method, params, headers = {}) => site.fetch('https://site.test/mcp', {
    method: 'POST', headers: { ...jsonHeaders, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  const discover = await wire(await send(1, 'server/discover'), 1)
  assert.deepEqual(discover.result.supportedVersions, ['2026-07-28'])
  const { instructions } = discover.result
  const initialization = await wire(await memory.fetch('https://memory.test/mcp', {
    method: 'POST',
    headers: { ...jsonHeaders, ...auth('codex') },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0.1.0' },
    } }),
  }), 1)
  assert.equal(initialization.result.instructions, instructions)
  assert.match(instructions, /even if you already have relevant native memory/)
  assert.match(instructions, /without waiting for an explicit reminder/)
  assert.match(instructions, /privacy and confidentiality boundary/)
  assert.match(instructions, /personal details in work spaces and to confidential work details in personal or unrelated spaces/)
  const list = await wire(await send(2, 'tools/list'), 2)
  assert.equal(list.error, undefined, JSON.stringify(list))
  const writeDescriptions = ['create_memory', 'update_memory', 'seed_memory']
    .map((name) => list.result.tools.find((tool) => tool.name === name)?.description)
  for (const guidance of [instructions, ...writeDescriptions]) {
    assert.match(guidance, /withhold it and ask the user where it belongs/)
    assert.match(guidance, /explicit user authorization for the specific information and destination/)
  }
  const args = { name: 'read_memory', arguments: { record_id: fixture.stateId } }
  assert.equal((await send(3, 'tools/call', args)).status, 403)
  assert.equal((await send(4, 'tools/call', args, {
    'oai-authenticated-user-id': 'other', 'oai-authenticated-user-email': 'other@example.invalid',
  })).status, 403)
  const identity = { 'oai-authenticated-user-id': 'owner', 'oai-authenticated-user-email': 'owner@example.invalid' }
  const { result } = await wire(await send(5, 'tools/call', args, identity), 5)
  assert.equal(result.structuredContent.id, fixture.stateId)
  const created = await wire(await send(6, 'tools/call', { name: 'create_memory', arguments: {
    space_id: fixture.space, path: 'notes/from-phone.md', title: 'Phone fixture', type: 'note', markdown: 'Shared state.',
  } }, identity), 6)
  const handoff = await call('codex', 'read_memory', { record_id: created.result.structuredContent.id })
  assert.equal(handoff.writer, 'ChatGPT')
  assert.equal(handoff.markdown, 'Shared state.')
})

test('retrieves linked evidence beyond text matches and retains backlinks across a rename', async () => {
  const body = `${'Elevated trail markers. '.repeat(30)}Night navigation depends on the [measured interval](evidence.md). \`[[excluded]]\``
  const source = await call('codex', 'create_memory', {
    space_id: fixture.space, path: 'navigation/index.md', title: 'Night navigation', type: 'topic', markdown: body,
  })
  const pending = await call('codex', 'get_related_memory', { record_id: source.id })
  assert.deepEqual(pending.broken, ['navigation/evidence.md'])
  const unrelated = await call('outsider', 'create_memory', {
    space_id: fixture.privateSpace, path: 'navigation/evidence.md', title: 'Other evidence', type: 'note',
    markdown: 'An unrelated value.',
  })
  assert.deepEqual((await call('codex', 'get_related_memory', { record_id: source.id })).related, [])
  const evidence = await call('claude', 'create_memory', {
    space_id: fixture.space, path: 'navigation/evidence.md', title: 'Gearbox measurement', type: 'note',
    markdown: 'The test shaft made one turn in thirty-seven seconds.',
  })
  const query = { space_id: fixture.space, query: 'night navigation' }
  const text = await call('codex', 'search_memory', { ...query, include_related: false })
  const augmented = await call('codex', 'search_memory', query)
  assert.deepEqual(text.records.map((record) => record.id), [source.id])
  assert.deepEqual(text.related, [])
  assert.deepEqual(augmented.related.map((record) => record.id), [evidence.id])
  assert.equal(augmented.related[0].kind, 'links_to')
  assert.equal((await call('codex', 'get_related_memory', { record_id: unrelated.id })).code, 'not_found')
  const moved = await call('claude', 'update_memory', {
    record_id: evidence.id, expected_revision: 1, patch: { path: 'notes/gearbox.md' },
  })
  assert.equal(moved.id, evidence.id)
  const incoming = await call('codex', 'get_related_memory', { record_id: evidence.id })
  assert.equal(incoming.related[0].id, source.id)
  assert.equal(incoming.related[0].direction, 'incoming')
  assert.equal((await call('codex', 'get_related_memory', { record_id: source.id })).related[0].path, 'notes/gearbox.md')
  const afterRename = await call('codex', 'search_memory', query)
  assert.equal(afterRename.related[0].path, 'notes/gearbox.md')
  assert.match(afterRename.related[0].matched_passage, /Night navigation depends on the measured interval/)
  assert.ok(afterRename.related[0].matched_passage.length <= 400)
  await call('codex', 'update_memory', { record_id: source.id, expected_revision: 1, patch: { markdown: 'Link removed.' } })
  assert.deepEqual((await call('codex', 'get_related_memory', { record_id: evidence.id })).related, [])
})

test('checks graph evidence before choosing an edge and ignores links in adjacent list items', async () => {
  const source = await call('codex', 'create_memory', {
    space_id: fixture.space, path: 'catalog/experiments.md', title: 'Stencil catalog', type: 'topic',
    markdown: '- The [workshop chronicle](chronicle.md) collects travel notes.\n- For copper stencils, see [[catalog/ratios|the measurements]].',
  })
  const useful = await call('codex', 'create_memory', {
    space_id: fixture.space, path: 'catalog/ratios.md', title: 'Spacing ratios', type: 'note',
    markdown: 'Keep the rows eight millimeters apart.',
  })
  const unrelated = await call('codex', 'create_memory', {
    space_id: fixture.space, path: 'catalog/chronicle.md', title: 'Workshop chronicle', type: 'note',
    markdown: 'The field crew returned through the valley.',
  })
  const proposal = await call('codex', 'propose_relationship', {
    space_id: fixture.space, source_id: source.id, source_revision: source.revision,
    target_id: useful.id, target_revision: useful.revision, kind: 'relates_to', evidence: 'The files came from the same workshop.',
  })
  await owner('relationships', { relationship_id: proposal.id, status: 'accepted' })

  const { related } = await call('codex', 'search_memory', { space_id: fixture.space, query: 'copper stencils' })
  assert.deepEqual(related.map(({ id, seed_id, kind, direction, matched_passage }) =>
    ({ id, seed_id, kind, direction, matched_passage })), [{
    id: useful.id, seed_id: source.id, kind: 'links_to', direction: 'outgoing',
    matched_passage: 'For copper stencils, see the measurements.',
  }])
  assert.ok((await call('codex', 'get_related_memory', { record_id: source.id })).related.some(({ id }) => id === unrelated.id))
})

test('shows relevant incoming edges and excludes all returned direct records', async () => {
  const source = await call('codex', 'create_memory', {
    space_id: fixture.space, path: 'joins/manual.md', title: 'Assembly manual', type: 'topic',
    markdown: 'For rivet alignment, read the [assembly instructions](rivet.md).',
  })
  const target = await call('codex', 'create_memory', {
    space_id: fixture.space, path: 'joins/rivet.md', title: 'Rivet alignment', type: 'note',
    markdown: 'Secure the jig first.',
  })
  const query = { space_id: fixture.space, query: 'rivet alignment' }
  const limited = await call('codex', 'search_memory', { ...query, limit: 1 })
  assert.deepEqual(limited.records.map(({ id }) => id), [target.id])
  assert.deepEqual(limited.related.map(({ id, seed_id, direction }) => ({ id, seed_id, direction })),
    [{ id: source.id, seed_id: target.id, direction: 'incoming' }])
  const full = await call('codex', 'search_memory', query)
  assert.deepEqual(full.records.map(({ id }) => id), [target.id, source.id])
  assert.deepEqual(full.related, [])
})

test('requires owner review to activate a typed relationship between scoped revisions', async () => {
  const state = await call('codex', 'read_memory', { record_id: fixture.stateId })
  const note = await call('claude', 'create_memory', {
    space_id: fixture.space, path: 'notes/typed-evidence.md', title: 'Typed evidence', type: 'note', markdown: 'Measured.',
  })
  const proposal = {
    space_id: fixture.space, source_id: state.id, target_id: note.id, source_revision: state.revision,
    target_revision: note.revision, kind: 'cites', evidence: 'The note records the same measurement.',
  }
  const crossScope = await call('codex', 'propose_relationship', { ...proposal, target_id: fixture.otherId })
  assert.equal(crossScope.code, 'invalid_relationship')
  const relation = await call('codex', 'propose_relationship', proposal)
  assert.equal(relation.status, 'proposed')
  assert.equal((await call('codex', 'propose_relationship', proposal)).id, relation.id)
  const before = await call('codex', 'get_related_memory', { record_id: state.id })
  assert.ok(before.proposed.some((item) => item.id === relation.id))
  assert.ok(before.related.every((item) => item.id !== note.id))
  const reviewed = await owner('relationships', { relationship_id: relation.id, status: 'accepted' })
  assert.equal(reviewed.status, 'accepted')
  const after = await call('codex', 'get_related_memory', { record_id: state.id })
  assert.equal(after.related.find((item) => item.id === note.id).kind, 'cites')
})

test('finds same-project duplicates and due notes and records exact review outcomes', async () => {
  const body = 'The calibration standard was checked before the measurement.'
  const first = await call('codex', 'create_memory', {
    space_id: fixture.space, path: 'notes/calibration-first.md', title: 'Calibration one', type: 'note', markdown: body,
  })
  const second = await call('codex', 'create_memory', {
    space_id: fixture.space, path: 'notes/calibration-second.md', title: 'Calibration two', type: 'note', markdown: `${body}\r\n`,
  })
  const privateNote = await call('outsider', 'create_memory', {
    space_id: fixture.privateSpace, path: 'notes/calibration.md', title: 'Private calibration', type: 'note', markdown: body,
  })
  await database.prepare('INSERT INTO record_review_dates (record_id, review_on) VALUES (?, ?), (?, ?)')
    .bind(first.id, '2000-01-01', privateNote.id, '2000-01-01').run()

  const started = await checkup()
  const review = await call('codex', 'get_checkup', { session_id: started.id, limit: 20 })
  const duplicate = review.issues.find(({ origin }) => origin === 'exact_duplicate')
  const overdue = review.issues.find(({ origin }) => origin === 'overdue_review')
  assert.deepEqual(duplicate.affected_revisions.map(({ record_id }) => record_id).sort(), [first.id, second.id].sort())
  assert.ok(duplicate.affected_revisions.every(({ revision }) => revision === 1))
  assert.deepEqual(overdue.affected_revisions.map(({ record_id, revision }) => [record_id, revision]), [[first.id, 1]])

  const sameFindings = await call('codex', 'get_checkup', { session_id: (await checkup()).id })
  assert.deepEqual(sameFindings.issues.filter(({ origin }) => origin !== 'reported').map(({ id }) => id).sort(),
    [duplicate.id, overdue.id].sort())

  const examined = review.changes.filter(({ record_id }) => record_id === first.id).map(changeEntry)
  const saved = await call('codex', 'complete_checkup', {
    session_id: started.id, examined, summary: 'Reviewed the first calibration and kept its due note open.',
    issue_outcomes: [{ issue_id: overdue.id, status: 'deferred' }],
  })
  assert.equal(saved.examined, 1)
  const recorded = await call('codex', 'get_checkup', { session_id: started.id })
  assert.deepEqual(recorded.outcomes[0].examined_revisions, [
    { record_id: first.id, title: 'Calibration one', revision: 1, current_revision: 1 },
  ])
  assert.equal(recorded.outcomes[0].issue_outcomes[0].issue_id, overdue.id)
  assert.equal(recorded.outcomes[0].issue_outcomes[0].status, 'deferred')

  await call('codex', 'update_memory', {
    record_id: second.id, expected_revision: 1, patch: { markdown: 'Recalibrated using a different standard.' },
  })
  const afterEdit = await call('codex', 'get_checkup', { session_id: (await checkup()).id })
  assert.equal(afterEdit.issues.some(({ id }) => id === duplicate.id), false)
  assert.equal(afterEdit.issues.find(({ id }) => id === overdue.id).status, 'deferred')
})

test('keeps imports owner-scoped, records provenance, and skips concurrent duplicates', async () => {
  const origin = 'http://localhost'
  const post = (path, body, client = 'owner') => memory.fetch(new Request(origin + path, {
    method: 'POST', headers: { Origin: origin, Cookie: `uam_trial=${fixture.clients[client].token}` }, body,
  }))
  const existing = await call('codex', 'read_memory', { record_id: fixture.stateId })
  const source = { label: 'Fictional maintenance log', url: 'https://example.invalid/maintenance' }
  const upload = new FormData()
  upload.set('space', fixture.space)
  upload.append('files', new File(['# Dock wiring\r\n\r\nUnreviewed wiring draft.'], 'wiring.md'))
  upload.append('files', new File(['Do not import this note.'], 'excluded.txt'))
  upload.append('files', new File([JSON.stringify({
    memories: [{ title: 'Service checklist', markdown: 'Check the spare controller.', sources: [source] }],
  })], 'memories.json'))
  upload.append('files', new File([existing.markdown + '\r\n'], 'already-here.md'))

  assert.equal((await post('/vault/import/preview', undefined, 'codex')).status, 401)
  const preview = await post('/vault/import/preview', upload)
  const page = await preview.text()
  assert.equal(preview.status, 200, page.match(/role="alert" class="notice">([^<]*)/)?.[1])
  assert.match(page, /Duplicate/)
  assert.equal(await database.prepare('SELECT id FROM records WHERE import_fingerprint IS NOT NULL').first(), null)

  const encoded = page.match(/name="entries" value="([^"]+)"/)?.[1]
  assert.ok(encoded)
  const manifest = encoded.replaceAll('&quot;', '"').replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
  const save = (space) => {
    const form = new FormData()
    form.set('space', space)
    form.set('entries', manifest)
    for (const [entry, title, markdown] of [
      ['0', 'Verified dock wiring', 'Use the lower wiring channel.'],
      ['2', 'Service checklist', 'Check the spare controller.'],
      ['3', 'Duplicate state', existing.markdown],
    ]) {
      form.append('include', entry)
      form.set(`title_${entry}`, title)
      form.set(`markdown_${entry}`, markdown)
    }
    return post('/vault/import/save', form)
  }
  assert.equal((await save(fixture.otherSpace)).status, 404)
  const results = await Promise.all([save(fixture.space), save(fixture.space)])
  assert.deepEqual(results.map(({ status }) => status), [200, 200])
  const receipts = await Promise.all(results.map((result) => result.text()))
  assert.equal(receipts.filter((receipt) => /Saved 2 notes\. Skipped 1 entry/.test(receipt)).length, 1)
  assert.equal(receipts.filter((receipt) => /Saved 0 notes\. Skipped 3 entries/.test(receipt)).length, 1)

  const { records } = await call('codex', 'search_memory', { space_id: fixture.space, query: 'Service checklist' })
  assert.equal(records.length, 1)
  const imported = await call('codex', 'read_memory', { record_id: records[0].id })
  assert.equal(imported.title, 'Service checklist')
  assert.deepEqual(imported.sources, [source])
  assert.equal(imported.imported_from.name, 'memories.json')
  assert.equal(imported.imported_from.format, 'memory_export')
  assert.equal((await call('secondOwner', 'read_memory', { record_id: imported.id })).code, 'not_found')
})

test('recovers long topic queries only with unambiguous evidence in the requested space', async () => {
  const add = (path, title, markdown, client = 'codex') => call(client, 'create_memory', {
    space_id: client === 'codex' ? fixture.space : fixture.privateSpace, path, title, markdown, type: 'state',
  })
  const search = (query) => call('claude', 'search_memory', { space_id: fixture.space, query, limit: 1 })
  const archive = 'archive folder originals images per folder'
  const tour = 'mural tour meeting spot group size'
  await add('clips.md', 'Video archive standard', 'The archive folder for original footage is clip_vault. Keep 6724 clips.')
  await add('edited.md', 'Gallery limits', 'For edited images, allow 3286 images per folder in web_pearl.')
  await add('sculpture.md', 'Sculpture tour meeting spot and group size', 'Meet at Laurel Steps. Limit 28.')
  await add('guides.md', 'Mural tour guide training', 'New guides meet at Lilac Terrace.')
  await add('private.md', 'Photo archive', 'The folder holds 500 images.', 'outsider')
  assert.deepEqual((await search(archive)).records, [])
  assert.deepEqual((await search(tour)).records, [])

  const photos = await add('photos.md', 'Photo archive standard', 'Store original photos in raw_folio. Limit each folder to 8931 images.')
  const murals = await add('murals.md', 'Mural tour meeting point and group limit', 'Start at Thistle Steps. Each group has 17 people.')
  for (const [query, target] of [[archive, photos], [tour, murals]]) {
    const result = await search(query)
    assert.equal(result.match_mode, 'topic')
    assert.deepEqual(result.records.map(({ id }) => id), [target.id])
    assert.deepEqual(result.related, [])
  }
  assert.deepEqual((await search('mural tour meeting group 2027')).records, [])
  assert.deepEqual((await search('mural tour reservation price')).records, [])
  await add('second.md', 'Another mural tour', 'The group meeting is at Willow Pier.')
  assert.deepEqual((await search(tour)).records, [])
  const exact = await add('current.md', 'Mural tour meeting spot and group size', 'Use Birch Gate for 12 people.')
  assert.equal((await search(tour)).records[0].id, exact.id)
})

test('requires a unique title phrase to recover two missing words in a four-word search', async () => {
  const add = (path, title, markdown) => call('codex', 'create_memory', {
    space_id: fixture.space, path, title, markdown, type: 'state',
  })
  const search = (query) => call('claude', 'search_memory', { space_id: fixture.space, query })
  await add('prod.md', 'Production service', 'Use production host quartz-cove.internal on port 8513.')
  await add('metrics.md', 'Preview dashboard', 'Dashboard host red-finch.internal listens on port 6094.')
  assert.deepEqual((await search('preview service host port')).records, [])
  const preview = await add('preview.md', 'Preview service rollout', 'Use http://copper-reef.internal:7442.')
  const result = await search('preview service host port')
  assert.equal(result.match_mode, 'topic')
  assert.deepEqual(result.records.map(({ id }) => id), [preview.id])
  assert.deepEqual((await search('preview service port 6094')).records, [])
  assert.deepEqual((await search('service preview host port')).records, [])
  await add('old-preview.md', 'Legacy preview service', 'This version uses the internal gateway.')
  assert.deepEqual((await search('preview service host port')).records, [])
})

test('allows a shorter leading title word with adjacent context and stricter remaining evidence', async () => {
  const add = (path, title, markdown) => call('codex', 'create_memory', {
    space_id: fixture.space, path, title, markdown, type: 'state',
  })
  const search = (query) => call('claude', 'search_memory', { space_id: fixture.space, query })
  const query = 'photographer archive folder originals images per folder'
  await add('photo-brief.md', 'Photographer orientation', 'Upload proofs to preview_bin.')
  await add('copies.md', 'Photocopy archive', 'The folder stores originals and images.')
  await add('more.md', 'Photo archive notes', 'Use the intake folder for proofs.')
  assert.deepEqual((await search(query)).records, [])
  const match = await add('standard.md', 'Photo archive rules', 'Originals go in raw_folio. Each folder holds 8931 images.')
  assert.deepEqual((await search(query)).records.map(({ id }) => id), [match.id])
  assert.deepEqual((await search('photographer archive folder originals images 2027')).records, [])
  const second = await add('publishing.md', 'Publish schedule', 'The draft bulletin goes live every Sunday.')
  assert.deepEqual((await search('publishing schedule draft bulletin deadline')).records.map(({ id }) => id), [second.id])
})

test('requires all other words in the title when the second word is missing from a long query', async () => {
  const search = (query) => call('claude', 'search_memory', { space_id: fixture.space, query })
  const query = 'podcast show name release schedule'
  await call('codex', 'create_memory', {
    space_id: fixture.space, path: 'sponsor.md', type: 'state',
    title: 'Podcast sponsor schedule', markdown: 'Confirm the release date and sponsor name.',
  })
  assert.deepEqual((await search(query)).records, [])
  const target = await call('codex', 'create_memory', {
    space_id: fixture.space, path: 'episodes.md', type: 'state',
    title: 'Podcast name and release schedule', markdown: 'Window Radio airs on the second Tuesday.',
  })
  assert.deepEqual((await search(query)).records.map(({ id }) => id), [target.id])
  assert.deepEqual((await search('podcast 2027 name release schedule')).records, [])
})

test('reports a recall miss without suggesting neighboring workflows or claiming the space is empty', async () => {
  const add = (path, title, markdown) => call('codex', 'create_memory', {
    space_id: fixture.space, path, title, markdown, type: 'state',
  })
  const search = (query) => call('claude', 'search_memory', { space_id: fixture.space, query })
  await add('mix.md', 'Podcast masters', 'Keep podcast files in wave_cove with a sample rate of 44100 Hz.')
  await add('audio-clips.md', 'Audio previews', 'Use audio_samples for preview clips at 32000 Hz.')
  const query = 'audio masters folder sample rate'
  const miss = await search(query)
  assert.equal(miss.match_mode, 'no_match')
  assert.deepEqual(miss.records, [])
  assert.deepEqual(miss.related, [])
  assert.match(miss.guidance, /Leave unsupported values blank/)
  assert.doesNotMatch(JSON.stringify(miss), /wave_cove|44100|audio_samples|32000/)
  assert.equal((await search('')).match_mode, undefined)
  const saved = await call('codex', 'create_memory', {
    space_id: fixture.space, path: 'masters.md', type: 'state', title: 'Audio masters',
    markdown: 'The usual folder is reed_bank. The preferred sample rate is 88200 Hz.',
  })
  const hit = await search(query)
  assert.equal(hit.match_mode, undefined)
  assert.equal(hit.guidance, undefined)
  assert.deepEqual(hit.records.map(({ id }) => id), [saved.id])
  assert.equal((await call('outsider', 'search_memory', { space_id: fixture.space, query })).code, 'not_found')
})
