import { VaultError } from './contracts'
import { publicOrigin } from './source-contracts'
import type { Vault } from './vault'

export const currentRecordsSql = `
  replacement_choices AS (
    SELECT e.target_id AS previous_id, e.source_id AS replacement_id,
           ROW_NUMBER() OVER (PARTITION BY e.target_id ORDER BY e.reviewed_at DESC, e.id DESC) AS choice
    FROM relationships e
    JOIN records r ON r.id = e.source_id AND r.space_id = e.space_id
    WHERE e.space_id = ?1 AND e.kind = 'supersedes' AND e.status = 'accepted'
      AND r.status IN ('active', 'approved')
  ), successors(original_id, current_id, visited, depth) AS (
    SELECT id, id, '/' || id || '/', 0 FROM tracked
    UNION ALL
    SELECT s.original_id, e.replacement_id, s.visited || e.replacement_id || '/', s.depth + 1
    FROM successors s JOIN replacement_choices e ON e.previous_id = s.current_id AND e.choice = 1
    WHERE instr(s.visited, '/' || e.replacement_id || '/') = 0
  ), resolved AS (
    SELECT original_id, current_id FROM (
      SELECT original_id, current_id, ROW_NUMBER() OVER (PARTITION BY original_id ORDER BY depth DESC) AS choice
      FROM successors
    ) WHERE choice = 1
  )
`

type RelatedRecord = {
  id: string
  path: string
  title: string
  type: string
  status: string
  revision: number
  seed_id: string
  kind: string
  direction: string
  evidence: string
  connected_origin: string | null
  linked_record_id: string
}

export async function relatedRecords(db: D1Database, spaceId: string, recordIds: string[], limit = 5) {
  if (recordIds.length === 0) return []
  const { results } = await db.prepare(`
    WITH RECURSIVE seeds AS (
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
    ), tracked AS (SELECT DISTINCT candidate_id AS id FROM candidates),
    ${currentRecordsSql},
    ranked AS (
      SELECT r.id, r.path, r.title, r.type, r.status, r.revision, r.updated_at,
             c.seed_id, c.kind, c.direction, c.evidence, c.priority, r.connected_origin, c.candidate_id AS linked_record_id,
             ROW_NUMBER() OVER (PARTITION BY r.id ORDER BY c.priority, c.seed_id, c.kind) AS choice
      FROM candidates c
      JOIN resolved latest ON latest.original_id = c.candidate_id
      JOIN records r ON r.id = latest.current_id AND r.space_id = ?1
      WHERE r.status NOT IN ('archived', 'superseded') AND r.id NOT IN (SELECT id FROM seeds)
    )
    SELECT id, path, title, type, status, revision, seed_id, kind, direction, evidence, connected_origin, linked_record_id
    FROM ranked WHERE choice = 1
    ORDER BY priority, updated_at DESC, id
    LIMIT ?3
  `).bind(spaceId, JSON.stringify(recordIds), limit).all<RelatedRecord>()
  return results.map(({ connected_origin, linked_record_id, ...record }) => ({
    ...record,
    ...(linked_record_id === record.id ? {} : { linked_record_id }),
    ...(connected_origin ? { connected_from: publicOrigin(connected_origin) } : {}),
  }))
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
  const [related, broken, pending, supersessions] = await Promise.all([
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
    vault.db.prepare(`
      SELECT e.id, e.source_revision, e.target_revision, e.evidence,
             source.id AS replacement_id, source.title AS replacement_title,
             target.id AS previous_id, target.title AS previous_title
      FROM relationships e
      JOIN records source ON source.id = e.source_id AND source.space_id = e.space_id
      JOIN records target ON target.id = e.target_id AND target.space_id = e.space_id
      WHERE e.space_id = ?1 AND (e.source_id = ?2 OR e.target_id = ?2)
        AND e.kind = 'supersedes' AND e.status = 'accepted'
      ORDER BY e.reviewed_at DESC, e.id DESC LIMIT 20
    `).bind(record.space_id, record.id).all<{
      id: string; source_revision: number; target_revision: number; evidence: string
      replacement_id: string; replacement_title: string; previous_id: string; previous_title: string
    }>(),
  ])
  return { record_id: record.id, related, broken: broken.results.map((link) => link.target_path),
    proposed: pending.results, supersessions: supersessions.results }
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
          AND source.space_id = relationships.space_id
          AND source.revision = relationships.source_revision AND target.revision = relationships.target_revision
          AND (relationships.kind <> 'supersedes' OR (
            source.status IN ('active', 'approved') AND target.status <> 'archived'
            AND NOT EXISTS (
              WITH RECURSIVE chain(record_id) AS (
                SELECT relationships.source_id
                UNION
                SELECT e.source_id FROM chain c JOIN relationships e ON e.target_id = c.record_id
                WHERE e.space_id = relationships.space_id AND e.kind = 'supersedes' AND e.status = 'accepted'
              )
              SELECT 1 FROM chain WHERE record_id = relationships.target_id
            )
          ))
      ))
    RETURNING id, kind, status
  `).bind(status, new Date().toISOString(), vault.principal.id, id, allowed, status).first()
  if (!relationship) throw new VaultError('invalid_relationship', 'Review the current relationship and source revisions.')
  return relationship
}
