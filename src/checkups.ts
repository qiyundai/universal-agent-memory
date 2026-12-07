import type { z } from 'zod'
import { VaultError, type completeReview, type issueInput } from './contracts'
import { checkupFindingStatements, reviewCounts } from './findings'
import type { ReviewCounts } from './findings'
import { relatedRecords } from './graph'
import { hashToken, requireSpace, type Vault } from './vault'

type Checkup = {
  id: string
  space_id: string
  delegate_id: string
  through_sequence: number
  created_at: string
  completed_at: string | null
}

type Issue = {
  id: string
  kind: string
  origin: string
  expected_revision: number | null
  record_ids: string
  affected_revisions: string
  reason: string
  status: string
  reported_at: string
}

export type AffectedRevision = { id: string; title: string; revision: number; status: string; current_status: string }

export const affectedRevisionsSql = `(
  SELECT json_group_array(json_object('id', v.record_id, 'title', v.title, 'revision', v.revision,
    'status', v.status, 'current_status', CASE
      WHEN r.status IN ('archived', 'superseded') THEN r.status
      WHEN NOT EXISTS (SELECT 1 FROM records_for_review current WHERE current.id = r.id) THEN 'superseded'
      ELSE r.status END))
  FROM issue_record_revisions affected JOIN revisions v
    ON v.record_id = affected.record_id AND v.revision = affected.revision
  JOIN records r ON r.id = v.record_id AND r.space_id = e.space_id
  WHERE affected.issue_id = e.id
)`

export class Checkups {
  constructor(readonly vault: Vault) {}

  async start(spaceId: string, delegateId: string, reminderId: number | null = null) {
    const { principal, db } = this.vault
    requireSpace(principal, spaceId, true)
    if (principal.role !== 'owner') throw new VaultError('owner_required', 'The owner starts a checkup.')
    const id = crypto.randomUUID()
    const now = new Date().toISOString()
    const create = db.prepare(`
      INSERT INTO checkups (id, space_id, delegate_id, through_sequence, created_at, reminder_id)
      SELECT ?2, cs.space_id, c.id,
             COALESCE((SELECT MAX(sequence) FROM changes WHERE space_id = cs.space_id), 0), ?3, ?1
      FROM connections c
      JOIN connection_spaces cs ON cs.connection_id = c.id AND cs.vault_id = c.vault_id
      WHERE c.id = ?4 AND c.vault_id = ?5 AND cs.space_id = ?6
        AND c.scope = 'memory' AND c.revoked_at IS NULL AND c.expires_at > ?3
        AND (?1 IS NULL OR EXISTS (
          SELECT 1 FROM checkup_reminders r WHERE r.id = ?1 AND r.space_id = cs.space_id AND r.status = 'due'
        ))
      RETURNING *
    `).bind(reminderId, id, now, delegateId, principal.vault_id, spaceId)
    const [created] = await db.batch<Checkup>([create, ...checkupFindingStatements(db, id, principal.id, now)])
    const session = created?.results[0]
    if (session) return session
    if (reminderId !== null) {
      const previous = await db.prepare(`
        SELECT s.* FROM checkups s JOIN connections c ON c.id = s.delegate_id
        JOIN connection_spaces cs ON cs.connection_id = c.id AND cs.space_id = s.space_id
        JOIN checkup_reminders r ON r.id = s.reminder_id AND r.space_id = s.space_id AND r.status = 'started'
        WHERE s.reminder_id = ? AND s.space_id = ? AND s.delegate_id = ? AND cs.vault_id = ?
          AND c.scope = 'memory' AND c.revoked_at IS NULL AND c.expires_at > ?
      `).bind(reminderId, spaceId, delegateId, principal.vault_id, now).first<Checkup>()
      if (previous) return previous
      throw new VaultError('not_found', 'The reminder or connection is unavailable for this space.')
    }
    throw new VaultError('not_found', 'The connection is unavailable for this space.')
  }

  private async session(sessionId: string, write = false) {
    const { principal, db } = this.vault
    const session = await db.prepare(`
      SELECT * FROM checkups
      WHERE id = ? AND (delegate_id = ? OR ? = 'owner')
        AND space_id IN (SELECT value FROM json_each(?))
    `).bind(sessionId, principal.id, principal.role,
      JSON.stringify(principal.spaces.map((space) => space.id))).first<Checkup>()
    if (!session) throw new VaultError('not_found', 'Review session unavailable.')
    requireSpace(principal, session.space_id, write)
    return session
  }

