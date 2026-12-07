import { VaultError } from './contracts'
import { requireSpace, type Vault } from './vault'

export const reminderCadences = [0, 1, 7, 30] as const
export type ReminderCadence = typeof reminderCadences[number]

export type ReviewReminder = {
  id: number
  status: 'due' | 'deferred' | 'started'
  reason: 'cadence' | 'changes'
  deferred_until: string | null
  session_id: string | null
}

const availableCheckupSql = `
  SELECT s.id FROM checkups s
  JOIN connections c ON c.id = s.delegate_id AND c.scope = 'memory'
  JOIN connection_spaces cs ON cs.connection_id = c.id AND cs.space_id = s.space_id
  WHERE s.reminder_id = r.id AND s.space_id = r.space_id AND s.completed_at IS NULL
    AND c.revoked_at IS NULL AND c.expires_at > ?1
`

export function visibleReminder(db: D1Database, spaceId: string) {
  return db.prepare(`
    SELECT r.id, r.status, r.reason, r.deferred_until, (${availableCheckupSql}) AS session_id
    FROM checkup_reminders r
    WHERE r.space_id = ?2 AND (
      r.status IN ('due', 'deferred') OR (r.status = 'started' AND EXISTS (${availableCheckupSql}))
    )
  `).bind(new Date().toISOString(), spaceId)
}

function scheduleStatements(db: D1Database, now: string, spaceId: string | null) {
  return [
    db.prepare(`
      DELETE FROM checkup_reminders AS r
      WHERE r.updated_at <= ?1 AND (?2 IS NULL OR r.space_id = ?2) AND (
        (r.status = 'started' AND NOT EXISTS (${availableCheckupSql}))
        OR (r.status <> 'started' AND NOT EXISTS (
          SELECT 1 FROM review_preferences p WHERE p.space_id = r.space_id AND (
            (r.reason = 'cadence' AND p.cadence_days > 0) OR (r.reason = 'changes' AND p.change_threshold > 0)
            OR (r.status = 'dismissed' AND (p.cadence_days > 0 OR p.change_threshold > 0))
          )
        ))
        OR (r.status IN ('due', 'deferred') AND EXISTS (
          SELECT 1 FROM checkups c WHERE c.space_id = r.space_id AND c.completed_at >= r.invited_at
            AND c.completed_at <= ?1 AND c.through_sequence >= r.through_sequence
        ))
      )
    `).bind(now, spaceId),
    db.prepare(`
      UPDATE checkup_reminders
      SET status = 'due', deferred_until = NULL, updated_at = ?1
      WHERE status = 'deferred' AND deferred_until <= ?1 AND (?2 IS NULL OR space_id = ?2)
    `).bind(now, spaceId),
    db.prepare(`
      WITH enrolled AS MATERIALIZED (
        SELECT p.space_id, p.cadence_days, p.change_threshold, p.configured_at,
               dismissed.updated_at AS dismissed_at, dismissed.through_sequence AS dismissed_through
        FROM review_preferences p LEFT JOIN checkup_reminders dismissed ON dismissed.space_id = p.space_id
        WHERE p.configured_at <= ?1 AND (?2 IS NULL OR p.space_id = ?2)
          AND (p.cadence_days > 0 OR p.change_threshold > 0)
          AND (dismissed.id IS NULL OR (dismissed.status = 'dismissed' AND dismissed.updated_at <= ?1))
      ), totals AS (
        SELECT p.space_id, count(j.sequence) AS pending, coalesce(max(j.sequence), 0) AS through_sequence
        FROM enrolled p LEFT JOIN changes j ON j.space_id = p.space_id AND j.committed_at <= ?1
          AND NOT EXISTS (SELECT 1 FROM reviewed_changes reviewed WHERE reviewed.sequence = j.sequence)
        GROUP BY p.space_id
      ), eligible AS (
        SELECT p.space_id, t.through_sequence,
               CASE WHEN p.change_threshold > 0 AND t.pending >= p.change_threshold
                           AND t.through_sequence > coalesce(p.dismissed_through, 0) THEN 'changes'
                    WHEN p.cadence_days > 0 AND julianday(?1) - julianday(max(
                      p.configured_at, coalesce(p.dismissed_at, p.configured_at),
                      coalesce((SELECT max(c.completed_at) FROM checkups c
                                WHERE c.space_id = p.space_id AND c.completed_at <= ?1), p.configured_at)
                    )) >= p.cadence_days THEN 'cadence'
                END AS reason
        FROM enrolled p JOIN totals t ON t.space_id = p.space_id
      )
      INSERT INTO checkup_reminders (space_id, status, reason, through_sequence, invited_at, updated_at)
      SELECT space_id, 'due', reason, through_sequence, ?1, ?1 FROM eligible WHERE reason IS NOT NULL
      ON CONFLICT (space_id) DO UPDATE SET id = excluded.id, status = 'due', reason = excluded.reason,
        through_sequence = excluded.through_sequence, invited_at = ?1, updated_at = ?1, deferred_until = NULL
      WHERE checkup_reminders.status = 'dismissed'
    `).bind(now, spaceId),
  ]
}

export async function scheduleCheckupReminders(db: D1Database, scheduledTime: number) {
  await db.batch(scheduleStatements(db, new Date(scheduledTime).toISOString(), null))
}

export async function configureCheckupReminders(vault: Vault, spaceId: string, cadence: ReminderCadence, threshold: number) {
  if (vault.principal.role !== 'owner') throw new VaultError('owner_required', 'The owner configures checkup reminders.')
  requireSpace(vault.principal, spaceId, true)
  const now = new Date().toISOString()
  await vault.db.batch([
    vault.db.prepare(`
      INSERT INTO review_preferences (space_id, cadence_days, change_threshold, configured_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (space_id) DO UPDATE SET cadence_days = excluded.cadence_days,
        change_threshold = excluded.change_threshold,
        configured_at = CASE WHEN cadence_days <> excluded.cadence_days THEN excluded.configured_at ELSE configured_at END
    `).bind(spaceId, cadence, threshold, now),
    ...scheduleStatements(vault.db, now, spaceId),
  ])
}

export async function respondToCheckupReminder(vault: Vault, spaceId: string, id: number, response: 'deferred' | 'dismissed') {
  if (vault.principal.role !== 'owner') throw new VaultError('owner_required', 'The owner responds to checkup reminders.')
  requireSpace(vault.principal, spaceId, true)
  const now = Date.now()
  const deferredUntil = response === 'deferred' ? new Date(now + 86_400_000).toISOString() : null
  const result = await vault.db.prepare(`
    UPDATE checkup_reminders
    SET status = ?3, updated_at = ?4, deferred_until = ?5,
        through_sequence = CASE WHEN ?3 = 'dismissed' THEN max(through_sequence, coalesce((
          SELECT max(sequence) FROM changes WHERE space_id = ?1
        ), 0)) ELSE through_sequence END
    WHERE space_id = ?1 AND id = ?2 AND status IN ('due', 'deferred')
  `).bind(spaceId, id, response, new Date(now).toISOString(), deferredUntil).run()
  if (!result.meta.changes) throw new VaultError('not_found', 'This reminder is no longer available.')
}
