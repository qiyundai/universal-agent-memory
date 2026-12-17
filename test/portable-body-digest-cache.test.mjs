import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from '../scripts/bundle.mjs'
import { fixtureSql, makeFixture } from '../scripts/fixture.mjs'
import { callPortablePublisher, openPortablePublisher } from '../scripts/portable-trial-fixture.mjs'

const entry = `
import worker from './worker.js'

export default {
  fetch(request, env, ctx) {
    const original = env.DB
    const DB = new Proxy(original, {
      get(target, prop) {
        if (prop === 'prepare') return (sql) => {
          const statement = target.prepare(sql)
          if (!/INSERT\\s+INTO\\s+portable_body_digest_cache/i.test(sql)) return statement
          return {
            bind(...args) {
              const bound = statement.bind(...args)
              return {
                async run() {
                  const reply = await env.CACHE_GATE.fetch('http://cache-gate.test/')
                  if (!reply.ok) throw new Error('Fixture rejected cache maintenance.')
                  return bound.run()
                },
              }
            },
          }
        }
        const value = target[prop]
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    return worker.fetch(request, { ...env, DB }, ctx)
  },
}
`

async function openFencedPublisher(t, cacheGate) {
  const bundle = memoryBundle()
  const fixture = makeFixture()
  const emulator = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1', cf: false, telemetry: { enabled: false }, workers: [{
      name: 'memory', ...bundle, modules: [
        { type: 'ESModule', path: join(bundle.modulesRoot, 'digest-cache-test.mjs'), contents: entry },
        ...bundle.modules,
      ],
      compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
      d1Databases: ['DB'], bindings: { TRIAL_MODE: 'enabled' },
      ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 120, period: 60 } } },
      serviceBindings: { CACHE_GATE: cacheGate },
    }],
  }))
  t.after(() => emulator.dispose())
  const db = await emulator.getD1Database('DB', 'memory')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const name of (await readdir(migrations)).sort()) {
    const sql = await readFile(new URL(name, migrations), 'utf8')
    await db.batch(sql.trim().split(/\r?\n\s*\r?\n/u).map((statement) => db.prepare(statement)))
  }
  await db.batch(fixtureSql(fixture).trim().split(/;\n/u).map((statement) => db.prepare(statement)))
  return { db, fixture, worker: await emulator.getWorker('memory') }
}

function digest({ id, space_id, path, title, markdown, revision, status }) {
  return createHash('sha256').update(JSON.stringify([id, space_id, path, title, markdown, revision, status])).digest('base64url')
}

function sourceTools({ worker, fixture }) {
  return {
    create(path, markdown) {
      return callPortablePublisher(worker, fixture.clients.owner, 'create_memory',
        { space_id: fixture.space, path, title: path, markdown, type: 'note' })
    },
    update(note, markdown) {
      return callPortablePublisher(worker, fixture.clients.owner, 'update_memory',
        { record_id: note.id, expected_revision: note.revision, patch: { markdown } })
    },
    digests(record_ids, args = {}) {
      return callPortablePublisher(worker, fixture.clients.reader, 'check_memory_revisions', {
        space_id: fixture.space, record_ids, include_cursor: true, include_body_digests: true, ...args,
      })
    },
  }
}

function cacheEntry(db, id) {
  return db.prepare('SELECT generation, body_digest FROM portable_body_digest_cache WHERE record_id = ?').bind(id).first()
}

test('a cold snapshot cannot populate an edited generation or an edited missing marker', async (t) => {
  const waiting = Promise.withResolvers()
  const release = Promise.withResolvers()
  let fills = 0
  const publisher = await openFencedPublisher(t, async () => {
    if (++fills === 1) {
      waiting.resolve()
      await release.promise
    }
    return new Response(null, { status: 204 })
  })
  const { db } = publisher
  const { create, update, digests } = sourceTools(publisher)
  const old = [
    await create('digest-cache/known-marker.md', 'Original marker-bound body.'),
    await create('digest-cache/absent-marker.md', 'Original body representable in a logical restore.'),
  ]
  await db.prepare('DELETE FROM portable_body_digest_cache WHERE record_id = ?').bind(old[1].id).run()
  assert.equal(await cacheEntry(db, old[1].id), null)
  const ids = old.map(({ id }) => id)
  const pending = digests(ids, { known_revisions: [] })
  let edited
  try {
    await Promise.race([waiting.promise, pending.then(() => { throw new Error('The cache fill was never reached.') })])
    edited = await Promise.all(old.map((note, index) => update(note, 'Current body after the snapshot ' + index)))
  } finally {
    release.resolve()
  }
  const snapshot = await pending
  assert.equal(snapshot.includes_body_digests, true)
  assert.deepEqual(snapshot.records.map(({ revision, body_digest }) => [revision, body_digest]),
    old.map((note) => [note.revision, digest(note)]))
  for (const id of ids) assert.equal((await cacheEntry(db, id)).body_digest, null)

  const fresh = await digests(ids, { witness: snapshot.cursor })
  assert.notEqual(fresh.cursor, snapshot.cursor)
  assert.deepEqual(fresh.records.map(({ revision, body_digest, record }) => [revision, body_digest, record]),
    edited.map((note) => [note.revision, digest(note), undefined]))
  const warm = await digests(ids, { witness: fresh.cursor })
  assert.deepEqual(warm, fresh)
  assert.equal(fills, 2)
})

