import { z } from 'zod'
import { readBody, RequestTooLarge } from './http'
import { onboardingLayout } from './ui/onboarding'
import { html } from './ui/views'
import { canSignInWithEmail } from './vault'

export type EmailAuthEnv = Env & {
  EMAIL?: SendEmail
  OAUTH_ISSUER?: string
  UAM_EMAIL_AUTH_SECRET?: string
  UAM_EMAIL_FROM?: string
  UAM_EMAIL_SIGN_IN?: string
}

const loginPath = '/auth/login'
const codePath = '/auth/code'
const logoutPath = '/auth/logout'
const setupPath = '/vault?view=connect'
const flowCookie = '__Host-uam_email_state'
const sessionCookie = '__Host-uam_email_session'
const flowLifetime = 10 * 60
const codeLifetime = 5 * 60
const sessionLifetime = 8 * 60 * 60
const sendCooldown = 60
const sendWindow = 60 * 60
const sendLimit = 3
const attemptLimit = 5
const emailAddress = z.email().max(254)
const tokenPattern = /^[\w-]{43}$/
const text = new TextEncoder()

type Step = 'send' | 'verify'
type Flow = { id: string; destination: string; expires: number }
type Sender = { binding: SendEmail; from: string; secret: string }

export function emailAuthEnabled(env: EmailAuthEnv): boolean {
  return env.UAM_EMAIL_SIGN_IN === 'enabled'
}

function senderConfig(env: EmailAuthEnv): Sender | null {
  const from = emailAddress.safeParse(env.UAM_EMAIL_FROM)
  const secret = env.UAM_EMAIL_AUTH_SECRET
  if (!env.EMAIL || !from.success || !secret || text.encode(secret).length < 32) return null
  return { binding: env.EMAIL, from: from.data, secret }
}

function acceptsOrigin(url: URL, env: EmailAuthEnv) {
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  return secure && (!env.OAUTH_ISSUER || url.origin === env.OAUTH_ISSUER)
}

function safeDestination(value: string | null, origin: string) {
  if (!value || !value.startsWith('/') || value.length > 2048) return setupPath
  const url = URL.parse(value, origin)
  if (!url || url.origin !== origin || (url.pathname !== '/vault' && url.pathname !== '/authorize')) return setupPath
  const destination = url.pathname + url.search
  return destination.length <= 2048 ? destination : setupPath
}

function loginLocation(destination: string) {
  return `${loginPath}?${new URLSearchParams({ return_to: destination })}`
}

export function emailLoginLocation(url: URL): string {
  return loginLocation(safeDestination(url.pathname + url.search, url.origin))
}

function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function decode(value: string) {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (character) => character.charCodeAt(0))
}

function randomToken() {
  return encode(crypto.getRandomValues(new Uint8Array(32)))
}

function randomCode() {
  const range = 1_000_000
  const ceiling = Math.floor(2 ** 32 / range) * range
  const bytes = new Uint8Array(4)
  const sample = new DataView(bytes.buffer)
  let value: number
  do {
    crypto.getRandomValues(bytes)
    value = sample.getUint32(0)
  } while (value >= ceiling)
  return String(value % range).padStart(6, '0')
}

function signingKey(secret: string) {
  return crypto.subtle.importKey('raw', text.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

async function digest(key: CryptoKey, purpose: string, value: string) {
  return encode(new Uint8Array(await crypto.subtle.sign('HMAC', key, text.encode(`${purpose}:${value}`))))
}

function cookieValue(request: Request, name: string) {
  const prefix = `${name}=`
  return request.headers.get('Cookie')?.split(';').map((value) => value.trim())
    .find((value) => value.startsWith(prefix))?.slice(prefix.length) ?? ''
}

function cookie(name: string, token: string, maxAge: number) {
  const sameSite = name === sessionCookie ? 'Lax' : 'Strict'
  return `${name}=${token}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=${sameSite}`
}

async function newFlow(key: CryptoKey, step: Step, destination: string) {
  const id = randomToken()
  const lifetime = step === 'send' ? flowLifetime : codeLifetime
  const expires = Date.now() + lifetime * 1000
  const payload = `${step}.${id}.${expires}.${encode(text.encode(destination))}`
  const signature = await digest(key, 'flow', payload)
  return { id, destination, expires, cookie: cookie(flowCookie, `${payload}.${signature}`, lifetime) }
}

async function readFlow(request: Request, key: CryptoKey, step: Step, state: string): Promise<Flow | null> {
  const flow = cookieValue(request, flowCookie)
  const [stage, id, deadline, destination, signature, extra] = flow.split('.')
  if (stage !== step || !id || !tokenPattern.test(id) || id !== state || !deadline || !destination ||
    !signature || !tokenPattern.test(signature) || extra !== undefined) return null
  if (!/^\d{13}$/.test(deadline) || Number(deadline) <= Date.now() || !/^[\w-]{1,2731}$/.test(destination)) return null
  const payload = flow.slice(0, flow.lastIndexOf('.'))
  if (!await crypto.subtle.verify('HMAC', key, decode(signature), text.encode(`flow:${payload}`))) return null
  const path = new TextDecoder().decode(decode(destination))
  return { id, expires: Number(deadline), destination: safeDestination(path, new URL(request.url).origin) }
}

function responseHeaders(cookies: string[] = []) {
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'Referrer-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
  })
  for (const value of cookies) headers.append('Set-Cookie', value)
  return headers
}

