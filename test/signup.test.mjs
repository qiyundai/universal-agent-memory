import assert from 'node:assert/strict'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from '../scripts/bundle.mjs'

const setupPath = '/vault?view=connect'
const signupCookieName = '__Host-uam_signup'
const formHeaders = { 'Content-Type': 'application/x-www-form-urlencoded' }
const sender = 'codes@example.com'
const emailSecret = 'test-only-email-sign-in-secret-for-the-worker'

async function signupFixture(t, limit, names, { freeLimit, emailMode = false } = {}) {
  const bundle = memoryBundle()
  const emulator = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1', cf: false, telemetry: { enabled: false },
    workers: names.map((name) => ({
      name, routes: [`${name}.memory.test/*`], modules: true, ...bundle,
      compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
      ...(!emailMode ? { access: { aud: 'memory-signup-test', identity: { email: `${name}@example.com` } } } : {}),
      bindings: {
        OAUTH_ISSUER: `https://${name}.memory.test`,
        ...(limit === undefined ? {} : { UAM_SIGNUP_LIMIT: limit }),
        ...(freeLimit === undefined ? {} : { UAM_FREE_VAULT_LIMIT: freeLimit }),
        ...(emailMode ? { UAM_EMAIL_SIGN_IN: 'enabled', UAM_EMAIL_AUTH_SECRET: emailSecret, UAM_EMAIL_FROM: sender } : {}),
      },
      ...(emailMode ? { email: { send_email: [{ name: 'EMAIL', allowed_sender_addresses: [sender] }] } } : {}),
      d1Databases: { DB: 'shared-signups' }, kvNamespaces: ['OAUTH_KV'],
      ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 120, period: 60 } } },
    })),
  }))
  t.after(() => emulator.dispose())
  const database = await emulator.getD1Database('DB', names[0])
  const migrations = new URL('../migrations/', import.meta.url)
  for (const entry of (await readdir(migrations)).sort()) {
    const migration = await readFile(new URL(entry, migrations), 'utf8')
    await database.batch(migration.trim().split(/\r?\n\s*\r?\n/).map((sql) => database.prepare(sql)))
  }

  return {
    database,
    async invite(name) {
      const email = `${name}@example.com`
      const expiry = '2099-01-01T00:00:00.000Z'
      const token = randomBytes(32).toString('base64url')
      await database.batch([
        database.prepare('INSERT INTO signup_invites (email, expires_at) VALUES (?, ?)').bind(email, expiry),
        database.prepare('INSERT INTO email_login_sessions (token_digest, email, expires_at, created_at) VALUES (?, ?, ?, ?)')
          .bind(createHmac('sha256', emailSecret).update(`session:${token}`).digest('base64url'), email, expiry, new Date().toISOString()),
      ])
      return `__Host-uam_email_session=${token}`
    },
    browser(name, session) {
      const origin = `https://${name}.memory.test`
      return {
        origin,
        fetch(path, init) {
          const headers = new Headers(init?.headers)
          if (session) headers.set('Cookie', [session, headers.get('Cookie')].filter(Boolean).join('; '))
          return emulator.dispatchFetch(`${origin}${path}`, { ...init, headers, redirect: 'manual' })
        },
        service: () => emulator.getWorker(name),
      }
    },
  }
}