  async read(sessionId: string, after: number, limit: number, issueAfter: string | null = null) {
    const session = await this.session(sessionId)
    const { db, principal } = this.vault
    const [changePage, issuePage, counts, outcomes] = await db.batch<Record<string, unknown>>([
      db.prepare(`
        SELECT j.sequence, j.record_id, j.revision, j.kind, j.committed_at,
               v.title, v.path, v.type, v.status
        FROM changes j
        LEFT JOIN reviewed_changes examined ON examined.sequence = j.sequence
        LEFT JOIN revisions v ON v.record_id = j.record_id AND v.revision = j.revision
        WHERE j.space_id = ? AND j.sequence > ? AND j.sequence <= ? AND examined.sequence IS NULL
        ORDER BY j.sequence
        LIMIT ?
      `).bind(session.space_id, after, session.through_sequence, limit + 1),
      db.prepare(`
        SELECT e.id, e.kind, e.origin, e.expected_revision, e.record_ids, e.reason, e.status, e.reported_at,
               ${affectedRevisionsSql} AS affected_revisions
        FROM issues e
        WHERE e.space_id = ?1 AND e.status IN ('open', 'deferred')
          AND (?2 IS NULL OR (e.reported_at, e.id) > (
            SELECT p.reported_at, p.id FROM issues p WHERE p.id = ?2 AND p.space_id = ?1
          ))
        ORDER BY e.reported_at, e.id
        LIMIT 21
      `).bind(session.space_id, issueAfter),
      reviewCounts(db, session.space_id, session.through_sequence),
      db.prepare(`
        SELECT o.id, o.summary, o.completed_at, o.examined_sequences, o.issue_outcomes
        FROM checkup_outcomes o WHERE o.checkup_id = ? ORDER BY o.completed_at DESC, o.id LIMIT 20
      `).bind(session.id),
    ])
    const changes = changePage?.results.slice(0, limit) ?? []
    const issues = (issuePage?.results.slice(0, 20) ?? []) as Issue[]
    const recordIds = [...new Set(changes.map((change) => String(change.record_id)))].slice(0, 5)
    return {
      ...session,
      access: principal.spaces.find((space) => space.id === session.space_id)?.access,
      changes,
      counts: counts?.results[0] as ReviewCounts | undefined,
      related: await relatedRecords(db, session.space_id, recordIds),
      next_after: (changePage?.results.length ?? 0) > limit ? changes.at(-1)?.sequence : null,
      next_issue_after: (issuePage?.results.length ?? 0) > 20 ? issues.at(-1)?.id : null,
      issues: issues.map((issue) => ({
        ...issue,
        record_ids: JSON.parse(issue.record_ids) as string[],
        affected_revisions: JSON.parse(issue.affected_revisions) as AffectedRevision[],
      })),
      outcomes: (outcomes?.results ?? []).map(({ examined_sequences, issue_outcomes, ...outcome }) => ({
        ...outcome, examined_sequences: JSON.parse(String(examined_sequences)) as number[],
        issue_outcomes: JSON.parse(String(issue_outcomes)) as z.infer<typeof completeReview>['issue_outcomes'],
      })),
    }
  }

  async flag(input: z.infer<typeof issueInput>) {
    const { db, principal } = this.vault
    requireSpace(principal, input.space_id, true)
    const ids = [...new Set(input.record_ids)].sort()
    const recordIds = JSON.stringify(ids)
    const row = await db.prepare(`
      INSERT INTO issues (id, space_id, kind, record_ids, reason, status, reported_at, reporter_id)
      SELECT ?, ?, ?, ?, ?, 'open', ?, ?
      WHERE (SELECT COUNT(*) FROM records WHERE space_id = ? AND id IN (SELECT value FROM json_each(?))) = ?
      ON CONFLICT (space_id, kind, record_ids, reason) WHERE status IN ('open', 'deferred') DO NOTHING
      RETURNING id
    `).bind(crypto.randomUUID(), input.space_id, input.kind, recordIds, input.reason,
      new Date().toISOString(), principal.id, input.space_id, recordIds, ids.length).first<{ id: string }>()
    if (row) return { issue_id: row.id, created: true }
    const duplicate = await db.prepare(`
      SELECT id FROM issues
      WHERE space_id = ? AND kind = ? AND record_ids = ? AND reason = ? AND status IN ('open', 'deferred')
    `).bind(input.space_id, input.kind, recordIds, input.reason).first<{ id: string }>()
    if (!duplicate) throw new VaultError('not_found', 'One or more records are unavailable in this space.')
    return { issue_id: duplicate.id, created: false }
  }

