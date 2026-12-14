import { z } from 'zod'
import { meteredSearch } from './billing'
import { recordId } from './contracts'
import { embedEvidence, encoder, passageOffsets, passageSize, pilotVaults, type EvidenceEnvironment, type Offsets } from './evidence-index'
import { entityEvidence } from './entities'
import { queryRelatedRecords } from './graph'
import { markdownPassages } from './markdown'
import { searchMatches, searchTerms, searchWords } from './search'
import { spaceVault, type Vault } from './vault'

export const evidenceInput = z.object({
  space_id: recordId,
  query: z.string().trim().min(1).max(400),
  limit: z.int().min(1).max(20).default(8),
  token_budget: z.int().min(128).max(8192).default(1024),
  include_related: z.boolean().default(true),
  supporting_turns: z.boolean().default(false).describe('For labeled transcripts, reserve up to half the results for other matching user statements from the selected notes.'),
  mode: z.enum(['lexical', 'hybrid']).default('hybrid'),
})

type Note = { id: string; path: string; revision: number; title: string; markdown: string }
type Passage = Offsets & { note: Note; score: number; exact: boolean }
type Reference = { record_id: string; revision: number; start_offset: number; end_offset: number }
type Quote = { record_id: string; path: string; revision: number; title: string; excerpt: string; start: number; end: number }
type Input = z.infer<typeof evidenceInput>

const englishStopWords = new Set('a an and are as at be by can could did do does for from had has have how i in is it its me my of on or our s she t that the their them these they this to was we were what when where which who will with would you your'.split(' '))

function evidenceTerms(query: string) {
  const words = [...new Set(searchWords(query).filter(word => !englishStopWords.has(word)))]
  if (!words.length) return searchTerms(query)
  return words.length > 24 ? [...words.slice(0, 12), ...words.slice(-12)] : words
}

function speakerLabels(markdown: string) {
  const speakers = [...markdown.matchAll(/^(?:user|assistant):[ \t]+/gimu)]
  return speakers.length > 1 || speakers[0]?.index === 0 ? speakers : []
}

function dialoguePassages(markdown: string) {
  const speakers = speakerLabels(markdown)
  if (!speakers.length) return passageOffsets(markdown).map(offset => ({ ...offset, user: false }))
  const parts = speakers.map(marker => ({ start: marker.index, user: /^user:/iu.test(marker[0]) }))
  if (parts[0]?.start) parts.unshift({ start: 0, user: false })
  return parts.flatMap(({ start, user }, index) => {
    const turn = markdown.slice(start, parts[index + 1]?.start)
    return passageOffsets(turn).map(offset => ({ start: start + offset.start, end: start + offset.end, user }))
  })
}

function key(passage: Passage) {
  return `${passage.note.id}:${passage.start}:${passage.end}`
}

function exactTitle(note: Note, query: string) {
  const normalized = searchWords(query).join(' ')
  return [note.title, note.path, note.path.replace(/\.md$/i, '')].some((value) => searchWords(value).join(' ') === normalized)
}

async function readNotes(db: D1Database, space: string, ids: string[]) {
  if (!ids.length) return []
  const { results } = await db.prepare(`
    SELECT id, path, title, revision, markdown FROM records
    WHERE space_id = ? AND status NOT IN ('archived', 'superseded')
    AND id IN (SELECT value FROM json_each(?))
  `).bind(space, JSON.stringify(ids)).all<Note>()
  return results
}

