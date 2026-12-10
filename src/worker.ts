import { z } from 'zod'
import { billingWebhook, quotaError, type BillingEnvironment } from './billing'
import { Checkups } from './checkups'
import { recordId, revisionNumber, VaultError } from './contracts'
import { emailAuthEnabled, handleEmailAuth } from './email-auth'
import { evidenceIndexTick, evidenceVaultsFor, type EvidenceEnvironment } from './evidence-index'
import { reviewRelationship } from './graph'
import { managedFree, pruneHostedUsage, reserveFreeRequest } from './hosted-usage'
import { json, readBody, RequestTooLarge } from './http'
import { memoryMcp } from './mcp'
import { handleOAuth, isOAuthRequest } from './oauth'
import type { OAuthEnv } from './oauth'
import { cleanupPortableImports, type PortabilityEnv } from './portability'
import { explorer } from './ui/explorer'
import { authenticate, Vault } from './vault'

const checkupRequest = z.object({ space_id: recordId, delegate_id: recordId })
const approvalRequest = z.object({ record_id: recordId, expected_revision: revisionNumber })
const relationshipReview = z.object({ relationship_id: recordId, status: z.enum(['accepted', 'dismissed']) })

type WorkerEnv = OAuthEnv & BillingEnvironment & EvidenceEnvironment & PortabilityEnv & {
  OAUTH_LEGACY_ISSUER?: string
  OAUTH_LEGACY_KV?: KVNamespace
  OAUTH_REGISTRATION_LIMIT?: Env['REQUEST_LIMIT']
  EMAIL_AUTH_LIMIT?: Env['REQUEST_LIMIT']
}

const emailAuthPaths = new Set(['/auth/login', '/auth/code', '/auth/logout'])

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

async function serveMcp(request: Request, vault: Vault, oauth: boolean, env: WorkerEnv): Promise<Response> {
  if (request.method !== 'POST') return json({ code: 'method_not_allowed' }, 405, new Headers({ Allow: 'POST' }))
  const body = await readBody(request, 160_000)
  let units = 1
  if (managedFree(env) && body.trimStart().startsWith('[')) {
    try {
      const batch: unknown = JSON.parse(body)
      if (Array.isArray(batch)) units = Math.max(1, Math.min(batch.length, 100))
    } catch {}
  }
  if (!await reserveFreeRequest(env.DB, env, vault.principal.vault_id, units)) {
    return json({ code: 'quota_reached', message: 'Free usage has reached its daily limit. Try again after 00:00 UTC.' }, 429)
  }
  const forwarded = new Request(request.url, { method: 'POST', headers: request.headers, body })
  const scopes = await evidenceVaultsFor(env.DB, env, vault.principal.vault_id)
  const result = await memoryMcp(vault, oauth, { ...env, UAM_PILOT_VAULTS: scopes.join(',') }).fetch(forwarded)
  const headers = new Headers(result.headers)
  headers.set('Cache-Control', 'no-store')
  headers.set('X-Content-Type-Options', 'nosniff')
  return new Response(result.body, { status: result.status, headers })
}

async function fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url)
  const { pathname: path } = url
  const connectOrigin = env.OAUTH_ISSUER ?? url.origin
  if (env.OAUTH_ISSUER && url.origin === env.OAUTH_LEGACY_ISSUER && url.origin !== env.OAUTH_ISSUER) {
    if (path === '/' && (request.method === 'GET' || request.method === 'HEAD')) {
      const home = new URL('/', env.OAUTH_ISSUER)
      home.search = url.search
      return new Response(null, {
        status: 302, headers: { Location: home.href, 'Cache-Control': 'no-store' },
      })
    }
    env = { ...env, OAUTH_ISSUER: env.OAUTH_LEGACY_ISSUER, OAUTH_KV: env.OAUTH_LEGACY_KV }
  }
  if (path === '/health' && request.method === 'GET') return json({ status: 'ok' })
  const startSignup = path === '/' && request.method === 'GET' && (env.UAM_SIGNUP_LIMIT !== undefined || managedFree(env))
  if (startSignup || path === '/vault' || path.startsWith('/vault/')) return explorer(request, env, ctx, connectOrigin)
  const trial = env.TRIAL_MODE === 'enabled' &&
    ['/trial/checkups', '/trial/approvals', '/trial/relationships'].includes(path)
  const oauth = isOAuthRequest(request, path, env)
  const emailAuth = emailAuthEnabled(env) && emailAuthPaths.has(path) && url.origin === env.OAUTH_ISSUER
  const billing = path === '/billing/stripe-test-webhook'
  if (path !== '/mcp' && !trial && !oauth && !emailAuth && !billing) return json({ code: 'not_found' }, 404)
  const clientAddress = request.headers.get('CF-Connecting-IP') ?? 'local'

  try {
    const registration = path === '/oauth/register' && request.method === 'POST'
    const dedicatedLimiter = emailAuth ? env.EMAIL_AUTH_LIMIT : registration ? env.OAUTH_REGISTRATION_LIMIT : undefined
    const limiter = dedicatedLimiter ?? env.REQUEST_LIMIT
    if (!(await limiter.limit({ key: `request:${clientAddress}` })).success) {
      return json({ code: 'rate_limited' }, 429, new Headers({ 'Retry-After': '60' }))
    }
    if ((path === '/mcp' || trial) && request.headers.has('Origin')) {
      return json({ code: 'origin_not_allowed' }, 403)
    }
    if (emailAuth) return await handleEmailAuth(request, env, ctx)
    if (billing) return await billingWebhook(request, env)
    if (oauth) return await handleOAuth(request, env, ctx, (mcpRequest, vault, oauthRequest = false) =>
      serveMcp(mcpRequest, vault, oauthRequest, env))
    const principal = await authenticate(env.DB, request.headers.get('Authorization'), env)
    if (!principal) {
      return json({ code: 'unauthenticated' }, 401, new Headers({ 'WWW-Authenticate': 'Bearer' }))
    }
    const vault = new Vault(env.DB, principal)
    if (trial) return await trialRequest(request, path, vault)
    return await serveMcp(request, vault, false, env)
  } catch (error) {
    if (error instanceof RequestTooLarge) return json({ code: 'request_too_large' }, 413)
    const quota = quotaError(error)
    if (quota) return json({ code: quota.code, message: quota.message }, 429)
    if (error instanceof z.ZodError || error instanceof SyntaxError) return json({ code: 'invalid_request' }, 400)
    if (error instanceof VaultError) {
      const status = error.code === 'not_found' ? 404 : error.code === 'revision_conflict' ? 409 : 403
      return json({ code: error.code, message: error.message, ...error.details }, status)
    }
    console.error({ event: 'memory_request_failed', error: error instanceof Error ? error.name : 'UnknownError' })
    return json({ code: 'unavailable' }, 503)
  }
}

export default {
  fetch,
  scheduled(event, env, ctx) {
    ctx.waitUntil(evidenceIndexTick(env.DB, env))
    if (env.PORTABILITY_BUCKET) ctx.waitUntil(cleanupPortableImports(env.DB, env.PORTABILITY_BUCKET))
    if (managedFree(env) && event.scheduledTime % 86_400_000 === 0) {
      ctx.waitUntil(pruneHostedUsage(env.DB, new Date(event.scheduledTime)))
    }
  },
} satisfies ExportedHandler<WorkerEnv>
