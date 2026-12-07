type RequestKind = 'general' | 'search' | 'sync' | 'checkup' | 'export'

export type VaultUsage = {
  content_bytes: number
  content_limit_bytes: number
  request_limit: number
  window_requests: number
}

function currentMinute() {
  return Math.floor(Date.now() / 60_000)
}

export async function admitVaultRequest(db: D1Database, vaultId: string, kind: RequestKind = 'general') {
  return Boolean(await db.prepare(`
    UPDATE vault_usage SET window_start = max(window_start, ?2),
      window_requests = CASE WHEN window_start < ?2 THEN 1 ELSE window_requests + 1 END,
      requests = requests + 1,
      searches = searches + (?3 = 'search'),
      syncs = syncs + (?3 = 'sync'),
      checkups = checkups + (?3 = 'checkup'),
      exports = exports + (?3 = 'export')
    WHERE vault_id = ?1 AND (window_start < ?2 OR window_requests < request_limit)
    RETURNING window_requests
  `).bind(vaultId, currentMinute(), kind).first())
}

export function vaultUsage(db: D1Database, vaultId: string) {
  return db.prepare(`
    SELECT content_bytes, content_limit_bytes, request_limit,
      CASE WHEN window_start >= ?2 THEN window_requests ELSE 0 END AS window_requests
    FROM vault_usage WHERE vault_id = ?1
  `).bind(vaultId, currentMinute()).first<VaultUsage>()
}

export function mcpRequestKind(body: string): RequestKind {
  try {
    const message: { method?: string; params?: { name?: string } } | null = JSON.parse(body)
    if (message?.method === 'tools/call') {
      const tool = message.params?.name
      if (tool === 'search_memory' || tool === 'find_profile_fields') return 'search'
      if (tool === 'get_checkup' || tool === 'complete_checkup') return 'checkup'
    }
  } catch {
    return 'general'
  }
  return 'general'
}

export const storageLimitMessage = 'This vault has reached its storage limit. Remove notes to free space.'

export function isVaultStorageLimit(error: unknown) {
  return error instanceof Error && error.message.includes('vault_storage_limit')
}
