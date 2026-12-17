import assert from 'node:assert/strict'
import { longMemConversations } from './datasets.mjs'
import { chronological, evidenceCost, fits, packTurns, queryTerms, retrieveStages, selectTurns, words } from './multistage.mjs'

function splitTurn(notes, text, offset) {
  let base = 0
  const pieces = []
  for (const { markdown, source, title, revision } of notes) {
    const start = Math.max(offset - base, 0)
    const end = Math.min(offset + text.length - base, markdown.length)
    if (start < end) pieces.push({ source, title, revision, start, end, text: markdown.slice(start, end) })
    base += markdown.length
  }
  assert.equal(pieces.map(p => p.text).join(''), text)
  return pieces
}

export function prepareHistory(raw) {
  const required = new Set(raw.answer_session_ids)
  const gold = new Set()
  const marked = new Set()
  const notes = new Map()
  const history = longMemConversations(raw).map(({ sequence, session, notes: parts, sourceId }) => {
    if (required.has(sourceId)) gold.add(sequence)
    for (const part of parts) notes.set(part.source, { ...part, sequence })
    let offset = 0
    const turns = session.map(({ role, content, has_answer }, index) => {
      const position = index + 1
      const key = sequence + '.' + position
      if (has_answer && required.has(sourceId)) marked.add(key)
      const text = role + ': ' + content
      const pieces = splitTurn(parts, text, offset)
      offset += text.length + 2
      return { key, sequence, position, role, content, pieces }
    })
    return { sequence, turns }
  })
  assert.equal(gold.size, required.size)
  return { history, gold, marked, notes }
}

export function oracleTurns(question, { history, gold, marked }) {
  const terms = queryTerms(question)
  const selected = []
  const fallback = []
  for (const session of history) {
    if (!gold.has(session.sequence)) continue
    const labels = session.turns.filter(t => marked.has(t.key))
    if (labels.length) selected.push(...labels)
    else {
      const options = session.turns.filter(t => t.role === 'user').map(turn => ({
        turn, score: new Set(words(turn.content).filter(w => terms.has(w))).size,
      }))
      fallback.push(options.sort((a, b) => b.score - a.score || a.turn.position - b.turn.position))
    }
  }
  assert.ok(fits(pieces(selected)), 'Marked turns exceed the oracle budget')
  while (fallback.some(group => group.length)) {
    for (const group of fallback) {
      const candidate = group.shift()
      if (candidate && fits(pieces([...selected, candidate.turn]))) selected.push(candidate.turn)
    }
  }
  assert.deepEqual(new Set(selected.map(t => t.sequence)), gold)
  return chronological(selected)
}

const pieces = turns => turns.flatMap(turn => turn.pieces)
const ids = turns => new Set(turns.map(t => t.key))
const sessions = entries => new Set(entries.map(item => item.sequence))
const intersect = (left, right) => [...left].filter(value => right.has(value)).length

function coverage(context, sources, keys) {
  const { gold, marked, fullyMarked } = context
  const hits = intersect(gold, sources)
  const turns = intersect(marked, keys)
  return { sources: sources.size, hits, all: hits === gold.size, turns, complete: fullyMarked ? turns === marked.size : null }
}

function measurePieces(context, excerpts) {
  const { notes, requiredTurns, userLabels } = context
  assert.ok(fits(excerpts), 'Evidence budget exceeded')
  const sources = new Set()
  for (const p of excerpts) {
    const note = notes.get(p.source)
    assert.equal(p.title, note.title)
    assert.equal(p.revision, note.revision)
    assert.ok(p.start >= 0 && p.end <= note.markdown.length && p.start < p.end)
    assert.equal(note.markdown.slice(p.start, p.end), p.text)
    sources.add(note.sequence)
  }
  const visible = requiredTurns.filter(t => t.pieces.every(p => excerpts.some(q =>
    q.source === p.source && q.start <= p.start && q.end >= p.end)))
  const user = userLabels.every(group => group.length) ? userLabels.every(group =>
    group.some(t => excerpts.some(p => notes.get(p.source).sequence === t.sequence && p.text.includes(t.content.trim())))) : null
  return { ...coverage(context, sources, ids(visible)), user, excerpts: excerpts.length, ...evidenceCost(excerpts) }
}

export function auditCase(raw, baseline) {
  const data = prepareHistory(raw)
  const { history, gold, marked } = data
  const { ranked, candidates, selected, packed } = retrieveStages(raw.question, history)
  const required = history.filter(s => gold.has(s.sequence))
  const labels = required.map(s => s.turns.filter(t => marked.has(t.key)))
  const requiredTurns = labels.flat()
  const userLabels = labels.map(group => group.filter(t => t.role === 'user' && t.content.trim()))
  const fullyMarked = labels.every(group => group.length)
  const context = { ...data, requiredTurns, userLabels, fullyMarked }
  const measure = turns => coverage(context, sessions(turns), ids(turns))
  const final = turns => measurePieces(context, pieces(turns))
  const perfectConversations = ranked.filter(s => gold.has(s.sequence))
  const selectedFromGold = selectTurns(perfectConversations)
  const oracle = oracleTurns(raw.question, data)
  const candidateSources = sessions(candidates)
  const oracleFromCandidates = oracle.filter(turn => candidateSources.has(turn.sequence))
  const selectedKeys = ids(selected)
  const packedKeys = ids(packed)
  const packDepth = depth => final(packTurns(selectTurns(candidates, depth)))
  const packedAll = packTurns(selectTurns(candidates, Infinity))
  const top = limit => measure(candidates.slice(0, limit).flatMap(s => s.turns))
  const metrics = {
    top1: top(1), top5: top(5), candidates: top(candidates.length),
    bestTurn: measure(selectTurns(candidates, 1)), selected: measure(selected),
    packed: final(packed), oracle: final(oracle),
    oracleFromCandidates: final(oracleFromCandidates),
    packOne: packDepth(1), packFive: packDepth(5), packAll: final(packedAll),
    goldSelection: measure(selectedFromGold), goldPacked: final(packTurns(selectedFromGold)),
    goldAllPacked: final(packTurns(selectTurns(perfectConversations, Infinity))),
    ...(baseline && { baseline: measurePieces(context, baseline) }),
  }
  assert.equal(metrics.oracle.turns, marked.size)
  assert.ok(metrics.oracle.all)
  assert.ok(metrics.packed.turns <= metrics.selected.turns && metrics.selected.turns <= metrics.candidates.turns)
  const absent = raw.question_id.endsWith('_abs')
  const failure = absent ? 'abstention' : !fullyMarked ? 'partial labels'
    : ['candidates', 'selected', 'packed'].find(key => !metrics[key].complete) ?? 'complete'
  const trace = requiredTurns.map(t => ({
    key: t.key, role: t.role, conversationRank: ranked.findIndex(s => s.sequence === t.sequence) + 1,
    shortlisted: candidateSources.has(t.sequence), selected: selectedKeys.has(t.key), packed: packedKeys.has(t.key),
  }))
  return {
    id: raw.question_id, category: raw.question_type, absent, fullyMarked, required: gold.size, marked: marked.size,
    failure, metrics, trace, candidates: candidates.map(s => s.sequence),
    selected: selected.map(t => t.key), packed: packed.map(t => t.key),
    evidence: pieces(packed), allTurnEvidence: pieces(packedAll), oracle: pieces(oracle),
  }
}
