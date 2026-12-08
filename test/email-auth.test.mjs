import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from '../scripts/bundle.mjs'

const origin = 'https://memory.test'
const alias = 'https://alias.memory.test'
const connectPath = '/vault?view=connect'
const callback = 'http://127.0.0.1:42951/callback'
const sender = 'codes@example.com'
const friend = 'friend@example.com'
const challengeCookie = '__Host-uam_email_state'
const sessionCookie = '__Host-uam_email_session'
const outboxPath = '/cdn-cgi/local/explorer/api/local/email/sending?worker=memory'

function emailTestBundle() {
  const bundle = memoryBundle()
  return {
    ...bundle,
    modules: [{
      type: 'ESModule', path: resolve(bundle.modulesRoot, 'email-test-entry.mjs'),
      contents: `
        import worker from './worker.js'
        export default {
          async fetch(request, env, ctx) {
            if (request.method !== 'POST' || new URL(request.url).pathname !== '/auth/login') {
              return worker.fetch(request, env, ctx)
            }
            const deliveries = []
            const response = await worker.fetch(request, env, { waitUntil: (delivery) => deliveries.push(delivery) })
            await Promise.all(deliveries)
            return response
          },
        }
      `,
    }, ...bundle.modules],
  }
}

async function fixture(t, { emailMode = true, emailRateLimit } = {}) {
  const emulator = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1', cf: false, telemetry: { enabled: false }, unsafeLocalExplorer: emailMode,
    workers: [{
      name: 'memory', routes: ['memory.test/*', 'alias.memory.test/*'], modules: true, ...emailTestBundle(),
      compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
      ...(!emailMode ? { access: { aud: 'memory-access-test', identity: { email: friend } } } : {}),
      bindings: {
        UAM_SIGNUP_LIMIT: '5', OAUTH_ISSUER: origin,
        ...(emailMode ? {
          UAM_EMAIL_SIGN_IN: 'enabled', UAM_EMAIL_FROM: sender,
          UAM_EMAIL_AUTH_SECRET: 'test-only-email-sign-in-secret-for-the-worker',
        } : {}),
      },
      ...(emailMode ? { email: { send_email: [{ name: 'EMAIL', allowed_sender_addresses: [sender] }] } } : {}),
      d1Databases: ['DB'], kvNamespaces: ['OAUTH_KV'],
      ratelimits: {
        REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 120, period: 60 } },
        ...(emailRateLimit ? { EMAIL_AUTH_LIMIT: { namespace_id: '1002', simple: { limit: emailRateLimit, period: 60 } } } : {}),
      },
    }],
  }))
  t.after(() => emulator.dispose())
  const database = await emulator.getD1Database('DB', 'memory')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const entry of (await readdir(migrations)).sort()) {
    const migration = await readFile(new URL(entry, migrations), 'utf8')
    await database.batch(migration.trim().split(/\r?\n\s*\r?\n/).map((sql) => database.prepare(sql)))
  }
  const fetch = (path, init, host = origin) => emulator.dispatchFetch(`${host}${path}`, { ...init, redirect: 'manual' })
  async function outbox(messageId) {
    const suffix = messageId ? `&email_id=${encodeURIComponent(messageId)}` : ''
    const response = await fetch(`${outboxPath}${suffix}`)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.success, true)
    return body.result
  }
  return { database, fetch, outbox }
}

async function invite(database, email, expires = '2099-01-01T00:00:00.000Z') {
  await database.prepare('INSERT INTO signup_invites (email, expires_at) VALUES (?, ?)').bind(email, expires).run()
}

async function projects(database) {
  return (await database.prepare(`
    SELECT v.owner_email, s.title FROM vaults v LEFT JOIN spaces s ON s.vault_id = v.id ORDER BY v.owner_email
  `).all()).results
}

async function redeemed(database, email) {
  return database.prepare('SELECT redeemed_at FROM signup_invites WHERE email = ?').bind(email).first('redeemed_at')
}

function cookieHeader(response) {
  return response.headers.getSetCookie().map((cookie) => cookie.split(';', 1)[0]).join('; ')
}

function form(fetch, path, fields, cookie, requestOrigin = origin) {
  return fetch(path, {
    method: 'POST', headers: {
      'Content-Type': 'application/x-www-form-urlencoded', Origin: requestOrigin, ...(cookie ? { Cookie: cookie } : {}),
    },
    body: new URLSearchParams(fields).toString(),
  })
}

function hidden(body, name) {
  const value = body.match(new RegExp(`name="${name}"\\s+value="([^"]+)"`))?.[1]
  assert.ok(value, `missing ${name} input`)
  return value.replaceAll('&amp;', '&')
}

function location(response, base = origin) {
  const value = response.headers.get('Location')
  assert.ok(value, `missing redirect for ${response.status}`)
  return new URL(value, base)
}