async function signupForm(browser) {
  const response = await browser.fetch(setupPath)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  const body = await response.text()
  assert.match(body, /<h1\b[^>]*>Create your vault<\/h1>/)
  assert.match(body, /action="\/vault\/signup"/)
  const csrf = body.match(/name="csrf"\s+value="([^"]+)"/)?.[1]
  assert.ok(csrf)
  const header = response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${signupCookieName}=`))
  assert.ok(header)
  for (const attribute of [/;\s*Secure\b/i, /;\s*HttpOnly\b/i, /;\s*SameSite=Strict\b/i, /;\s*Path=\/(?:;|$)/i]) {
    assert.match(header, attribute)
  }
  return { csrf, cookie: header.split(';', 1)[0] }
}

function signupRequest({ csrf, cookie, origin }) {
  return {
    method: 'POST', redirect: 'manual',
    headers: { ...formHeaders, ...(origin ? { Origin: origin } : {}), ...(cookie ? { Cookie: cookie } : {}) },
    body: new URLSearchParams(csrf ? { csrf } : {}).toString(),
  }
}

function signup(browser, prompt) {
  return browser.fetch('/vault/signup', signupRequest({ origin: browser.origin, ...prompt }))
}

async function projects(database) {
  const { results } = await database.prepare(`
    SELECT v.owner_email, s.id, s.title FROM spaces s JOIN vaults v ON v.id = s.vault_id ORDER BY v.owner_email
  `).all()
  return results
}

async function firstOAuthApproval(browser, expectedStatus = 200) {
  const callback = 'http://127.0.0.1:42951/callback'
  const registration = await browser.fetch('/oauth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Last signup slot test', redirect_uris: [callback], grant_types: ['authorization_code'],
      response_types: ['code'], token_endpoint_auth_method: 'none',
    }),
  })
  assert.equal(registration.status, 201)
  const { client_id } = await registration.json()
  const query = new URLSearchParams({
    client_id, redirect_uri: callback, response_type: 'code', resource: `${browser.origin}/mcp`,
    code_challenge: createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url'),
    code_challenge_method: 'S256', scope: 'mcp:read', state: 'last-slot',
  })
  const response = await browser.fetch(`/authorize?${query}`)
  assert.equal(response.status, expectedStatus)
  if (expectedStatus !== 200) return response
  const body = await response.text()
  assert.match(body, /name="space"\s+value="new"/)
  const handle = body.match(/name="handle"\s+value="([^"]+)"/)?.[1]
  assert.ok(handle)
  const cookie = response.headers.getSetCookie().map((value) => value.split(';', 1)[0]).join('; ')
  assert.ok(cookie)
  return () => browser.fetch('/authorize', {
    method: 'POST', headers: { ...formHeaders, Origin: browser.origin, Cookie: cookie },
    body: new URLSearchParams({ handle, decision: 'approve', access: 'read', space: 'new' }).toString(),
  })
}

test('requires authenticated form approval and gives each owner an isolated project', async (t) => {
  const { database, browser } = await signupFixture(t, '2', ['alice', 'bob'])
  const alice = browser('alice')
  const bob = browser('bob')
  const anonymous = await alice.service()
  const landing = await anonymous.fetch(`${alice.origin}/`, { redirect: 'manual' })
  assert.equal(landing.status, 303)
  assert.equal(new URL(landing.headers.get('Location'), alice.origin).href, `${alice.origin}${setupPath}`)
  assert.equal((await anonymous.fetch(`${alice.origin}${setupPath}`)).status, 401)

  const aliceForm = await signupForm(alice)
  const bobForm = await signupForm(bob)
  assert.deepEqual(await projects(database), [])
  assert.equal((await anonymous.fetch(`${alice.origin}/vault/signup`,
    signupRequest({ ...aliceForm, origin: alice.origin }))).status, 401)
  for (const rejected of [
    { origin: undefined }, { origin: 'https://other.example' }, { cookie: undefined },
    { csrf: undefined }, { csrf: `${aliceForm.csrf}forged` },
  ]) {
    const response = await signup(alice, { ...aliceForm, ...rejected })
    assert.ok([400, 403].includes(response.status), `unexpected invalid signup status ${response.status}`)
    await response.text()
  }
  assert.deepEqual(await projects(database), [])

  const aliceSignup = await signup(alice, aliceForm)
  assert.equal(aliceSignup.status, 303)
  const next = new URL(aliceSignup.headers.get('Location'), alice.origin)
  assert.equal(next.href, `${alice.origin}${setupPath}`)
  const connected = await alice.fetch(setupPath)
  assert.equal(connected.status, 200)
  const connectBody = await connected.text()
  assert.match(connectBody, /<h1\b[^>]*>Connect UAM<\/h1>/)
  assert.ok(connectBody.includes(`${alice.origin}/mcp`))
  for (const client of ['ChatGPT', 'Codex', 'Claude']) assert.ok(connectBody.includes(client))

  assert.equal((await signup(bob, bobForm)).status, 303)
  const [aliceProject, bobProject] = await projects(database)
  assert.deepEqual([aliceProject.owner_email, bobProject.owner_email], ['alice@example.com', 'bob@example.com'])
  assert.deepEqual([aliceProject.title, bobProject.title], ['Personal', 'Personal'])
  assert.notEqual(aliceProject.id, bobProject.id)
  assert.equal((await bob.fetch(`/vault?space=${aliceProject.id}`)).status, 404)
  assert.equal((await alice.fetch(`/vault?space=${bobProject.id}`)).status, 404)
})

test('creates an additional space once, keeps Personal as the default, and preserves access boundaries', async (t) => {
  const { database, browser } = await signupFixture(t, '2', ['alice', 'bob'])
  const alice = browser('alice')
  const bob = browser('bob')
  for (const owner of [alice, bob]) assert.equal((await signup(owner, await signupForm(owner))).status, 303)
  const [personal, other] = await projects(database)

  const form = await alice.fetch(`/vault?space=${personal.id}&view=new-space`)
  assert.equal(form.status, 200)
  const requestId = (await form.text()).match(/name="request_id"\s+value="([^"]+)"/)?.[1]
  assert.ok(requestId)
  const create = (owner, fields = {}) => owner.fetch('/vault/action', {
    method: 'POST', headers: { ...formHeaders, Origin: owner.origin },
    body: new URLSearchParams({ intent: 'create_space', space: personal.id, request_id: requestId, title: 'Archive', ...fields }),
  })
  const invalid = await create(alice, { title: ' ' })
  assert.equal(invalid.status, 400)
  assert.match(await invalid.text(), /Enter a memory space name/)
  assert.equal((await create(alice, { space: other.id })).status, 404)
  const aliceResults = await Promise.all([create(alice), create(alice)])
  const aliceLocation = aliceResults[0].headers.get('Location')
  assert.ok(aliceLocation)
  const aliceSpace = new URL(aliceLocation, alice.origin).searchParams.get('space')
  assert.ok(aliceSpace)
  assert.notEqual(aliceSpace, requestId)
  for (const result of aliceResults) {
    assert.equal(result.status, 303)
    assert.equal(result.headers.get('Location'), aliceLocation)
  }

  const bobResult = await create(bob, { space: other.id })
  assert.equal(bobResult.status, 303)
  const bobLocation = bobResult.headers.get('Location')
  assert.ok(bobLocation)
  const bobSpace = new URL(bobLocation, bob.origin).searchParams.get('space')
  assert.ok(bobSpace)
  assert.notEqual(bobSpace, aliceSpace)
  const bobRetry = await create(bob, { space: other.id, title: 'Retried name' })
  assert.equal(bobRetry.status, 303)
  assert.equal(bobRetry.headers.get('Location'), bobLocation)

  for (const id of [aliceSpace, bobSpace]) {
    const grants = await database.prepare('SELECT access FROM connection_spaces WHERE space_id = ?').bind(id).all()
    assert.deepEqual(grants.results, [{ access: 'write' }])
  }
  assert.equal((await bob.fetch(`/vault?space=${aliceSpace}`)).status, 404)
  assert.equal((await alice.fetch(`/vault?space=${bobSpace}`)).status, 404)
  assert.match(await (await alice.fetch('/vault')).text(), /<h1[^>]*>Personal<\/h1>/)
  assert.match(await (await alice.fetch(aliceLocation)).text(), /<h1[^>]*>Archive<\/h1>/)
  assert.match(await (await bob.fetch(bobLocation)).text(), /<h1[^>]*>Archive<\/h1>/)
})

test('shares the last signup slot atomically between web and OAuth', async (t) => {
  const { database, browser } = await signupFixture(t, '1', ['web', 'oauth'])
  const web = browser('web')
  const oauth = browser('oauth')
  const [form, approve] = await Promise.all([signupForm(web), firstOAuthApproval(oauth)])
  assert.deepEqual(await projects(database), [])

  const [webSignup, oauthSignup] = await Promise.all([signup(web, form), approve()])
  const location = oauthSignup.headers.get('Location')
  const oauthCode = location ? new URL(location).searchParams.get('code') : null
  assert.notEqual(webSignup.status === 303, Boolean(oauthCode))
  if (webSignup.status === 303) {
    assert.ok(oauthSignup.status >= 400 || (location && new URL(location).searchParams.has('error')))
  } else {
    assert.ok(webSignup.status >= 400)
    assert.equal(oauthSignup.status, 302)
  }
  const stored = await projects(database)
  assert.equal(stored.length, 1)
  assert.equal(stored[0].owner_email, webSignup.status === 303 ? 'web@example.com' : 'oauth@example.com')
  assert.equal(stored[0].title, 'Personal')
})

test('does not offer vault creation when signups are closed', async (t) => {
  const { database, browser } = await signupFixture(t, '0', ['closed'])
  const closed = browser('closed')
  const response = await closed.fetch(setupPath)
  assert.doesNotMatch(await response.text(), /action="\/vault\/signup"/)
  assert.ok((await signup(closed, { csrf: 'forged', cookie: `${signupCookieName}=forged` })).status >= 400)
  assert.deepEqual(await projects(database), [])
})

test('admits exactly one invited owner to Free across browser signup and OAuth approval', async (t) => {
  const { database, browser, invite } = await signupFixture(t, undefined, ['web', 'oauth'], { freeLimit: '1', emailMode: true })
  const sessions = await Promise.all([invite('web'), invite('oauth')])
  const web = browser('web', sessions[0])
  const oauth = browser('oauth', sessions[1])
  assert.equal((await web.fetch('/')).status, 303)
  assert.equal((await browser('web').fetch(setupPath)).status, 303)
  const [form, approve] = await Promise.all([signupForm(web), firstOAuthApproval(oauth)])
  const [webSignup, oauthSignup] = await Promise.all([signup(web, form), approve()])
  const webWon = webSignup.status === 303
  assert.equal(webSignup.status, webWon ? 303 : 403)
  assert.equal(oauthSignup.status, webWon ? 403 : 302)
  if (!webWon) assert.ok(new URL(oauthSignup.headers.get('Location')).searchParams.get('code'))
  const winner = webWon ? 'web@example.com' : 'oauth@example.com'
  assert.deepEqual((await projects(database)).map(({ owner_email }) => owner_email), [winner])
  assert.deepEqual((await database.prepare(`
    SELECT v.owner_email, plan, attachment_bytes, indexed_notes, space_limit, history_days, monthly_searches
    FROM vaults v JOIN vault_entitlements e ON e.vault_id = v.id
  `).all()).results, [{ owner_email: winner, plan: 'free', attachment_bytes: 1_500_000_000,
    indexed_notes: 5000, space_limit: 3, history_days: 30, monthly_searches: 3000 }])
  assert.deepEqual((await database.prepare('SELECT email FROM signup_invites WHERE redeemed_at IS NOT NULL').all()).results,
    [{ email: winner }])

  await database.prepare("UPDATE vault_entitlements SET plan = 'personal'").run()
  const retry = webWon ? await (await firstOAuthApproval(oauth))() : await signup(web, form)
  assert.equal(retry.status, 403)
  assert.equal((await (webWon ? web : oauth).fetch(setupPath)).status, 200)
})

test('Free admission closes without verified email or with an invalid cap', async (t) => {
  const access = await signupFixture(t, '5', ['access'], { freeLimit: '1' })
  await access.invite('access')
  const accessBrowser = access.browser('access')
  assert.equal((await accessBrowser.fetch(setupPath)).status, 403)
  await firstOAuthApproval(accessBrowser, 403)
  assert.deepEqual(await projects(access.database), [])

  const invalid = await signupFixture(t, '5', ['invalid'], { freeLimit: '1.0', emailMode: true })
  const verified = invalid.browser('invalid', await invalid.invite('invalid'))
  assert.equal((await verified.fetch(setupPath)).status, 403)
  await firstOAuthApproval(verified, 403)
  assert.deepEqual(await projects(invalid.database), [])
})