function rankedPassages(notes: Note[], terms: string[], query: string) {
  const vocabulary = new Set(terms)
  const frequency = new Map<string, number>()
  const candidates = []
  let count = 0
  let totalLength = 0
  for (const note of notes) {
    const exact = exactTitle(note, query)
    const title = searchWords(note.title)
    for (const { start, end, user } of dialoguePassages(note.markdown)) {
      const words = searchWords(note.markdown.slice(start, end))
      const length = words.length + title.length
      count++
      totalLength += length
      const hits = new Map<string, number>()
      for (const word of title) if (vocabulary.has(word)) hits.set(word, 1)
      for (const word of words) if (vocabulary.has(word)) hits.set(word, (hits.get(word) ?? 0) + 1)
      if (!hits.size && !exact) continue
      for (const word of hits.keys()) frequency.set(word, (frequency.get(word) ?? 0) + 1)
      candidates.push({ note, start, end, user, hits, length, exact })
    }
  }
  const meanLength = totalLength / count || 1
  const passages: Passage[] = []
  for (const { note, start, end, user, hits, length, exact } of candidates) {
    const normalization = 1.2 * (0.25 + 0.75 * length / meanLength)
    let score = 0
    let rare = false
    for (const [word, occurrences] of hits) {
      const df = frequency.get(word) ?? 0
      const weight = Math.log1p((count - df + 0.5) / (df + 0.5))
      score += weight * 2.2 * occurrences / (occurrences + normalization)
      if (word.length >= 4 && df * 50 <= count) rare = true
    }
    if (!exact && hits.size < Math.min(vocabulary.size, 2) && !rare) continue
    passages.push({ start, end, note, exact, score: user ? score * 1.5 : score })
  }
  return passages.sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score ||
    a.note.path.localeCompare(b.note.path) || a.start - b.start)
}

function distinctSources(passages: Passage[]) {
  const seen = new Set<string>()
  const first: Passage[] = []
  const additional: Passage[] = []
  for (const passage of passages) {
    const id = passage.note.id
    if (seen.has(id)) additional.push(passage)
    else first.push(passage)
    seen.add(id)
  }
  return [...first, ...additional]
}

async function lexical(db: D1Database, space: string, query: string, terms: string[]) {
  const indexed = await db.prepare(`
    SELECT p.record_id, p.revision, p.start_offset, p.end_offset
    FROM evidence_fts JOIN evidence_passages p ON p.rowid = evidence_fts.rowid
    JOIN records r ON r.id = p.record_id AND r.revision = p.revision
    WHERE evidence_fts MATCH ? AND p.space_id = ? AND r.space_id = p.space_id
      AND p.materialized_at IS NOT NULL AND r.status NOT IN ('archived', 'superseded')
    ORDER BY r.updated_at DESC, p.record_id, p.start_offset LIMIT 60
  `).bind(`space_id:"${space}" AND {title body}:(${terms.map((term) => `"${term}"`).join(' OR ')})`, space)
    .all<Reference>()
  const fallback = await db.prepare(`
    SELECT r.id FROM memory_fts JOIN records r ON r.rowid = memory_fts.rowid
    WHERE memory_fts MATCH ?1 AND r.space_id = ?2 AND r.status NOT IN ('archived', 'superseded')
    ORDER BY (r.title = ?3 COLLATE NOCASE OR r.path = ?3 COLLATE NOCASE) DESC, r.updated_at DESC, r.id LIMIT 60
  `).bind(`space_id:"${space}" AND {title path markdown}:(${terms.map((term) => `"${term}"`).join(' OR ')})`, space, query)
    .all<{ id: string }>()
  const ids = [...new Set([...indexed.results.map(({ record_id }) => record_id), ...fallback.results.map(({ id }) => id)])]
  return distinctSources(rankedPassages(await readNotes(db, space, ids), terms.flatMap(searchWords), query)).slice(0, 60)
}

async function semantic(db: D1Database, env: EvidenceEnvironment, space: string, query: string) {
  if (!env.UAM_EMBEDDINGS || !env.UAM_VECTORS) return null
  const ready = await db.prepare(`
    SELECT 1 FROM evidence_passages p JOIN records r ON r.id = p.record_id AND r.revision = p.revision
    WHERE p.space_id = ?1 AND r.space_id = p.space_id AND p.materialized_at IS NOT NULL
      AND r.status NOT IN ('archived', 'superseded') LIMIT 1
  `).bind(space).first()
  if (!ready) return null
  try {
    const [vector] = await embedEvidence(env, [query])
    if (!vector) return null
    const { matches } = await env.UAM_VECTORS.query(vector, { namespace: space, topK: 40 })
    const { results } = await db.prepare(`
      SELECT p.id AS passage_id, r.id, r.path, r.title, r.revision, r.markdown, p.start_offset, p.end_offset
      FROM evidence_passages p JOIN records r ON r.id = p.record_id AND r.revision = p.revision
      WHERE p.space_id = ? AND r.space_id = p.space_id AND r.status NOT IN ('archived', 'superseded')
        AND p.materialized_at IS NOT NULL AND p.id IN (SELECT value FROM json_each(?))
    `).bind(space, JSON.stringify(matches.map(({ id }) => id)))
      .all<Note & { passage_id: string; start_offset: number; end_offset: number }>()
    const rows = new Map(results.map((row) => [row.passage_id, row]))
    return matches.flatMap(({ id, score }) => {
      const note = rows.get(id)
      return note && score >= 0.44
        ? [{ note, start: note.start_offset, end: note.end_offset, score, exact: exactTitle(note, query) }] : []
    })
  } catch {
    console.warn({ event: 'uam_semantic_fallback' })
    return null
  }
}

