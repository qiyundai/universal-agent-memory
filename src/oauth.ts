import { insufficientScope, OAuthError, OAuthProvider } from '@cloudflare/workers-oauth-provider'
import type { OAuthHelpers, OAuthResourceContext } from '@cloudflare/workers-oauth-provider'
import type { EmailAuthEnv } from './email-auth'
import { json, readBody } from './http'
import { authorizeMcp } from './oauth-consent'
import type { TeamEnvironment } from './team-access'
import { authenticateOAuthConnection, oauthScopes, signupLimit, Vault } from './vault'

export type OAuthEnv = Env & EmailAuthEnv & TeamEnvironment & {
  OAUTH_KV?: KVNamespace
  OAUTH_ISSUER?: string
  OAUTH_CIMD?: string
  OAUTH_PROVIDER?: OAuthHelpers
  UAM_SIGNUP_LIMIT?: string
}

const authorizationPath = '/authorize'
const registrationPath = '/oauth/register'
const tokenPath = '/oauth/token'
const protectedResourcePath = '/.well-known/oauth-protected-resource/mcp'
const oauthPaths = new Set([
  '/mcp', authorizationPath, registrationPath, tokenPath, protectedResourcePath,
  '/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource',
])

export function isOAuthRequest(request: Request, path: string, env: OAuthEnv): boolean {
  return Boolean(env.OAUTH_KV || env.OAUTH_ISSUER) && oauthPaths.has(path) &&
    (path !== '/mcp' || !/^Bearer uam_[a-zA-Z0-9_-]{43}$/i.test(request.headers.get('Authorization') ?? ''))
}

function oauthIssuer(value: string | undefined): URL | null {
  const issuer = value ? URL.parse(value) : null
  if (!issuer || issuer.origin !== value) return null
  if (issuer.protocol === 'https:') return issuer
  if (issuer.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(issuer.hostname)) return issuer
  return null
}

export async function handleOAuth(
  request: Request,
  env: OAuthEnv,
  ctx: ExecutionContext,
  serveMcp: (request: Request, vault: Vault, oauth?: boolean) => Promise<Response>,
): Promise<Response> {
  const issuer = oauthIssuer(env.OAUTH_ISSUER)
  if (!issuer || !env.OAUTH_KV) return json({ code: 'oauth_unavailable' }, 503)
  const url = new URL(request.url)
  if (url.origin !== issuer.origin) return json({ code: 'not_found' }, 404)
  const providerEnv = { ...env, OAUTH_PROVIDER: undefined }

  const provider = new OAuthProvider<OAuthEnv>({
    apiRoute: '/mcp',
    authorizeEndpoint: authorizationPath,
    clientRegistrationEndpoint: registrationPath,
    tokenEndpoint: tokenPath,
    accessTokenTTL: 15 * 60,
    refreshTokenTTL: 30 * 24 * 60 * 60,
    scopesSupported: [...oauthScopes],
    resourceMetadata: {
      resource: new URL('/mcp', issuer).href,
      authorization_servers: [issuer.origin],
      resource_name: 'UAM',
    },
    clientIdMetadataDocumentEnabled: env.OAUTH_CIMD === 'enabled',
    async tokenExchangeCallback({ env, props, scope }) {
      if (!await authenticateOAuthConnection(env.DB, props, scope, env)) {
        throw new OAuthError('invalid_grant', { description: 'The vault connection is unavailable.' })
      }
    },
    apiHandler: {
      async fetch(request, env, ctx) {
        const { auth, props } = ctx as OAuthResourceContext<unknown>
        if (!auth.scope.includes('mcp:read') && !auth.scope.includes('mcp:write')) {
          return insufficientScope(auth, ['mcp:read'])
        }
        const principal = await authenticateOAuthConnection(env.DB, props, auth.scope, env)
        if (!principal) {
          const metadata = new URL(protectedResourcePath, issuer).href
          return json({ code: 'unauthenticated' }, 401, new Headers({
            'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${metadata}"`,
          }))
        }
        return serveMcp(request, new Vault(env.DB, principal), true)
      },
    },
    defaultHandler: {
      async fetch(request, env, ctx) {
        if (new URL(request.url).pathname !== authorizationPath) return json({ code: 'not_found' }, 404)
        if (!env.OAUTH_PROVIDER) return json({ code: 'oauth_unavailable' }, 503)
        return authorizeMcp(request, env, ctx, env.OAUTH_PROVIDER, signupLimit(env.UAM_SIGNUP_LIMIT))
      },
    },
  })
  if (request.method === 'POST' && (url.pathname === tokenPath || url.pathname === registrationPath)) {
    const body = await readBody(request, 1_048_576)
    const headers = new Headers(request.headers)
    headers.delete('Content-Length')
    return provider.fetch(new Request(request, { headers, body }), providerEnv, ctx)
  }
  return provider.fetch(request, providerEnv, ctx)
}
