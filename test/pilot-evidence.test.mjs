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
