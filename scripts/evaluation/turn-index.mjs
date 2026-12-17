import { DatabaseSync } from 'node:sqlite'
import { allocateEvidence, byScore, indexedWord, limits, queryFeatures, scorer, words } from './multistage.mjs'

function encode({ sequence, turns }) {
  const postings = new Map()
  let lengths = 0
  const body = turns.map(({ role, content, position, pieces }, i) => {
    if (position !== i + 1) throw new Error('Expected contiguous turn positions')
    const tokens = words(content)
    lengths += tokens.length
    let ordinal = 0
    for (const token of tokens) {
      const key = indexedWord(token)
      if (!key) continue
      if (!postings.has(key)) postings.set(key, [])
      const list = postings.get(key)
      if (list.at(-1)?.[0] !== position) list.push([position, role, tokens.length, []])
      list.at(-1)[3].push(ordinal++, token)
    }
    return { sequence, position, role, pieces }
  })
  return { postings, lengths, body: JSON.stringify(body) }
}

export class TurnIndex {
  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS sessions(sequence INTEGER PRIMARY KEY, turns INTEGER, lengths INTEGER, body TEXT);
      CREATE TABLE IF NOT EXISTS totals(id INTEGER PRIMARY KEY, sessions INTEGER, turns INTEGER, lengths INTEGER);
      INSERT OR IGNORE INTO totals VALUES(1, 0, 0, 0);
      CREATE TRIGGER IF NOT EXISTS added AFTER INSERT ON sessions BEGIN
        UPDATE totals SET sessions=sessions+1, turns=turns+new.turns, lengths=lengths+new.lengths;
      END;
      CREATE TRIGGER IF NOT EXISTS removed AFTER DELETE ON sessions BEGIN
        UPDATE totals SET sessions=sessions-1, turns=turns-old.turns, lengths=lengths-old.lengths;
      END;
      CREATE TABLE IF NOT EXISTS postings(
        term TEXT, sequence INTEGER REFERENCES sessions(sequence) ON DELETE CASCADE, hits TEXT,
        PRIMARY KEY(term, sequence)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS by_session ON postings(sequence);
    `)
    const sql = text => this.db.prepare(text)
    this.remove = sql('DELETE FROM sessions WHERE sequence=?')
    this.write = sql('INSERT INTO sessions VALUES(?,?,?,?)')
    this.post = sql('INSERT INTO postings VALUES(?,?,?)')
    this.stats = sql('SELECT sessions, turns, lengths FROM totals WHERE id=1')
    this.metadata = sql('SELECT sequence, turns, lengths FROM sessions WHERE sequence IN (SELECT value FROM json_each(?))')
    this.lookup = sql('SELECT term,sequence,hits,json_array_length(hits) AS frequency FROM postings WHERE term IN (SELECT value FROM json_each(?))')
    this.body = sql('SELECT body FROM sessions WHERE sequence=?')
  }

  update(history, deleted = []) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const sequence of deleted) this.remove.run(sequence)
      for (const session of history) {
        if (!Number.isSafeInteger(session.sequence)) throw new Error('Invalid sequence')
        const { postings, lengths, body } = encode(session)
        this.remove.run(session.sequence)
        this.write.run(session.sequence, session.turns.length, lengths, body)
        for (const [term, hits] of postings) this.post.run(term, session.sequence, JSON.stringify(hits))
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  close() {
    this.db.close()
  }
}

function matchesFor({ position, role, length, tokens }, { terms, phrases }) {
  const matches = new Map()
  const pairs = new Set()
  let last
  for (const [offset, token, key] of tokens.sort((a, b) => a[0] - b[0])) {
    matches.set(key, (matches.get(key) ?? 0) + (terms.has(token) ? 1 : 0.7))
    if (last?.offset === offset - 1 && phrases.has(last.key + ' ' + key)) pairs.add(last.key + ' ' + key)
    last = { offset, key }
  }
  return { position, role, length, matches, pairs: pairs.size }
}

export function searchIndex(question, shards, policy = 'global') {
  if (new Set(shards.map(s => s.index)).size !== shards.length) throw new Error('Overlapping index shards')
  const active = []
  try {
    for (const { index } of shards) {
      index.db.exec('BEGIN')
      active.push(index)
    }
    return searchSnapshot(question, shards, policy)
  } finally {
    for (const index of active) index.db.exec('ROLLBACK')
  }
}

function scoreSession(sequence, postings, query, score) {
  const byPosition = new Map()
  for (const { term, hits } of postings) {
    for (const [position, role, length, items] of JSON.parse(hits)) {
      if (!byPosition.has(position)) byPosition.set(position, { position, role, length, tokens: [] })
      const { tokens } = byPosition.get(position)
      for (let i = 0; i < items.length; i += 2) tokens.push([items[i], items[i + 1], term])
    }
  }
  const turns = [...byPosition.values()].sort((a, b) => a.position - b.position).map(hit => matchesFor(hit, query))
  return score({ sequence, turns, keys: new Set(turns.flatMap(t => [...t.matches.keys()])) })
}

function searchSnapshot(question, shards, policy) {
  const query = queryFeatures(question)
  const terms = JSON.stringify([...query.roots])
  const totals = { sessions: 0, turns: 0, lengths: 0 }
  const hits = new Map()
  const sessionFrequency = new Map()
  const turnFrequency = new Map()
  let rows = 0
  for (const { index, exclude = new Set() } of shards) {
    const stats = index.stats.get()
    for (const key of Object.keys(totals)) totals[key] += stats[key]
    if (exclude.size) {
      for (const meta of index.metadata.all(JSON.stringify([...exclude]))) {
        totals.sessions--
        totals.turns -= meta.turns
        totals.lengths -= meta.lengths
      }
    }
    for (const row of index.lookup.iterate(terms)) {
      rows++
      if (exclude.has(row.sequence)) continue
      if (!hits.has(row.sequence)) hits.set(row.sequence, { index, postings: [] })
      const source = hits.get(row.sequence)
      if (source.index !== index) throw new Error('Overlapping sequence numbers')
      sessionFrequency.set(row.term, (sessionFrequency.get(row.term) ?? 0) + 1)
      turnFrequency.set(row.term, (turnFrequency.get(row.term) ?? 0) + row.frequency)
      source.postings.push({ term: row.term, hits: row.hits })
    }
  }
  const score = scorer(query.roots, totals, sessionFrequency, turnFrequency)
  const best = []
  for (const [sequence, { postings }] of hits) {
    const candidate = scoreSession(sequence, postings, query, score)
    if (best.length === limits.conversations && byScore(candidate, best.at(-1)) >= 0) continue
    best.push(candidate)
    best.sort(byScore)
    if (best.length > limits.conversations) best.pop()
  }
  let bodyBytes = 0
  const candidates = best.map(({ sequence, score, turns }) => {
    const scores = new Map(turns.map(t => [t.position, t]))
    const { body } = hits.get(sequence).index.body.get(sequence)
    bodyBytes += Buffer.byteLength(body)
    return { sequence, score, turns: JSON.parse(body).map(t => ({
      ...t, ...(scores.get(t.position) ?? { local: 0, matches: new Map() }),
    })) }
  })
  const packed = allocateEvidence(question, candidates, policy)
  return { packed, candidates: best.map(s => s.sequence), totals, rows, bodyBytes, matched: hits.size }
}
