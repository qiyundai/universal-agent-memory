import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readArray } from './datasets.mjs'
import { TurnIndex, searchIndex } from './turn-index.mjs'
import { prepareHistory } from './stage-audit.mjs'
import { limits, packTurns, rankConversations, selectTurns } from './multistage.mjs'
import { evidenceText } from './results.mjs'

const [dataset, dir, phase, size] = process.argv.slice(2)
assert.ok(dataset && dir, 'Provide dataset and new result directory')
const count = Number(size)
const file = name => join(dir, name)
const save = (name, data) => writeFileSync(file(name), JSON.stringify(data), { flag: 'wx' })
const load = name => JSON.parse(readFileSync(file(name), 'utf8'))
const hash = value => createHash('sha256').update(value).digest('hex')
const peak = () => process.resourceUsage().maxRSS / 1024
const cpuMs = since => {
  const used = process.cpuUsage(since)
  return (used.user + used.system) / 1000
}
const database = file(size + '.sqlite')
const sample = values => {
  const sorted = values.toSorted((a,b) => a-b)
  const q = p => sorted[Math.ceil(p * sorted.length) - 1]
  return { p50: q(0.5), p95: q(0.95), p99: q(0.99), mean: values.reduce((a,b) => a+b,0) / sorted.length }
}
const render = packed => evidenceText(packed.flatMap(t => t.pieces))

async function prepare() {
  mkdirSync(dir)
  const questions = []
  const sessions = new Map()
  for await (const raw of readArray(dataset)) {
    questions.push(raw.question)
    raw.haystack_sessions.forEach((session,i) => {
      if (!/^(sharegpt|ultrachat)_/.test(raw.haystack_session_ids[i])) return
      const turns = session.map(({ role, content }) => ({ role, content }))
      sessions.set(hash(JSON.stringify(turns)), turns)
    })
  }
  assert.equal(questions.length,500)
  const keys = [...sessions.keys()].sort().slice(0,5048)
  assert.equal(keys.length,5048)
  save('questions.json', questions)
  for (let i=0; i<keys.length; i+=100) {
    const group = keys.slice(i, i+100)
    const { history } = prepareHistory({
      haystack_sessions: group.map(key => sessions.get(key)), haystack_dates: group.map(() => '2020/01/01 (Wed) 12:00'),
      haystack_session_ids: group, answer_session_ids: [],
    })
    for (const s of history) {
      s.sequence += i
      for (const turn of s.turns) {
        turn.sequence = s.sequence
        for (const p of turn.pieces) {
          p.source = p.source.replace(/^conversation-\d+/, 'conversation-' + s.sequence)
          p.title = p.title.replace(/^Conversation \d+/, 'Conversation ' + s.sequence)
        }
      }
    }
    save('chunk-' + i + '.json',history)
  }
}

function* chunks() {
  for (let i=0; i<count; i+=100) yield load('chunk-' + i + '.json').slice(0,count-i)
}

function build() {
  const db = new TurnIndex(database)
  let rawBytes = 0
  let elapsed = 0
  let cpu = 0
  for (const group of chunks()) {
    for (const session of group) {
      for (const turn of session.turns) rawBytes += Buffer.byteLength(turn.role + ': ' + turn.content)
    }
    const since = process.cpuUsage()
    const start = performance.now()
    db.update(group)
    elapsed += performance.now() - start
    cpu += cpuMs(since)
  }
  const totals = db.stats.get()
  assert.equal(totals.sessions,count)
  db.close()
  save(size + '-build.json', { elapsed, cpu, rawBytes, disk: statSync(database).size, totals, peakMiB: peak() })
}

function query() {
  const questions = load('questions.json')
  const rssBefore = process.memoryUsage.rss()
  const db = new TurnIndex(database)
  const plan = db.db.prepare('EXPLAIN QUERY PLAN ' + db.lookup.sourceSQL).all('["music"]')
  assert.ok(plan.some(row => /SEARCH postings USING PRIMARY KEY/.test(row.detail)))
  const run = q => {
    const start = performance.now()
    const { packed, rows, matched, bodyBytes, candidates } = searchIndex(q, [{ index: db }])
    const text = render(packed)
    const ms = performance.now() - start
    return { ms, rows, matched, bodyBytes, bodies: candidates.length, digest: hash(text) }
  }
  const first = run(questions[0])
  questions.slice(-10).forEach(run)
  const since = process.cpuUsage()
  const results = questions.map(run)
  const cpu = cpuMs(since) / questions.length
  db.close()
  const stats = Object.fromEntries(['ms','rows','bodyBytes','matched','bodies'].map(k => [k,sample(results.map(r => r[k]))]))
  if (phase === 'constrained') {
    const expected = load(size + '-index.json').results
    assert.deepEqual(results.map(r => r.digest), expected.map(r => r.digest))
  }
  const suffix = phase === 'constrained' ? '-constrained.json' : '-index.json'
  save(size + suffix, { stats, first, cpu, peakMiB: peak(), rssBeforeMiB: rssBefore/2**20, results, plan, args: process.execArgv })
}

function scan() {
  const expected = load(size + '-index.json').results
  const questions = load('questions.json')
  const history = [...chunks()].flat()
  const times = []
  const since = process.cpuUsage()
  for (let i=0; i<questions.length; i+=20) {
    const start = performance.now()
    const candidates = rankConversations(questions[i], history).filter(s => s.score > 0).slice(0,limits.conversations)
    const text = render(packTurns(selectTurns(candidates,Infinity)))
    times.push(performance.now() - start)
    assert.equal(hash(text),expected[i].digest)
  }
  save(size + '-scan.json', { ms: sample(times), count: times.length, peakMiB: peak(), cpu: cpuMs(since)/times.length })
}

if (phase === 'build') build()
else if (phase === 'query' || phase === 'constrained') query()
else if (phase === 'scan') scan()
else {
  await prepare()
  const summary = { cpu: cpus()[0].model, platform: process.platform, node: process.version, tiers: [] }
  for (const n of [48,248,1048,5048]) {
    for (const step of ['build','query','scan']) {
      const result = spawnSync(process.execPath,[fileURLToPath(import.meta.url),dataset,dir,step,String(n)],{ stdio: 'inherit', windowsHide: true })
      assert.equal(result.status,0,step + ' failed')
    }
    const { results, ...indexed } = load(n + '-index.json')
    const tier = { n, build: load(n + '-build.json'), indexed, scan: load(n + '-scan.json') }
    summary.tiers.push(tier)
    console.log(n, indexed.stats.ms, tier.scan.ms.p50)
  }
  save('profile.json',summary)
}