function assertHostCookie(cookie) {
  assert.ok(cookie)
  assert.match(cookie, /^__Host-/)
  assert.match(cookie, /;\s*Secure(?:;|$)/i)
  assert.match(cookie, /;\s*HttpOnly(?:;|$)/i)
  assert.match(cookie, /;\s*SameSite=(?:Lax|Strict)(?:;|$)/i)
  assert.match(cookie, /;\s*Path=\/(?:;|$)/i)
  assert.doesNotMatch(cookie, /;\s*Domain=/i)
}

function responseCookie(response, name) {
  return response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${name}=`))
}

function assertLoginRedirect(response, destination) {
  assert.ok([302, 303].includes(response.status))
  const next = location(response)
  assert.equal(next.origin, origin)
  assert.equal(next.pathname, '/auth/login')
  assert.equal(next.searchParams.get('return_to'), destination)
  return next.pathname + next.search
}

async function requestCode(fetch, email, loginPath = '/auth/login') {
  const login = await fetch(loginPath)
  assert.equal(login.status, 200)
  assert.equal(login.headers.get('Cache-Control'), 'no-store')
  const state = hidden(await login.text(), 'state')
  assertHostCookie(responseCookie(login, challengeCookie))
  const response = await form(fetch, '/auth/login', { email, state }, cookieHeader(login))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  assertHostCookie(responseCookie(response, challengeCookie))
  const body = await response.text()
  assert.match(body, /action="\/auth\/code"/)
  const fields = { state: hidden(body, 'state') }
  const cookie = cookieHeader(response)
  return { fields, cookie, verify: (code, browserCookie = cookie) => form(fetch, '/auth/code', { ...fields, code }, browserCookie) }
}

async function deliveredCode(outbox, email) {
  const messages = (await outbox()).filter((message) => message.to.includes(email))
  assert.ok(messages.length, `no captured email for ${email}`)
  const message = await outbox(messages[0].messageId)
  assert.equal(message.from, sender)
  const code = message.text.match(/\b\d{6}\b/)?.[0]
  assert.ok(code)
  return code
}

function assertSession(response, destination) {
  assert.equal(response.status, 303)
  assert.equal(location(response).href, `${origin}${destination}`)
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  const cookie = responseCookie(response, sessionCookie)
  assertHostCookie(cookie)
  return cookie.split(';', 1)[0]
}

function assertNoSession(response) {
  assert.equal(responseCookie(response, sessionCookie), undefined)
}

async function authorizationPath(fetch) {
  const registration = await fetch('/oauth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Email sign-in test client', redirect_uris: [callback], grant_types: ['authorization_code'],
      response_types: ['code'], token_endpoint_auth_method: 'none',
    }),
  })
  assert.equal(registration.status, 201)
  const { client_id } = await registration.json()
  const query = new URLSearchParams({
    client_id, redirect_uri: callback, response_type: 'code', resource: `${origin}/mcp`, state: 'email sign-in',
    code_challenge: createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url'),
    code_challenge_method: 'S256', scope: 'mcp:read',
  })
  return `/authorize?${query}`
}

async function signupApproval(fetch, session) {
  const response = await fetch(connectPath, { headers: { Cookie: session } })
  assert.equal(response.status, 200)
  const body = await response.text()
  assert.match(body, /action="\/vault\/signup"/)
  const csrf = hidden(body, 'csrf')
  const cookies = [session, cookieHeader(response)].filter(Boolean).join('; ')
  return () => form(fetch, '/vault/signup', { csrf }, cookies)
}

async function oauthApproval(fetch, path, session) {
  const response = await fetch(path, { headers: { Cookie: session } })
  assert.equal(response.status, 200)
  const body = await response.text()
  assert.match(body, /name="space"\s+value="new"/)
  const handle = hidden(body, 'handle')
  const cookies = [session, cookieHeader(response)].filter(Boolean).join('; ')
  return () => form(fetch, '/authorize', { handle, decision: 'approve', access: 'read', space: 'new' }, cookies)
}

test('keeps Cloudflare Access signup working when email sign-in is disabled', async (t) => {
  const { database, fetch } = await fixture(t, { emailMode: false })
  assert.equal((await fetch('/auth/login')).status, 404)
  const approve = await signupApproval(fetch, '')
  assert.equal((await approve()).status, 303)
  assert.deepEqual(await projects(database), [{ owner_email: friend, title: 'My Project' }])
  assert.equal(await redeemed(database, friend), null)
})

test('sends no code and provisions no vault for missing or expired invitations', async (t) => {
  const { database, fetch, outbox } = await fixture(t)
  const expired = 'expired@example.com'
  await invite(database, expired, '2000-01-01T00:00:00.000Z')
  const loginPath = assertLoginRedirect(await fetch(connectPath), connectPath)
  for (const email of ['uninvited@example.com', expired]) {
    const challenge = await requestCode(fetch, email, loginPath)
    assertNoSession(await challenge.verify('123456'))
  }
  assert.deepEqual(await outbox(), [])
  assert.deepEqual(await projects(database), [])
  assert.equal((await form(fetch, '/vault/signup', { csrf: 'forged' })).status, 401)
  assert.equal((await form(fetch, '/authorize', { handle: 'forged', decision: 'approve' })).status, 401)
})

test('requires the requesting browser, consumes the code once, and resumes OAuth on the configured hostname', async (t) => {
  const { database, fetch, outbox } = await fixture(t)
  await invite(database, friend)
  const authorize = await authorizationPath(fetch)
  const loginPath = assertLoginRedirect(await fetch(authorize), authorize)
  const challenge = await requestCode(fetch, ' Friend@Example.COM ', loginPath)
  const code = await deliveredCode(outbox, friend)
  assert.equal((await challenge.verify(code, '')).status, 403)
  assert.equal((await form(fetch, '/auth/code', { ...challenge.fields, code }, challenge.cookie, alias)).status, 403)
  const responses = await Promise.all([challenge.verify(code), challenge.verify(code)])
  const verified = responses.filter((response) => response.status === 303)
  assert.equal(verified.length, 1)
  for (const response of responses.filter((response) => response !== verified[0])) assertNoSession(response)
  const session = assertSession(verified[0], authorize)
  assert.equal((await fetch(connectPath, { headers: { Cookie: session } }, alias)).status, 404)
  assert.equal((await fetch('/auth/login', {}, alias)).status, 404)
  assertNoSession(await challenge.verify(code))
  assert.deepEqual(await projects(database), [])

  const approve = await oauthApproval(fetch, authorize, session)
  const connected = await approve()
  assert.equal(connected.status, 302)
  const next = location(connected)
  assert.equal(`${next.origin}${next.pathname}`, callback)
  assert.equal(next.searchParams.get('state'), 'email sign-in')
  assert.ok(next.searchParams.get('code'))
  assert.deepEqual(await projects(database), [{ owner_email: friend, title: 'My Project' }])
  assert.ok(await redeemed(database, friend))

  const logout = await form(fetch, '/auth/logout', {}, session)
  assert.equal(logout.status, 303)
  assert.match(responseCookie(logout, sessionCookie), /;\s*Max-Age=0(?:;|$)/i)
  assertLoginRedirect(await fetch(connectPath, { headers: { Cookie: session } }), connectPath)
})

test('rechecks the invitation at provisioning and shares redemption across web signup and OAuth', async (t) => {
  const { database, fetch, outbox } = await fixture(t)
  await invite(database, friend)
  const challenge = await requestCode(fetch, friend, '/auth/login?return_to=%2F%2Fevil.example%2Fvault')
  const session = assertSession(await challenge.verify(await deliveredCode(outbox, friend)), connectPath)
  const [firstSignup, firstOAuth] = await Promise.all([
    signupApproval(fetch, session),
    authorizationPath(fetch).then((path) => oauthApproval(fetch, path, session)),
  ])
  await database.prepare('DELETE FROM signup_invites WHERE email = ?').bind(friend).run()
  const denied = await Promise.all([firstSignup(), firstOAuth()])
  for (const response of denied) assert.ok(response.status >= 400)
  assert.deepEqual(await projects(database), [])

  await invite(database, friend)
  const [signup, oauth] = await Promise.all([
    signupApproval(fetch, session),
    authorizationPath(fetch).then((path) => oauthApproval(fetch, path, session)),
  ])
  const [signedUp, connected] = await Promise.all([signup(), oauth()])
  assert.equal(signedUp.status, 303)
  assert.ok([302, 403].includes(connected.status))
  assert.deepEqual(await projects(database), [{ owner_email: friend, title: 'My Project' }])
  assert.ok(await redeemed(database, friend))
})

test('limits code resends and rejects the right code after five failed guesses', async (t) => {
  const { database, fetch, outbox } = await fixture(t)
  await invite(database, friend)
  const challenge = await requestCode(fetch, friend)
  await requestCode(fetch, friend)
  assert.equal((await outbox()).length, 1)

  const code = await deliveredCode(outbox, friend)
  const wrong = code === '000000' ? '000001' : '000000'
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await challenge.verify(wrong)
    assert.equal(response.status, 400)
    assertNoSession(response)
  }
  const locked = await challenge.verify(code)
  assert.equal(locked.status, 400)
  assertNoSession(locked)

  const earlier = new Date(Date.now() - 120_000).toISOString()
  for (let count = 2; count <= 3; count += 1) {
    await database.prepare('UPDATE email_login_challenges SET created_at = ?').bind(earlier).run()
    await requestCode(fetch, friend)
    assert.equal((await outbox()).length, count)
  }
  await database.prepare('UPDATE email_login_challenges SET created_at = ?').bind(earlier).run()
  await requestCode(fetch, friend)
  assert.equal((await outbox()).length, 3)
  assert.deepEqual(await projects(database), [])
})

test('rate limits email sign-in without blocking the vault or MCP registration', async (t) => {
  const { fetch } = await fixture(t, { emailRateLimit: 2 })
  assert.equal((await fetch('/auth/login')).status, 200)
  assert.equal((await fetch('/auth/login')).status, 200)
  const blocked = await fetch('/auth/login')
  assert.equal(blocked.status, 429)
  assert.equal(blocked.headers.get('Retry-After'), '60')
  assertLoginRedirect(await fetch(connectPath), connectPath)
  await authorizationPath(fetch)
})
