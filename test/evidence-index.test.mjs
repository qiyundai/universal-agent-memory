import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from '../scripts/bundle.mjs'
import { fixtureSql, makeFixture } from '../scripts/fixture.mjs'

const migrations = new URL('../migrations/', import.meta.url)
const origin = 'https://memory.test'
const original = 'Le verre a été rangé au phare.\n\n' + 'Les techniciens préparent le matériel pour la prochaine livraison. '.repeat(10)
const replacement = 'Le verre doit être livré au quai numéro sept.'

async function migrate(db, files) {
  for (const file of files) {
    const sql = await readFile(new URL(file, migrations), 'utf8')
    await db.batch(sql.trim().split(/\r?\n\s*\r?\n/).map((statement) => db.prepare(statement)))
  }
}

function vectorFixture() {
  const queued = new Map()
  const visible = new Map()
  const embeddings = []
  const submissions = []
  const embed = Array(1024).fill(1 / 32)
  const handlers = {
    embed({ text }) {
      embeddings.push(...text)
      return { data: text.map(() => embed) }
    },
    upsert(entries) {
      submissions.push(entries.map(({ id }) => id))
      for (const entry of entries) queued.set(entry.id, entry)
      return { mutationId: randomUUID() }
    },
    getByIds(ids) {
      return ids.map((id) => visible.get(id)).filter(Boolean)
    },
    query({ namespace, topK }) {
      const matches = [...visible.values()].filter((entry) => entry.namespace === namespace).slice(0, topK)
        .map(({ id }) => ({ id, score: 1 }))
      return { count: matches.length, matches }
    },
    deleteByIds() {
      return { mutationId: randomUUID() }
    },
  }
  return {
    embeddings, submissions, queued, visible,
    materialize(ids = queued.keys()) {
      for (const id of ids) {
        assert.ok(queued.has(id))
        visible.set(id, queued.get(id))
        queued.delete(id)
      }
    },
    async fetch(request) {
      const operation = new URL(request.url).pathname.slice(1)
      return Response.json(handlers[operation](await request.json()))
    },
  }
}

async function openIndex(t, { legacy = false, budgets } = {}) {
  const fixture = makeFixture()
  const provider = vectorFixture()
  const bundle = memoryBundle()
  bundle.modules.unshift({
    type: 'ESModule', path: join(bundle.modulesRoot, 'index-fixture.js'),
    contents: `
      import app from './worker.js'

      export default { async fetch(request, env, context) {
        const call = async (operation, args) => (await env.PROVIDER.fetch('https://vectors.test/' + operation, {
          method: 'POST', body: JSON.stringify(args),
        })).json()
        const bindings = {
          ...env,
          UAM_EMBEDDINGS: { run: (_model, input) => call('embed', input) },
          UAM_VECTORS: {
            upsert: (entries) => call('upsert', entries),
            getByIds: (ids) => call('getByIds', ids),
            query: (_vector, options) => call('query', options),
            deleteByIds: (ids) => call('deleteByIds', ids),
          },
        }
        if (new URL(request.url).pathname === '/tick') {
          await new Promise((resolve) => app.scheduled({ scheduledTime: Date.now() }, bindings, { waitUntil: (task) => resolve(task) }))
          return new Response(null, { status: 204 })
        }
        return app.fetch(request, bindings, context)
      } }
    `,
  })
  const emulator = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1', cf: false, telemetry: { enabled: false },
    workers: ['memory', 'restored'].map((name) => ({
      name, ...bundle, compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
      bindings: budgets ?? { TRIAL_MODE: 'enabled', UAM_PILOT_VAULTS: fixture.vault },
      serviceBindings: { PROVIDER: provider.fetch },
      d1Databases: { DB: 'evidence-index-fixture' },
      ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 120, period: 60 } } },
    })),
  }))
  t.after(() => emulator.dispose())
  const db = await emulator.getD1Database('DB', 'memory')
  const worker = await emulator.getWorker('memory')
  const files = (await readdir(migrations)).filter((file) => file.endsWith('.sql')).sort()
  const baseline = files.indexOf('0012_evidence.sql') + 1
  await migrate(db, legacy ? files.slice(0, baseline) : files)
  const seed = fixtureSql(fixture).trim().split(/;\n/).map((statement) => db.prepare(statement))
  await db.batch(seed)
  await db.prepare('DELETE FROM records WHERE id IN (?, ?)').bind(fixture.stateId, fixture.privateId).run()
  if (budgets) await db.prepare("INSERT INTO vault_entitlements VALUES (?, 'free', 1500000000, 5000, 3, 30, 3000)")
    .bind(fixture.vault).run()
  let sequence = 0
  async function call(name, args, role = 'owner', expectedError) {
    const id = ++sequence
    const reply = await worker.fetch(origin + '/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${fixture.clients[role].token}`,
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
    })
    if (reply.status === 429 && expectedError === 'quota_reached') return reply.json()
    assert.equal(reply.status, 200)
    const body = await reply.text()
    const event = reply.headers.get('Content-Type')?.includes('text/event-stream')
      ? body.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : body
    const message = JSON.parse(event)
    assert.equal(message.id, id)
    assert.ok(message.result?.structuredContent, body)
    assert.equal(message.result.structuredContent.code, expectedError, body)
    return message.result.structuredContent
  }
  return {
    db, fixture, provider, call,
    search: (query) => call('search_evidence', { space_id: fixture.space, query, token_budget: 384 }, 'reader'),
    create: (markdown) => call('create_memory', { space_id: fixture.space, path: 'glazing.md',
      type: 'note', title: 'Catalogue des filtres', markdown }),
    async tick(name = 'memory') {
      const indexer = await emulator.getWorker(name)
      assert.equal((await indexer.fetch(origin + '/tick', { method: 'POST' })).status, 204)
    },
    applyRemainingMigrations: () => migrate(db, files.slice(baseline)),
  }
}

