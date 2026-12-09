function words(text: string): string[] {
  return text.normalize('NFC').match(/[\p{L}\p{N}]+/gu) ?? []
}

function normalizedWord(word: string): string {
  return word.toLowerCase().normalize('NFD').replace(/(\p{Script=Latin})\p{M}+/gu, '$1').normalize('NFC')
}

export function searchWords(text: string): string[] {
  return words(text).map(normalizedWord)
}

export function searchTerms(query: string): string[] {
  const terms = new Map<string, string>()
  for (const word of words(query)) {
    const normalized = normalizedWord(word)
    if (!terms.has(normalized)) terms.set(normalized, word)
    if (terms.size === 12) break
  }
  return [...terms.values()]
}

type SearchRecord = {
  id: string
  path: string
  title: string
  type: string
  status: string
  revision: number
  updated_at: string
  excerpt: string
}

async function matchingRecords(db: D1Database, spaceId: string, query: string, terms: string[], groups: string[][],
  limit: number) {
  const columns = '{title path markdown}'
  const literalGroups = groups.map((group) => group.map((term) => `"${term}"`))
  const required = literalGroups.map((group) => `(${group.join(' AND ')})`).join(' OR ')
  const close = literalGroups.map((group) =>
    group.length === 1 ? group[0] : `NEAR(${group.join(' ')}, 12)`).join(' OR ')
  const { results } = await db.prepare(`
    SELECT r.id, r.path, r.title, r.type, r.status, r.revision, r.updated_at,
           snippet(memory_fts, 3, '', '', ' … ', 24) AS excerpt
    FROM memory_fts
    JOIN records r ON r.rowid = memory_fts.rowid
    WHERE memory_fts MATCH ?1 AND r.space_id = ?2 AND r.status NOT IN ('archived', 'superseded')
    ORDER BY (r.title = ?3 COLLATE NOCASE OR r.path = ?3 COLLATE NOCASE) DESC,
      (SELECT COUNT(*) FROM json_each(?4) AS term
       WHERE EXISTS (SELECT 1 FROM memory_fts AS fields WHERE fields.rowid = r.rowid
         AND fields.memory_fts MATCH '{title path}:"' || term.value || '"')) DESC,
      EXISTS (SELECT 1 FROM memory_fts AS nearby WHERE nearby.rowid = r.rowid AND nearby.memory_fts MATCH ?5) DESC,
      r.updated_at DESC, r.id
    LIMIT ?6
  `).bind(`space_id:"${spaceId}" AND ${columns}:(${required})`, spaceId, query, JSON.stringify(terms),
    `${columns}:(${close})`, limit).all<SearchRecord>()
  return results
}

export async function searchMatches(db: D1Database, spaceId: string, query: string, terms: string[], limit: number) {
  const direct = await matchingRecords(db, spaceId, query, terms, [terms], limit)
  if (direct.length || terms.length < 3) return { records: direct, partial: false }

  const groups = terms.map((_, omitted) => terms.filter((_, index) => index !== omitted))
  const fallback = await matchingRecords(db, spaceId, query, terms, groups, limit)
  return { records: fallback, partial: fallback.length > 0 }
}