function page(title: string, markup: string, status = 200, cookies?: string[], preview = false, heading?: string) {
  const headers = responseHeaders(cookies)
  headers.set('Content-Type', 'text/html; charset=utf-8')
  return new Response(onboardingLayout(title, markup, {
    headingId: heading ? 'onboarding-title' : 'auth-title', heading, preview,
  }), { status, headers })
}

function notice(message: string, status: number) {
  return page('Sign in to UAM', `<p class="notice" role="alert">${html(message)}</p>
    <a class="button" href="${loginPath}">Start again</a>`, status)
}

function redirect(location: string, cookies: string[]) {
  const headers = responseHeaders(cookies)
  headers.set('Location', location)
  return new Response(null, { status: 303, headers })
}

function emailPage(flow: Flow & { cookie: string }) {
  return page('Sign in to UAM', `<p class="onboarding-lead">Keep project notes and decisions as Markdown. Connect ChatGPT, Claude, or Codex and choose what each can access.</p>
  <form method="post" action="${loginPath}" class="stack" aria-labelledby="auth-title">
    <h2 id="auth-title">Sign in to UAM</h2>
    <input type="hidden" name="state" value="${html(flow.id)}">
    <div class="field">
      <label for="email">Email address</label>
      <input class="input" id="email" name="email" type="email" autocomplete="username" maxlength="254"
        autocapitalize="none" autocorrect="off" spellcheck="false" enterkeyhint="send" required>
    </div>
    <div class="onboarding-actions"><button class="button button-primary" type="submit">Send code</button></div>
  </form>`, 200, [flow.cookie], true, 'One vault for your AI notes.')
}

function verificationPage(flow: Flow, flowHeader?: string, invalid = false) {
  const invalidState = invalid ? ' aria-invalid="true"' : ''
  const message = invalid
    ? '<p class="notice" id="code-help" role="alert">Check the six-digit code or request a new one.</p>'
    : '<p id="code-help">If your address has access, you’ll receive a six-digit code. The code expires in five minutes.</p>'
  return page('Enter your sign-in code', `<form method="post" action="${codePath}" class="stack" aria-labelledby="auth-title">
    <input type="hidden" name="state" value="${html(flow.id)}">
    <div class="field">
      <label for="code">Sign-in code</label>
      ${message}
      <input class="input" id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code"
        pattern="[0-9]{6}" maxlength="6" aria-describedby="code-help"${invalidState}
        autocapitalize="none" autocorrect="off" spellcheck="false" enterkeyhint="done" required>
    </div>
    <div class="onboarding-actions"><button class="button button-primary" type="submit">Verify code</button></div>
  </form><a class="onboarding-text-link" href="${html(loginLocation(flow.destination))}">Request a new code</a>`, invalid ? 400 : 200,
  flowHeader ? [flowHeader] : [], true)
}

async function dispatchCode(db: D1Database, sender: Sender, key: CryptoKey, candidate: string, flow: Flow) {
  const email = emailAddress.safeParse(candidate.trim().toLowerCase())
  if (!email.success || !await canSignInWithEmail(db, email.data)) return
  const code = randomCode()
  const codeDigest = await digest(key, 'code', `${flow.id}:${code}`)
  const now = Date.now()
  const windowStart = new Date(now - sendWindow * 1000).toISOString()
  const [result] = await db.batch<{ id: string }>([
    db.prepare(`
      INSERT INTO email_login_challenges (id, email, code_digest, expires_at, created_at)
      SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (
        SELECT 1 FROM email_login_challenges WHERE email = ? AND created_at > ?
      ) AND (SELECT COUNT(*) FROM email_login_challenges WHERE email = ? AND created_at > ?) < ?
      ON CONFLICT (id) DO NOTHING
      RETURNING id
    `).bind(flow.id, email.data, codeDigest, new Date(flow.expires).toISOString(), new Date(now).toISOString(),
      email.data, new Date(now - sendCooldown * 1000).toISOString(), email.data, windowStart, sendLimit),
    db.prepare('DELETE FROM email_login_challenges WHERE created_at <= ?').bind(windowStart),
  ])
  if (result?.results[0]?.id !== flow.id) return
  await sender.binding.send({
    from: sender.from, to: email.data, subject: 'Your UAM sign-in code',
    text: `Your UAM sign-in code is ${code}. It expires in five minutes.\n\nIf you didn’t request it, you can ignore this email.`,
  })
  console.info({ event: 'email_sign_in_delivery_accepted' })
}

