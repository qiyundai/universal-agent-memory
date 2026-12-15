import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { unzipSync, strFromU8 } from 'fflate'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from '../scripts/bundle.mjs'
import { fixtureSql, makeFixture } from '../scripts/fixture.mjs'

const aliceEmail = 'alice@example.invalid'
const bobEmail = 'bob@example.invalid'
const teamPath = '/vault/teams'
const expectedCookie = '__Host-uam_team_action'
const formType = 'application/x-www-form-urlencoded'
const contentType = 'application/json'
const protocol = '2026-07-28'
const callback = 'http://127.0.0.1:48173/callback'

async function setup(t) {
  const bundle = memoryBundle()
  const fixture = makeFixture()
  const emulator = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1',
    cf: false,
    telemetry: { enabled: false },
    workers: [['alice', aliceEmail], ['bob', bobEmail], ['legacy', bobEmail]].map(([name, email]) => ({
      name,
      routes: [`${name}.memory.test/*`],
      modules: true,
      ...bundle,
      compatibilityDate: '2026-12-01',
      compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
      access: { aud: 'memory-team-test', identity: { email } },
      bindings: { UAM_TEAMS: name === 'legacy' ? 'disabled' : 'enabled', UAM_TEAM_STAFF: `${aliceEmail},${bobEmail}`,
        OAUTH_ISSUER: `https://${name}.memory.test` },
      d1Databases: { DB: 'shared-teams' },
      kvNamespaces: ['OAUTH_KV'],
      ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 120, period: 60 } } },
    })),
  }))
  t.after(() => emulator.dispose())
  const database = await emulator.getD1Database('DB', 'alice')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const entry of (await readdir(migrations)).sort()) {
    const migration = await readFile(new URL(entry, migrations), 'utf8')
    await database.batch(migration.trim().split(/\r?\n\s*\r?\n/).map((sql) => database.prepare(sql)))
  }
  await database.batch(fixtureSql(fixture).trim().split(/;\n/).map((sql) => database.prepare(sql)))
  await database.batch([
    database.prepare('UPDATE vaults SET owner_email = ? WHERE id = ?').bind(aliceEmail, fixture.vault),
    database.prepare('UPDATE vaults SET owner_email = ? WHERE id = ?').bind(bobEmail, fixture.otherVault),
    database.prepare('UPDATE spaces SET is_personal = 1 WHERE id IN (?, ?)').bind(fixture.space, fixture.otherSpace),
  ])
  const client = (name) => {
    const origin = `https://${name}.memory.test`
    return { origin, fetch: (path, init) => emulator.dispatchFetch(origin + path, { ...init, redirect: 'manual' }) }
  }
  return { database, fixture, alice: client('alice'), bob: client('bob'), legacy: client('legacy') }
}

async function inputPage(client, path = teamPath) {
  const response = await client.fetch(path)
  assert.equal(response.status, 200, await response.clone().text())
  const cookie = response.headers.getSetCookie().find((value) => value.startsWith(expectedCookie + '='))
  const text = await response.text()
  assert.ok(cookie)
  const csrf = text.match(/name="csrf" value="([^"]+)"/)?.[1]
  assert.ok(csrf)
  return { csrf, cookie: cookie.split(';', 1)[0], text }
}

function post(client, path, fields, cookie, origin = client.origin) {
  return client.fetch(path, { method: 'POST', headers: {
    Origin: origin, 'Content-Type': formType, ...(cookie ? { Cookie: cookie } : {}),
  }, body: new URLSearchParams(fields).toString() })
}

function doTeam(client, prompt, intent, fields) {
  return post(client, teamPath, { csrf: prompt.csrf, intent, ...fields }, prompt.cookie)
}

async function key(client, space, access) {
  const response = await post(client, '/vault/action', { space, intent: 'create_connection', access, label: 'Test scoped connector' })
  assert.equal(response.status, 200, await response.clone().text())
  const value = (await response.text()).match(/id="issued-key" readonly value="(uam_[a-zA-Z0-9_-]+)"/)?.[1]
  assert.ok(value)
  return value
}

