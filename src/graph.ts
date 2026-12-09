import { VaultError } from './contracts'
import { markdownPassages } from './markdown'
import { searchWords } from './search'
import type { Vault } from './vault'

const candidateEdges = `
    WITH seeds AS (
      SELECT id FROM records
      WHERE space_id = ?1 AND id IN (SELECT value FROM json_each(?2))
    ), candidates AS (
      SELECT * FROM (
        SELECT l.source_id AS seed_id, l.target_id AS candidate_id, 'links_to' AS kind, 'outgoing' AS direction,
               l.target_path AS evidence, 1 AS priority
        FROM seeds s JOIN note_links l ON l.source_id = s.id
        WHERE l.space_id = ?1 AND l.target_id IS NOT NULL
        ORDER BY l.source_id, l.target_path LIMIT 80
      )
      UNION ALL SELECT * FROM (
        SELECT l.target_id, l.source_id, 'links_to', 'incoming', l.target_path, 2
        FROM seeds s JOIN note_links l ON l.target_id = s.id
        WHERE l.space_id = ?1
        ORDER BY l.target_id, l.source_id LIMIT 80
      )
      UNION ALL SELECT * FROM (
        SELECT e.source_id, e.target_id, e.kind, 'outgoing', e.evidence, 0
        FROM seeds s JOIN relationships e ON e.source_id = s.id
        WHERE e.space_id = ?1 AND e.status = 'accepted'
        ORDER BY e.source_id, e.target_id, e.kind LIMIT 80
      )
      UNION ALL SELECT * FROM (
        SELECT e.target_id, e.source_id, e.kind, 'incoming', e.evidence, 0
        FROM seeds s JOIN relationships e ON e.target_id = s.id
        WHERE e.space_id = ?1 AND e.status = 'accepted'
        ORDER BY e.target_id, e.source_id, e.kind LIMIT 80
      )
    )`

export async function relatedRecords(db: D1Database, spaceId: string, recordIds: string[], limit = 5) {
  if (recordIds.length === 0) return []
  const { results } = await db.prepare(`
    ${candidateEdges}, ranked AS (
      SELECT r.id, r.path, r.title, r.type, r.status, r.revision, r.updated_at,
             c.seed_id, c.kind, c.direction, c.evidence, c.priority,
             ROW_NUMBER() OVER (PARTITION BY r.id ORDER BY c.priority, c.seed_id, c.kind) AS choice
      FROM candidates c
      JOIN records r ON r.id = c.candidate_id AND r.space_id = ?1
      WHERE r.status NOT IN ('archived', 'superseded') AND r.id NOT IN (SELECT id FROM seeds)
    )
    SELECT id, path, title, type, status, revision, seed_id, kind, direction, evidence
    FROM ranked WHERE choice = 1
    ORDER BY priority, updated_at DESC, id
    LIMIT ?3
  `).bind(spaceId, JSON.stringify(recordIds), limit).all()
  return results
}

type RelatedEdge = {
  id: string
  path: string
  title: string
  type: string
  status: string
  revision: number
  seed_id: string
  kind: string
  direction: 'outgoing' | 'incoming'
  evidence: string
}

function passageExcerpt(text: string, terms: string[]): string {
  const passage = text.trim().replace(/\s+/gu, ' ')
  if (passage.length <= 400) return passage
  let start = 0
  for (const token of passage.matchAll(/[\p{L}\p{N}]+/gu)) {
    if (!searchWords(token[0]).some((word) => terms.includes(word))) continue
    start = Math.max(0, token.index - 80)
    break
  }
  const end = start + 396
  return (start ? '… ' : '') + passage.slice(start, end).trim() + (end < passage.length ? ' …' : '')
}

export async function queryRelatedRecords(db: D1Database, spaceId: string, seedIds: string[],
  directIds: string[], terms: string[]) {
  if (seedIds.length === 0 || terms.length === 0) return []
  const { results: edges } = await db.prepare(`
    ${candidateEdges}
    SELECT r.id, r.path, r.title, r.type, r.status, r.revision,
           c.seed_id, c.kind, c.direction, c.evidence
    FROM candidates c JOIN records r ON r.id = c.candidate_id AND r.space_id = ?1
    WHERE r.status NOT IN ('archived', 'superseded') AND r.id NOT IN (SELECT value FROM json_each(?3))
    ORDER BY c.priority, r.updated_at DESC, r.id, c.seed_id, c.kind, c.direction, c.evidence
  `).bind(spaceId, JSON.stringify(seedIds), JSON.stringify(directIds)).all<RelatedEdge>()
  if (edges.length === 0) return []

  const candidateIds = [...new Set(edges.map(({ id }) => id))]
  const match = `space_id:"${spaceId}" AND markdown:(${terms.map((term) => `"${term}"`).join(' AND ')})`
  const { results: notes } = await db.prepare(`
    SELECT r.id, r.path, r.markdown FROM records r
    WHERE r.space_id = ?1 AND r.id IN (SELECT value FROM json_each(?2))
    UNION ALL
    SELECT r.id, r.path, r.markdown FROM memory_fts JOIN records r ON r.rowid = memory_fts.rowid
    WHERE r.space_id = ?1 AND r.id IN (SELECT value FROM json_each(?3)) AND memory_fts MATCH ?4
  `).bind(spaceId, JSON.stringify(seedIds), JSON.stringify(candidateIds), match)
    .all<{ id: string; path: string; markdown: string }>()

  const words = terms.flatMap(searchWords)
  function matches(text: string) {
    const present = new Set(searchWords(text))
    return words.every((word) => present.has(word))
  }
  const passages = new Map(notes.map((note) =>
    [note.id, markdownPassages(note.markdown, note.path).filter(({ text }) => matches(text))]))
  const related = new Map<string, RelatedEdge & { matched_passage: string }>()
  for (const edge of edges) {
    if (related.has(edge.id)) continue
    const sourceId = edge.direction === 'outgoing' ? edge.seed_id : edge.id
    const targetPath = edge.evidence.toLowerCase()
    const edgeMatch = edge.kind === 'links_to'
      ? passages.get(sourceId)?.find(({ paths }) => paths.some((path) => path.toLowerCase() === targetPath))?.text
      : matches(edge.evidence) ? edge.evidence : undefined
    const passage = edgeMatch ?? [edge.title, edge.path].find(matches) ?? passages.get(edge.id)?.[0]?.text
    if (!passage) continue
    related.set(edge.id, { ...edge, matched_passage: passageExcerpt(passage, words) })
    if (related.size === 5) break
  }
  return [...related.values()]
}

