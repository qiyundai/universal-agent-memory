import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from '../scripts/bundle.mjs'
import { fixtureSql, makeFixture } from '../scripts/fixture.mjs'

const fixture = makeFixture()
const origin = 'http://localhost'
const webhookSecret = 'whsec_fixture_credential'
const emulator = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1',
  cf: false,
  telemetry: { enabled: false },
  workers: [{
    name: 'memory', modules: true, ...memoryBundle(), compatibilityDate: '2026-12-01',
    compatibilityFlags: ['nodejs_compat'],
    bindings: {
      TRIAL_MODE: 'enabled', UAM_PILOT_VAULTS: fixture.vault, UAM_BILLING: 'test',
      STRIPE_TEST_SECRET: 'sk_test_fixture', STRIPE_TEST_WEBHOOK_SECRET: webhookSecret,
      STRIPE_TEST_MONTHLY_PRICE: 'price_fixture_monthly', STRIPE_TEST_YEARLY_PRICE: 'price_fixture_yearly',
    },
    serviceBindings: { UAM_STRIPE_TEST_TRANSPORT: 'stripe' },
    d1Databases: ['DB'],
    ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 120, period: 60 } } },
  }, {
    name: 'stripe', modules: true, compatibilityDate: '2026-12-01',
    script: `
      let status = 'active'
      let lookups = 0
      export default { async fetch(request) {
        const { pathname } = new URL(request.url)
        if (pathname === '/fixture/state') {
          if (request.method === 'POST') status = await request.text()
          return Response.json({ status, lookups })
        }
        if (request.headers.get('Authorization') !== 'Bearer sk_test_fixture') return new Response(null, {status: 403})
        if (pathname === '/v1/customers') return Response.json({ id: 'cus_fixture', livemode: false })
        if (pathname === '/v1/checkout/sessions') {
          const fields = new URLSearchParams(await request.text())
          if (fields.get('line_items[0][price]') !== 'price_fixture_monthly') return new Response(null, {status: 400})
          return Response.json({ url: 'https://checkout.stripe.com/c/pay/fixture', livemode: false })
        }
        if (pathname === '/v1/subscriptions') {
          lookups++
          return Response.json({ has_more: false, data: [{
            id: 'sub_fixture', livemode: false, status, items: { data: [{ price: { id: 'price_fixture_monthly' } }] },
          }] })
        }
        return new Response(null, { status: 404 })
      } }
    `,
  }],
}))

let db
let worker
let cookie
let counter = 0

before(async () => {
  worker = await emulator.getWorker('memory')
  db = await emulator.getD1Database('DB', 'memory')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const entry of (await readdir(migrations)).sort()) {
    const sql = await readFile(new URL(entry, migrations), 'utf8')
    await db.batch(sql.trim().split(/\r?\n\s*\r?\n/).map((statement) => db.prepare(statement)))
  }
  await db.batch(fixtureSql(fixture).trim().split(/;\n/).map((statement) => db.prepare(statement)))
  const login = await ownerForm('/vault/session', { key: fixture.clients.owner.token })
  assert.equal(login.status, 303)
  cookie = login.headers.get('set-cookie').split(';')[0]
})

after(() => emulator.dispose())

function ownerForm(path, fields) {
  return worker.fetch(origin + path, {
    method: 'POST', headers: { Origin: origin, ...(cookie ? { Cookie: cookie } : {}) },
    body: new URLSearchParams(fields), redirect: 'manual',
  })
}