test('canonical edits invalidate a warm digest even at the same revision', async (t) => {
  const publisher = await openPortablePublisher('.generated/build')
  t.after(() => publisher.close())
  const { db } = publisher
  const { create, digests } = sourceTools(publisher)
  const note = await create('digest-cache/case.md', 'Same-revision body with é and "quotes".')
  const first = await digests([note.id])
  assert.equal(first.records[0].body_digest, digest(note))
  const initialCache = await cacheEntry(db, note.id)
  assert.equal(initialCache.body_digest, digest(note))
  await db.prepare('DROP TRIGGER records_update').run()
  const path = 'digest-cache/Case.md'
  await db.prepare('UPDATE records SET path = ? WHERE id = ?').bind(path, note.id).run()
  const invalidated = await cacheEntry(db, note.id)
  assert.notEqual(invalidated.generation, initialCache.generation)
  assert.equal(invalidated.body_digest, null)
  const updated = await digests([note.id], { witness: first.cursor })
  assert.equal(updated.cursor, first.cursor)
  assert.equal(updated.records[0].revision, note.revision)
  assert.equal(updated.records[0].body_digest, digest({ ...note, path }))
  assert.notEqual(updated.records[0].body_digest, first.records[0].body_digest)
  const replaced = await cacheEntry(db, note.id)
  await db.prepare("UPDATE records SET sources = '[{\"label\":\"noncanonical\"}]' WHERE id = ?").bind(note.id).run()
  assert.deepEqual(await cacheEntry(db, note.id), replaced)
  await db.prepare('DELETE FROM records WHERE id = ?').bind(note.id).run()
  assert.equal(await cacheEntry(db, note.id), null)
})

test('cold maintenance failures preserve verified reads and grant revocation still withholds them', async (t) => {
  const waiting = Promise.withResolvers()
  const release = Promise.withResolvers()
  let fills = 0
  const publisher = await openFencedPublisher(t, async () => {
    if (++fills === 1) return new Response(null, { status: 503 })
    waiting.resolve()
    await release.promise
    return new Response(null, { status: 204 })
  })
  const { db, fixture, worker } = publisher
  const { create, digests } = sourceTools(publisher)
  const note = await create('digest-cache/access.md', 'A real note under the current source grant.')
  const rows = await digests([note.id])
  assert.equal(rows.records[0].body_digest, digest(note))
  assert.equal((await cacheEntry(db, note.id)).body_digest, null)

  const request = worker.fetch('https://memory.test/mcp', {
    method: 'POST', headers: { Authorization: 'Bearer ' + fixture.clients.reader.token,
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: 1, params: { name: 'check_memory_revisions', arguments: {
      space_id: fixture.space, record_ids: [note.id], include_cursor: true, include_body_digests: true, known_revisions: [],
    } } }),
  }).then(async (response) => ({ response, body: await response.text() }))
  try {
    await Promise.race([waiting.promise, request.then(() => { throw new Error('The grant was not held through cache maintenance.') })])
    assert.equal((await db.prepare('UPDATE connections SET revoked_at = ? WHERE id = ?')
      .bind(new Date().toISOString(), fixture.clients.reader.id).run()).meta.changes, 1)
  } finally {
    release.resolve()
  }
  const { response, body } = await request
  const text = response.headers.get('Content-Type')?.includes('text/event-stream')
    ? body.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : body
  const envelope = JSON.parse(text)
  assert.equal(envelope.result?.isError, true)
  assert.equal(envelope.result?.structuredContent?.records, undefined)
  assert.ok(!body.includes(digest(note)))
  assert.ok(!body.includes(note.markdown))
})
