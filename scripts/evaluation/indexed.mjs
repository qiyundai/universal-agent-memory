import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readArray } from './datasets.mjs'
import { prepareHistory } from './stage-audit.mjs'
import { parseArgs } from 'node:util'
import { allocateEvidence, fits, evidenceCost, limits, rankConversations } from './multistage.mjs'
import { evidenceText } from './results.mjs'
import { TurnIndex, searchIndex } from './turn-index.mjs'

const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  'verify-scan': { type: 'boolean' }, adaptive: { type: 'boolean' },
} })
const [dataset, control, output] = positionals
const mode = values['verify-scan']
const policy = values.adaptive ? 'adaptive' : 'global'
assert.ok(dataset && control && output, 'Provide dataset, archived reader directory and output prefix')
const load = async file => JSON.parse(await readFile(file, 'utf8'))
const natural = Array.from({ length: 500 }, (_, i) => i + 1)
const order = control === '-' ? natural : await load(join(control, 'order.json'))
assert.deepEqual(order.toSorted((a,b) => a-b), natural)
const hash = value => createHash('sha256').update(value).digest('hex')
const identity = turns => hash(JSON.stringify(turns.map(t => [t.role, t.content])))
const checksum = hash(await readFile(dataset))
assert.equal(checksum, 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442')
const pool = new Map()
const blocked = new Set()
for await (const raw of readArray(dataset)) {
  raw.haystack_sessions.forEach((session, i) => {
    const key = identity(session)
    if (/^(sharegpt|ultrachat)_/.test(raw.haystack_session_ids[i]) && !session.some(t => t.has_answer) &&
        !raw.answer_session_ids.includes(raw.haystack_session_ids[i])) pool.set(key, session)
    else blocked.add(key)
  })
}
const spare = 62
const ids = [...pool.keys()].filter(k => !blocked.has(k)).sort().slice(0, 1000 + spare)
assert.equal(ids.length, 1000 + spare)
const dates = ids.map((_, i) => {
  const date = new Date(Date.UTC(2018, 0, 1 + i))
  return date.toISOString().slice(0,10).replaceAll('-', '/') + ' (' + date.toUTCString().slice(0,3) + ') 12:00'
})
const { history: bank } = prepareHistory({
  haystack_sessions: ids.map(k => pool.get(k)), haystack_dates: dates, haystack_session_ids: ids, answer_session_ids: [],
})
for (const s of bank) {
  const label = s.sequence + spare
  s.sequence -= ids.length + 1
  for (const t of s.turns) {
    t.sequence = s.sequence
    for (const p of t.pieces) {
      p.title = p.title.replace(/^Conversation \d+/, 'Conversation ' + label)
      p.source = p.source.replace(/^conversation-\d+/, 'conversation-' + label)
    }
  }
}
pool.clear()
const tiers = [0, 200, 1000]
const archives = new Map()
for (const size of tiers) {
  await mkdir(join(output + size, 'retrieval'), { recursive: true })
  if (!size) continue
  const index = mode ? null : new TurnIndex()
  const entries = bank.slice(0, size + spare)
  index?.update(entries)
  archives.set(size, { index, entries })
}

const times = new Map(tiers.map(size => [size, []]))
let index = 0
for await (const raw of readArray(dataset)) {
  const n = order.indexOf(++index) + 1
  const previous = control === '-' ? null : await load(join(control, 'retrieval', n + '.json'))
  if (previous) {
    assert.deepEqual([previous.id, previous.index, previous.asOf, previous.question],
      [raw.question_id, index, raw.question_date, raw.question])
  }
  let original = values.adaptive ? undefined : previous?.text
  const { history, gold, marked } = prepareHistory(raw)
  assert.ok(history.length <= spare && dates.at(-1) < raw.haystack_dates.toSorted()[0])
  const existing = new Set(history.map(s => identity(s.turns)))
  const current = mode ? null : new TurnIndex()
  const build = performance.now()
  current?.update(history)
  const buildMs = performance.now() - build
  const fullyMarked = [...gold].every(s => [...marked].some(key => key.startsWith(s + '.')))
  for (const size of tiers) {
    const shards = [{ index: current }]
    const expanded = []
    if (size) {
      const { index: archive, entries } = archives.get(size)
      let included = 0
      const exclude = new Set()
      for (const [i, entry] of entries.entries()) {
        if (existing.has(ids[i]) || included === size) exclude.add(entry.sequence)
        else {
          included++
          if (mode) expanded.push(entry)
        }
      }
      assert.equal(included, size)
      shards.push({ index: archive, exclude })
    }
    const target = join(output + size, 'retrieval', n + '.json')
    if (mode) {
      const expected = await load(target)
      const corpus = expanded.concat(history)
      const start = performance.now()
      const candidates = rankConversations(raw.question, corpus).filter(s => s.score > 0).slice(0, limits.conversations)
      assert.equal(expected.policy ?? 'global', policy)
      const packed = allocateEvidence(raw.question, candidates, policy)
      const evidence = packed.flatMap(t => t.pieces)
      const text = evidenceText(evidence)
      const ms = performance.now() - start
      assert.deepEqual(candidates.map(s => s.sequence), expected.candidates)
      assert.deepEqual(evidence, expected.evidence)
      assert.equal(text, expected.text)
      times.get(size).push({ index, n, ms })
      continue
    }
    const start = performance.now()
    const { packed, candidates, totals, rows, bodyBytes, matched } = searchIndex(raw.question, shards, policy)
    const evidence = packed.flatMap(t => t.pieces)
    const text = evidenceText(evidence)
    const ms = performance.now() - start
    assert.equal(totals.sessions, history.length + size)
    assert.ok(fits(evidence))
    if (!size) {
      original ??= text
      assert.ok(text === original, 'Index parity failed at ' + index)
    }
    const selected = new Set(packed.map(t => t.sequence))
    const keys = new Set(packed.map(t => t.sequence + '.' + t.position))
    const data = { policy, n, index, id: raw.question_id, question: raw.question, asOf: raw.question_date,
      text, evidence, totals, rows, bodyBytes, matched, candidates, ms, buildMs, ...evidenceCost(evidence),
      addedExcerpts: packed.filter(t => t.sequence < 0).flatMap(t => t.pieces).length,
      same: original === text, complete: fullyMarked ? [...marked].every(key => keys.has(key)) : null,
      sources: [...gold].every(id => selected.has(id)), shortlisted: [...gold].every(id => candidates.includes(id)) }
    await writeFile(target, JSON.stringify(data), { flag: 'wx' })
  }
  current?.close()
  if (index % 50 === 0) console.log('Verified', index)
}
assert.equal(index, 500)
for (const { index } of archives.values()) index?.close()
if (mode) {
  for (const [size, data] of times) await writeFile(join(output + size,'scan.json'), JSON.stringify(data))
} else {
  for (const size of tiers) {
    await writeFile(join(output + size,'manifest.json'), JSON.stringify({
      policy, checksum, extra: size, pool: ids.slice(0, size ? size + spare : 0), count: index, node: process.version,
    }))
  }
}
