import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from '../scripts/bundle.mjs'
import { fixtureSql, makeFixture } from '../scripts/fixture.mjs'

const fixture = makeFixture()
const ownerEmail = 'owner@example.com'
const origin = 'https://memory.test'
const mcpUrl = `${origin}/mcp`
const legacyOrigin = 'https://legacy-memory.test'
const legacyMcpUrl = `${legacyOrigin}/mcp`
const callback = 'http://127.0.0.1:42951/callback'
const jsonHeaders = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
const emulator = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1',
  cf: false,
  telemetry: { enabled: false },
  workers: [{
    name: 'memory',
    modules: true,
    ...memoryBundle(),
    compatibilityDate: '2026-12-01',
    compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
    access: { aud: 'memory-test', identity: { email: ownerEmail } },
    bindings: { TRIAL_MODE: 'enabled', OAUTH_ISSUER: origin, OAUTH_LEGACY_ISSUER: legacyOrigin },
    d1Databases: ['DB'],
    kvNamespaces: ['OAUTH_KV', 'OAUTH_LEGACY_KV'],
    ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 120, period: 60 } } },
  }],
}))

let database

before(async () => {
  database = await emulator.getD1Database('DB', 'memory')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const entry of (await readdir(migrations)).sort()) {
    const migration = await readFile(new URL(entry, migrations), 'utf8')
    await database.batch(migration.trim().split(/\r?\n\s*\r?\n/).map((sql) => database.prepare(sql)))
  }
  await database.batch(fixtureSql(fixture).trim().split(/;\n/).map((sql) => database.prepare(sql)))
  await database.prepare('UPDATE vaults SET owner_email = ? WHERE id = ?').bind(ownerEmail, fixture.vault).run()
})

after(async () => {
  await emulator.dispose()
})

function callMcp(token, method, params, version, endpoint = mcpUrl) {
  const headers = new Headers(jsonHeaders)
  if (token) headers.set('Authorization', `Bearer ${token}`)
  if (version) {
    headers.set('MCP-Protocol-Version', version)
    headers.set('Mcp-Method', method)
    if (method === 'tools/call') headers.set('Mcp-Name', params.name)
    params._meta = {
      'io.modelcontextprotocol/protocolVersion': version,
      'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1.0.0' },
      'io.modelcontextprotocol/clientCapabilities': {},
    }
  }
  return emulator.dispatchFetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
}

function callTool(token, name, args = {}, version, endpoint) {
  return callMcp(token, 'tools/call', { name, arguments: args }, version, endpoint)
}

async function mcpResult(response) {
  assert.equal(response.status, 200)
  const body = await response.text()
  const data = response.headers.get('Content-Type')?.includes('text/event-stream')
    ? JSON.parse(body.split('\n').find((line) => line.startsWith('data: ')).slice(6))
    : JSON.parse(body)
  assert.equal(data.error, undefined)
  return data.result
}

async function toolResult(token, name, args, version, endpoint) {
  return (await mcpResult(await callTool(token, name, args, version, endpoint))).structuredContent
}

async function oauthClient(endpoint = mcpUrl) {
  const issuer = new URL(endpoint).origin
  const denial = await callMcp(null, 'tools/list', {}, undefined, endpoint)
  assert.equal(denial.status, 401)
  const challenge = denial.headers.get('WWW-Authenticate')
  assert.match(challenge, /^Bearer\b/)
  const resourceMetadataUrl = challenge.match(/resource_metadata="([^"]+)"/)?.[1]
  assert.ok(resourceMetadataUrl)
  const resourceResponse = await emulator.dispatchFetch(resourceMetadataUrl)
  assert.equal(resourceResponse.status, 200)
  const resource = await resourceResponse.json()
  assert.equal(resource.resource, endpoint)
  assert.deepEqual(resource.authorization_servers, [issuer])

  const metadataResponse = await emulator.dispatchFetch(`${issuer}/.well-known/oauth-authorization-server`)
  assert.equal(metadataResponse.status, 200)
  const metadata = await metadataResponse.json()
  assert.equal(metadata.issuer, issuer)
  assert.ok(metadata.code_challenge_methods_supported.includes('S256'))
  assert.equal(metadata.authorization_endpoint, `${issuer}/authorize`)
  assert.equal(metadata.registration_endpoint, `${issuer}/oauth/register`)
  assert.equal(metadata.token_endpoint, `${issuer}/oauth/token`)
  assert.ok(!metadata.client_id_metadata_document_supported)

  const registration = await emulator.dispatchFetch(metadata.registration_endpoint, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      client_name: 'Test MCP client',
      redirect_uris: [callback],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  })
  assert.equal(registration.status, 201)
  const client = await registration.json()
  assert.ok(client.client_id)
  return { ...client, ...metadata, resource: endpoint }
}

