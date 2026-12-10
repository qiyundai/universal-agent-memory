import { authorizationErrorRedirect, AuthorizationError, CimdFetchError, type ConsentDescription, type OAuthHelpers } from '@cloudflare/workers-oauth-provider'
import { emailAuthEnabled, emailIdentity, emailLoginLocation, type EmailAuthEnv } from './email-auth'
import { readBody, RequestTooLarge } from './http'
import type { TeamEnvironment } from './team-access'
import { onboardingLayout } from './ui/onboarding'
import { html } from './ui/views'
import {
  authenticateOwner, createOAuthConnection, oauthScopes, ownerSignupPolicy, personalSpaceTitle, provisionOAuthOwner,
  revokeOAuthConnection, type OwnerSignupEnvironment, type Principal,
} from './vault'

const [readScope, writeScope, offlineScope] = oauthScopes
const newSpace = 'new'

function responseHeaders(headers = new Headers()) {
  headers.set('Cache-Control', 'no-store')
  headers.set('Referrer-Policy', 'no-referrer')
  headers.set('X-Content-Type-Options', 'nosniff')
  return headers
}

function page(title: string, content: string, status = 200, headers = new Headers(), callback?: URL) {
  const target = callback?.origin === 'null' ? callback.protocol : callback?.origin
  const formAction = target ? `'self' ${target}` : "'self'"
  responseHeaders(headers)
  headers.set('Content-Type', 'text/html; charset=utf-8')
  headers.set('Content-Security-Policy', `default-src 'none'; style-src 'self'; font-src 'self'; base-uri 'none'; form-action ${formAction}; frame-ancestors 'none'`)
  if (callback) headers.set('Referrer-Policy', 'same-origin')
  return new Response(onboardingLayout(title, content), { status, headers })
}

function notice(message: string, status: number) {
  return page('Connect to your vault', `<p class="notice" role="alert">${html(message)}</p>`, status)
}

function redirect(location: string, headers = new Headers()) {
  headers.set('Location', location)
  return new Response(null, { status: 302, headers: responseHeaders(headers) })
}

function spaceChoice(owner: Principal | null) {
  if (!owner) return `<p>Start with a private memory space named <strong>${html(personalSpaceTitle)}</strong>.</p>
    <input type="hidden" name="space" value="${newSpace}">`
  if (owner.spaces.length === 1) {
    const [space] = owner.spaces
    return space ? `<p>Memory space <strong>${html(space.title)}</strong></p>
      <input type="hidden" name="space" value="${html(space.id)}">` : ''
  }
  const spaceLabel = (space: Principal['spaces'][number]) => html(
    (space.teamId ? `${space.teamTitle} · ${space.title}` : space.title) + (space.access === 'read' ? ' (read only)' : ''),
  )
  if (owner.spaces.length > 5) return `<div class="field">
    <label for="space">Memory space</label><select class="input" id="space" name="space" required>
      <option value="">Choose a memory space</option>
      ${owner.spaces.map((space) => `<option value="${html(space.id)}">${spaceLabel(space)}</option>`).join('')}
    </select></div>`
  return `<fieldset class="onboarding-options stack-tight"><legend>Memory space</legend>
    ${owner.spaces.map((space) => `<label class="choice-row">
      <input type="radio" name="space" value="${html(space.id)}" required>
      <span>${spaceLabel(space)}</span>
    </label>`).join('')}</fieldset>`
}

function mayRequestWrite(scopes: readonly string[]) {
  return scopes.includes(writeScope) || !scopes.includes(readScope)
}

function consentPage(details: ConsentDescription, handle: string, owner: Principal | null, headers: Headers) {
  const canWrite = mayRequestWrite(details.scope) && (!owner || owner.spaces.some((space) => space.access === 'write'))
  const accessChoice = canWrite ? `<fieldset class="onboarding-options stack-tight"><legend>Access</legend>
      <label class="choice-row"><input type="radio" name="access" value="read" checked><span>Read only</span></label>
      <label class="choice-row"><input type="radio" name="access" value="write"><span>Read and write</span></label>
    </fieldset>` : '<p>Access <strong>Read only</strong></p><input type="hidden" name="access" value="read">'
  return page('Connect to your vault', `
    <div class="onboarding-consent-summary stack-tight">
      <p><strong>${html(details.clientName)}</strong> is requesting access to UAM.</p>
      ${details.clientDomain ? `<p>Client domain <strong>${html(details.clientDomain)}</strong></p>` : '<p>The client name is self-reported.</p>'}
      <p>Sign-in returns to <strong>${html(details.redirectHost)}</strong>.</p>
      ${details.redirectIsLoopback ? '<p>Only connect if you started the app on this device.</p>' : ''}
    </div>
    <form method="post" action="/authorize" class="stack" aria-labelledby="onboarding-title">
      <input type="hidden" name="handle" value="${html(handle)}">
      ${spaceChoice(owner)}
      ${accessChoice}
      <p>You can revoke access anytime in Connections.</p>
      <div class="onboarding-actions">
        <button class="button button-primary" type="submit" name="decision" value="approve">Connect</button>
        <button class="button" type="submit" name="decision" value="deny" formnovalidate>Cancel</button>
      </div>
    </form>`, 200, headers, new URL(details.redirectUri))
}

