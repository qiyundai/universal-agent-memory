import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'

import { memoryBundle } from '../bundle.mjs'
import { fixtureSql, makeFixture } from '../fixture.mjs'
import { canaries, spaces } from './fixture.mjs'

export async function openWorker(bundle, migrations, events, { hybrid = false, embed, bulk = false } = {}) {
  const fixture = makeFixture()
  const modules = memoryBundle(bundle)
  if (hybrid) modules.modules.unshift({
    type: 'ESModule', path: join(modules.modulesRoot, 'evaluation-worker.js'),
    contents: await readFile(new URL('./worker-bindings.mjs', import.meta.url), 'utf8'),
  })
  const emulator = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1', cf: false, telemetry: { enabled: false },
    workers: [{
      name: 'memory', ...modules,
      compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
      d1Databases: ['DB'], bindings: { TRIAL_MODE: 'enabled', ...(hybrid && { UAM_PILOT_VAULTS: fixture.vault }) },
      ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: bulk ? 100_000 : 1000, period: 60 } } },
      ...(embed && { serviceBindings: { EVALUATION_EMBEDDINGS: async (request) => Response.json({ data: await embed(await request.json()) }) } }),
    }],
  }))
  try {
    const db = await emulator.getD1Database('DB', 'memory')
    const worker = await emulator.getWorker('memory')
    for (const entry of (await readdir(migrations)).filter((file) => file.endsWith('.sql')).sort()) {
      const sql = await readFile(join(migrations, entry), 'utf8')
      await db.batch(sql.trim().split(/\r?\n\s*\r?\n/).map((statement) => db.prepare(statement)))
    }
    await db.batch(fixtureSql(fixture).trim().split(/;\n/).map((statement) => db.prepare(statement)))
    await db.prepare('DELETE FROM records WHERE id IN (?, ?, ?)').bind(fixture.stateId, fixture.privateId, fixture.otherId).run()
    let sequence = 0
    const call = async (role, name, args) => {
      const id = ++sequence
      const reply = await worker.fetch('https://memory.test/mcp', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${fixture.clients[role].token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
      })
      assert.equal(reply.status, 200, `MCP HTTP failure for ${name}`)
      const body = await reply.text()
      const event = reply.headers.get('Content-Type')?.includes('text/event-stream')
        ? body.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : body
      const response = JSON.parse(event)
      assert.equal(response.id, id)
      assert.ok(response.result?.structuredContent, `Missing MCP result for ${name}: ${response.error?.code ?? 'unknown'}`)
      return response.result.structuredContent
    }
    const scopes = {
      [spaces.team]: { role: 'owner', id: fixture.space },
      [spaces.personal]: { role: 'outsider', id: fixture.privateSpace },
      [spaces.outsiders]: { role: 'secondOwner', id: fixture.otherSpace },
    }
    const records = new Map()
    for (const { source, space, title, markdown } of events) {
      const key = `${space}:${source}`
      const previous = records.get(key)
      const { role, id } = scopes[space]
      const record = previous
        ? await call(role, 'update_memory', { record_id: previous.id, expected_revision: previous.revision, patch: { title, markdown } })
        : await call(role, 'create_memory', { space_id: id, path: source, type: 'note', title, markdown })
      assert.equal(record.path, source, `Failed to seed ${source}: ${record.code ?? 'unknown'}`)
      records.set(key, record)
    }
    if (hybrid) {
      const ticks = Math.max(5, Math.ceil(records.size / 5) + 4)
      const readiness = db.prepare(`SELECT backfill_done AND NOT EXISTS (
        SELECT 1 FROM evidence_index_jobs WHERE space_id = ?1
      ) AND NOT EXISTS (
        SELECT 1 FROM evidence_passages p JOIN records r
          ON r.id = p.record_id AND r.space_id = p.space_id AND r.revision = p.revision
        WHERE p.space_id = ?1 AND p.materialized_at IS NULL AND r.status NOT IN ('archived', 'superseded')
      ) AS ready FROM evidence_index_spaces WHERE space_id = ?1`).bind(fixture.space)
      let ready = false
      for (let tick = 0; tick < ticks; tick++) {
        assert.equal((await worker.fetch('https://memory.test/__evaluation__/index', { method: 'POST' })).status, 204)
        ready = Boolean(await readiness.first('ready'))
        if (ready) break
      }
      assert.ok(ready, 'Hybrid evaluation index did not finish')
    }
    return { call, space: fixture.space, scopes, records, close: () => emulator.dispose() }
  } catch (error) {
    await emulator.dispose()
    throw error
  }
}