test('indexing waits for visible vectors, retries missing passages, and rejects stale revisions', async (t) => {
  const { db, fixture, provider, call, create, search, tick } = await openIndex(t)
  const note = await create(original)
  const job = () => db.prepare('SELECT revision, submitted_at FROM evidence_index_jobs WHERE record_id = ?').bind(note.id).first()
  const ready = () => db.prepare(`SELECT COUNT(*) AS ready FROM evidence_passages
    WHERE record_id = ? AND materialized_at IS NOT NULL`).bind(note.id).first('ready')
  const due = () => db.prepare('UPDATE evidence_index_jobs SET available_at = 0 WHERE record_id = ?').bind(note.id).run()

  await tick()
  assert.equal(provider.submissions.length, 1)
  const [first, missing] = provider.submissions[0]
  assert.equal(provider.submissions[0].length, 2)
  assert.ok((await job())?.submitted_at > 0, 'Submission must stay queued until its vectors are visible')
  assert.equal(await ready(), 0)
  assert.deepEqual((await search('vidrio')).evidence, [])
  const lexical = await search('rangé')
  assert.equal(lexical.mode, 'lexical')
  assert.equal(lexical.evidence[0].record_id, note.id)

  provider.materialize([first])
  const embeddedBeforePolling = provider.embeddings.length
  await due()
  await tick('restored')
  assert.equal((await job()).revision, 1)
  assert.equal(await ready(), 0)
  assert.equal(provider.submissions.length, 1)
  assert.equal(provider.embeddings.length, embeddedBeforePolling)

  await db.prepare('UPDATE evidence_index_jobs SET available_at = 0, submitted_at = ? WHERE record_id = ?')
    .bind(Date.now() - 16 * 60_000, note.id).run()
  await tick('restored')
  assert.deepEqual(provider.submissions[1], [missing])
  assert.equal(provider.embeddings.length, embeddedBeforePolling + 1)
  assert.equal((await job()).revision, 1)

  provider.materialize()
  await due()
  await tick('restored')
  assert.equal(await job(), null)
  assert.equal(await ready(), 2)
  assert.equal(provider.submissions.length, 2)
  assert.ok([...provider.visible.values()].every(({ namespace }) => namespace === fixture.space))
  const hybrid = await search('vidrio')
  assert.equal(hybrid.mode, 'hybrid')
  assert.equal(hybrid.evidence[0].revision, 1)
  for (const quote of hybrid.evidence) assert.equal(quote.excerpt, original.slice(quote.start, quote.end))

  const update = await call('update_memory', { record_id: note.id, expected_revision: 1, patch: { markdown: replacement } })
  assert.equal(update.revision, 2)
  await tick()
  assert.equal((await job()).revision, 2)
  assert.ok(provider.visible.has(first))
  const pending = await search('vidrio')
  assert.equal(pending.mode, 'lexical')
  assert.deepEqual(pending.evidence, [])
  const latest = await search('quai')
  assert.equal(latest.evidence[0].revision, 2)
  assert.equal(latest.evidence[0].excerpt, replacement)

  provider.materialize()
  await due()
  await tick()
  const confirmed = await search('vidrio')
  assert.equal(confirmed.mode, 'hybrid')
  assert.equal(confirmed.evidence[0].revision, 2)
  assert.equal(confirmed.evidence[0].excerpt, replacement)
  assert.ok(confirmed.evidence.every(({ revision }) => revision === 2))
  provider.visible.clear()
  const fallback = await search('quai')
  assert.equal(fallback.mode, 'lexical')
  assert.equal(fallback.evidence[0].excerpt, replacement)
})

