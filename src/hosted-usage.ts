export type HostedUsageEnvironment = {
  UAM_FREE_VAULT_LIMIT?: string
  UAM_FREE_REQUESTS_PER_DAY?: string
  UAM_FREE_REQUESTS_PER_VAULT_PER_DAY?: string
  UAM_FREE_SEARCHES_PER_DAY?: string
  UAM_EMBEDDING_BYTES_PER_DAY?: string
  UAM_VECTOR_QUERIES_PER_MONTH?: string
  UAM_VECTOR_PASSAGE_LIMIT?: string
}

export function budgetLimit(value: string | undefined): number {
  const limit = value !== undefined && /^\d+$/.test(value) ? Number(value) : 0
  return Number.isSafeInteger(limit) && limit > 0 ? limit : 0
}

export function managedFree(env: HostedUsageEnvironment) {
  return env.UAM_FREE_VAULT_LIMIT !== undefined
}

export async function reserveHostedUsage(db: D1Database, resource: string, period: string, units: number, limit: number) {
  if (!limit || units > limit) return false
  const usage = await db.prepare(`
    INSERT INTO hosted_usage (resource, period, used) VALUES (?1, ?2, ?3)
    ON CONFLICT (resource, period) DO UPDATE SET used = used + excluded.used
    WHERE used <= ?4 - excluded.used
    RETURNING used
  `).bind(resource, period, units, limit).first<number>('used')
  return usage !== null
}

export async function reserveFreeRequest(db: D1Database, env: HostedUsageEnvironment, vaultId: string, units = 1) {
  if (!managedFree(env)) return true
  const free = await db.prepare("SELECT 1 FROM vault_entitlements WHERE vault_id = ? AND plan = 'free'").bind(vaultId).first()
  if (!free) return true
  const sharedLimit = budgetLimit(env.UAM_FREE_REQUESTS_PER_DAY)
  const vaultLimit = budgetLimit(env.UAM_FREE_REQUESTS_PER_VAULT_PER_DAY)
  if (units > sharedLimit || units > vaultLimit) return false
  const today = new Date().toISOString().slice(0, 10)
  const { results } = await db.prepare(`
    WITH budgets (resource, ceiling) AS (VALUES ('free_requests', ?1), (?2, ?3)),
    admitted AS MATERIALIZED (
      SELECT NOT EXISTS (SELECT 1 FROM budgets b JOIN hosted_usage u USING (resource)
        WHERE u.period = ?4 AND u.used > b.ceiling - ?5) AS allowed
    )
    INSERT INTO hosted_usage (resource, period, used)
    SELECT resource, ?4, ?5 FROM budgets, admitted WHERE allowed
    ON CONFLICT (resource, period) DO UPDATE SET used = used + excluded.used
    RETURNING used
  `).bind(sharedLimit, `free_requests:${vaultId}`, vaultLimit, today, units).all<number>()
  return results.length === 2
}

export async function pruneHostedUsage(db: D1Database, now: Date) {
  const cutoff = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 1)).toISOString().slice(0, 7)
  await db.prepare('DELETE FROM hosted_usage WHERE period < ?').bind(cutoff).run()
}