function call(client, accessToken, name, args = {}) {
  return client.fetch('/mcp', { method: 'POST', headers: {
    Authorization: `Bearer ${accessToken}`, Accept: 'application/json, text/event-stream', 'Content-Type': contentType,
    'MCP-Protocol-Version': protocol, 'Mcp-Method': 'tools/call', 'Mcp-Name': name,
  }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: {
    'io.modelcontextprotocol/protocolVersion': protocol,
    'io.modelcontextprotocol/clientInfo': { name: 'team-test', version: '1.0.0' },
    'io.modelcontextprotocol/clientCapabilities': {},
  } } }) })
}

async function data(client, accessToken, name, args) {
  const response = await call(client, accessToken, name, args)
  assert.equal(response.status, 200, await response.clone().text())
  const result = response.headers.get('Content-Type')?.includes('text/event-stream')
    ? JSON.parse((await response.text()).split('\n').find((line) => line.startsWith('data: ')).slice(6))
    : await response.json()
  return result.result.structuredContent
}

async function oauth(client, space) {
  const registration = await client.fetch('/oauth/register', {
    method: 'POST', headers: { 'Content-Type': contentType },
    body: JSON.stringify({ client_name: 'Test OAuth', redirect_uris: [callback],
      grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'none' }),
  })
  assert.equal(registration.status, 201)
  const { client_id } = await registration.json()
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const query = new URLSearchParams({ client_id, redirect_uri: callback, response_type: 'code',
    code_challenge: challenge, code_challenge_method: 'S256', resource: client.origin + '/mcp',
    scope: 'mcp:read mcp:write offline_access', state: 'team-oauth' })
  const prompt = await client.fetch('/authorize?' + query)
  assert.equal(prompt.status, 200)
  const form = await prompt.text()
  assert.match(form, /Fieldwork · Shared memory/)
  const handle = form.match(/name="handle"\s+value="([^"]+)"/)?.[1]
  assert.ok(handle)
  const cookies = prompt.headers.getSetCookie().map((value) => value.split(';', 1)[0]).join('; ')
  const answer = await post(client, '/authorize', { handle, decision: 'approve', access: 'write', space }, cookies)
  assert.equal(answer.status, 302, await answer.clone().text())
  const code = new URL(answer.headers.get('Location')).searchParams.get('code')
  const tokenRequest = (fields) => post(client, '/oauth/token', { client_id, resource: client.origin + '/mcp', ...fields })
  const response = await tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: callback })
  assert.equal(response.status, 200, await response.clone().text())
  const { access_token, refresh_token } = await response.json()
  assert.ok(access_token && refresh_token)
  return { access_token, refresh: () => tokenRequest({ grant_type: 'refresh_token', refresh_token }) }
}

async function exportRecords(client, query) {
  const response = await client.fetch('/vault/export?' + query)
  assert.equal(response.status, 200, await response.clone().text())
  const entries = unzipSync(new Uint8Array(await response.arrayBuffer()))
  return JSON.parse(strFromU8(entries['manifest.json'])).records
}