function fuse(lexicalPassages: Passage[], semanticPassages: Passage[]) {
  const result = new Map<string, Passage>()
  for (const items of [lexicalPassages, semanticPassages]) {
    for (const [rank, passage] of items.entries()) {
      const id = key(passage)
      const previous = result.get(id)
      result.set(id, { ...passage, score: (previous?.score ?? 0) + 1 / (60 + rank + 1) })
    }
  }
  return [...result.values()].sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score ||
    a.note.id.localeCompare(b.note.id) || a.start - b.start)
}

async function secondHop(db: D1Database, space: string, sources: string[], visited: string[], terms: string[]) {
  if (!sources.length) return []
  const { results } = await db.prepare(`
    SELECT r.id AS source_id, r.path, r.markdown, l.target_id AS id, l.target_path
    FROM note_links l JOIN records r ON r.id = l.source_id AND r.space_id = l.space_id
    JOIN records target ON target.id = l.target_id AND target.space_id = l.space_id
    WHERE l.space_id = ?1 AND r.id IN (SELECT value FROM json_each(?2))
      AND target.id NOT IN (SELECT value FROM json_each(?3))
      AND r.status NOT IN ('archived', 'superseded') AND target.status NOT IN ('archived', 'superseded')
    ORDER BY r.id, l.target_path LIMIT 40
  `).bind(space, JSON.stringify(sources), JSON.stringify(visited))
    .all<{ id: string; source_id: string; path: string; markdown: string; target_path: string }>()
  const words = new Set(terms.flatMap(searchWords))
  const relevant = new Map<string, Set<string>>()
  for (const edge of results) {
    if (!relevant.has(edge.source_id)) {
      relevant.set(edge.source_id, new Set(markdownPassages(edge.markdown, edge.path)
        .filter(({ text }) => searchWords(text).some((word) => words.has(word)))
        .flatMap(({ paths }) => paths.map((path) => path.toLowerCase()))))
    }
  }
  return results.filter((edge) => relevant.get(edge.source_id)?.has(edge.target_path.toLowerCase())).slice(0, 5)
}

async function expand(db: D1Database, space: string, terms: string[], query: string, matches: Passage[]) {
  const graphTerms = terms.slice(0, 8)
  const seeds = [...new Set(matches.map(({ note }) => note.id))].slice(0, 5)
  const entityMatches = await entityEvidence(db, space, query, new Date().toISOString().slice(0, 10))
  const exact = await searchMatches(db, space, query, graphTerms, 5)
  const anchors = exact.partial ? seeds : [...new Set([...exact.records.map(({ id }) => id), ...seeds])].slice(0, 5)
  const first = await queryRelatedRecords(db, space, anchors, anchors, graphTerms)
  const visited = [...anchors, ...first.map(({ id }) => id)]
  const second = await secondHop(db, space, first.map(({ id }) => id), visited, graphTerms)
  const graphNotes = await readNotes(db, space, [...new Set([
    ...first.map(({ id }) => id), ...second.map(({ id }) => id), ...entityMatches.map(({ record_id }) => record_id),
  ])])
  const entityQuotes: Passage[] = entityMatches.flatMap((claim) => {
    const note = graphNotes.find(({ id, revision }) => id === claim.record_id && revision === claim.revision)
    if (!note) return []
    const start = note.markdown.indexOf(claim.quote)
    return start < 0 ? [] : [{ note, start, end: start + claim.quote.length, score: 1, exact: false }]
  })
  const anchorsOnly = new Set([...first, ...second].map(({ id }) => id))
  const linkedNotes = graphNotes.filter(({ id }) => anchorsOnly.has(id))
  const ranked = rankedPassages(linkedNotes, terms.flatMap(searchWords), query)
  const rankedIds = new Set(ranked.map(({ note }) => note.id))
  const remaining = linkedNotes.flatMap((note) => {
    const first = rankedIds.has(note.id) ? undefined : passageOffsets(note.markdown)[0]
    return first ? [{ ...first, note, score: 0, exact: false }] : []
  })
  const linkedPassages = [...ranked, ...remaining]
  return [...entityQuotes, ...linkedPassages]
}

