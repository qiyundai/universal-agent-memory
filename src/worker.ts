import { z } from 'zod'
import { Checkups } from './checkups'
import { recordId, revisionNumber, VaultError } from './contracts'
import { reviewRelationship } from './graph'
import { json, readBody, RequestTooLarge } from './http'
import { memoryMcp } from './mcp'
import { sourceRequest } from './note-sources'
import { scheduleCheckupReminders } from './reminders'
import { explorer } from './ui/explorer'
import { admitVaultRequest, isVaultStorageLimit, mcpRequestKind, storageLimitMessage } from './usage'
import { authenticate, Vault } from './vault'

const checkupRequest = z.object({ space_id: recordId, delegate_id: recordId })
const approvalRequest = z.object({ record_id: recordId, expected_revision: revisionNumber })
const relationshipReview = z.object({ relationship_id: recordId, status: z.enum(['accepted', 'dismissed']) })

async function trialRequest(request: Request, path: string, vault: Vault): Promise<Response> {
  if (vault.principal.role !== 'owner') return json({ code: 'owner_required' }, 403)
  if (request.method !== 'POST') return json({ code: 'method_not_allowed' }, 405)
  const input: unknown = JSON.parse(await readBody(request, 4096))
  if (path === '/trial/checkups') {
    const { space_id, delegate_id } = checkupRequest.parse(input)
    return json(await new Checkups(vault).start(space_id, delegate_id), 201)
  }
  if (path === '/trial/relationships') {
    const { relationship_id, status } = relationshipReview.parse(input)
    return json(await reviewRelationship(vault, relationship_id, status))
  }
  const { record_id, expected_revision } = approvalRequest.parse(input)
  return json(await vault.approve(record_id, expected_revision))
}

async function fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const path = new URL(request.url).pathname
  const clientAddress = request.headers.get('CF-Connecting-IP') ?? 'local'
  if (path === '/health' && request.method === 'GET') {
    try {
      if (!(await env.REQUEST_LIMIT.limit({ key: `health:${clientAddress}` })).success) {
        return json({ code: 'rate_limited' }, 429, new Headers({ 'Retry-After': '60' }))
      }
      await env.DB.prepare('SELECT vault_id FROM vault_usage LIMIT 1').first()
      return json({ status: 'ok' }, 200, new Headers({ 'Cache-Control': 'no-store' }))
    } catch {
      console.error({ event: 'vault_health_failed' })
      return json({ status: 'unavailable' }, 503, new Headers({ 'Cache-Control': 'no-store' }))
    }
  }
  if (path === '/vault' || path.startsWith('/vault/')) return explorer(request, env, ctx)
  const trial = env.TRIAL_MODE === 'enabled' &&
    ['/trial/checkups', '/trial/approvals', '/trial/relationships'].includes(path)
  const source = path.startsWith('/sources/')
  if (path !== '/mcp' && !trial && !source) return json({ code: 'not_found' }, 404)
  try {
    if (!(await env.REQUEST_LIMIT.limit({ key: `request:${clientAddress}` })).success) {
      return json({ code: 'rate_limited' }, 429, new Headers({ 'Retry-After': '60' }))
    }
    if (request.headers.has('Origin')) {
      return json({ code: 'origin_not_allowed' }, 403)
    }
    if (source) return await sourceRequest(request, env.DB, path)
    const principal = await authenticate(env.DB, request.headers.get('Authorization'))
    if (!principal) {
      return json({ code: 'unauthenticated' }, 401, new Headers({ 'WWW-Authenticate': 'Bearer' }))
    }
    const vault = new Vault(env.DB, principal)
    if (trial) return await trialRequest(request, path, vault)
    if (request.method !== 'POST') return json({ code: 'method_not_allowed' }, 405, new Headers({ Allow: 'POST' }))
    const body = await readBody(request, 160_000)
    if (!(await admitVaultRequest(env.DB, principal.vault_id, mcpRequestKind(body)))) {
      return json({ code: 'request_limit' }, 429, new Headers({ 'Retry-After': '60' }))
    }
    const forwarded = new Request(request.url, { method: 'POST', headers: request.headers, body })
    const result = await memoryMcp(vault).fetch(forwarded)
    const headers = new Headers(result.headers)
    headers.set('Cache-Control', 'no-store')
    headers.set('X-Content-Type-Options', 'nosniff')
    return new Response(result.body, { status: result.status, headers })
  } catch (error) {
    if (error instanceof RequestTooLarge) return json({ code: 'request_too_large' }, 413)
    if (isVaultStorageLimit(error)) return json({ code: 'storage_limit', message: storageLimitMessage }, 409)
    if (error instanceof z.ZodError || error instanceof SyntaxError) return json({ code: 'invalid_request' }, 400)
    if (error instanceof VaultError) {
      const status = error.code === 'not_found' ? 404 : error.code === 'revision_conflict' ? 409
        : error.code === 'invalid_source' ? 400 : 403
      return json({ code: error.code, message: error.message, ...error.details }, status)
    }
    console.error({ event: 'memory_request_failed', error: error instanceof Error ? error.name : 'UnknownError' })
    return json({ code: 'unavailable' }, 503)
  }
}

export default {
  fetch,
  scheduled: async (controller, env) => {
    try {
      await scheduleCheckupReminders(env.DB, controller.scheduledTime)
    } catch {
      throw new Error('vault_checkup_scheduler_failed')
    }
  },
} satisfies ExportedHandler<Env>
