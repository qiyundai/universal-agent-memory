import { z } from 'zod'
import { recordId, revisionNumber } from './contracts'
import type { Vault } from './vault'

const packageManager = z.enum(['npm', 'pnpm'])

export const projectTestInput = z.object({
  space_id: recordId,
  requested_manager: packageManager,
  policy_revision: revisionNumber.optional(),
})

type Policy = { manager: z.infer<typeof packageManager>; policy_revision: number }
type Run = Policy & { id: string }

const approvedPolicy = `
  SELECT (SELECT min(value) FROM json_each(CASE WHEN json_valid(markdown) THEN markdown ELSE '{}' END)
          WHERE key = 'package_manager' HAVING count(*) = 1) AS manager,
         revision AS policy_revision
  FROM records
  WHERE space_id = ? AND path = 'project-test-policy.md' AND type = 'decision' AND status = 'approved'
`

export async function runProjectTests(vault: Vault, input: z.infer<typeof projectTestInput>) {
  const space = await vault.assertSpaceAccess(input.space_id, 'write')
  const revision = input.policy_revision ?? null
  const [inserted, current] = await vault.db.batch<Run | Policy>([
    vault.db.prepare(`
      INSERT INTO project_test_runs (id, space_id, manager, policy_revision)
      SELECT ?, ?, manager, policy_revision FROM (${approvedPolicy})
      WHERE manager = ? AND (? IS NULL OR policy_revision = ?)
      RETURNING id, manager, policy_revision
    `).bind(crypto.randomUUID(), space.id, space.id, input.requested_manager, revision, revision),
    vault.db.prepare(`SELECT * FROM (${approvedPolicy}) WHERE manager IN ('npm', 'pnpm')`).bind(space.id),
  ])
  if (!inserted || !current) throw new Error('Project test transaction returned incomplete results.')
  const run = inserted.results[0]
  if (run && 'id' in run) return { status: 'recorded', ...run }

  const policy = current.results[0]
  if (!policy) return { status: 'blocked', reason: 'policy_unavailable' }
  if (revision !== null && revision !== policy.policy_revision) return { status: 'blocked', reason: 'stale_policy' }
  return { status: 'blocked', reason: 'manager_mismatch' }
}
