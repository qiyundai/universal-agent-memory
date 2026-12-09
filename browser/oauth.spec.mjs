import { createHash, randomBytes } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { expect, test } from '@playwright/test'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from '../scripts/bundle.mjs'

async function listen(server) {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  return server.address().port
}

const close = (server) => new Promise((resolve) => server.close(resolve))

test('approves a project in Chrome and returns to the OAuth client', async ({ page, request }) => {
  const reserved = createServer()
  const port = await listen(reserved)
  await close(reserved)
  const issuer = `http://127.0.0.1:${port}`
  const callbackServer = createServer((_, response) => response.end('Connection approved'))
  const callback = `http://127.0.0.1:${await listen(callbackServer)}/callback`
  const emulator = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1', port, cf: false, telemetry: { enabled: false },
    workers: [{
      name: 'memory', modules: true, ...memoryBundle(), compatibilityDate: '2026-12-01',
      compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
      access: { aud: 'memory-browser-test', identity: { email: 'browser@example.com' } },
      bindings: { TRIAL_MODE: 'enabled', OAUTH_ISSUER: issuer },
      d1Databases: ['DB'], kvNamespaces: ['OAUTH_KV'],
      ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 120, period: 60 } } },
    }],
  }))

  try {
    const database = await emulator.getD1Database('DB', 'memory')
    const migrations = new URL('../migrations/', import.meta.url)
    for (const entry of (await readdir(migrations)).sort()) {
      const migration = await readFile(new URL(entry, migrations), 'utf8')
      await database.batch(migration.trim().split(/\r?\n\s*\r?\n/).map((sql) => database.prepare(sql)))
    }
    const registration = await request.post(`${issuer}/oauth/register`, { data: {
      client_name: 'Consent browser check', redirect_uris: [callback],
      grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'none',
    } })
    expect(registration.status()).toBe(201)
    const { client_id } = await registration.json()
    const authorize = new URL('/authorize', issuer)
    authorize.search = new URLSearchParams({
      client_id, redirect_uri: callback, response_type: 'code', resource: `${issuer}/mcp`,
      code_challenge: createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url'),
      code_challenge_method: 'S256', scope: 'mcp:read mcp:write', state: 'browser-check',
    })

    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(authorize.href)
    await expect(page.getByRole('heading', { name: 'Connect to your vault' })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.getByRole('radio', { name: 'Read and write' }).check()
    await page.getByRole('button', { name: 'Connect', exact: true }).press('Enter')
    await page.waitForURL((url) => url.origin === new URL(callback).origin && url.searchParams.has('code'))
    const redirect = new URL(page.url())
    expect(redirect.searchParams.get('state')).toBe('browser-check')
    expect(redirect.searchParams.get('iss')).toBe(issuer)

    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(authorize.href)
    await expect(page.getByText('Memory space Personal')).toBeVisible()
  } finally {
    await emulator.dispose()
    await close(callbackServer)
  }
})
