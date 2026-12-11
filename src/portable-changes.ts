import { z } from 'zod'
import { recordId, VaultError } from './contracts'
import type { Vault } from './vault'

export const memoryChangeInput = z.object({
  space_id: recordId,
  after: z.string().nullable().optional(),
  through: z.string().optional(),
  witness: z.string().optional(),
  limit: z.int().min(1).max(100).default(40),
})

type ChangePageRow = {
  after_sequence: number | null
  through_sequence: number | null
  witness_valid: number
  through_cursor: string | null
  sequence: number | null
  record_id: string | null
  revision: number | null
  portable_cursor: string | null
}

export type MemoryChangePosition = {
  sequence: number | null
  cursor: string | null
  witness_valid: number
}

const cursorPattern = /^[a-f0-9]{32}$/

export function cursorResetRequired() {
  return new VaultError('cursor_reset_required', 'This memory cursor is unavailable. Re-establish a checkpoint for this space.')
}

export async function assertCurrentChangeSpaceAccess(vault: Vault, spaceId: string) {
  const space = await vault.assertSpaceAccess(spaceId)
  if (space.teamId) return
  const { principal, db } = vault
  const grant = await db.prepare(`
    SELECT 1 FROM connections c
    JOIN connection_spaces g ON g.vault_id = c.vault_id AND g.connection_id = c.id
    WHERE c.id = ? AND c.vault_id = ? AND g.space_id = ?
      AND c.revoked_at IS NULL AND c.expires_at > ?
  `).bind(principal.id, principal.vault_id, spaceId, new Date().toISOString()).first()
  if (!grant) throw new VaultError('not_found', 'Space or record unavailable.')
}

export function prepareMemoryChangePosition(db: D1Database, spaceId: string, witness?: string) {
  return db.prepare(`
    SELECT head.sequence, head.portable_cursor AS cursor,
      (?2 IS NULL OR EXISTS (SELECT 1 FROM changes WHERE portable_cursor = ?2 AND space_id = ?1)) AS witness_valid
    FROM (SELECT 1)
    LEFT JOIN changes head ON head.sequence = (SELECT MAX(sequence) FROM changes WHERE space_id = ?1)
  `).bind(spaceId, witness ?? null)
}

export async function readMemoryChanges(vault: Vault, input: z.infer<typeof memoryChangeInput>) {
  const { space_id: spaceId, after, through, witness, limit } = input
  await vault.assertSpaceAccess(spaceId)
  const anchor = after === undefined
  if ((anchor && through !== undefined) || [after, through, witness].some((token) => token != null && !cursorPattern.test(token))) {
    await assertCurrentChangeSpaceAccess(vault, spaceId)
    throw cursorResetRequired()
  }

  const { results } = await vault.db.prepare(`
    WITH bounds AS MATERIALIZED (
      SELECT
        (SELECT sequence FROM changes WHERE portable_cursor = ?2 AND space_id = ?1) AS after_sequence,
        CASE WHEN ?3 IS NULL THEN (SELECT MAX(sequence) FROM changes WHERE space_id = ?1)
          ELSE (SELECT sequence FROM changes WHERE portable_cursor = ?3 AND space_id = ?1)
        END AS through_sequence,
        (?4 IS NULL OR EXISTS (SELECT 1 FROM changes WHERE portable_cursor = ?4 AND space_id = ?1)) AS witness_valid
    ), page AS MATERIALIZED (
      SELECT sequence, record_id, revision, portable_cursor
      FROM changes
      WHERE space_id = ?1 AND NOT ?5
        AND sequence > (SELECT CASE WHEN ?2 IS NULL THEN 0 ELSE after_sequence END FROM bounds WHERE witness_valid)
        AND sequence <= (SELECT through_sequence FROM bounds)
      ORDER BY sequence LIMIT ?6
    )
    SELECT bounds.*, head.portable_cursor AS through_cursor,
      page.sequence, page.record_id, page.revision, page.portable_cursor
    FROM bounds
    LEFT JOIN changes head ON head.sequence = bounds.through_sequence
    LEFT JOIN page ON TRUE
    ORDER BY page.sequence
  `).bind(spaceId, after ?? null, through ?? null, witness ?? null, Number(anchor), limit).all<ChangePageRow>()

  await assertCurrentChangeSpaceAccess(vault, spaceId)
  const bounds = results[0]
  if (!bounds || !bounds.witness_valid ||
    (after != null && (bounds.after_sequence === null || bounds.through_sequence === null || bounds.after_sequence > bounds.through_sequence)) ||
    ((through !== undefined || bounds.through_sequence !== null) && bounds.through_cursor === null)) throw cursorResetRequired()

  const changedRows = results.filter((row) => row.record_id !== null)
  if (changedRows.some((row) => row.portable_cursor === null)) throw cursorResetRequired()
  const last = changedRows.at(-1)
  return {
    changes: changedRows.map(({ record_id, revision }) => ({ record_id, revision })),
    cursor: last?.portable_cursor ?? (anchor ? bounds.through_cursor : after),
    through: bounds.through_cursor,
    has_more: last != null && last.sequence !== bounds.through_sequence,
  }
}