export async function retrieve(worker, kind, item, limit, budget) {
  const tool = async (name, values) => {
    tools.push(name)
    const result = await worker.call('reader', name, values)
    assert.ok(!result.code, `${name} failed with ${result.code}`)
    const payload = JSON.stringify(result)
    assert.ok(!canaries.some((canary) => payload.includes(canary)), 'Unauthorized canary in tool output')
    return result
  }
  const tools = []
  const args = { space_id: worker.space, query: item.query, limit }
  if (kind === 'stable-lexical' || kind === 'stable-graph') {
    const result = await tool('search_memory', { ...args, include_related: kind === 'stable-graph' })
    const evidence = []
    for (const record of [...result.records, ...result.related].slice(0, limit)) {
      const { path, revision, title, markdown } = await tool('read_memory', { record_id: record.id, revision: record.revision })
      evidence.push({ source: path, revision, title, text: markdown })
    }
    return { evidence, tools }
  }
  const result = await tool('search_evidence', {
    ...args, include_related: kind.endsWith('graph'), token_budget: budget, mode: kind.includes('hybrid') ? 'hybrid' : 'lexical',
    ...(kind === 'uam-dialogue-graph' && { limit: 2 * limit, supporting_turns: true }),
    ...(kind === 'uam-second-pass-graph' && { limit: 2 * limit, second_pass: true }),
    ...(kind === 'uam-protected-graph' && { limit: 2 * limit, second_pass: 'protected' }),
    ...(kind === 'uam-broader-graph' && { limit: 2 * limit, second_pass: 'protected', broaden_sources: true }),
    ...(kind === 'uam-selective-graph' && { limit: 2 * limit, second_pass: 'protected', broaden_sources: 'selective' }),
  })
  assert.ok(Array.isArray(result.evidence), 'Missing evidence array from search_evidence')
  assert.ok(Number.isFinite(result.estimated_tokens) && result.estimated_tokens <= budget, 'Worker exceeded evidence budget')
  const evidence = result.evidence.map(({ path, revision, title, excerpt, start, end }) => ({
    source: path, revision, title, text: excerpt, start, end,
  }))
  return { evidence, tools, actualMode: result.mode, ...(kind === 'uam-selective-graph' && { expanded: result.expanded_sources }) }
}

export async function checkIsolation(worker, candidate) {
  for (const space of [spaces.personal, spaces.outsiders]) {
    const { id } = worker.scopes[space]
    const note = [...worker.records.entries()].find(([key]) => key.startsWith(`${space}:`))?.[1]
    assert.ok(note, 'Missing isolation fixture record')
    const calls = [
      ['search_memory', { space_id: id, query: note.title }],
      ['read_file', { space_id: id, path: note.path }],
      ['read_memory', { record_id: note.id, revision: 1 }],
      ['get_related_memory', { record_id: note.id }],
      ['list_files', { space_id: id }],
    ]
    if (candidate) calls.push(['search_evidence', { space_id: id, query: note.title, mode: 'lexical', limit: 5, token_budget: 512 }])
    for (const [tool, args] of calls) {
      assert.equal((await worker.call('reader', tool, args)).code, 'not_found', `${tool} disclosed a private fixture`)
    }
  }
  const note = worker.records.get(`${spaces.team}:launch.md`)
  assert.equal((await worker.call('reader', 'update_memory', {
    record_id: note.id, expected_revision: note.revision, patch: { markdown: 'Forbidden update' },
  })).code, 'read_only')
}