function fit(passage: Passage, bytes: number): Quote | undefined {
  const { note, start } = passage
  const quote = { record_id: note.id, path: note.path, revision: note.revision, title: note.title, excerpt: '', start, end: start }
  let end = passage.end
  let low = start + 1
  let high = end
  let best: Quote | undefined
  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    end = middle - Number(/[\uDC00-\uDFFF]/.test(note.markdown[middle] ?? ''))
    const candidate = { ...quote, excerpt: note.markdown.slice(start, end), end }
    if (encoder.encode(JSON.stringify(candidate)).length <= bytes) {
      if (candidate.excerpt.trim()) best = candidate
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return best
}

function supportingTurns(quotes: Quote[], notes: Map<string, Note>, terms: string[]) {
  const vocabulary = new Set(terms)
  const matches = new Map<string, Passage[]>()
  for (const [id, primary] of Map.groupBy(quotes, quote => quote.record_id)) {
    const note = notes.get(id)
    if (!note) continue
    const labels = speakerLabels(note.markdown)
    if (!labels.length) continue
    const candidates: Passage[] = []
    for (const [index, label] of labels.entries()) {
      if (!/^user:/iu.test(label[0])) continue
      const start = label.index
      const text = note.markdown.slice(start, labels[index + 1]?.index).trimEnd()
      const end = start + text.length
      if (text.length > passageSize || primary.some(q => start < q.end && end > q.start)) continue
      const hits = new Set(searchWords(text.slice(label[0].length)).filter(word => vocabulary.has(word)))
      if (hits.size) candidates.push({ note, start, end, score: hits.size, exact: false })
    }
    matches.set(id, candidates)
  }
  if (!matches.size) return null
  return quotes.flatMap(quote => {
    const candidates = matches.get(quote.record_id) ?? []
    return candidates.sort((a, b) => b.score - a.score ||
      Math.abs(a.start - quote.start) - Math.abs(b.start - quote.start) || a.start - b.start).slice(0, 1)
  }).sort((a, b) => b.score - a.score)
}

function addContext(quotes: Quote[], notes: Map<string, Note>, remaining: number) {
  for (const [index, quote] of quotes.entries()) {
    const note = notes.get(quote.record_id)
    if (!note || note.markdown.length === quote.excerpt.length) continue
    const before = encoder.encode(JSON.stringify(quote)).length
    const allowance = Math.floor(remaining / (quotes.length - index))
    if (allowance < 1) break
    let left = 0
    let right = note.markdown.length
    for (const other of quotes) {
      if (other === quote || other.record_id !== quote.record_id) continue
      if (other.start < quote.start) left = Math.max(left, other.end)
      else right = Math.min(right, other.start)
    }
    const userTurn = /^user:[ \t]+/iu.test(quote.excerpt)
    if (userTurn) {
      const following = /^user:[ \t]+/gimu
      following.lastIndex = quote.end
      const next = following.exec(note.markdown)
      if (next) right = Math.min(right, next.index)
    }
    const availableBefore = userTurn ? 0 : Math.max(0, quote.start - left)
    const availableAfter = Math.max(0, right - quote.end)
    let low = 1
    let high = Math.min(allowance, 1080)
    let used = 0
    let best = quote
    while (low <= high) {
      const extra = Math.floor((low + high) / 2)
      const prefix = Math.min(availableBefore, Math.max(Math.floor(extra / 3), extra - availableAfter))
      let start = quote.start - prefix
      let end = quote.end + Math.min(availableAfter, extra - prefix)
      if (/[\uDC00-\uDFFF]/u.test(note.markdown[start] ?? '')) start++
      if (/[\uDC00-\uDFFF]/u.test(note.markdown[end] ?? '')) end--
      const candidate = { ...quote, start, end, excerpt: note.markdown.slice(start, end) }
      const cost = encoder.encode(JSON.stringify(candidate)).length - before
      if (cost <= allowance) {
        best = candidate
        used = cost
        low = extra + 1
      } else high = extra - 1
    }
    quotes[index] = best
    remaining -= used
  }
}

export function evidenceEnabled(vault: Vault, env: EvidenceEnvironment, trial = false) {
  return trial || vault.principal.spaces.some(({ id }) => evidenceSpaceEnabled(vault, env, id))
}

export function evidenceSpaceEnabled(vault: Vault, env: EvidenceEnvironment, space: string) {
  return pilotVaults(env).includes(spaceVault(vault.principal, space))
}

export async function searchEvidence(vault: Vault, env: EvidenceEnvironment, input: Input, trial = false) {
  const { db } = vault
  const { space_id, query, include_related, limit, token_budget, mode } = input
  await vault.assertSpaceAccess(space_id)
  const pilot = evidenceSpaceEnabled(vault, env, space_id)
  if (!pilot && !trial) return { mode: 'lexical', estimated_tokens: 0, evidence: [] }
  const terms = evidenceTerms(query)
  return meteredSearch(db, space_id, async () => {
    if (!terms.length) return { mode: 'lexical', estimated_tokens: 0, evidence: [] }
    const [lexicalPassages, semanticPassages] = await Promise.all([
      lexical(db, space_id, query, terms),
      mode === 'hybrid' && pilot ? semantic(db, env, space_id, query) : null,
    ])
    const fused = fuse(lexicalPassages, semanticPassages ?? [])
    const related = include_related ? await expand(db, space_id, terms, query, fused) : []
    const ranked = [...fused.slice(0, 2), ...related, ...fused.slice(2)]
    const latest = new Map((await readNotes(db, space_id, [...new Set(ranked.map(({ note }) => note.id))]))
      .map((note) => [note.id, note]))
    const evidence: Quote[] = []
    const usedText = new Set<string>()
    let bytes = 2
    const take = (passage: Passage, complete: boolean) => {
      if (latest.get(passage.note.id)?.revision !== passage.note.revision) return
      if (evidence.some(({ record_id, start, end }) =>
        record_id === passage.note.id && Math.min(end, passage.end) - Math.max(start, passage.start) > 30)) return
      const quote = fit(passage, token_budget * 3 - bytes - Number(evidence.length > 0))
      if (!quote || (complete && quote.end !== passage.end)) return
      const text = quote.excerpt.replace(/\s+/gu, ' ').trim()
      if (usedText.has(text)) return
      usedText.add(text)
      bytes += encoder.encode(JSON.stringify(quote)).length + Number(evidence.length > 0)
      evidence.push(quote)
    }
    const primaryLimit = input.supporting_turns ? Math.ceil(limit / 2) : limit
    const primary = ranked.values()
    for (const passage of primary) {
      take(passage, false)
      if (evidence.length >= primaryLimit) break
    }
    if (input.supporting_turns && evidence.length < limit) {
      const supporting = supportingTurns(evidence, latest, terms)
      for (const passage of supporting ?? primary) {
        take(passage, supporting !== null)
        if (evidence.length >= limit) break
      }
    }
    addContext(evidence, latest, token_budget * 3 - bytes)
    await vault.assertSpaceAccess(space_id)
    return {
      mode: semanticPassages?.length ? 'hybrid' : 'lexical',
      estimated_tokens: evidence.length ? Math.ceil(encoder.encode(JSON.stringify(evidence)).length / 3) : 0,
      evidence,
    }
  })
}
