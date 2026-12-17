import { evidenceText, estimateTokens } from './results.mjs'

export const limits = { conversations: 10, turnsPerConversation: 3, excerpts: 10, tokens: 2048 }

const stop = new Set('a an and are as at be by can could did do does for from had has have how i in is it its me my of on or our s she t that the their them these they this to was we were what when where which who will with would you your'.split(' '))

export function words(text) {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
}

export function queryTerms(question) {
  return new Set(words(question).filter(word => !stop.has(word)))
}

function root(word) {
  if (word.length < 4 || !/^[a-z]+$/.test(word)) return word
  if (word.endsWith('ies')) return word.slice(0, -3) + 'y'
  if (word.endsWith('ss')) return word
  return word.replace(/(?<=.{3})(ing|ed|s)$/, '')
}

function counts(values) {
  const result = new Map()
  for (const value of values) result.set(value, (result.get(value) ?? 0) + 1)
  return result
}

function frequencyWeight(size, count) {
  return Math.log((size + 1) / (count + 0.5))
}

export function queryFeatures(question) {
  const terms = queryTerms(question)
  const roots = new Set([...terms].map(root))
  const phrases = new Set()
  const query = words(question).filter(w => terms.has(w)).map(root)
  for (let i = 1; i < query.length; i++) phrases.add(query[i - 1] + ' ' + query[i])
  return { terms, roots, phrases }
}

export function indexedWord(token) {
  return stop.has(token) ? null : root(token)
}

export function rankConversations(question, history) {
  const { terms, roots, phrases } = queryFeatures(question)
  const documents = history.map(session => {
    const turns = session.turns.map(turn => {
      const tokens = words(turn.content)
      const matches = new Map()
      const pairs = new Set()
      let previous
      for (const token of tokens) {
        if (stop.has(token)) continue
        const key = root(token)
        if (roots.has(key)) {
          matches.set(key, (matches.get(key) ?? 0) + (terms.has(token) ? 1 : 0.7))
          if (previous && phrases.has(previous + ' ' + key)) pairs.add(previous + ' ' + key)
        }
        previous = key
      }
      return { ...turn, length: tokens.length, matches, pairs: pairs.size }
    })
    return { sequence: session.sequence, turns, keys: new Set(turns.flatMap(t => [...t.matches.keys()])) }
  })
  const turns = documents.flatMap(s => s.turns)
  const lengths = turns.reduce((sum, t) => sum + t.length, 0)
  const turnFrequency = counts(turns.flatMap(t => [...t.matches.keys()]))
  const sessionFrequency = counts(documents.flatMap(s => [...s.keys]))
  const totals = { sessions: documents.length, turns: turns.length, lengths }
  return documents.map(scorer(roots, totals, sessionFrequency, turnFrequency)).sort(byScore)
}

export const byScore = (a,b) => b.score - a.score || a.sequence - b.sequence

export function scorer(roots, totals, sessionFrequency, turnFrequency) {
  const average = totals.lengths / totals.turns || 1
  const weights = new Map([...roots].map(key => [key,
    frequencyWeight(totals.sessions, sessionFrequency.get(key) ?? 0) +
    frequencyWeight(totals.turns, turnFrequency.get(key) ?? 0)]))
  return ({ sequence, turns, keys }) => {
    const scored = turns.map(turn => {
      let score = 0
      for (const [key, count] of turn.matches) {
        score += weights.get(key) * 2.2 * count / (count + 1.2 * (0.5 + 0.5 * turn.length / average))
      }
      const local = score * (turn.role === 'user' ? 1.7 : 1) * (1 + 0.2 * Math.min(3, turn.pairs))
      return { ...turn, local }
    })
    const best = scored.map(t => t.local).sort((a, b) => b - a)
    const breadth = [...keys].reduce((sum, key) => sum + weights.get(key), 0)
    const score = (best[0] ?? 0) + 0.3 * (best[1] ?? 0) + 0.4 * breadth
    return { sequence, score, turns: scored }
  }
}