test('team admission, role changes, OAuth refresh and legacy vaults respect memory space boundaries', async (t) => {
  const { fixture, database, alice, bob, legacy } = await setup(t)
  const start = await inputPage(alice)
  const request = start.text.match(/name="request" value="([^"]+)"/)?.[1]
  assert.equal((await post(alice, teamPath, { intent: 'create', title: 'Forged', request })).status, 403)
  const creation = await doTeam(alice, start, 'create', { title: 'Fieldwork', request })
  assert.equal(creation.status, 303, await creation.clone().text())
  const address = creation.headers.get('Location')
  const team = new URL(address, alice.origin).searchParams.get('team')
  const { id: space } = await database.prepare('SELECT id FROM spaces WHERE vault_id = ?').bind(team).first()
  assert.equal((await bob.fetch(address)).status, 404)
  assert.equal((await legacy.fetch(teamPath)).status, 404)

  const manager = await inputPage(alice, address)
  const owner = await database.prepare("SELECT id FROM team_memberships WHERE team_id = ? AND role = 'owner'").bind(team).first('id')
  const demotion = await doTeam(alice, manager, 'member', { team, member: owner, role: 'admin' })
  assert.equal(demotion.status, 400)
  assert.match(await demotion.text(), /Assign another team owner first/)
  assert.equal((await doTeam(alice, manager, 'create_space', { team, title: 'Restricted', request: randomUUID() })).status, 303)
  const restricted = await database.prepare("SELECT id FROM spaces WHERE vault_id = ? AND title = 'Restricted'").bind(team).first('id')
  const invite = await doTeam(alice, manager, 'invite', { team, space, email: bobEmail })
  assert.equal(invite.status, 200, await invite.clone().text())
  const url = new URL((await invite.text()).match(/id="invitation-link" type="url" value="([^"]+)"/)?.[1])
  const invitation = url.pathname + url.search
  const code = url.searchParams.get('invite')
  assert.equal((await alice.fetch(invitation)).status, 404)
  const joining = await inputPage(bob, invitation)
  const acceptance = await doTeam(bob, joining, 'accept', { code })
  assert.equal(acceptance.status, 303, await acceptance.clone().text())
  assert.equal((await doTeam(bob, joining, 'accept', { code })).status, 404)
  assert.equal((await bob.fetch(`/vault?space=${restricted}`)).status, 404)
  assert.equal((await bob.fetch(`/vault?space=${fixture.space}`)).status, 404)

  const reader = await key(bob, space, 'read')
  assert.deepEqual((await data(bob, reader, 'list_spaces')).spaces.map((grant) => [grant.id, grant.access]), [[space, 'read']])
  assert.equal((await data(bob, reader, 'read_memory', { record_id: fixture.stateId })).code, 'not_found')
  assert.equal((await data(bob, reader, 'search_memory', { space_id: fixture.otherSpace, query: 'Private' })).code, 'not_found')
  assert.equal((await data(bob, reader, 'search_evidence', { space_id: fixture.otherSpace, query: 'Private' })).code, 'not_found')
  assert.equal((await call(legacy, reader, 'list_spaces')).status, 401)
  assert.equal((await bob.fetch(`/vault/export?space=${space}`)).status, 400)
  const member = await database.prepare("SELECT id FROM team_memberships WHERE team_id = ? AND role = 'member'").bind(team).first('id')
  assert.equal((await doTeam(bob, joining, 'grant', { team, member, space, role: 'manager' })).status, 404)
  assert.equal((await doTeam(alice, manager, 'grant', { team, member, space: fixture.space, role: 'editor' })).status, 404)
  assert.equal((await doTeam(alice, manager, 'grant', { team, member, space, role: 'editor' })).status, 303)

  const connector = await oauth(bob, space)
  const record = await data(bob, connector.access_token, 'create_memory', {
    space_id: space, path: 'decision.md', type: 'decision', title: 'Shared milestone', markdown: 'The shared milestone is Friday.',
  })
  assert.equal(record.status, 'proposed')
  const quotes = await data(bob, reader, 'search_evidence', { space_id: space, query: 'shared milestone' })
  assert.equal(quotes.mode, 'lexical')
  assert.equal(quotes.evidence[0].record_id, record.id)
  assert.equal(quotes.evidence[0].excerpt, 'The shared milestone is Friday.')
  const approve = { space, intent: 'approve', record: record.id, revision: '1' }
  assert.equal((await post(bob, '/vault/action', approve)).status, 400)
  assert.equal((await post(alice, '/vault/action', approve)).status, 303)
  assert.equal((await data(bob, reader, 'read_memory', { record_id: record.id, revision: 1 })).status, 'proposed')
  assert.equal((await data(bob, reader, 'read_memory', { record_id: record.id })).status, 'approved')
  assert.deepEqual((await exportRecords(alice, `scope=team&team=${team}`)).map(({ id }) => id), [record.id])
  assert.deepEqual((await exportRecords(alice, 'scope=all')).map(({ id }) => id), [fixture.stateId])

  const downgrade = await doTeam(alice, manager, 'grant', { team, member, space, role: 'reader' })
  assert.equal(downgrade.status, 303)
  assert.equal((await call(bob, connector.access_token, 'list_spaces')).status, 401)
  assert.equal((await connector.refresh()).status, 400)
  assert.equal((await data(bob, reader, 'read_memory', { record_id: record.id })).status, 'approved')
  assert.equal((await doTeam(alice, manager, 'member', { team, member, role: 'none' })).status, 303)
  assert.equal((await call(bob, reader, 'list_spaces')).status, 401)
  assert.equal((await bob.fetch(`/vault?space=${space}`)).status, 404)
  assert.equal((await bob.fetch(`/vault?space=${fixture.otherSpace}`)).status, 200)
})