function authorizationRequest(client) {
  const verifier = randomBytes(32).toString('base64url')
  const state = randomBytes(16).toString('base64url')
  const url = new URL(client.authorization_endpoint)
  url.search = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: callback,
    response_type: 'code',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    resource: client.resource,
    scope: 'mcp:read mcp:write offline_access',
    state,
  })
  return { url: url.href, verifier, state }
}

async function consent(url) {
  const response = await emulator.dispatchFetch(url)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('Content-Type'), /^text\/html\b/)
  const formAction = response.headers.get('Content-Security-Policy')?.split('; ')
    .find((directive) => directive.startsWith('form-action '))
  assert.equal(formAction, `form-action 'self' ${new URL(callback).origin}`)
  const handle = (await response.text()).match(/name="handle"\s+value="([^"]+)"/)?.[1]
  assert.ok(handle)
  const cookie = response.headers.getSetCookie().map((value) => value.split(';', 1)[0]).join('; ')
  assert.ok(cookie)
  return { handle, cookie, issuer: new URL(url).origin }
}

function submitConsent({ handle, cookie, issuer }, access, space, decision = 'approve', requestOrigin = issuer) {
  return emulator.dispatchFetch(`${issuer}/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { Origin: requestOrigin, Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ handle, decision, access, space }).toString(),
  })
}

async function exchange(client, request, response) {
  assert.equal(response.status, 302)
  const redirect = new URL(response.headers.get('Location'))
  assert.equal(`${redirect.origin}${redirect.pathname}`, callback)
  assert.equal(redirect.searchParams.get('state'), request.state)
  assert.ok(redirect.searchParams.get('code'))
  return tokenRequest(client, {
    grant_type: 'authorization_code',
    code: redirect.searchParams.get('code'),
    code_verifier: request.verifier,
    redirect_uri: callback,
  })
}

function sendTokenRequest(client, params) {
  return emulator.dispatchFetch(client.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...params, client_id: client.client_id, resource: client.resource }).toString(),
  })
}

async function tokenRequest(client, params) {
  const response = await sendTokenRequest(client, params)
  assert.equal(response.status, 200)
  const tokens = await response.json()
  assert.ok(tokens.access_token)
  assert.ok(tokens.refresh_token)
  return tokens
}

test('grants one project over OAuth and interoperates with existing project keys', async () => {
  const client = await oauthClient()
  const request = authorizationRequest(client)
  const worker = await emulator.getWorker('memory')
  const noIdentity = await worker.fetch(request.url)
  assert.equal(noIdentity.status, 401)
  assert.equal(noIdentity.headers.getSetCookie().length, 0)

  const prompt = await consent(request.url)
  const wrongOrigin = await submitConsent(prompt, 'write', fixture.space, 'approve', 'https://other.example')
  assert.ok(wrongOrigin.status === 400 || wrongOrigin.status === 403)
  const approved = await submitConsent(prompt, 'write', fixture.space)
  const tokens = await exchange(client, request, approved)
  const { access_token: token } = tokens
  const spaces = await toolResult(token, 'list_spaces', {}, '2026-07-28')
  assert.deepEqual(spaces.spaces.map(({ id, access }) => ({ id, access })),
    [{ id: fixture.space, access: 'write' }])
  const oauthTools = (await mcpResult(await callMcp(token, 'tools/list', {}, '2026-07-28'))).tools
  for (const [name, scope] of [['list_files', 'mcp:read'], ['read_file', 'mcp:read'], ['update_memory', 'mcp:write']]) {
    const tool = oauthTools.find((tool) => tool.name === name)
    assert.deepEqual(tool?._meta?.securitySchemes, [{ type: 'oauth2', scopes: [scope] }])
  }
  const legacyTools = (await mcpResult(await callMcp(fixture.clients.codex.token, 'tools/list', {}))).tools
  assert.ok(legacyTools.some((tool) => tool.name === 'update_memory'))
  assert.ok(legacyTools.every((tool) => !tool._meta?.securitySchemes))
  assert.equal((await toolResult(token, 'read_memory', { record_id: fixture.privateId })).code, 'not_found')
  assert.equal((await toolResult(token, 'read_memory', { record_id: fixture.otherId })).code, 'not_found')

  const created = await toolResult(token, 'create_memory', {
    space_id: fixture.space, path: 'notes/oauth.md', title: 'OAuth onboarding', type: 'note',
    markdown: 'The same project note is visible to independently authorized clients.',
  })
  assert.equal(created.revision, 1)
  const files = await toolResult(token, 'list_files', { space_id: fixture.space, limit: 1 })
  assert.deepEqual(files.files.map((file) => file.path), [created.path])
  assert.equal(files.next_after, created.path)
  const remaining = await toolResult(token, 'list_files', { space_id: fixture.space, after: files.next_after, limit: 1 })
  assert.deepEqual(remaining.files.map((file) => file.path), ['state.md'])
  assert.equal(remaining.next_after, null)
  assert.equal((await toolResult(token, 'list_files', { space_id: fixture.privateSpace })).code, 'not_found')
  const direct = await toolResult(fixture.clients.codex.token, 'read_memory', { record_id: created.id })
  assert.equal(direct.markdown, created.markdown)
  const updated = await toolResult(fixture.clients.codex.token, 'update_memory', {
    record_id: created.id, expected_revision: 1, patch: { markdown: 'One vault, two connections.' },
  })
  assert.equal(updated.revision, 2)
  const file = await toolResult(token, 'read_file', { space_id: fixture.space, path: created.path.toUpperCase() })
  assert.equal(file.id, created.id)
  assert.equal(file.revision, updated.revision)
  assert.equal(file.markdown, updated.markdown)
  assert.equal((await toolResult(token, 'read_file', { space_id: fixture.otherSpace, path: 'state.md' })).code, 'not_found')

  const refreshed = await tokenRequest(client, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token })
  assert.equal((await toolResult(refreshed.access_token, 'read_memory', { record_id: created.id })).revision, 2)

  const revoked = await database.prepare(`
    UPDATE connections SET revoked_at = ?
    WHERE id = (SELECT writer_id FROM revisions WHERE record_id = ? AND revision = 1)
    RETURNING id
  `).bind(
    new Date().toISOString(), created.id,
  ).first()
  assert.ok(revoked?.id)
  assert.notEqual(revoked.id, fixture.clients.codex.id)
  assert.equal((await callTool(refreshed.access_token, 'list_spaces')).status, 401)
  const rejected = await sendTokenRequest(client, { grant_type: 'refresh_token', refresh_token: refreshed.refresh_token })
  assert.equal(rejected.status, 400)
  assert.equal((await rejected.json()).error, 'invalid_grant')
  assert.equal((await toolResult(fixture.clients.codex.token, 'read_memory', { record_id: created.id })).revision, 2)
})

test('denies unauthorized project selection and enforces read-only consent', async () => {
  const client = await oauthClient()
  const invalid = authorizationRequest(client)
  const denied = await submitConsent(await consent(invalid.url), 'write', fixture.otherSpace)
  assert.ok(denied.status === 400 || denied.status === 403)

  const request = authorizationRequest(client)
  const approved = await submitConsent(await consent(request.url), 'read', fixture.space)
  const tokens = await exchange(client, request, approved)
  assert.deepEqual((await toolResult(tokens.access_token, 'list_spaces')).spaces.map(({ id, access }) => ({ id, access })),
    [{ id: fixture.space, access: 'read' }])
  assert.equal((await toolResult(tokens.access_token, 'read_memory', { record_id: fixture.stateId })).id, fixture.stateId)
  const write = await toolResult(tokens.access_token, 'update_memory', {
    record_id: fixture.stateId, expected_revision: 1, patch: { markdown: 'Denied write.' },
  })
  assert.equal(write.code, 'read_only')
  const report = await toolResult(tokens.access_token, 'flag_issue', {
    space_id: fixture.space, kind: 'ambiguous', record_ids: [fixture.stateId], reason: 'Missing timing.',
  })
  assert.equal(report.code, 'read_only')
})

test('preserves legacy OAuth connections while serving the same vault at the custom hostname', async () => {
  const invite = await emulator.dispatchFetch(`${legacyOrigin}/?source=invite&client=codex`, { redirect: 'manual' })
  assert.equal(invite.status, 302)
  assert.equal(invite.headers.get('Location'), `${origin}/?source=invite&client=codex`)

  for (const hostname of [origin, legacyOrigin]) {
    const page = await emulator.dispatchFetch(`${hostname}/vault?view=connect`)
    assert.equal(page.status, 200)
    const markup = await page.text()
    assert.ok(markup.includes(`id="mcp-url" type="url" value="${mcpUrl}"`))
    assert.ok(markup.match(/id="powershell-command">[^<]+/)?.[0].includes(mcpUrl))
    assert.ok(markup.match(/id="bash-command">[^<]+/)?.[0].includes(mcpUrl))
    assert.ok(!markup.includes(legacyMcpUrl))
  }

  const legacyClient = await oauthClient(legacyMcpUrl)
  const legacyRequest = authorizationRequest(legacyClient)
  const legacyApproval = await submitConsent(await consent(legacyRequest.url), 'read', fixture.space)
  const legacy = await exchange(legacyClient, legacyRequest, legacyApproval)

  const client = await oauthClient()
  const request = authorizationRequest(client)
  const approval = await submitConsent(await consent(request.url), 'read', fixture.space)
  const primary = await exchange(client, request, approval)

  const args = { record_id: fixture.stateId }
  const legacyRecord = await toolResult(legacy.access_token, 'read_memory', args, undefined, legacyMcpUrl)
  assert.equal(legacyRecord.id, fixture.stateId)
  assert.deepEqual(await toolResult(primary.access_token, 'read_memory', args), legacyRecord)
  assert.equal((await callTool(legacy.access_token, 'read_memory', args)).status, 401)
  assert.equal((await callTool(primary.access_token, 'read_memory', args, undefined, legacyMcpUrl)).status, 401)

  const refreshed = await tokenRequest(legacyClient, { grant_type: 'refresh_token', refresh_token: legacy.refresh_token })
  assert.deepEqual(await toolResult(refreshed.access_token, 'read_memory', args, undefined, legacyMcpUrl), legacyRecord)
})

test('gives a first-time Access user a private starting project', async () => {
  await database.prepare('UPDATE vaults SET owner_email = NULL WHERE id = ?').bind(fixture.vault).run()
  const client = await oauthClient()
  const request = authorizationRequest(client)
  const prompt = await consent(request.url)
  const beforeApproval = await database.prepare('SELECT id FROM vaults WHERE owner_email = ?').bind(ownerEmail).first()
  assert.equal(beforeApproval, null)
  const approved = await submitConsent(prompt, 'write', 'new')
  const tokens = await exchange(client, request, approved)
  const { results: projects } = await database.prepare(`
    SELECT s.id, s.title FROM spaces s JOIN vaults v ON v.id = s.vault_id WHERE v.owner_email = ?
  `).bind(ownerEmail).all()
  assert.equal(projects.length, 1)
  const [project] = projects
  assert.equal(project.title, 'My Project')
  assert.deepEqual((await toolResult(tokens.access_token, 'list_spaces')).spaces.map(({ id }) => id), [project.id])
  assert.equal((await toolResult(tokens.access_token, 'read_memory', { record_id: fixture.stateId })).code, 'not_found')
})