  async complete(input: z.infer<typeof completeReview>) {
    const session = await this.session(input.session_id, true)
    const { db, principal } = this.vault
    const examined = [...input.examined].sort((left, right) => left.sequence - right.sequence)
    const outcomes = [...input.issue_outcomes].sort((left, right) => left.issue_id.localeCompare(right.issue_id))
    if (new Set(examined.map((item) => item.sequence)).size !== examined.length ||
        new Set(outcomes.map((item) => item.issue_id)).size !== outcomes.length) {
      throw new VaultError('invalid_review', 'Include each change and issue once.')
    }
    const examinedJson = JSON.stringify(examined)
    const outcomesJson = JSON.stringify(outcomes)
    const uniqueId = await hashToken(JSON.stringify([session.id, examined, outcomes, input.summary]))
    const [validChanges, validIssues, prior] = await db.batch<{ count?: number; id?: string }>([
      db.prepare(`
        SELECT COUNT(*) AS count
        FROM changes j JOIN json_each(?) e ON j.sequence = json_extract(e.value, '$.sequence')
        WHERE j.space_id = ? AND j.sequence <= ?
          AND j.record_id = json_extract(e.value, '$.record_id')
          AND j.revision = json_extract(e.value, '$.revision')
      `).bind(examinedJson, session.space_id, session.through_sequence),
      db.prepare(`
        SELECT COUNT(*) AS count
        FROM issues i JOIN json_each(?) e ON i.id = json_extract(e.value, '$.issue_id')
        WHERE i.space_id = ?
          AND (i.status IN ('open', 'deferred') OR i.status = json_extract(e.value, '$.status'))
      `).bind(outcomesJson, session.space_id),
      db.prepare('SELECT id FROM checkup_outcomes WHERE id = ?').bind(uniqueId),
    ])
    if (prior?.results.length) return { session_id: session.id, completed: Boolean(session.completed_at), replayed: true }
    if (Number(validChanges?.results[0]?.count) !== examined.length ||
        Number(validIssues?.results[0]?.count) !== outcomes.length) {
      throw new VaultError('invalid_review', 'Review entries must match this session and space.')
    }
    if (session.completed_at) throw new VaultError('review_complete', 'Start a new checkup for new changes.')
    const now = new Date().toISOString()
    const mutations: D1PreparedStatement[] = [
      db.prepare(`
        INSERT INTO reviewed_changes (sequence, checkup_id, reviewed_at)
        SELECT j.sequence, ?, ?
        FROM changes j JOIN json_each(?) e ON j.sequence = json_extract(e.value, '$.sequence')
        WHERE j.space_id = ? AND j.sequence <= ?
        ON CONFLICT (sequence) DO NOTHING
      `).bind(session.id, now, examinedJson, session.space_id, session.through_sequence),
    ]
    for (const outcome of outcomes) {
      mutations.push(db.prepare(`
        UPDATE issues SET status = ?, closed_at = ?, closed_by = ?
        WHERE id = ? AND space_id = ? AND status IN ('open', 'deferred')
      `).bind(outcome.status, now, principal.id, outcome.issue_id, session.space_id))
    }
    mutations.push(db.prepare(`
      INSERT INTO checkup_outcomes (id, checkup_id, completed_at, examined_sequences, summary, issue_outcomes)
      SELECT ?, ?, ?, ?, ?, json_group_array(json(report.value))
      FROM json_each(?) report JOIN issues e ON e.id = json_extract(report.value, '$.issue_id')
      WHERE e.space_id = ? AND e.status = json_extract(report.value, '$.status')
      ON CONFLICT (id) DO NOTHING
    `).bind(uniqueId, session.id, now, JSON.stringify(examined.map((item) => item.sequence)),
      input.summary, outcomesJson, session.space_id))
    mutations.push(db.prepare(`
      UPDATE checkups SET completed_at = ?
      WHERE id = ? AND completed_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM changes j
        LEFT JOIN reviewed_changes examined ON examined.sequence = j.sequence
        WHERE j.space_id = ? AND j.sequence <= ? AND examined.sequence IS NULL
      )
    `).bind(now, session.id, session.space_id, session.through_sequence))
    await db.batch(mutations)
    const current = await this.session(session.id)
    return { session_id: session.id, completed: Boolean(current.completed_at), examined: examined.length }
  }
}