test('roll-forward verifies previously acknowledged passages even if the prior Worker cleared the queued job', async (t) => {
  const { db, fixture, provider, create, search, tick, applyRemainingMigrations } = await openIndex(t, { legacy: true })
  const note = await create(replacement)
  const id = createHash('sha256').update(JSON.stringify([fixture.space, note.id, 1, 0, replacement.length])).digest('hex')
  await db.batch([
    db.prepare('INSERT INTO evidence_index_spaces (space_id, backfill_done) VALUES (?, 1)').bind(fixture.space),
    db.prepare(`INSERT INTO evidence_passages (id, space_id, record_id, revision, start_offset, end_offset)
      VALUES (?, ?, ?, 1, 0, ?)`).bind(id, fixture.space, note.id, replacement.length),
  ])
  provider.visible.set(id, { id, namespace: fixture.space })

  await applyRemainingMigrations()
  const migrated = await db.prepare('SELECT revision, submitted_at FROM evidence_index_jobs WHERE record_id = ?').bind(note.id).first()
  assert.equal(migrated?.revision, 1)
  assert.ok(migrated.submitted_at > 0)
  await db.prepare('DELETE FROM evidence_index_jobs WHERE record_id = ?').bind(note.id).run()
  assert.equal((await search('vidrio')).mode, 'lexical')
  await tick()
  assert.equal(provider.embeddings.length, 0)
  assert.equal(provider.submissions.length, 0)
  const result = await search('vidrio')
  assert.equal(result.mode, 'hybrid')
  assert.equal(result.evidence[0].excerpt, replacement)
})

test('managed Free caps searchable passages and hybrid requests while preserving lexical search', async (t) => {
  const { db, fixture, provider, call, create, search, tick } = await openIndex(t, { budgets: {
    UAM_FREE_VAULT_LIMIT: '2', UAM_FREE_SEARCHES_PER_DAY: '3', UAM_EMBEDDING_BYTES_PER_DAY: '4000',
    UAM_FREE_REQUESTS_PER_DAY: '12', UAM_FREE_REQUESTS_PER_VAULT_PER_DAY: '6',
    UAM_VECTOR_PASSAGE_LIMIT: '1', UAM_VECTOR_QUERIES_PER_MONTH: '1',
  } })
  const note = await create(replacement)
  await call('create_memory', { space_id: fixture.space, path: 'crates.md', type: 'note',
    title: 'Steel crates', markdown: 'The spare crates are stored down the hall. '.repeat(30) })
  await tick()
  assert.equal(provider.submissions.length, 1)
  assert.equal(provider.submissions[0].length, 1)
  assert.equal(await db.prepare('SELECT count(*) AS passages FROM evidence_passages').first('passages'), 1)

  provider.materialize()
  await db.prepare('UPDATE evidence_index_jobs SET available_at = 0').run()
  await tick('restored')
  const hybrid = await search('vidrio')
  assert.equal(hybrid.mode, 'hybrid')
  assert.equal(hybrid.evidence[0].record_id, note.id)
  const fallback = await search('quai')
  assert.equal(fallback.mode, 'lexical')
  assert.equal(fallback.evidence[0].excerpt, replacement)
  assert.equal(provider.embeddings.length, 2)

  const query = { space_id: fixture.space, query: 'crates' }
  await call('search_memory', query)
  await call('search_evidence', query, 'reader', 'quota_reached')
  assert.equal(await db.prepare('SELECT used FROM search_quota_months WHERE vault_id = ?').bind(fixture.vault).first('used'), 3)
  assert.equal(await db.prepare("SELECT used FROM hosted_usage WHERE resource = 'free_searches'").first('used'), 3)
  const blocked = await call('search_memory', query, 'reader', 'quota_reached')
  assert.match(blocked.message, /Free usage has reached its daily limit/)
  assert.equal(await db.prepare("SELECT used FROM hosted_usage WHERE resource = 'free_requests'").first('used'), 6)
})