async function call(name, args, client = 'codex') {
  const id = ++counter
  const reply = await worker.fetch(origin + '/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${fixture.clients[client].token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  })
  const value = reply.headers.get('content-type')?.includes('text/event-stream')
    ? JSON.parse((await reply.text()).split('\n').find((line) => line.startsWith('data: ')).slice(6))
    : await reply.json()
  assert.equal(reply.status, 200, JSON.stringify(value))
  assert.equal(value.error, undefined, JSON.stringify(value))
  return value.result.structuredContent
}

test('evidence quotes current revisions within budget and respects scoped authentication', async () => {
  const search = { space_id: fixture.space, query: 'lighthouse display', token_budget: 128 }
  const found = await call('search_evidence', search)
  assert.equal(found.mode, 'lexical')
  assert.equal(found.evidence[0].record_id, fixture.stateId)
  assert.equal(found.evidence[0].revision, 1)
  assert.ok(found.estimated_tokens <= search.token_budget)
  assert.ok(Buffer.byteLength(JSON.stringify(found.evidence), 'utf8') <= search.token_budget * 3)
  const current = await call('read_memory', { record_id: fixture.stateId })
  const quote = found.evidence[0]
  assert.equal(quote.excerpt, current.markdown.slice(quote.start, quote.end))
  const denied = await call('search_evidence', { ...search, space_id: fixture.privateSpace })
  assert.equal(denied.code, 'not_found')
  const revised = await call('update_memory', { record_id: fixture.stateId, expected_revision: 1,
    patch: { markdown: 'The lighthouse display moved to the east pier.' } })
  assert.equal(revised.revision, 2)
  assert.match((await call('search_evidence', search)).evidence[0].excerpt, /east pier/)
})

test('reviewed entity aliases resolve to evidence and stop resolving after a source revision changes', async () => {
  const created = await call('create_memory', { space_id: fixture.space, path: 'telescope.md',
    title: 'Equipment assignment', type: 'note', markdown: 'Ana coordinates telescope delivery at noon.' })
  const claim = { space_id: fixture.space, subject: { name: 'Ana', kind: 'person' }, record_id: created.id,
    revision: 1, quote: 'Ana coordinates telescope delivery at noon.' }
  const proposed = await call('propose_entity_claim', { ...claim, predicate: 'about' })
  assert.equal(proposed.status, 'proposed')
  const alias = await call('propose_entity_claim', { ...claim, predicate: 'alias', object: { name: 'North Star', kind: 'person' } })
  assert.equal(alias.status, 'proposed')
  const accessDenied = await call('propose_entity_claim', { ...claim, predicate: 'about' }, 'reader')
  assert.equal(accessDenied.code, 'read_only')
  for (const id of [proposed.id, alias.id]) {
    const response = await ownerForm(`/vault/entities?space=${fixture.space}`, { id, decision: 'accepted' })
    assert.equal(response.status, 303, await response.text())
  }
  const query = { space_id: fixture.space, query: 'North Star' }
  assert.ok((await call('search_evidence', query)).evidence.some(({ record_id }) => record_id === created.id))
  const update = await call('update_memory', { record_id: created.id, expected_revision: 1,
    patch: { markdown: 'Ana coordinates telescope delivery at dusk.' } })
  assert.equal(update.revision, 2)
  assert.equal((await call('search_evidence', query)).evidence.length, 0)
})

test('lexical evidence ranks distinctive terms and covers different sources before repeating one', async () => {
  const query = { space_id: fixture.space, query: 'festival seating mezzanine', mode: 'lexical',
    include_related: false, limit: 2, token_budget: 2048 }
  const notes = [
    ['a-seats.md', 'General seating', 'festival seating '.repeat(190)],
    ['b-balcony.md', 'Balcony allocation', 'The festival reserved the mezzanine for volunteers.'],
    ['c-floor.md', 'Floor allocation', 'Festival seating occupies the main floor.'],
  ]
  for (const [path, title, markdown] of notes) {
    const result = await call('create_memory', { space_id: fixture.space, type: 'note', path, title, markdown })
    assert.equal(result.path, path)
  }
  const { mode, evidence } = await call('search_evidence', query)
  assert.equal(mode, 'lexical')
  assert.equal(evidence[0].path, 'b-balcony.md')
  assert.equal(new Set(evidence.map(({ path }) => path)).size, 2)
  const exact = await call('search_evidence', { ...query, query: 'General seating' })
  assert.equal(exact.evidence[0].path, 'a-seats.md')
  const coverage = await call('search_evidence', { ...query, query: 'festival seating' })
  assert.deepEqual(new Set(coverage.evidence.map(({ path }) => path)), new Set(['a-seats.md', 'c-floor.md']))
})

test('spare evidence budget includes adjacent text with exact Unicode offsets and serialized byte bounds', async () => {
  const markdown = 'Pavilion curator. ' + 'detail '.repeat(85) + 'Meet at Birch Landing. ' + '🌿"海"\n'.repeat(240)
  const record = await call('create_memory', { space_id: fixture.space, path: 'pavilion.md',
    title: 'Visitor directions', type: 'note', markdown })
  for (const token_budget of [128, 256, 384, 512, 1024, 2048]) {
    const result = await call('search_evidence', { space_id: fixture.space, query: 'pavilion curator',
      mode: 'lexical', token_budget, include_related: false })
    const bytes = Buffer.byteLength(JSON.stringify(result.evidence))
    assert.ok(bytes <= token_budget * 3)
    assert.equal(result.estimated_tokens, Math.ceil(bytes / 3))
    const [quote] = result.evidence
    assert.equal(quote.record_id, record.id)
    assert.equal(quote.excerpt, markdown.slice(quote.start, quote.end))
    assert.ok(quote.excerpt.isWellFormed())
    if (token_budget >= 512) assert.match(quote.excerpt, /Meet at Birch Landing/)
  }
})

test('transcript matches retain the user statement and adjacent answer without crossing the next request', async () => {
  const exchange = 'user: I moved the seedling trays to the greenhouse on Friday.\n\nassistant: The new shelf is B14.'
  const markdown = [
    'user: How do I prepare the garden?',
    'assistant: ' + 'Soil and lighting. '.repeat(49) + 'Move the seedling trays to the greenhouse.',
    exchange,
    'user: I need a separate schedule for the nursery.',
    'assistant: Check the calendar.',
  ].join('\n\n')
  const note = await call('create_memory', { space_id: fixture.space, path: 'planting.md',
    title: 'Planting notes', type: 'note', markdown })
  const result = await call('search_evidence', { space_id: fixture.space, query: 'seedling trays greenhouse',
    limit: 1, mode: 'lexical', include_related: false, token_budget: 512 })
  const [quote] = result.evidence
  assert.equal(quote.record_id, note.id)
  assert.equal(quote.excerpt.trim(), exchange)
  assert.equal(quote.excerpt, markdown.slice(quote.start, quote.end))
})

test('supporting turns preserve a separate user statement with exact offsets and a shared byte budget', async () => {
  const statement = 'user: The ferry cost me £8 on Sunday. 🛳️'
  const markdown = [
    statement,
    'assistant: ' + 'Allow enough time to board. '.repeat(70),
    'user: Did I put the museum ferry ticket in my wallet?',
    'assistant: Check your jacket pocket.',
    'user: My train fare was £15.',
  ].join('\n\n')
  const record = await call('create_memory', { space_id: fixture.space, path: 'journey.md',
    title: 'Trip journal', type: 'note', markdown })
  const request = { space_id: fixture.space, query: 'museum ferry ticket', limit: 2, mode: 'lexical',
    token_budget: 1024, include_related: false }
  const primary = await call('search_evidence', { ...request, limit: 1 })
  assert.match(primary.evidence[0].excerpt, /museum ferry ticket/)
  assert.doesNotMatch(primary.evidence[0].excerpt, /£8/)
  const result = await call('search_evidence', { ...request, supporting_turns: true })
  assert.equal(result.evidence.length, 2)
  assert.deepEqual(await call('search_evidence', { ...request, second_pass: true }), result)
  assert.ok(result.evidence[1].excerpt.startsWith(statement))
  for (const quote of result.evidence) {
    assert.equal(quote.record_id, record.id)
    assert.equal(quote.revision, record.revision)
    assert.equal(quote.excerpt, markdown.slice(quote.start, quote.end))
    assert.doesNotMatch(quote.excerpt, /£15/)
  }
  for (const token_budget of [128, 160, 192, 256]) {
    const { evidence } = await call('search_evidence', { ...request, token_budget, supporting_turns: true })
    assert.ok(Buffer.byteLength(JSON.stringify(evidence)) <= token_budget * 3)
    if (evidence[1]) assert.ok(evidence[1].excerpt.startsWith(statement))
  }
})

test('supporting turns preserve the normal result limit for plain notes', async () => {
  const request = { space_id: fixture.space, query: 'kiln glaze', mode: 'lexical',
    limit: 2, token_budget: 512, include_related: false }
  for (const hue of ['Blue', 'Red']) {
    await call('create_memory', { space_id: fixture.space, path: hue + '.md',
      title: hue, type: 'note', markdown: hue + ' kiln glaze sample.' })
  }
  const regular = await call('search_evidence', request)
  assert.equal(regular.evidence.length, 2)
  assert.deepEqual(await call('search_evidence', { ...request, supporting_turns: true }), regular)
  assert.deepEqual(await call('search_evidence', { ...request, second_pass: true }), regular)
  assert.deepEqual(await call('search_evidence', { ...request, second_pass: 'protected' }), regular)
})

test('second pass recovers a distant assistant answer from the same turn without increasing the budget', async () => {
  const detail = 'They land on runway 27. 🛬'
  const markdown = [
    'user: Tell me about flight training.',
    'assistant: Indigo gliders landing checklist. ' + 'Read the manual. '.repeat(145) + detail,
  ].join('\n')
  const record = await call('create_memory', { space_id: fixture.space, path: 'gliders.md',
    title: 'Flight training', type: 'note', markdown })
  const request = { space_id: fixture.space, query: 'Indigo gliders landing checklist runway', limit: 2,
    mode: 'lexical', token_budget: 1024, include_related: false }
  const original = await call('search_evidence', { ...request, supporting_turns: true })
  assert.equal(original.evidence.length, 1)
  assert.doesNotMatch(original.evidence[0].excerpt, /runway 27/)
  const result = await call('search_evidence', { ...request, second_pass: true })
  assert.equal(result.evidence.length, 2)
  assert.match(result.evidence[0].excerpt, /landing checklist/)
  assert.ok(result.evidence[1].excerpt.includes(detail))
  assert.deepEqual(await call('search_evidence', { ...request, second_pass: 'protected' }), result)
  assert.deepEqual(await call('search_evidence', { ...request, supporting_turns: true, second_pass: true }), result)
  for (const token_budget of [128, 256, 384, 512, 1024]) {
    const { evidence, estimated_tokens } = await call('search_evidence', { ...request, second_pass: true, token_budget })
    assert.ok(estimated_tokens <= token_budget)
    assert.ok(Buffer.byteLength(JSON.stringify(evidence)) <= token_budget * 3)
    if (evidence.length === 2) assert.ok(evidence[0].end <= evidence[1].start)
    for (const quote of evidence) {
      assert.equal(quote.record_id, record.id)
      assert.equal(quote.revision, record.revision)
      assert.equal(quote.excerpt, markdown.slice(quote.start, quote.end))
    }
  }
})

test('second pass prefers missing terms over repeated terms and stays within selected notes', async () => {
  const markdown = [
    'user: Cobalt lagoon excursion details',
    'assistant: Cobalt lagoon is beautiful.',
    'user: Any updates?',
    'assistant: Kayak departure at noon.',
  ].join('\n')
  const record = await call('create_memory', { space_id: fixture.space, path: 'lagoon.md',
    title: 'Itinerary', type: 'note', markdown })
  await call('create_memory', { space_id: fixture.space, path: 'kayak.md',
    title: 'Alternate plan', type: 'note', markdown: 'user: Kayak departure at three.' })
  const request = { space_id: fixture.space, query: 'Cobalt lagoon excursion details kayak departure', limit: 2,
    mode: 'lexical', token_budget: 512, include_related: false, second_pass: true }
  const { evidence } = await call('search_evidence', request)
  assert.equal(evidence.length, 2)
  assert.ok(evidence.every(quote => quote.record_id === record.id))
  assert.match(evidence[1].excerpt, /Kayak departure at noon/)
  assert.ok(evidence[0].end <= evidence[1].start)
})

test('protected retrieval makes room for a complete user statement and an assistant answer together', async () => {
  const statement = 'user: I booked the gondola at 7 am. 🚡'
  const first = [
    'user: Alpine gondola ticket pickup schedule',
    'assistant: Alpine gondola ticket pickup starts at six.',
    'assistant: ' + 'Check the forecast. '.repeat(90),
    statement,
  ].join('\n')
  const second = [
    'user: Alpine gondola ticket pickup details',
    'assistant: Alpine ticket pickup is at the lodge.',
  ].join('\n')
  const notes = new Map([['alpine.md', first], ['lodge.md', second]])
  for (const [path, markdown] of notes) {
    await call('create_memory', { space_id: fixture.space, path, title: 'Mountain trip', type: 'note', markdown })
  }
  const request = { space_id: fixture.space, query: 'Alpine gondola ticket pickup schedule details', limit: 4,
    mode: 'lexical', token_budget: 1024, include_related: false }
  const original = await call('search_evidence', { ...request, second_pass: true })
  assert.ok(original.evidence.every(q => !q.excerpt.includes(statement)))
  const result = await call('search_evidence', { ...request, second_pass: 'protected' })
  assert.equal(result.evidence.length, 4)
  assert.ok(result.evidence[2].excerpt.startsWith(statement))
  assert.match(result.evidence[3].excerpt, /assistant: Alpine gondola ticket pickup starts at six/)
  assert.ok(result.estimated_tokens <= request.token_budget)
  for (const q of result.evidence) {
    assert.equal(q.excerpt, notes.get(q.path).slice(q.start, q.end))
    assert.ok(result.evidence.every(other => q === other || q.path !== other.path || q.end <= other.start || q.start >= other.end))
  }
})

test('protected retrieval finishes a clipped primary user statement within the shared byte limit', async () => {
  const statement = 'user: Turquoise sails regatta dates. ' + 'Check tomorrow. '.repeat(44) + 'Booked for July 3. ⛵'
  const markdown = statement + '\nassistant: Turquoise sails are ready. ' + 'Enjoy the trip. '.repeat(60)
  await call('create_memory', { space_id: fixture.space, path: 'regatta.md', title: 'Cruise', type: 'note', markdown })
  const request = { space_id: fixture.space, query: 'Turquoise sails regatta dates', limit: 2,
    mode: 'lexical', token_budget: 512, include_related: false }
  const original = await call('search_evidence', { ...request, second_pass: true })
  assert.ok(!original.evidence[0].excerpt.includes(statement))
  for (const token_budget of [128, 256, 512, 1024]) {
    const { evidence } = await call('search_evidence', { ...request, token_budget, second_pass: 'protected' })
    assert.ok(Buffer.byteLength(JSON.stringify(evidence)) <= token_budget * 3)
    if (token_budget >= 512) assert.ok(evidence[0].excerpt.startsWith(statement))
    for (const quote of evidence) assert.equal(quote.excerpt, markdown.slice(quote.start, quote.end))
  }
})

test('broader lexical retrieval admits a single user term without admitting assistant or title-only matches', async () => {
  const markdown = 'user: Our cat is called Cedar.'
  const user = await call('create_memory', { space_id: fixture.space, path: 'pets.md', title: 'Pets', type: 'note', markdown })
  await call('create_memory', { space_id: fixture.space, path: 'feedback.md', title: 'Feedback', type: 'note',
    markdown: 'assistant: A cat sleeps for hours.' })
  await call('create_memory', { space_id: fixture.space, path: 'index.md', title: 'Cat', type: 'note',
    markdown: 'user: My walking route goes through the park.' })
  const request = { space_id: fixture.space, query: 'cat nickname', limit: 5, mode: 'lexical', include_related: false }
  const original = await call('search_evidence', request)
  assert.deepEqual(original.evidence, [])
  const result = await call('search_evidence', { ...request, broaden_sources: true })
  assert.deepEqual(result.evidence.map(q => q.record_id), [user.id])
  assert.equal(result.evidence[0].excerpt, markdown)
  assert.deepEqual(await call('search_evidence', { ...request, broaden_sources: 'selective' }),
    { ...result, expanded_sources: true })
  const denied = await call('search_evidence', { ...request, broaden_sources: true, space_id: fixture.privateSpace })
  assert.equal(denied.code, 'not_found')
})

test('broader lexical ranking distinguishes repetitions in a single note from matches spread across notes', async () => {
  for (let i = 0; i < 4; i++) {
    await call('create_memory', { space_id: fixture.space, path: 'fabric-' + i + '.md', title: 'Palette', type: 'note',
      markdown: 'user: Saffron fabric swatch ' + i })
  }
  const concentrated = await call('create_memory', { space_id: fixture.space, path: 'textiles.md', title: 'Palette', type: 'note',
    markdown: Array.from({ length: 4 }, (_, i) => 'user: Indigo fabric swatch ' + i).join('\n') })
  const request = { space_id: fixture.space, query: 'saffron indigo fabric', limit: 1, mode: 'lexical', include_related: false }
  assert.equal((await call('search_evidence', request)).evidence[0].path, 'fabric-0.md')
  const broader = await call('search_evidence', { ...request, broaden_sources: true })
  assert.equal(broader.evidence[0].record_id, concentrated.id)
  const selective = await call('search_evidence', { ...request, broaden_sources: 'selective' })
  assert.equal(selective.expanded_sources, false)
  assert.equal(selective.evidence[0].path, 'fabric-0.md')
})

test('protected retrieval can add two further sources without increasing the byte or excerpt limits', async () => {
  const notes = new Map()
  for (let i = 0; i < 8; i++) {
    const path = 'outing-' + i + '.md'
    const markdown = 'user: I hiked Copper Ridge for ' + (i + 1) + ' hours.'
    await call('create_memory', { space_id: fixture.space, path, title: 'Outing', type: 'note', markdown })
    notes.set(path, markdown)
  }
  const request = { space_id: fixture.space, query: 'Copper Ridge hours', limit: 10, mode: 'lexical', token_budget: 2048,
    include_related: false, second_pass: 'protected' }
  assert.equal((await call('search_evidence', request)).evidence.length, 5)
  const expanded = await call('search_evidence', { ...request, broaden_sources: true })
  assert.equal(expanded.evidence.length, 7)
  assert.deepEqual(await call('search_evidence', { ...request, broaden_sources: 'selective' }),
    { ...expanded, expanded_sources: true })
  assert.equal(new Set(expanded.evidence.map(q => q.record_id)).size, 7)
  for (const quote of expanded.evidence) assert.equal(quote.excerpt, notes.get(quote.path))
  for (const token_budget of [128, 512, 2048]) {
    const { evidence } = await call('search_evidence', { ...request, broaden_sources: true, token_budget })
    assert.ok(evidence.length <= request.limit)
    assert.ok(Buffer.byteLength(JSON.stringify(evidence)) <= token_budget * 3)
    for (const quote of evidence.slice(5)) assert.equal(quote.excerpt, notes.get(quote.path))
  }
})

test('a full set of primary, protected and broader hits leaves no extra slot for a complementary turn', async () => {
  for (const name of ['Amber', 'Blue', 'Coral']) {
    const markdown = [
      'user: My ' + name + ' kite raced on Windward Strand.',
      'assistant: Try the ' + name + ' kite with a longer tail on Windward Strand.',
      'user: I flew the ' + name + ' kite again on Sunday.',
    ].join('\n\n')
    await call('create_memory', { space_id: fixture.space, path: name + '-kite.md', title: name, type: 'note', markdown })
  }
  const result = await call('search_evidence', {
    space_id: fixture.space, query: 'kite Windward Strand', mode: 'lexical', include_related: false,
    limit: 4, token_budget: 2048, second_pass: 'protected', broaden_sources: true,
  })
  assert.equal(result.evidence.length, 4)
  assert.equal(new Set(result.evidence.map(quote => quote.record_id)).size, 3)
})

test('selective expansion rejects repeated single terms but can add a new term or fill a vacant slot', async () => {
  const request = { space_id: fixture.space, query: 'juniper orchard harvest', limit: 4,
    mode: 'lexical', token_budget: 1024, include_related: false, second_pass: 'protected' }
  const add = (name, text) => call('create_memory', { space_id: fixture.space, path: name + '.md',
    title: 'Farm diary', type: 'note', markdown: 'user: ' + text })
  await add('spring', 'Juniper orchard in spring.')
  await add('seedlings', 'Juniper seedlings.')
  const selective = () => call('search_evidence', { ...request, broaden_sources: 'selective' })
  const open = await selective()
  assert.equal(open.expanded_sources, true)
  assert.equal(open.evidence.length, 2)
  await add('summer', 'Juniper orchard in summer.')
  const strict = await call('search_evidence', request)
  assert.equal(strict.evidence.length, 2)
  assert.deepEqual(await selective(), { ...strict, expanded_sources: false })
  const autumn = await add('autumn', 'Harvest started.')
  const expanded = await call('search_evidence', { ...request, broaden_sources: true })
  assert.ok(expanded.evidence.some(q => q.record_id === autumn.id))
  assert.deepEqual(await selective(), { ...expanded, expanded_sources: true })
  await add('juniper orchard harvest', 'Final tally.')
  const exact = await selective()
  assert.equal(exact.expanded_sources, false)
  assert.equal(exact.evidence[0].path, 'juniper orchard harvest.md')
  const denied = await call('search_evidence', { ...request, space_id: fixture.privateSpace, broaden_sources: 'selective' })
  assert.equal(denied.code, 'not_found')
})

test('long evidence queries keep distinctive final words even after many opening terms', async () => {
  const note = await call('create_memory', { space_id: fixture.space, path: 'ledger.md',
    title: 'Invoices', type: 'note', markdown: 'Silverstone Pottery issued invoice 8517.' })
  const result = await call('search_evidence', { space_id: fixture.space,
    query: 'Looking back over earlier winter orders placed before moving west during last spring, could you help remind me about the supplier named Silverstone Pottery?',
    mode: 'lexical', include_related: false })
  assert.equal(result.evidence[0].record_id, note.id)
  assert.match(result.evidence[0].excerpt, /8517/)
})

test('pilot meters searches atomically across tools and rejects new records over quota', async () => {
  assert.equal((await ownerForm('/vault/billing?action=enroll', {})).status, 303)
  await db.prepare('UPDATE vault_entitlements SET monthly_searches = 1, indexed_notes = 1 WHERE vault_id = ?')
    .bind(fixture.vault).run()
  const query = { space_id: fixture.space, query: 'lighthouse' }
  const outcomes = await Promise.all([call('search_evidence', query), call('search_memory', query)])
  assert.equal(outcomes.filter(({ code }) => code === 'quota_reached').length, 1)
  const record = await call('create_memory', { space_id: fixture.space, title: 'Capacity', type: 'note',
    path: `${randomUUID()}.md`, markdown: 'Over quota.' })
  assert.equal(record.code, 'quota_reached')
  const unchanged = await call('read_memory', { record_id: fixture.stateId })
  assert.match(unchanged.markdown, /east pier/)
})

test('test Checkout and signed events reconcile current subscription status idempotently', async () => {
  const checkout = await ownerForm('/vault/billing?action=checkout', { period: 'monthly' })
  assert.equal(checkout.status, 303, await checkout.text())
  assert.equal(new URL(checkout.headers.get('location')).origin, 'https://checkout.stripe.com')
  assert.equal((await ownerForm('/vault/billing?action=checkout', { period: 'yearly' })).status, 409)
  assert.equal(await db.prepare('SELECT plan FROM vault_entitlements WHERE vault_id = ?')
    .bind(fixture.vault).first('plan'), 'free')
  const stripe = await emulator.getWorker('stripe')
  async function event(id, type, signed = true) {
    const body = JSON.stringify({ id, type, livemode: false, data: { object: { customer: 'cus_fixture' } } })
    const timestamp = Math.floor(Date.now() / 1000)
    const digest = createHmac('sha256', webhookSecret).update(`${timestamp}.${body}`).digest('hex')
    const response = await worker.fetch(origin + '/billing/stripe-test-webhook', {
      method: 'POST', headers: { 'Stripe-Signature': `t=${timestamp},v1=${signed ? digest : 'invalid'}` }, body,
    })
    return response.status
  }
  assert.equal(await event('evt_invalid', 'checkout.session.completed', false), 400)
  assert.equal(await event('evt_first', 'checkout.session.completed'), 200)
  assert.equal(await db.prepare('SELECT plan FROM vault_entitlements WHERE vault_id = ?')
    .bind(fixture.vault).first('plan'), 'personal')
  assert.equal(await event('evt_first', 'checkout.session.completed'), 200)
  assert.equal((await (await stripe.fetch(origin + '/fixture/state')).json()).lookups, 1)
  await stripe.fetch(origin + '/fixture/state', { method: 'POST', body: 'canceled' })
  assert.equal(await event('evt_delayed', 'checkout.session.completed'), 200)
  assert.equal(await db.prepare('SELECT plan FROM vault_entitlements WHERE vault_id = ?')
    .bind(fixture.vault).first('plan'), 'free')
})

test('Markdown preview preserves unsaved input without changing the record', async () => {
  const preview = await ownerForm('/vault/editor/preview', { space: fixture.space, record: fixture.stateId,
    revision: '2', title: 'Unsaved', path: 'state.md', markdown: 'An **unsaved** draft.' })
  assert.equal(preview.status, 200)
  const page = await preview.text()
  assert.match(page, /<strong>unsaved<\/strong>/)
  assert.match(page, /name="revision" value="2"/)
  assert.match((await call('read_memory', { record_id: fixture.stateId })).markdown, /east pier/)
})
