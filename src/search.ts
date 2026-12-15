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
  const space = `space_id:"${spaceId}" AND `
  const { results } = await db.prepare(`
    WITH title_hits AS MATERIALIZED (
      SELECT fields.rowid AS record_rowid, count(*) AS hits
      FROM json_each(?4) AS term JOIN memory_fts AS fields
        ON fields.memory_fts MATCH ?7 || '{title path}:"' || term.value || '"'
      GROUP BY fields.rowid
    ), nearby AS MATERIALIZED (
      SELECT rowid FROM memory_fts WHERE memory_fts MATCH ?7 || ?5
    ), ranked AS MATERIALIZED (
      SELECT r.rowid, r.id, r.path, r.title, r.type, r.status, r.revision, r.updated_at,
             (r.title = ?3 COLLATE NOCASE OR r.path = ?3 COLLATE NOCASE) AS exact,
             coalesce(t.hits, 0) AS title_hits, n.rowid IS NOT NULL AS close_match
      FROM memory_fts CROSS JOIN records r ON r.rowid = memory_fts.rowid
      LEFT JOIN title_hits t ON t.record_rowid = r.rowid
      LEFT JOIN nearby n ON n.rowid = r.rowid
      WHERE memory_fts MATCH ?1 AND r.space_id = ?2 AND r.status NOT IN ('archived', 'superseded')
      ORDER BY exact DESC, title_hits DESC, close_match DESC, r.updated_at DESC, r.id LIMIT ?6
    )
    SELECT r.id, r.path, r.title, r.type, r.status, r.revision, r.updated_at,
           snippet(memory_fts, 3, '', '', ' … ', 24) AS excerpt
    FROM ranked r CROSS JOIN memory_fts ON memory_fts.rowid = r.rowid
    WHERE memory_fts MATCH ?1
    ORDER BY r.exact DESC, r.title_hits DESC, r.close_match DESC, r.updated_at DESC, r.id
  `).bind(`${space}${columns}:(${required})`, spaceId, query, JSON.stringify(terms),
    `${columns}:(${close})`, limit, space).all<SearchRecord>()
  return results
}

function requiredTerms(terms: string[]) {
  return `(${terms.map((term) => `"${term}"`).join(' AND ')})`
}

function topicExpression(terms: string[]) {
  const [first, second, ...rest] = terms
  if (!first || !second || rest.length < 2) return null
  if (rest.length === 2) return rest.some((term) => /\p{N}/u.test(term)) ? null : `title:"${first} ${second}"`

  const optional = rest.filter((term) => !/\p{N}/u.test(term))
  const candidates = []
  if (!/\p{N}/u.test(second)) candidates.push('title:' + requiredTerms([first, ...rest]))
  if (optional.length >= 2) {
    const pairs = optional.flatMap((left, i) => optional.slice(i + 1).map((right) =>
      requiredTerms(rest.filter((term) => term !== left && term !== right))))
    candidates.push(`(title:"${first}" AND {title markdown}:("${second}" AND (${pairs.join(' OR ')})))`)
  }
  if (optional.length && /^[a-z]{6,20}$/i.test(first)) {
    const phrases = Array.from({ length: first.length - 5 }, (_, i) => `"${first.slice(0, i + 5)} ${second}"`)
    const singles = optional.map((omitted) => requiredTerms(rest.filter((term) => term !== omitted)))
    candidates.push(`(title:(${phrases.join(' OR ')}) AND {title markdown}:(${singles.join(' OR ')}))`)
  }
  return candidates.length ? `(${candidates.join(' OR ')})` : null
}

async function topicMatch(db: D1Database, spaceId: string, terms: string[]) {
  const subject = topicExpression(terms)
  if (!subject) return []
  const expression = `space_id:"${spaceId}" AND ${subject}`
  const { results } = await db.prepare(`
    SELECT r.id, r.path, r.title, r.type, r.status, r.revision, r.updated_at,
           snippet(memory_fts, 3, '', '', ' … ', 24) AS excerpt
    FROM memory_fts CROSS JOIN records r ON r.rowid = memory_fts.rowid
    WHERE memory_fts MATCH ? AND r.space_id = ? AND r.status NOT IN ('archived', 'superseded')
    LIMIT 2
  `).bind(expression, spaceId).all<SearchRecord>()
  return results.length === 1 ? results : []
}

export async function searchMatches(db: D1Database, spaceId: string, query: string, terms: string[], limit: number,
  purpose: 'lookup' | 'recall' = 'lookup') {
  const direct = await matchingRecords(db, spaceId, query, terms, [terms], limit)
  if (direct.length || terms.length < 3) return { records: direct, partial: false }

  const protectedTerms = terms.length === 3 ? 1 : 2
  const groups = terms.flatMap((term, omitted) => {
    if (purpose === 'recall' && (omitted < protectedTerms || /\p{N}/u.test(term))) return []
    return [terms.filter((_, index) => index !== omitted)]
  })
  const fallback = groups.length ? await matchingRecords(db, spaceId, query, terms, groups, limit) : []
  if (fallback.length || purpose !== 'recall' || terms.length < 4) return { records: fallback, partial: fallback.length > 0 }
  const records = await topicMatch(db, spaceId, terms)
  return { records, partial: records.length > 0, topic: records.length > 0 }
}
