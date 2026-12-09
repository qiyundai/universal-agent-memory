import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from './bundle.mjs'
import { fixtureSql, makeFixture } from './fixture.mjs'

const sizes = [
  { plan: 'free', notes: 5_000, spaces: 3, attachmentBytes: 1_500_000_000, historyDays: 30, searches: 3_000 },
  { plan: 'personal', notes: 50_000, spaces: 20, attachmentBytes: 10_000_000_000, historyDays: 365, searches: 30_000 },
]
const editor = 'The synthetic stockroom run has four inspection stages and one assigned lead. The serial code follows the daily watch schedule. Other entries refer to shipping and shelving, and each includes a separate maintenance checkpoint. '
const migrations = new URL('../migrations/', import.meta.url)
const trialOrigin = 'http://localhost'

function percentile(values, percentile) {
  const sorted = values.toSorted((a, b) => a - b)
  return Math.round(sorted[Math.ceil(sorted.length * percentile) - 1] * 100) / 100
}

async function testTier(size) {
  const fixture = makeFixture()
  const temp = resolve(tmpdir())
  const directory = await mkdtemp(join(temp, 'uam-pilot-load-'))
  const simulator = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1', cf: false, telemetry: { enabled: false }, resourcePersistencePath: directory,
    workers: [{
      name: 'memory', modules: true, ...memoryBundle(), compatibilityDate: '2026-12-01',
      compatibilityFlags: ['nodejs_compat'], d1Databases: ['DB'],
      bindings: { TRIAL_MODE: 'enabled', UAM_PILOT_VAULTS: fixture.vault },
      ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 120, period: 60 } } },
    }],
  }))
  let disposed = false
  try {
    const db = await simulator.getD1Database('DB', 'memory')
    for (const entry of (await readdir(migrations)).sort()) {
      const sql = await readFile(new URL(entry, migrations), 'utf8')
      await db.batch(sql.trim().split(/\r?\n\s*\r?\n/).map((statement) => db.prepare(statement)))
    }
    await db.batch(fixtureSql(fixture).trim().split(/;\n/).map((statement) => db.prepare(statement)))
    await db.batch(Array.from({ length: size.spaces - 2 }, (_, index) =>
      db.prepare('INSERT INTO spaces (id, vault_id, title) VALUES (?, ?, ?)')
        .bind(randomUUID(), fixture.vault, `Synthetic space ${index + 1}`)))
    const start = performance.now()
    for (let index = 0; index < size.notes - 2; index += 250) {
      await db.prepare(`
        WITH RECURSIVE sample(n) AS (SELECT CAST(?1 AS INTEGER) UNION ALL SELECT n+1 FROM sample WHERE n+1 < ?2)
        INSERT INTO records (id, space_id, path, title, type, status, markdown, sources,
          revision, created_at, updated_at, writer_id)
        SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2)
          || '-8' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
          ?3, 'documents/sheet-' || n || '.md', 'Inspection sheet ' || n, 'note',
          'active', 'Ticket code WAREHOUSE' || n || ' ' || ?4, '[]', 1, ?5, ?5, ?6 FROM sample
      `).bind(index, Math.min(index + 250, size.notes - 2), fixture.space, editor.repeat(3),
        fixture.now, fixture.clients.owner.id).run()
    }
    const loadMs = Math.round(performance.now() - start)
    await db.prepare('INSERT INTO vault_entitlements VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(fixture.vault, size.plan, size.attachmentBytes, size.notes, size.spaces, size.historyDays, size.searches).run()
    const access = await simulator.getWorker('memory')
    const elapsed = []
    for (let run = 0; run < 32; run++) {
      const sample = run * 31
      const requestTime = performance.now()
      const reply = await access.fetch(trialOrigin + '/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${fixture.clients.codex.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: run,
          params: { name: 'search_evidence', arguments: { space_id: fixture.space, query: `WAREHOUSE${sample}` } } }),
      })
      const raw = await reply.text()
      const payload = JSON.parse(reply.headers.get('content-type')?.includes('text/event-stream')
        ? raw.split('\n').find((line) => line.startsWith('data: ')).slice(6) : raw)
      const { evidence, mode } = payload.result.structuredContent
      assert.equal(mode, 'lexical')
      assert.equal(evidence[0].path, `documents/sheet-${sample}.md`)
      if (run > 1) elapsed.push(performance.now() - requestTime)
    }
    const bytes = await db.prepare('SELECT sum(length(CAST(markdown AS BLOB))) AS bytes FROM records WHERE space_id = ?')
      .bind(fixture.space).first('bytes')
    await simulator.dispose()
    disposed = true
    const storage = (await readdir(directory, { recursive: true, withFileTypes: true })).filter((entry) =>
      entry.isFile() && /\.sqlite(?:-wal|-shm)?$/.test(entry.name))
    assert.ok(storage.length, 'Expected local SQLite files in the dedicated persistence directory.')
    const sizes = await Promise.all(storage.map(async ({ parentPath, name }) => (await stat(join(parentPath, name))).size))
    return { plan: size.plan, indexedNotes: size.notes, spaces: size.spaces, loadMs, measuredMarkdownBytes: bytes,
      measuredDatabaseAllocatedBytes: sizes.reduce((total, count) => total + count, 0),
      search: { mode: 'local lexical fallback', warmSamples: elapsed.length, p50Ms: percentile(elapsed, 0.5),
        p95Ms: percentile(elapsed, 0.95) },
      plannedAttachmentBytes: size.attachmentBytes, remoteCost: null, remoteIndexLag: null }
  } finally {
    if (!disposed) await simulator.dispose()
    if (dirname(directory) === temp) await rm(directory, { force: true, recursive: true })
  }
}

const tiers = []
for (const size of sizes) {
  if (!process.argv[2] || process.argv[2] === size.plan) tiers.push(await testTier(size))
}
assert.ok(tiers.length, 'Choose free, personal, or omit the plan to test both tiers.')
console.log(JSON.stringify({ tiers }, null, 2))