export async function proposeRelationship(db: D1Database, input: {
  space_id: string
  source_id: string
  target_id: string
  source_revision: number
  target_revision: number
  kind: 'cites' | 'relates_to' | 'supersedes'
  evidence: string
  proposed_by: string
}) {
  const {
    space_id, source_id, target_id, source_revision, target_revision, kind, evidence, proposed_by,
  } = input
  if (source_id === target_id) throw new VaultError('invalid_relationship', 'Choose two different records.')
  const record = await db.prepare(`
    INSERT INTO relationships (id, space_id, source_id, target_id, kind, status, source_revision,
                               target_revision, evidence, proposed_by, proposed_at)
    SELECT ?, source.space_id, source.id, target.id, ?, 'proposed', source.revision, target.revision, ?, ?, ?
    FROM records source
    JOIN records target ON target.id = ? AND target.space_id = source.space_id
    WHERE source.space_id = ? AND source.id = ? AND source.revision = ? AND target.revision = ?
    ON CONFLICT (source_id, target_id, kind, source_revision, target_revision) DO NOTHING
    RETURNING id, kind, status
  `).bind(crypto.randomUUID(), kind, evidence, proposed_by, new Date().toISOString(),
    target_id, space_id, source_id, source_revision, target_revision).first()
  if (record) return record
  const previous = await db.prepare(`
    SELECT id, kind, status FROM relationships
    WHERE space_id = ? AND source_id = ? AND target_id = ? AND kind = ?
      AND source_revision = ? AND target_revision = ?
  `).bind(space_id, source_id, target_id, kind, source_revision, target_revision).first()
  if (previous) return previous
  throw new VaultError('invalid_relationship', 'Read both current records in the same space before proposing a relationship.')
}

export async function recordRelationships(vault: Vault, recordId: string, limit = 8) {
  const record = await vault.read(recordId)
  const [related, broken, pending] = await Promise.all([
    relatedRecords(vault.db, record.space_id, [record.id], limit),
    vault.db.prepare(`
      SELECT target_path
      FROM note_links
      WHERE space_id = ? AND source_id = ? AND target_id IS NULL
      ORDER BY target_path LIMIT 20
    `).bind(record.space_id, record.id).all<{ target_path: string }>(),
    vault.db.prepare(`
      SELECT e.id, e.source_id, e.target_id, e.kind, e.evidence, e.source_revision, e.target_revision
      FROM relationships e
      JOIN records source ON source.id = e.source_id AND source.space_id = e.space_id
      JOIN records target ON target.id = e.target_id AND target.space_id = e.space_id
      WHERE e.space_id = ? AND (e.source_id = ? OR e.target_id = ?) AND e.status = 'proposed'
      ORDER BY e.proposed_at DESC, e.id LIMIT 20
    `).bind(record.space_id, record.id, record.id).all(),
  ])
  return { record_id: record.id, related, broken: broken.results.map((link) => link.target_path), proposed: pending.results }
}

export async function reviewRelationship(vault: Vault, id: string, status: 'accepted' | 'dismissed') {
  if (vault.principal.role !== 'owner') throw new VaultError('owner_required', 'The owner reviews relationships.')
  const allowed = JSON.stringify(vault.principal.spaces.filter((space) => space.access === 'write').map((space) => space.id))
  const relationship = await vault.db.prepare(`
    UPDATE relationships SET status = ?, reviewed_at = ?, reviewed_by = ?
    WHERE id = ? AND status = 'proposed' AND space_id IN (SELECT value FROM json_each(?))
      AND (? = 'dismissed' OR EXISTS (
        SELECT 1 FROM records source JOIN records target ON source.space_id = target.space_id
        WHERE source.id = relationships.source_id AND target.id = relationships.target_id
          AND source.revision = relationships.source_revision AND target.revision = relationships.target_revision
      ))
    RETURNING id, kind, status
  `).bind(status, new Date().toISOString(), vault.principal.id, id, allowed, status).first()
  if (!relationship) throw new VaultError('invalid_relationship', 'Review the current relationship and source revisions.')
  return relationship
}