async function verifyCode(env: EmailAuthEnv, key: CryptoKey, flow: Flow, code: string) {
  if (!/^\d{6}$/.test(code)) return verificationPage(flow, undefined, true)
  const codeDigest = await digest(key, 'code', `${flow.id}:${code}`)
  const now = new Date()
  const currentTime = now.toISOString()
  const result = await env.DB.prepare(`
    UPDATE email_login_challenges
    SET attempts = attempts + 1, consumed_at = CASE WHEN code_digest = ? THEN ? ELSE NULL END
    WHERE id = ? AND expires_at > ? AND consumed_at IS NULL AND attempts < ?
    RETURNING email, consumed_at
  `).bind(codeDigest, currentTime, flow.id, currentTime, attemptLimit)
    .first<{ email: string; consumed_at: string | null }>()
  if (!result?.consumed_at || !await canSignInWithEmail(env.DB, result.email)) {
    return verificationPage(flow, undefined, true)
  }
  const token = randomToken()
  await env.DB.batch([
    env.DB.prepare('DELETE FROM email_login_sessions WHERE expires_at <= ?').bind(currentTime),
    env.DB.prepare('INSERT INTO email_login_sessions (token_digest, email, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .bind(await digest(key, 'session', token), result.email,
        new Date(now.getTime() + sessionLifetime * 1000).toISOString(), currentTime),
  ])
  return redirect(flow.destination, [cookie(flowCookie, '', 0), cookie(sessionCookie, token, sessionLifetime)])
}

export async function emailIdentity(request: Request, env: EmailAuthEnv): Promise<string | null> {
  if (!emailAuthEnabled(env) || !acceptsOrigin(new URL(request.url), env)) return null
  const token = cookieValue(request, sessionCookie)
  const sender = senderConfig(env)
  if (!tokenPattern.test(token) || !sender) return null
  const tokenDigest = await digest(await signingKey(sender.secret), 'session', token)
  const session = await env.DB.prepare('SELECT email FROM email_login_sessions WHERE token_digest = ? AND expires_at > ?')
    .bind(tokenDigest, new Date().toISOString()).first<{ email: string }>()
  return session && await canSignInWithEmail(env.DB, session.email) ? session.email : null
}

async function logout(request: Request, env: EmailAuthEnv, key: CryptoKey) {
  const token = cookieValue(request, sessionCookie)
  if (tokenPattern.test(token)) {
    const tokenDigest = await digest(key, 'session', token)
    await env.DB.prepare('DELETE FROM email_login_sessions WHERE token_digest = ?').bind(tokenDigest).run()
  }
  return redirect(loginPath, [cookie(sessionCookie, '', 0), cookie(flowCookie, '', 0)])
}

export async function handleEmailAuth(request: Request, env: EmailAuthEnv, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname
  if (!emailAuthEnabled(env) || !acceptsOrigin(url, env)) return notice('This sign-in page is unavailable.', 404)
  const sender = senderConfig(env)
  if (!sender) return notice('Sign-in is temporarily unavailable.', 503)
  try {
    const key = await signingKey(sender.secret)
    if (path === loginPath && request.method === 'GET') {
      return emailPage(await newFlow(key, 'send', safeDestination(url.searchParams.get('return_to'), url.origin)))
    }
    if (request.method !== 'POST') {
      const headers = responseHeaders()
      headers.set('Allow', path === loginPath ? 'GET, POST' : 'POST')
      return new Response(null, { status: 405, headers })
    }
    if (request.headers.get('Origin') !== url.origin) return notice('Open the sign-in page in this browser.', 403)
    if (path === logoutPath) return await logout(request, env, key)
    if (path !== loginPath && path !== codePath) return notice('This sign-in page is unavailable.', 404)
    const contentType = request.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase()
    if (contentType !== 'application/x-www-form-urlencoded') return notice('Submit the sign-in form to continue.', 415)
    const fields = new URLSearchParams(await readBody(request, 4096))
    const flow = await readFlow(request, key, path === loginPath ? 'send' : 'verify', fields.get('state') ?? '')
    if (!flow) return notice('Your sign-in link expired. Open the sign-in page again.', 403)
    if (path === codePath) return await verifyCode(env, key, flow, fields.get('code') ?? '')

    const verification = await newFlow(key, 'verify', flow.destination)
    const delivery = dispatchCode(env.DB, sender, key, fields.get('email') ?? '', verification)
    ctx.waitUntil(delivery.catch((error: unknown) => {
      const code = error instanceof Error && 'code' in error ? error.code : undefined
      console.error({
        event: 'email_sign_in_delivery_failed',
        code: typeof code === 'string' && /^E_[A-Z_]{1,48}$/.test(code) ? code : undefined,
      })
    }))
    return verificationPage(verification, verification.cookie)
  } catch (error) {
    if (error instanceof RequestTooLarge) return notice('The sign-in form is too large.', 413)
    console.error({ event: 'email_sign_in_failed' })
    return notice('Sign-in is temporarily unavailable.', 503)
  }
}
