import type { z } from 'zod'
import { automaticFindings, issueColumns, recentOutcomes, reviewIssue, reviewOutcome, type StoredIssue, type StoredOutcome } from './checkup-findings'
import { VaultError, type completeReview, type issueInput } from './contracts'
import { relatedRecords } from './graph'
import { hashToken, spaceActor, spaceVault, type Vault } from './vault'

type Checkup = {
  id: string
  space_id: string
  delegate_id: string
  through_sequence: number
  created_at: string
  completed_at: string | null
}

export class Checkups {
  constructor(readonly vault: Vault) {}

  async start(spaceId: string, delegateId: string) {
    const { principal, db } = this.vault
    const space = await this.vault.assertSpaceAccess(spaceId, 'manage')
    const id = crypto.randomUUID()
    const now = new Date().toISOString()
    const create = db.prepare(`
      INSERT INTO checkups (id, space_id, delegate_id, through_sequence, created_at)
      SELECT ?, cs.space_id, c.id,
             COALESCE((SELECT MAX(sequence) FROM changes WHERE space_id = cs.space_id), 0), ?
      FROM connections c
      JOIN connection_spaces cs ON cs.connection_id = c.id AND cs.vault_id = c.vault_id
      WHERE c.id = ? AND c.vault_id = ? AND cs.space_id = ?
        AND c.revoked_at IS NULL AND c.expires_at > ?
        AND (? IS NULL OR EXISTS (
          SELECT 1 FROM effective_team_spaces m
          JOIN team_agent_bindings a ON a.team_id = m.team_id AND a.space_id = m.space_id AND a.connection_id = c.id
          JOIN effective_team_spaces sponsor ON sponsor.membership_id = a.membership_id AND sponsor.space_id = m.space_id
          WHERE m.membership_id = ? AND m.space_id = cs.space_id AND m.role = 'manager'
        ))
      RETURNING *
    `).bind(id, now, delegateId, spaceVault(principal, spaceId), spaceId, now, space.membershipId ?? null, space.membershipId ?? null)
    const [created] = await db.batch<Checkup>([create, ...automaticFindings(db, id, spaceActor(principal, spaceId), now)])
    const session = created?.results[0]
    if (!session) throw new VaultError('not_found', 'The connection is unavailable for this space.')
    return session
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
    const selected = principal.spaces.find((space) => space.id === session.space_id)
    await this.vault.assertSpaceAccess(session.space_id, principal.role === 'owner' && selected?.teamId ? 'manage' : write ? 'write' : 'read')
    return session
  }

  async read(sessionId: string, after: number, limit: number) {
    const session = await this.session(sessionId)
    const { db, principal } = this.vault
    const [changePage, issuePage, history] = await db.batch<Record<string, unknown>>([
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
        SELECT ${issueColumns} FROM issues i
        WHERE i.space_id = ? AND i.status IN ('open', 'deferred')
        ORDER BY i.reported_at, i.id
        LIMIT 20
      `).bind(session.space_id),
      recentOutcomes(db, session.space_id, session.id),
    ])
    const changes = changePage?.results.slice(0, limit) ?? []
    const recordIds = [...new Set(changes.map((change) => String(change.record_id)))].slice(0, 5)
    const related = await relatedRecords(db, session.space_id, recordIds)
    await this.session(sessionId)
    return {
      ...session,
      access: principal.spaces.find((space) => space.id === session.space_id)?.access,
      changes,
      related,
      next_after: (changePage?.results.length ?? 0) > limit ? changes.at(-1)?.sequence : null,
      issues: ((issuePage?.results ?? []) as StoredIssue[]).map(reviewIssue),
      outcomes: ((history?.results ?? []) as StoredOutcome[]).map(reviewOutcome),
    }
  }

  async flag(input: z.infer<typeof issueInput>) {
    const { db, principal } = this.vault
    await this.vault.assertSpaceAccess(input.space_id, 'write')
    const ids = [...new Set(input.record_ids)].sort()
    const recordIds = JSON.stringify(ids)
    const row = await db.prepare(`
      INSERT INTO issues (id, space_id, kind, record_ids, reason, status, reported_at, reporter_id)
      SELECT ?, ?, ?, ?, ?, 'open', ?, ?
      WHERE (SELECT COUNT(*) FROM records WHERE space_id = ? AND id IN (SELECT value FROM json_each(?))) = ?
      ON CONFLICT (space_id, kind, record_ids, reason) WHERE status IN ('open', 'deferred') DO NOTHING
      RETURNING id
    `).bind(crypto.randomUUID(), input.space_id, input.kind, recordIds, input.reason,
      new Date().toISOString(), spaceActor(principal, input.space_id), input.space_id, recordIds, ids.length).first<{ id: string }>()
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
      `).bind(outcome.status, now, spaceActor(principal, session.space_id), outcome.issue_id, session.space_id))
    }
    mutations.push(db.prepare(`
      INSERT INTO checkup_outcomes (id, checkup_id, completed_at, examined_sequences, summary, issue_outcomes)
      SELECT ?1, ?2, ?3, ?4, ?5, json_group_array(json_object('issue_id', i.id, 'status', i.status) ORDER BY i.id)
      FROM json_each(?6) entry
      JOIN issues i ON i.id = json_extract(entry.value, '$.issue_id') AND i.space_id = ?7
      ON CONFLICT (id) DO NOTHING
    `).bind(uniqueId, session.id, now, JSON.stringify(examined.map((item) => item.sequence)), input.summary, outcomesJson, session.space_id), db.prepare(`
      UPDATE checkups SET completed_at = ?
      WHERE id = ? AND completed_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM changes j
        LEFT JOIN reviewed_changes examined ON examined.sequence = j.sequence
        WHERE j.space_id = ? AND j.sequence <= ? AND examined.sequence IS NULL
      )
    `).bind(now, session.id, session.space_id, session.through_sequence))
    await this.session(input.session_id, true)
    await db.batch(mutations)
    const current = await this.session(session.id)
    return { session_id: session.id, completed: Boolean(current.completed_at), examined: examined.length }
  }
}
