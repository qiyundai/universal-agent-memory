import { VaultError } from './contracts'
import { markdownPassages } from './markdown'
import { searchWords } from './search'
import { requireSpace, spaceActor, type Vault } from './vault'

const graphMapPageSize = 6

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
  const [related, context] = await Promise.all([
    relatedRecords(vault.db, record.space_id, [record.id], limit),
    recordLinkContext(vault, record),
  ])
  await vault.assertSpaceAccess(record.space_id)
  return { record_id: record.id, related, ...context }
}

type ProposedLink = { id: string; source_id: string; target_id: string; kind: string; evidence: string;
  source_revision: number; target_revision: number }

export async function recordLinkContext(vault: Vault, record: Awaited<ReturnType<Vault['read']>>) {
  requireSpace(vault.principal, record.space_id)
  const [broken, pending] = await Promise.all([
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
    `).bind(record.space_id, record.id, record.id).all<ProposedLink>(),
  ])
  return { broken: broken.results.map((link) => link.target_path), proposed: pending.results }
}

type GraphNote = { id: string; title: string; path: string }
type GraphEdge = { kind: string; direction: 'incoming' | 'outgoing'; evidence: string }

type NetworkNote = GraphNote & { type: string; connectionCount: number; bodyLength: number }
type NetworkEdge = { source: string; target: string; kind: string; evidence: string }

const networkNoteLimit = 72
const networkEdgeLimit = 500

export async function graphNetwork(vault: Vault, space: string, options: { recordId?: string; query: string }) {
  requireSpace(vault.principal, space)
  const selected = options.recordId ?? null
  const { results: matchingNotes } = await vault.db.prepare(`
    WITH visible_edges AS (
      SELECT e.source_id AS source, e.target_id AS target
      FROM (
        SELECT source_id, target_id FROM note_links WHERE space_id = ?1 AND target_id IS NOT NULL
        UNION ALL
        SELECT source_id, target_id FROM relationships WHERE space_id = ?1 AND status = 'accepted'
      ) e
      JOIN records source ON source.id = e.source_id AND source.space_id = ?1
        AND (source.id IS ?2 OR source.status NOT IN ('archived', 'superseded'))
      JOIN records target ON target.id = e.target_id AND target.space_id = ?1
        AND (target.id IS ?2 OR target.status NOT IN ('archived', 'superseded'))
    ), connected AS (
      SELECT id, MAX(peer IS ?2) AS neighbor, COUNT(DISTINCT CASE WHEN id <> peer THEN peer END) AS connection_count
      FROM (
        SELECT source AS id, target AS peer FROM visible_edges
        UNION ALL
        SELECT target, source FROM visible_edges
      ) GROUP BY id
    ), matching AS (
      SELECT r.id, r.title, r.path, r.type, COALESCE(c.connection_count, 0) AS connection_count,
        CASE WHEN r.id IS ?2 THEN 0 WHEN c.neighbor = 1 THEN 1 WHEN c.id IS NOT NULL THEN 2 ELSE 3 END AS priority
      FROM records r LEFT JOIN connected c ON c.id = r.id
      WHERE r.space_id = ?1 AND (r.id IS ?2 OR r.status NOT IN ('archived', 'superseded'))
        AND (?3 = '' OR r.id IS ?2 OR c.neighbor = 1 OR instr(lower(r.title), lower(?3)) > 0 OR instr(lower(r.path), lower(?3)) > 0)
      ORDER BY priority, r.path COLLATE NOCASE, r.id
      LIMIT ?4
    )
    SELECT m.id, m.title, m.path, m.type, m.connection_count AS connectionCount, length(r.markdown) AS bodyLength
    FROM matching m JOIN records r ON r.id = m.id AND r.space_id = ?1
    ORDER BY m.priority, m.path COLLATE NOCASE, m.id
  `).bind(space, selected, options.query, networkNoteLimit + 1).all<NetworkNote>()
  const nodes = matchingNotes.slice(0, networkNoteLimit)
  if (nodes.length === 0) return { nodes, edges: [], truncated: false }

  const { results: matchingEdges } = await vault.db.prepare(`
    WITH selected(id) AS (SELECT value FROM json_each(?2)), edges AS (
      SELECT e.source_id AS source, e.target_id AS target, 'links_to' AS kind, e.target_path AS evidence
      FROM selected s JOIN note_links e ON e.source_id = s.id JOIN selected t ON t.id = e.target_id
      WHERE e.space_id = ?1
      UNION ALL
      SELECT e.source_id, e.target_id, e.kind, e.evidence
      FROM selected s JOIN relationships e ON e.source_id = s.id JOIN selected t ON t.id = e.target_id
      WHERE e.space_id = ?1 AND e.status = 'accepted'
    ), excerpts AS (
      SELECT DISTINCT source, target, kind,
        CASE WHEN length(evidence) > 240 THEN substr(evidence, 1, 239) || '…' ELSE evidence END AS evidence
      FROM edges
    )
    SELECT source, target, kind, evidence
    FROM excerpts
    ORDER BY CASE WHEN source IS ?3 OR target IS ?3 THEN 0 ELSE 1 END, source, target, kind, evidence
    LIMIT ?4
  `).bind(space, JSON.stringify(nodes.map(({ id }) => id)), selected, networkEdgeLimit + 1).all<NetworkEdge>()
  return { nodes, edges: matchingEdges.slice(0, networkEdgeLimit),
    truncated: matchingNotes.length > networkNoteLimit || matchingEdges.length > networkEdgeLimit }
}

export async function graphMapConnections(vault: Vault, record: Awaited<ReturnType<Vault['read']>>, page: number) {
  requireSpace(vault.principal, record.space_id)
  const { results } = await vault.db.prepare(`
    WITH edges (destination, kind, direction, evidence) AS (
      SELECT target_id, 'links_to', 'outgoing', target_path FROM note_links
      WHERE space_id = ?1 AND source_id = ?2 AND target_id IS NOT NULL
      UNION ALL
      SELECT source_id, 'links_to', 'incoming', target_path FROM note_links
      WHERE space_id = ?1 AND target_id = ?2
      UNION ALL
      SELECT target_id, kind, 'outgoing', evidence FROM relationships
      WHERE space_id = ?1 AND source_id = ?2 AND status = 'accepted'
      UNION ALL
      SELECT source_id, kind, 'incoming', evidence FROM relationships
      WHERE space_id = ?1 AND target_id = ?2 AND status = 'accepted'
    ), destinations AS (
      SELECT DISTINCT r.id, r.title, r.path FROM edges e
      JOIN records r ON r.id = e.destination AND r.space_id = ?1
      WHERE r.status NOT IN ('archived', 'superseded')
      ORDER BY r.path COLLATE NOCASE, r.id LIMIT ?3 OFFSET ?4
    )
    SELECT DISTINCT d.id, d.title, d.path, e.kind, e.direction, e.evidence
    FROM destinations d JOIN edges e ON e.destination = d.id
    ORDER BY d.path COLLATE NOCASE, d.id, e.direction, e.kind, e.evidence
  `).bind(record.space_id, record.id, graphMapPageSize + 1, page * graphMapPageSize).all<GraphNote & GraphEdge>()
  const destinations = new Map<string, GraphNote & { edges: GraphEdge[] }>()
  for (const { id, title, path, kind, direction, evidence } of results) {
    const note = destinations.get(id)
    if (note) note.edges.push({ kind, direction, evidence })
    else destinations.set(id, { id, title, path, edges: [{ kind, direction, evidence }] })
  }
  return { connections: [...destinations.values()].slice(0, graphMapPageSize), next: destinations.size > graphMapPageSize }
}

export async function graphMapNoteLinks(vault: Vault, record: Awaited<ReturnType<Vault['read']>>) {
  requireSpace(vault.principal, record.space_id)
  const { results } = await vault.db.prepare(`
    SELECT l.target_path, l.target_id FROM note_links l
    JOIN records r ON r.id = l.target_id AND r.space_id = l.space_id
    WHERE l.space_id = ? AND l.source_id = ? AND r.status NOT IN ('archived', 'superseded')
  `).bind(record.space_id, record.id).all<{ target_path: string; target_id: string }>()
  return new Map(results.map(({ target_path, target_id }) => [target_path.toLowerCase(), target_id]))
}

export async function reviewRelationship(vault: Vault, id: string, status: 'accepted' | 'dismissed', expectedSpace?: string) {
  if (vault.principal.role !== 'owner') throw new VaultError('owner_required', 'The owner reviews relationships.')
  const allowed = JSON.stringify(vault.principal.spaces.filter((space) =>
    (!expectedSpace || expectedSpace === space.id) && space.access === 'write' && (!space.teamId || space.role === 'manager'))
    .map((space) => space.id))
  const current = await vault.db.prepare(`
    SELECT space_id FROM relationships WHERE id = ? AND space_id IN (SELECT value FROM json_each(?))
  `).bind(id, allowed).first<{ space_id: string }>()
  if (!current) throw new VaultError('invalid_relationship', 'Review the current relationship and source revisions.')
  await vault.assertSpaceAccess(current.space_id, 'manage')
  const relationship = await vault.db.prepare(`
    UPDATE relationships SET status = ?, reviewed_at = ?, reviewed_by = ?
    WHERE id = ? AND status = 'proposed' AND space_id = ?
      AND (? = 'dismissed' OR EXISTS (
        SELECT 1 FROM records source JOIN records target ON source.space_id = target.space_id
        WHERE source.id = relationships.source_id AND target.id = relationships.target_id
          AND source.revision = relationships.source_revision AND target.revision = relationships.target_revision
      ))
    RETURNING id, kind, status
  `).bind(status, new Date().toISOString(), spaceActor(vault.principal, current.space_id), id, current.space_id, status).first()
  if (!relationship) throw new VaultError('invalid_relationship', 'Review the current relationship and source revisions.')
  return relationship
}
