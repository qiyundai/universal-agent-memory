import { z } from 'zod'
import { meteredSearch } from './billing'
import { recordId } from './contracts'
import { embedEvidence, encoder, passageOffsets, pilotVaults, reserveEmbeddingInput, type EvidenceEnvironment, type Offsets } from './evidence-index'
import { entityEvidence } from './entities'
import { queryRelatedRecords } from './graph'
import { budgetLimit, managedFree, reserveHostedUsage } from './hosted-usage'
import { markdownPassages } from './markdown'
import { searchMatches, searchTerms, searchWords } from './search'
import { spaceVault, type Vault } from './vault'

export const evidenceInput = z.object({
  space_id: recordId,
  query: z.string().trim().min(1).max(400),
  limit: z.int().min(1).max(20).default(8),
  token_budget: z.int().min(128).max(8192).default(1024),
  include_related: z.boolean().default(true),
  mode: z.enum(['lexical', 'hybrid']).default('hybrid'),
})

type Note = { id: string; path: string; revision: number; title: string; markdown: string }
type Passage = Offsets & { note: Note; score: number; exact: boolean }
type Reference = { record_id: string; revision: number; start_offset: number; end_offset: number }
type Quote = { record_id: string; path: string; revision: number; title: string; excerpt: string; start: number; end: number }
type Input = z.infer<typeof evidenceInput>

const englishStopWords = new Set('a an and are as at be by can did do does for from had has have how i in is it its me of on or our s she t that the their them these they this to was we were what when where which who will with would you your'.split(' '))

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
    SELECT r.id, r.path, r.title, r.revision, r.markdown
    FROM json_each(?) AS requested CROSS JOIN records r ON r.id = requested.value
    WHERE r.space_id = ? AND r.status NOT IN ('archived', 'superseded')
  `).bind(JSON.stringify(ids), space).all<Note>()
  return results
}

function rankedPassages(notes: Note[], terms: string[], query: string) {
  const passages: Passage[] = []
  const minimumTerms = Math.min(terms.length, 2)
  for (const note of notes) {
    const exact = exactTitle(note, query)
    const title = new Set(searchWords(note.title))
    const rank = passageOffsets(note.markdown).flatMap((offsets) => {
      const words = new Set(searchWords(note.markdown.slice(offsets.start, offsets.end)))
      const matched = terms.filter((word) => words.has(word) || title.has(word)).length
      if (!exact && matched < minimumTerms) return []
      const score = terms.reduce((value, word) => value + 2 * Number(words.has(word)) + Number(title.has(word)), 0)
      return [{ ...offsets, note, score, exact }]
    })
    rank.sort((a, b) => b.score - a.score || a.start - b.start)
    passages.push(...rank.filter((passage) => passage.score > 0 || exact).slice(0, 3))
  }
  return passages.sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score ||
    a.note.id.localeCompare(b.note.id) || a.start - b.start)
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
  return rankedPassages(await readNotes(db, space, ids), terms.flatMap(searchWords), query).slice(0, 60)
}

async function semantic(db: D1Database, env: EvidenceEnvironment, space: string, query: string) {
  if (!env.UAM_EMBEDDINGS || !env.UAM_VECTORS) return null
  const limited = managedFree(env)
  const queryLimit = budgetLimit(env.UAM_VECTOR_QUERIES_PER_MONTH)
  if (limited && (!queryLimit || !budgetLimit(env.UAM_EMBEDDING_BYTES_PER_DAY))) return null
  const ready = await db.prepare(`
    SELECT 1 FROM evidence_passages p JOIN records r ON r.id = p.record_id AND r.revision = p.revision
    WHERE p.space_id = ?1 AND r.space_id = p.space_id AND p.materialized_at IS NOT NULL
      AND r.status NOT IN ('archived', 'superseded') LIMIT 1
  `).bind(space).first()
  if (!ready) return null
  try {
    const today = new Date().toISOString().slice(0, 10)
    if (limited && (!await reserveHostedUsage(db, 'vector_queries', today.slice(0, 7), 1, queryLimit)
      || !await reserveEmbeddingInput(db, env, [query], today))) return null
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
  const allTerms = searchTerms(query)
  const keywords = allTerms.filter((term) => !englishStopWords.has(searchWords(term)[0] ?? ''))
  const terms = keywords.length ? keywords : allTerms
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
      .map(({ id, revision }) => [id, revision]))
    const evidence: Quote[] = []
    const usedText = new Set<string>()
    let bytes = 2
    for (const passage of ranked) {
      if (latest.get(passage.note.id) !== passage.note.revision) continue
      if (evidence.some(({ record_id, start, end }) =>
        record_id === passage.note.id && Math.min(end, passage.end) - Math.max(start, passage.start) > 30)) continue
      const quote = fit(passage, token_budget * 3 - bytes - Number(evidence.length > 0))
      if (!quote) continue
      const text = quote.excerpt.replace(/\s+/gu, ' ').trim()
      if (usedText.has(text)) continue
      usedText.add(text)
      bytes += encoder.encode(JSON.stringify(quote)).length + Number(evidence.length > 0)
      evidence.push(quote)
      if (evidence.length >= limit) break
    }
    await vault.assertSpaceAccess(space_id)
    return {
      mode: semanticPassages?.length ? 'hybrid' : 'lexical',
      estimated_tokens: evidence.length ? Math.ceil(bytes / 3) : 0,
      evidence,
    }
  }, env)
}