export async function authorizeMcp(request: Request, env: Env & EmailAuthEnv & TeamEnvironment & OwnerSignupEnvironment,
  ctx: ExecutionContext, helpers: OAuthHelpers): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'POST') {
    return new Response(null, { status: 405, headers: responseHeaders(new Headers({ Allow: 'GET, POST' })) })
  }
  const emailMode = emailAuthEnabled(env)
  const email = emailMode ? await emailIdentity(request, env) : (await ctx.access?.getIdentity())?.email?.trim().toLowerCase()
  if (!email) {
    if (emailMode && request.method === 'GET') return redirect(emailLoginLocation(new URL(request.url)))
    return notice('Sign in to UAM to connect this client.', 401)
  }
  const signup = ownerSignupPolicy(env, emailMode)

  try {
    if (request.method === 'GET') {
      const authorization = await helpers.parseAuthRequest(request)
      const details = await helpers.describeConsent(authorization)
      if (details.scope.some((scope) => !oauthScopes.some((supported) => supported === scope))) {
        return redirect(authorizationErrorRedirect(authorization, 'invalid_scope', 'This client requested unsupported permissions.'))
      }
      const owner = await authenticateOwner(env.DB, email, env)
      if (!owner && signup.closed) return notice('New UAM vaults are unavailable right now.', 403)
      if (owner && !owner.spaces.length) return notice('No memory spaces are available to connect.', 403)
      const { handle, headers } = await helpers.beginConsent(authorization)
      return consentPage(details, handle, owner, headers)
    }

    if (request.headers.get('Origin') !== new URL(request.url).origin) {
      return notice('Open the connection page in this browser before continuing.', 403)
    }
    if (request.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
      return notice('Submit the connection form to continue.', 415)
    }
    const fields = new URLSearchParams(await readBody(request, 4096))
    const handle = fields.get('handle')
    const decision = fields.get('decision')
    if (!handle || (decision !== 'approve' && decision !== 'deny')) {
      return notice('Start the connection again and choose whether to allow access.', 400)
    }
    if (decision === 'deny') {
      const denied = await helpers.denyConsent(request, handle)
      return redirect(denied.redirectTo, denied.headers)
    }

    const selectedSpace = fields.get('space')
    const access = fields.get('access')
    if (!selectedSpace || (access !== 'read' && access !== 'write')) {
      return notice('Choose a memory space and an access level before connecting.', 400)
    }
    const approved = await helpers.approveConsent(request, handle)
    const requested = approved.request.scope
    if (access === 'write' && !mayRequestWrite(requested)) {
      return notice('This client requested read-only access. Start the connection again to continue.', 400)
    }
    const selection = selectedSpace === newSpace
      ? await provisionOAuthOwner(env.DB, email, signup)
      : { owner: await authenticateOwner(env.DB, email, env), projectId: selectedSpace }
    if (selectedSpace === newSpace && !selection && (signup.vaultLimit !== null || signup.freeVaultLimit !== null)) {
      return notice('New UAM vaults are unavailable right now. If you already have a vault, start the connection again.', 403)
    }
    const owner = selection?.owner
    const space = owner?.spaces.find((space) => space.id === selection?.projectId)
    if (!owner || !space || (access === 'write' && space.access !== 'write')) {
      return notice('That memory space or access level is unavailable. Start the connection again.', 403)
    }
    const details = await helpers.describeConsent(approved.request)
    const scope = [readScope, ...(access === 'write' ? [writeScope] : []), ...(requested.includes(offlineScope) ? [offlineScope] : [])]
    const grant = await createOAuthConnection(env.DB, owner, email, space.id, details.clientName, access)
    try {
      const { redirectTo } = await helpers.completeAuthorization({
        request: approved.request, userId: owner.id, metadata: {}, scope, props: grant, revokeExistingGrants: false,
      })
      return redirect(redirectTo, approved.headers)
    } catch (error) {
      await revokeOAuthConnection(env.DB, grant)
      throw error
    }
  } catch (error) {
    if (error instanceof RequestTooLarge) return notice('The connection form was too large.', 413)
    if (error instanceof AuthorizationError) {
      if (request.method === 'GET' && error.redirectTo) return redirect(error.redirectTo)
      return notice('The connection request is invalid or expired. Start again in the connecting app.', 400)
    }
    if (error instanceof CimdFetchError) return notice('The client could not be verified. Reconnect using automatic OAuth registration (DCR).', 400)
    throw error
  }
}
