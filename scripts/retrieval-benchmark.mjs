import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from './bundle.mjs'
import { fixtureSql, makeFixture } from './fixture.mjs'
import { queries, records } from './retrieval-fixture.mjs'

const bundle = process.argv[2] ?? '.generated/build'
const fixture = makeFixture()
const samples = 3
const resultLimit = 10
const modes = [
  { name: 'lexical', includeRelated: false },
  { name: 'graph', includeRelated: true },
]
const emulator = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1',
  cf: false,
  telemetry: { enabled: false },
  workers: [{
    name: 'memory',
    ...memoryBundle(bundle),
    compatibilityDate: '2026-12-01',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'],
    bindings: { TRIAL_MODE: 'enabled' },
    ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 1000, period: 60 } } },
  }],
}))

let nextId = 1

function callMemory(worker, client) {
  return async (name, args) => {
    const id = nextId++
    const reply = await worker.fetch('https://memory.test/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${client.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
    })
    const body = await reply.text()
    assert.equal(reply.status, 200, body)
    const event = reply.headers.get('Content-Type')?.includes('text/event-stream')
      ? body.split('\n').find((line) => line.startsWith('data: '))?.slice(6)
      : body
    const response = JSON.parse(event)
    assert.equal(response.id, id)
    assert.equal(response.error, undefined, event)
    const result = response.result?.structuredContent
    assert.ok(result, event)
    return result
  }
}

async function setup() {
  const worker = await emulator.getWorker('memory')
  const database = await emulator.getD1Database('DB', 'memory')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const entry of (await readdir(migrations)).sort()) {
    const migration = await readFile(new URL(entry, migrations), 'utf8')
    await database.batch(migration.trim().split(/\r?\n\s*\r?\n/).map((sql) => database.prepare(sql)))
  }
  await database.batch(fixtureSql(fixture).trim().split(/;\n/).map((sql) => database.prepare(sql)))

  const actor = callMemory(worker, fixture.clients.codex)
  for (const record of records) {
    const created = await actor('create_memory', { ...record, space_id: fixture.space, type: 'note' })
    assert.equal(created.path, record.path)
  }

  return { worker, reader: callMemory(worker, fixture.clients.reader) }
}

function search(reader, query, mode, space = fixture.space) {
  return reader('search_memory', { query, space_id: space, include_related: mode.includeRelated, limit: resultLimit })
}

function percentile(values, fraction) {
  const sorted = [...values].sort((left, right) => left - right)
  return Number(sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(2))
}

function summarize(rows, latencies) {
  const relevant = rows.filter(({ relevant }) => relevant.length)
  const exact = relevant.filter(({ kind }) => kind === 'exact')
  const paraphrases = relevant.filter(({ kind }) => kind === 'paraphrase')
  const negatives = rows.filter(({ kind }) => kind === 'negative')
  const useful = rows.flatMap(({ expectedRelated = [], related }) => expectedRelated.map((path) => related.includes(path)))
  const distractors = rows.flatMap(({ excludedRelated = [], related }) => excludedRelated.map((path) => related.includes(path)))
  const mode = (pathKey, timings) => ({
    topThreeHits: relevant.filter((row) => row[pathKey].slice(0, 3).some((path) => row.relevant.includes(path))).length,
    positiveQueries: relevant.length,
    exactTopOneHits: exact.filter((row) => row.relevant.includes(row[pathKey][0])).length,
    exactQueries: exact.length,
    paraphraseTopThreeHits: paraphrases.filter((row) => row[pathKey].slice(0, 3).some((path) => row.relevant.includes(path))).length,
    paraphraseQueries: paraphrases.length,
    negativeQueriesWithHits: negatives.filter((row) => row[pathKey].length).length,
    negativeQueries: negatives.length,
    p50Ms: percentile(timings, 0.5),
    p95Ms: percentile(timings, 0.95),
  })
  return {
    lexical: mode('recordsWithoutGraph', latencies.lexical),
    graph: {
      ...mode('records', latencies.graph),
      usefulNeighbors: useful.filter(Boolean).length,
      expectedUsefulNeighbors: useful.length,
      distractingNeighbors: distractors.filter(Boolean).length,
      checkedDistractingNeighbors: distractors.length,
    },
  }
}

async function verifyIsolation(worker, reader, snapshots) {
  const outsider = callMemory(worker, fixture.clients.outsider)
  const outside = []
  for (const record of records) {
    const created = await outsider('create_memory', { ...record, space_id: fixture.privateSpace, type: 'note' })
    assert.equal(created.path, record.path)
    outside.push(created)
  }

  for (const { id, query } of queries) {
    for (const mode of modes) {
      const after = await search(reader, query, mode)
      assert.deepEqual(after, snapshots.get(id)[mode.name], `${id} changed after adding equivalent records to another space`)
    }
  }
  const [privateRecord] = outside
  assert.equal((await search(reader, 'night navigation', modes[1], fixture.privateSpace)).code, 'not_found')
  assert.equal((await reader('list_files', { space_id: fixture.privateSpace })).code, 'not_found')
  assert.equal((await reader('read_file', { space_id: fixture.privateSpace, path: privateRecord.path })).code, 'not_found')
  assert.equal((await reader('read_memory', { record_id: privateRecord.id, revision: 1 })).code, 'not_found')
  assert.equal((await reader('get_related_memory', { record_id: privateRecord.id })).code, 'not_found')
}

async function evaluate() {
  const { worker, reader } = await setup()
  const snapshots = new Map()
  const timesByCase = new Map()
  const rows = []

  for (const item of queries) {
    const results = {}
    const timings = {}
    for (const mode of modes) {
      results[mode.name] = await search(reader, item.query, mode)
      timings[mode.name] = []
    }
    for (let repetition = 0; repetition < samples; repetition++) {
      for (const mode of modes) {
        const started = performance.now()
        const result = await search(reader, item.query, mode)
        timings[mode.name].push(performance.now() - started)
        assert.deepEqual(result, results[mode.name], `${item.id} produced unstable ${mode.name} results`)
      }
    }
    snapshots.set(item.id, results)
    timesByCase.set(item.id, timings)
    const paths = (records) => records.map(({ path }) => path)
    rows.push({
      ...item,
      records: paths(results.graph.records),
      recordsWithoutGraph: paths(results.lexical.records),
      related: paths(results.graph.related),
      ...(results.graph.match_mode && { matchMode: results.graph.match_mode }),
    })
  }
  await verifyIsolation(worker, reader, snapshots)
  const timings = (cases) => ({
    lexical: cases.flatMap(({ id }) => timesByCase.get(id).lexical),
    graph: cases.flatMap(({ id }) => timesByCase.get(id).graph),
  })
  const splits = Object.fromEntries(['development', 'held-out'].map((split) => {
    const cases = rows.filter((item) => item.split === split)
    return [split, summarize(cases, timings(cases))]
  }))
  return {
    bundle,
    resultLimit,
    samplesPerMode: samples,
    isolationVerified: true,
    aggregate: summarize(rows, timings(rows)),
    splits,
    cases: rows,
  }
}

try {
  console.log(JSON.stringify(await evaluate(), null, 2))
} finally {
  await emulator.dispose()
}