export function selectTurns(sessions, depth = limits.turnsPerConversation) {
  return sessions.flatMap(({ turns, score }) => turns.map((turn, i) => {
    const previous = turns[i - 1]?.local ?? 0
    const following = turns[i + 1]?.local ?? 0
    const adjacent = turn.role === 'user' ? following : previous
    return { ...turn, score: turn.local + 0.25 * adjacent + 0.08 * score }
  }).sort((a, b) => b.score - a.score || a.position - b.position).slice(0, depth))
}

export function evidenceCost(pieces) {
  const serialized = pieces.map(p => ({
    record_id: 'x'.repeat(36), path: p.source, revision: p.revision, title: p.title,
    excerpt: p.text, start: p.start, end: p.end,
  }))
  return { packed: Buffer.byteLength(JSON.stringify(serialized)), rendered: Buffer.byteLength(evidenceText(pieces)) }
}

export function fits(pieces) {
  return pieces.length <= limits.excerpts && evidenceCost(pieces).packed <= limits.tokens * 3 &&
    estimateTokens(evidenceText(pieces)) <= limits.tokens
}

export function chronological(turns) {
  return turns.toSorted((a, b) => a.sequence - b.sequence || a.position - b.position)
}

const firstPerson = /\b(?:i|me|my|mine|we|us|our)\b/i

export function allocateEvidence(question, candidates, policy = 'global') {
  const turns = selectTurns(candidates, Infinity)
  if (policy === 'global') return packTurns(turns)
  if (policy !== 'adaptive') throw new Error('Unknown evidence allocation policy')
  const personal = firstPerson.test(question)
  const strengths = new Map(candidates.map(s => [s.sequence, { score: s.score, support: 0 }]))
  const statements = new Set()
  for (const turn of turns) {
    if (!personal || turn.role !== 'user' || !firstPerson.test(turn.pieces.map(p => p.text).join(''))) continue
    statements.add(turn)
    if (turn.local > 0) strengths.get(turn.sequence).support++
  }
  const weights = new Map()
  for (const [id, { score, support }] of strengths) {
    weights.set(id, Math.sqrt(score * (1 + Math.log1p(support))))
  }
  return packTurns(turns.map(turn => ({
    ...turn, score: turn.score * weights.get(turn.sequence) * (statements.has(turn) ? 1.5 : 1),
  })))
}

export function packTurns(turns) {
  const remaining = turns.map(turn => ({ turn, cost: evidenceCost(turn.pieces).packed - 1 }))
  const selected = []
  const represented = new Map()
  const covered = new Set()
  let slots = limits.excerpts
  let bytes = limits.tokens * 3 - 1
  while (remaining.length && slots) {
    let best = -1
    let highest = -1
    for (const [i, { turn, cost }] of remaining.entries()) {
      if (turn.pieces.length > slots || cost > bytes) continue
      const overlap = represented.get(turn.sequence) ?? 0
      const novelty = [...turn.matches.keys()].filter(key => !covered.has(key)).length
      const weight = turn.score * (1 + 0.2 * novelty) / ((1 + 0.55 * overlap) * Math.sqrt(1 + cost / 750))
      if (weight > highest) {
        best = i
        highest = weight
      }
    }
    if (best < 0) break
    const [{ turn, cost }] = remaining.splice(best, 1)
    selected.push(turn)
    slots -= turn.pieces.length
    bytes -= cost
    represented.set(turn.sequence, (represented.get(turn.sequence) ?? 0) + 1)
    for (const key of turn.matches.keys()) covered.add(key)
  }
  return chronological(selected)
}

export function retrieveStages(question, history) {
  const ranked = rankConversations(question, history)
  const candidates = ranked.filter(s => s.score > 0).slice(0, limits.conversations)
  const selected = selectTurns(candidates)
  return { ranked, candidates, selected, packed: packTurns(selected) }
}
