import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'
import { strFromU8, unzipSync } from 'fflate'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from '../scripts/bundle.mjs'
import { fixtureSql, makeFixture } from '../scripts/fixture.mjs'
import { readObsidian } from '../scripts/note-readers.mjs'
import { refreshNoteSource } from '../scripts/notes-sync.mjs'
import { createTrialConfig, trialName, trialTarget, verifyTrialDatabase } from '../scripts/trial-config.mjs'

const fixture = makeFixture()
const pilotAccountId = '1234567890abcdef1234567890abcdef'
const pilotDatabaseId = '12345678-90ab-4cde-81ab-1234567890ab'
const baseConfig = JSON.parse(await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8'))
const pilotConfig = createTrialConfig(baseConfig, { accountId: pilotAccountId, databaseId: pilotDatabaseId })
const hostedFixture = {
  ...makeFixture(),
  hosted: { ...trialTarget(pilotConfig), ownerEmail: 'owner@example.invalid' },
}
const workerOptions = {
  modules: true,
  compatibilityDate: '2026-12-01',
  compatibilityFlags: ['nodejs_compat'],
}
const emulator = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1',
  cf: false,
  telemetry: { enabled: false },
  workers: [
    {
      ...workerOptions,
      name: 'memory',
      ...memoryBundle(),
      d1Databases: ['DB'],
      bindings: { TRIAL_MODE: 'enabled' },
      ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 120, period: 60 } } },
    },
    {
      ...workerOptions,
      name: 'site',
      scriptPath: 'integrations/chatgpt-sites/dist/server/index.js',
      bindings: {
        VAULT_MCP_URL: 'https://memory.test/mcp',
        VAULT_TOKEN: fixture.clients.chatgpt.token,
        OWNER_EMAIL: 'owner@example.invalid',
      },
      outboundService: 'memory',
    },
    ...[
      ['hosted-owner', hostedFixture.hosted.ownerEmail],
      ['hosted-invitee', 'Invited@Example.Invalid'],
      ['hosted-uninvited', 'uninvited@example.invalid'],
      ['hosted-vault-data', 'portable-vault@example.invalid'],
      ['hosted-quota', 'usage-trial@example.invalid'],
      ['hosted-anonymous', null],
      ['hosted-unready', null, 'unmigrated-pilot'],
    ].map(([name, email, database = 'hosted-pilot']) => ({
      ...workerOptions,
      ...memoryBundle(),
      name,
      routes: [`${name}.example.invalid/*`],
      d1Databases: { DB: database },
      bindings: pilotConfig.vars,
      ratelimits: { REQUEST_LIMIT: { namespace_id: '1002', simple: { limit: 120, period: 60 } } },
      ...(email ? { access: { aud: 'pilot-owner', identity: { email } } } : {}),
    })),
  ],
}))

let memory
let site
let database
let hostedDatabase
let nextId = 1

before(async () => {
  memory = await emulator.getWorker('memory')
  site = await emulator.getWorker('site')
  database = await emulator.getD1Database('DB', 'memory')
  hostedDatabase = await emulator.getD1Database('DB', 'hosted-owner')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const entry of (await readdir(migrations)).sort()) {
    const migration = await readFile(new URL(entry, migrations), 'utf8')
    const statements = migration.trim().split(/\r?\n\s*\r?\n/)
    await Promise.all([database, hostedDatabase].map((db) => db.batch(statements.map((sql) => db.prepare(sql)))))
  }
  await database.batch(fixtureSql(fixture).trim().split(/;\n/).map((sql) => database.prepare(sql)))
  const seed = fixtureSql(hostedFixture).trim().split(/;\n/)
  await hostedDatabase.batch(seed.map((sql) => hostedDatabase.prepare(sql)))
  await hostedDatabase.batch(seed.map((sql) => hostedDatabase.prepare(sql)))
})

beforeEach(async () => {
  await Promise.all([database, hostedDatabase].map((db) =>
    db.prepare('UPDATE vault_usage SET window_start = 0, window_requests = 0').run()))
})

after(async () => {
  await emulator.dispose()
})

const jsonHeaders = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
const auth = (client) => ({
  Authorization: `Bearer ${fixture.clients[client].token}`,
  'CF-Connecting-IP': '192.0.2.' + (Object.keys(fixture.clients).indexOf(client) + 1),
})

async function wire(reply, id) {
  const data = reply.headers.get('Content-Type')?.includes('text/event-stream')
    ? JSON.parse((await reply.text()).split('\n').find((line) => line.startsWith('data: ')).slice(6))
    : await reply.json()
  assert.equal(data.id, id, JSON.stringify(data))
  return data
}

async function call(client, name, args = {}) {
  const id = nextId++
  const reply = await memory.fetch('https://memory.test/mcp', {
    method: 'POST',
    headers: { ...jsonHeaders, ...auth(client) },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  })
  assert.equal(reply.status, 200, await reply.clone().text())
  const { result, error } = await wire(reply, id)
  assert.equal(error, undefined, JSON.stringify(error))
  return result.structuredContent
}

async function owner(path, body) {
  const reply = await memory.fetch(`https://memory.test/trial/${path}`, {
    method: 'POST',
    headers: { ...jsonHeaders, ...auth('owner') },
    body: JSON.stringify(body),
  })
  assert.ok(reply.ok, await reply.clone().text())
  return reply.json()
}

async function checkup(delegate = 'codex') {
  return owner('checkups', { space_id: fixture.space, delegate_id: fixture.clients[delegate].id })
}

function changeEntry({ sequence, record_id, revision }) {
  return { sequence, record_id, revision }
}

test('requires a dedicated D1 target and disables preview URLs and trial routes for hosting', () => {
  const target = trialTarget(pilotConfig)
  assert.deepEqual(target, { accountId: pilotAccountId, databaseId: pilotDatabaseId })
  assert.equal(pilotConfig.name, trialName)
  assert.deepEqual(pilotConfig.triggers.crons, baseConfig.triggers.crons)
  assert.equal(pilotConfig.observability.redact_query_string, true)
  assert.equal(pilotConfig.observability.logs.invocation_logs, false)
  assert.equal(pilotConfig.observability.traces.enabled, false)
  assert.equal(pilotConfig.observability.issues.enabled, true)
  assert.equal(pilotConfig.preview_urls, false)
  assert.equal(pilotConfig.vars.TRIAL_MODE, 'disabled')
  assert.throws(() => trialTarget(baseConfig), /dedicated hosted pilot config/)
  assert.throws(() => trialTarget({ ...pilotConfig, vars: { TRIAL_MODE: 'enabled' } }), /trial routes disabled/)
  assert.throws(() => trialTarget({ ...pilotConfig, access: { dev: { aud: 'local' } } }), /dedicated hosted pilot config/)
  assert.throws(() => createTrialConfig(baseConfig, {
    accountId: pilotAccountId, databaseId: baseConfig.d1_databases[0].database_id,
  }), /dedicated pilot D1 database ID/)
  assert.doesNotThrow(() => verifyTrialDatabase(target, { name: trialName, uuid: pilotDatabaseId }))
  assert.throws(() => verifyTrialDatabase(target, { name: 'customer-data', uuid: pilotDatabaseId }), /dedicated pilot database/)
})

test('exports a large scoped ZIP with usable history and removes only the signed-in vault', async (t) => {
  const domain = 'https://hosted-vault-data.example.invalid'
  const endpoint = domain + '/vault/data'
  const email = 'portable-vault@example.invalid'
  const data = { ...makeFixture(), hosted: { ...trialTarget(pilotConfig), ownerEmail: email } }
  const db = await emulator.getD1Database('DB', 'hosted-vault-data')
  await db.batch(fixtureSql(data).trim().split(/;\n/).map((sql) => db.prepare(sql)))
  const personal = randomUUID()
  const source = randomUUID()
  const sourceToken = 'uas_' + randomBytes(32).toString('base64url')
  const session = randomUUID()
  const writer = data.clients.owner.id
  const expires = '2099-01-01T00:00:00.000Z'
  await db.batch([
    db.prepare("INSERT INTO spaces (id, vault_id, title, kind) VALUES (?, ?, 'Personal', 'personal')")
      .bind(personal, data.vault),
    db.prepare("INSERT INTO connection_spaces VALUES (?, ?, ?, 'write')").bind(data.vault, writer, personal),
    db.prepare("INSERT INTO connection_spaces VALUES (?, ?, ?, 'write')").bind(data.vault, writer, data.privateSpace),
    db.prepare(`
      INSERT INTO profile_revisions (space_id, field_key, revision, label, value_text, sources, committed_at, writer_id)
      VALUES (?, 'company', 1, 'Company', 'Fictional Cricket Studio', '[]', ?, ?),
             (?, 'company', 2, 'Company', 'Fictional Cricket Design', '[]', ?, ?)
    `).bind(personal, data.now, writer, personal, data.now, writer),
    db.prepare(`
      INSERT INTO note_sources (id, space_id, kind, label, selected_pages, writer_id, token_hash, expires_at, status)
      VALUES (?, ?, 'obsidian', 'Fictional source', '[]', ?, ?, ?, 'ready')
    `).bind(source, data.space, writer, createHash('sha256').update(sourceToken).digest('hex'), expires),
    db.prepare(`
      INSERT INTO records (id, space_id, path, title, type, status, markdown, sources, revision, created_at, updated_at,
                           writer_id, connected_source_id, connected_note_id, connected_origin)
      VALUES (?, ?, ?, 'Offline source', 'note', 'active', 'offline-erasure-fixture', '[]', 1, ?, ?, ?, ?, ?, ?)
    `).bind(randomUUID(), data.space, `connected/${source}/notes.md`, data.now, data.now, writer, source, 'note-1',
      JSON.stringify({ source_id: source, kind: 'obsidian', label: 'Fictional source', path: 'notes.md', upstream_id: 'note-1' })),
    db.prepare(`
      UPDATE records SET revision = 2, path = 'project-state.md', markdown = ?,
        linked_paths = ?, sources = ?, writer_id = ? WHERE id = ?
    `).bind(`Read [the source](connected/${source}/notes.md).`, JSON.stringify([`connected/${source}/notes.md`]),
      JSON.stringify([{ label: 'Fictional brief', url: 'https://example.invalid/fictional-brief' }]), writer, data.stateId),
    db.prepare(`
      INSERT INTO checkups (id, space_id, delegate_id, through_sequence, created_at)
      SELECT ?, ?, ?, max(sequence), ? FROM changes
    `).bind(session, data.space, data.clients.codex.id, data.now),
    db.prepare(`
      INSERT INTO reviewed_changes (sequence, checkup_id, reviewed_at)
      SELECT sequence, ?, ? FROM changes WHERE record_id = ? AND revision = 1
    `).bind(session, data.now, data.stateId),
    db.prepare(`
      INSERT INTO checkup_outcomes (id, checkup_id, completed_at, examined_sequences, summary)
      VALUES (?, ?, ?, '[]', 'Fictional review')
    `).bind(randomUUID(), session, data.now),
    db.prepare('INSERT INTO owner_invites (email, expires_at) VALUES (?, ?)').bind(email, expires),
  ])
  const noteCount = 320
  const noteBody = 'The fictional project keeps drawings, alternate plans, and timing notes together.\n'.repeat(180)
  const insert = db.prepare(`
    INSERT INTO records (id, space_id, path, title, type, status, markdown, sources, revision, created_at, updated_at, writer_id)
    VALUES (?, ?, ?, ?, 'note', 'active', ?, '[]', 1, ?, ?, ?)
  `)
  for (let start = 0; start < noteCount; start += 20) {
    await db.batch(Array.from({ length: 20 }, (_, index) => {
      const number = start + index
      return insert.bind(randomUUID(), data.space, `archive/folio-${number}.md`, `Folio ${number}`,
        noteBody + number, data.now, data.now, writer)
    }))
  }
  async function download(query) {
    const response = await emulator.dispatchFetch(domain + '/vault/export' + query)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('Content-Type'), 'application/zip')
    assert.equal(response.headers.get('Cache-Control'), 'no-store')
    const bytes = new Uint8Array(await response.arrayBuffer())
    const files = unzipSync(bytes)
    const manifest = JSON.parse(strFromU8(files['manifest.json']))
    return { files, manifest, bytes: bytes.length }
  }
  const project = await download(`?space=${data.space}&history=1`)
  assert.ok(project.bytes > 4 * 1024 * 1024)
  assert.equal(project.manifest.records.length, noteCount + 2)
  assert.ok(project.manifest.records.every((record) => record.space_id === data.space))
  assert.deepEqual(project.manifest.history.profile, [])
  const state = project.manifest.records.find(({ id }) => id === data.stateId)
  const prior = project.manifest.history.records.find(({ record_id }) => record_id === data.stateId)
  assert.equal(state.path, 'project-state.md')
  assert.equal(state.revision, 2)
  assert.deepEqual(state.sources, [{ label: 'Fictional brief', url: 'https://example.invalid/fictional-brief' }])
  assert.match(strFromU8(project.files[state.filename]), /Read \[the source\]/)
  assert.equal(prior.path, 'state.md')
  assert.match(strFromU8(project.files[prior.filename]), /lighthouse display/)
  assert.ok(project.manifest.relationships.some((edge) => edge.kind === 'links_to' && edge.source_id === data.stateId))
  const modernFolio = project.manifest.records.find(({ path }) => path === 'archive/folio-319.md')
  assert.equal(strFromU8(project.files[modernFolio.filename]), noteBody + '319')
  const whole = await download('?history=1')
  assert.equal(whole.manifest.profile.length, 1)
  assert.match(strFromU8(whole.files[whole.manifest.profile[0].filename]), /Fictional Cricket Design/)
  assert.match(strFromU8(whole.files[whole.manifest.history.profile[0].filename]), /Fictional Cricket Studio/)
  const { manifest: current } = await download(`?space=${data.privateSpace}`)
  assert.equal(current.history, undefined)
  assert.ok(whole.manifest.records.some(({ id }) => id === data.privateId))
  const portableMetadata = JSON.stringify(whole.manifest)
  for (const secret of [data.otherId, hostedFixture.stateId, email, sourceToken, ...Object.values(data.clients).map(({ token }) => token)]) {
    assert.equal(portableMetadata.includes(secret), false)
  }
  assert.ok(!Object.keys(whole.files).some((path) => path.includes(data.otherSpace)))
  assert.equal((await emulator.dispatchFetch(`${domain}/vault/export?space=${hostedFixture.space}&history=1`)).status, 404)
  const erase = (url, confirmation, origin) => emulator.dispatchFetch(url, {
    method: 'POST', headers: { Origin: origin }, body: new URLSearchParams({ confirmation, vault: hostedFixture.vault }),
  })
  assert.equal((await erase(endpoint, 'DELETE', 'https://different.example.invalid')).status, 403)
  assert.equal((await erase('https://hosted-anonymous.example.invalid/vault/data', 'DELETE',
    'https://hosted-anonymous.example.invalid')).status, 401)
  assert.match(await (await erase(endpoint, 'keep', domain)).text(), /Enter DELETE to remove this vault/)
  const agent = (token) => emulator.dispatchFetch(domain + '/mcp', {
    method: 'POST', headers: { ...jsonHeaders, Authorization: 'Bearer ' + token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_spaces', arguments: {} } }),
  })
  const reader = () => emulator.dispatchFetch(domain + '/sources/' + source, { headers: { Authorization: 'Bearer ' + sourceToken } })
  assert.equal((await agent(data.clients.codex.token)).status, 200)
  assert.equal((await reader()).status, 200)
  const removed = await erase(endpoint, 'DELETE', domain)
  assert.equal(removed.status, 200)
  assert.match(await removed.text(), /Vault deleted/)
  assert.equal((await reader()).status, 401)
  assert.equal((await agent(data.clients.codex.token)).status, 401)
  assert.equal((await emulator.dispatchFetch(domain + '/vault')).status, 401)
  assert.equal((await emulator.dispatchFetch(domain + '/vault/export')).status, 401)
  for (const [table, key, value] of [
    ['vaults', 'id', data.vault], ['connections', 'vault_id', data.vault], ['connection_spaces', 'vault_id', data.vault],
    ['spaces', 'vault_id', data.vault], ['records', 'space_id', data.space], ['revisions', 'record_id', data.stateId],
    ['changes', 'space_id', data.space], ['memory_fts', 'space_id', data.space], ['profile_revisions', 'space_id', personal],
    ['note_links', 'space_id', data.space], ['note_sources', 'id', source], ['checkups', 'id', session],
    ['reviewed_changes', 'checkup_id', session], ['checkup_outcomes', 'checkup_id', session], ['owner_invites', 'email', email],
  ]) {
    assert.equal(await db.prepare(`SELECT count(*) AS remaining FROM ${table} WHERE ${key} = ?`).bind(value).first('remaining'), 0, table)
  }
  assert.equal((await agent(hostedFixture.clients.codex.token)).status, 200)
  assert.equal((await emulator.dispatchFetch('https://hosted-owner.example.invalid/vault')).status, 200)
  t.diagnostic(JSON.stringify({ projectRecords: project.manifest.records.length, projectZipBytes: project.bytes,
    wholeZipBytes: whole.bytes, historyEntries: whole.manifest.history.records.length + whole.manifest.history.profile.length }))
})

test('enforces shared request and storage limits across simultaneous hosted clients', async (t) => {
  const domain = 'https://hosted-quota.example.invalid'
  const data = { ...makeFixture(), hosted: { ...trialTarget(pilotConfig), ownerEmail: 'usage-trial@example.invalid' } }
  const db = await emulator.getD1Database('DB', 'hosted-quota')
  await db.batch(fixtureSql(data).trim().split(/;\n/).map((sql) => db.prepare(sql)))
  const meter = () => db.prepare('SELECT * FROM vault_usage WHERE vault_id = ?').bind(data.vault).first()
  const call = (number, token, name, args) => emulator.dispatchFetch(domain + '/mcp', {
    method: 'POST', headers: { ...jsonHeaders, Authorization: 'Bearer ' + token, 'CF-Connecting-IP': `192.0.2.${number}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: number, method: 'tools/call', params: { name, arguments: args } }),
  })
  const startWindow = Math.floor(Date.now() / 60_000) + 1
  const initial = await meter()
  assert.equal(initial.request_limit, 120)
  assert.equal(initial.content_limit_bytes, 8 * 1024 ** 2)
  await db.prepare('UPDATE vault_usage SET request_limit = 4, window_start = ? WHERE vault_id = ?')
    .bind(startWindow, data.vault).run()
  const clients = [data.clients.codex, data.clients.claude, data.clients.reader]
  const requests = await Promise.all(Array.from({ length: 12 }, (_, index) =>
    call(26 + index, clients[index % clients.length].token, 'search_memory', { space_id: data.space, query: 'lighthouse' })))
  assert.equal(requests.filter((response) => response.status === 200).length, 4)
  const refused = requests.filter((response) => response.status === 429)
  assert.equal(refused.length, 8)
  assert.ok(refused.every((response) => response.headers.get('Retry-After') === '60'))
  assert.deepEqual(await refused[0].json(), { code: 'request_limit' })
  const exhausted = await meter()
  assert.equal(exhausted.window_requests, 4)
  assert.equal(exhausted.requests, 4)
  assert.equal(exhausted.searches, 4)
  const capped = await emulator.dispatchFetch(domain + '/vault')
  assert.equal(capped.status, 429)
  assert.match(await capped.text(), /View vault usage/)
  const usage = await emulator.dispatchFetch(domain + '/vault/data')
  assert.equal(usage.status, 200)
  assert.match(await usage.text(), /Requests this minute<\/dt><dd>4 of 4/)
  assert.equal((await call(50, hostedFixture.clients.codex.token, 'list_spaces', {})).status, 200)
  await db.prepare('UPDATE vault_usage SET window_start = ? WHERE vault_id = ?')
    .bind(startWindow - 2, data.vault).run()
  assert.equal((await call(50, data.clients.codex.token, 'list_spaces', {})).status, 200)
  assert.equal((await meter()).window_requests, 1)

  await db.prepare(`
    UPDATE vault_usage SET request_limit = 120, window_requests = 0, content_limit_bytes = content_bytes + 2000
    WHERE vault_id = ?
  `).bind(data.vault).run()
  const markdown = 'Fictional é'.repeat(140)
  const writes = await Promise.all([51, 52, 53].map(async (number) => {
    const response = await call(number, clients[number % 2].token, 'create_memory', {
      space_id: data.space, title: 'Capacity sample', type: 'note', path: `capacity-${number}.md`, markdown,
    })
    assert.equal(response.status, 200)
    return (await wire(response, number)).result.structuredContent
  }))
  assert.equal(writes.filter((item) => item.code === 'storage_limit').length, 2)
  const created = writes.find((item) => item.id)
  assert.ok(created?.id)
  const filled = await meter()
  assert.ok(filled.content_bytes > initial.content_bytes + 1600)
  assert.ok(filled.content_bytes <= filled.content_limit_bytes)
  assert.equal(await db.prepare('SELECT bytes FROM vault_revision_storage WHERE vault_id = ?')
    .bind(data.vault).first('bytes'), filled.content_bytes)
  const matches = await db.prepare("SELECT count(*) AS notes FROM records WHERE space_id = ? AND path LIKE 'capacity-%'")
    .bind(data.space).first('notes')
  assert.equal(matches, 1)
  const removal = await emulator.dispatchFetch(domain + '/vault/action', {
    method: 'POST', redirect: 'manual', headers: { Origin: domain },
    body: new URLSearchParams({ intent: 'delete', record: created.id, space: data.space, revision: '1', confirmed: 'yes' }),
  })
  assert.equal(removal.status, 303, await removal.text())
  assert.equal((await meter()).content_bytes, initial.content_bytes)
  t.diagnostic(JSON.stringify({ admittedSearches: exhausted.searches, requestRejections: refused.length,
    concurrentStorageRejections: 2, revisionBytes: filled.content_bytes - initial.content_bytes }))
})

test('reports storage readiness without exposing datastore errors', async () => {
  const ready = await emulator.dispatchFetch('https://hosted-anonymous.example.invalid/health')
  assert.equal(ready.status, 200)
  assert.equal(ready.headers.get('Cache-Control'), 'no-store')
  assert.deepEqual(await ready.json(), { status: 'ok' })
  const unavailable = await emulator.dispatchFetch('https://hosted-unready.example.invalid/health')
  assert.equal(unavailable.status, 503)
  assert.deepEqual(await unavailable.json(), { status: 'unavailable' })
})

test('maps an Access-authenticated hosted owner and gates the vault, export, and local login paths', async () => {
  const home = 'https://hosted-owner.example.invalid/vault'
  const visible = await emulator.dispatchFetch(home)
  assert.equal(visible.status, 200)
  assert.match(await visible.text(), /Harbor Sketch/)
  const unrelated = await emulator.dispatchFetch(home + '?space=' + hostedFixture.otherSpace)
  assert.equal(unrelated.status, 404)
  for (const name of ['hosted-uninvited', 'hosted-anonymous']) {
    const vaultUrl = `https://${name}.example.invalid/vault`
    const denied = await emulator.dispatchFetch(vaultUrl, {
      headers: { Cookie: 'uam_trial=' + hostedFixture.clients.owner.token },
    })
    assert.equal(denied.status, 401)
    assert.doesNotMatch(await denied.text(), /Harbor Sketch|Private Second Account/)
    assert.equal((await emulator.dispatchFetch(vaultUrl + '/export')).status, 401)
  }
  const anonymous = await emulator.getWorker('hosted-anonymous')
  const loopback = 'http://127.0.0.1:8787'
  assert.equal((await anonymous.fetch(loopback + '/vault/session', {
    method: 'POST',
    headers: { Origin: loopback },
    body: new URLSearchParams({ key: hostedFixture.clients.owner.token }),
  })).status, 404)
})

test('keeps the hosted health and scoped MCP paths available with trial routes disabled', async () => {
  const worker = await emulator.getWorker('hosted-anonymous')
  const origin = 'https://pilot.example.invalid'
  assert.deepEqual(await (await worker.fetch(origin + '/health')).json(), { status: 'ok' })
  const request = (name, args = {}, headers = jsonHeaders) => ({
    method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  for (const headers of [
    jsonHeaders,
    { ...jsonHeaders, Authorization: 'Bearer ' + hostedFixture.clients.owner.token },
    { ...jsonHeaders, Authorization: 'Bearer ' + hostedFixture.clients.expired.token },
  ]) {
    assert.equal((await worker.fetch(origin + '/mcp', request('list_spaces', {}, headers))).status, 401)
  }
  const headers = { ...jsonHeaders, Authorization: 'Bearer ' + hostedFixture.clients.codex.token }
  const { result } = await wire(await worker.fetch(origin + '/mcp', request('list_spaces', {}, headers)), 1)
  assert.deepEqual(result.structuredContent.spaces.map(({ id }) => id), [hostedFixture.space])
  const { result: read } = await wire(await worker.fetch(origin + '/mcp', request('read_memory', {
    record_id: hostedFixture.stateId,
  }, headers)), 1)
  assert.match(read.structuredContent.markdown, /lighthouse display/)
  assert.equal((await worker.fetch(origin + '/trial/checkups', request('list_spaces', {}, headers))).status, 404)
})

test('creates private spaces once for a signed-in invitee and denies another owner’s records', async () => {
  const domain = 'https://hosted-invitee.example.invalid'
  const invitee = 'invited@example.invalid'
  const db = await emulator.getD1Database('DB', 'hosted-invitee')
  await db.prepare('INSERT INTO owner_invites (email, expires_at) VALUES (?, ?), (?, ?)')
    .bind(invitee, '2099-01-01T00:00:00.000Z', 'uninvited@example.invalid', '2000-01-01T00:00:00.000Z').run()
  const apply = (origin, project, submittedFrom = origin) => emulator.dispatchFetch(origin + '/vault/setup', {
    method: 'POST',
    redirect: 'manual',
    headers: { Origin: submittedFrom },
    body: new URLSearchParams({ project }),
  })
  assert.match(await (await emulator.dispatchFetch(domain + '/vault')).text(), /Create your vault/)
  assert.equal((await apply(domain, 'Fable Studio', 'https://other.example.invalid')).status, 403)
  assert.equal((await apply('https://hosted-uninvited.example.invalid', 'Fable Studio')).status, 401)
  const invalid = await apply(domain, '   ')
  assert.equal(invalid.status, 400)
  assert.match(await invalid.text(), /Enter a project name/)

  const responses = await Promise.all([apply(domain, 'Fable Studio'), apply(domain, 'Fable Studio')])
  assert.deepEqual(responses.map((response) => response.status), [303, 303])
  const created = await db.prepare(`
    SELECT s.id, s.title, s.kind FROM spaces s JOIN vaults v ON v.id = s.vault_id
    WHERE v.owner_email = ? ORDER BY s.kind
  `).bind(invitee).all()
  assert.deepEqual(created.results.map(({ title, kind }) => ({ title, kind })), [
    { title: 'Personal', kind: 'personal' }, { title: 'Fable Studio', kind: 'project' },
  ])
  assert.equal(await db.prepare('SELECT email FROM owner_invites WHERE email = ?').bind(invitee).first(), null)
  const projectId = created.results[1].id
  const opened = await emulator.dispatchFetch(domain + '/vault?space=' + projectId)
  assert.equal(opened.status, 200)
  const page = await opened.text()
  assert.match(page, /Fable Studio/)
  assert.doesNotMatch(page, /Harbor Sketch/)
  assert.equal((await emulator.dispatchFetch(domain + '/vault/export?space=' + projectId)).status, 200)
  assert.equal((await emulator.dispatchFetch(domain + '/vault/export?space=' + hostedFixture.space)).status, 404)
  assert.equal((await emulator.dispatchFetch('https://hosted-owner.example.invalid/vault?space=' + projectId)).status, 404)
})

test('replaces and revokes hosted credentials while preserving their selected space and access', async () => {
  const domain = 'https://hosted-owner.example.invalid'
  const post = (intent, fields) => emulator.dispatchFetch(domain + '/vault/action', {
    method: 'POST', redirect: 'manual', headers: { Origin: domain },
    body: new URLSearchParams({ space: hostedFixture.space, intent, ...fields }),
  })
  const issueKey = async (intent, fields) => {
    const response = await post(intent, fields)
    assert.equal(response.status, 200)
    const body = await response.text()
    assert.match(body, /shown once/)
    return body.match(/value="(uam_[a-zA-Z0-9_-]{43})"/)?.[1]
  }
  const mcp = (token, name, args = {}) => emulator.dispatchFetch('https://hosted-anonymous.example.invalid/mcp', {
    method: 'POST', headers: { ...jsonHeaders, Authorization: 'Bearer ' + token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const token = await issueKey('create_connection', { label: 'Inspection assistant', access: 'read' })
  assert.ok(token)
  const db = await emulator.getD1Database('DB', 'hosted-owner')
  const { id } = await db.prepare('SELECT id FROM connections WHERE label = ?').bind('Inspection assistant').first()
  const target = { connection: id }
  assert.equal((await post('replace_connection', { ...target, space: hostedFixture.privateSpace })).status, 404)
  const replacement = await issueKey('replace_connection', target)
  assert.ok(replacement)
  assert.notEqual(replacement, token)
  assert.equal((await mcp(token, 'list_spaces')).status, 401)
  const { result } = await wire(await mcp(replacement, 'list_spaces'), 1)
  assert.deepEqual(result.structuredContent.spaces, [{ id: hostedFixture.space, title: 'Harbor Sketch', access: 'read' }])
  const { result: denied } = await wire(await mcp(replacement, 'read_memory', { record_id: hostedFixture.otherId }), 1)
  assert.equal(denied.structuredContent.code, 'not_found')
  assert.equal((await post('revoke_connection', target)).status, 303)
  assert.equal((await mcp(replacement, 'list_spaces')).status, 401)
  assert.equal((await post('replace_connection', target)).status, 404)
})

test('limits profile keys to verified fields and keeps project, personal note, and account access separate', async () => {
  const origin = 'http://127.0.0.1:8787'
  const cookie = (client) => ({ Cookie: `uam_trial=${fixture.clients[client].token}` })
  const post = (client, space, intent, fields = {}) => memory.fetch(origin + '/vault/action', {
    method: 'POST', headers: { ...cookie(client), Origin: origin }, redirect: 'manual',
    body: new URLSearchParams({ space, intent, ...fields }),
  })
  const setup = async (client, project) => {
    const response = await post(client, project, 'create_profile_space')
    assert.equal(response.status, 303)
    const space = new URL(response.headers.get('Location'), origin).searchParams.get('space')
    assert.ok(space && space !== project)
    return space
  }
  const issue = async (client, space, scope) => {
    const response = await post(client, space, 'create_connection', { label: `Profile check ${client} ${scope}`, access: 'read', scope })
    assert.equal(response.status, 200)
    const token = (await response.text()).match(/value="(uam_[a-zA-Z0-9_-]{43})"/)?.[1]
    assert.ok(token)
    return token
  }
  const rpc = (token, method, params = {}, id = 71) => memory.fetch(origin + '/mcp', {
    method: 'POST', headers: { ...jsonHeaders, Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  const invoke = async (token, name, args) => wire(await rpc(token, 'tools/call', { name, arguments: args }), 71)
  const retrieve = async (token, keys) => (await invoke(token, 'read_profile_fields', { keys })).result.structuredContent.fields
  const [personal, repeated] = await Promise.all([setup('owner', fixture.space), setup('owner', fixture.space)])
  assert.equal(repeated, personal)
  const otherPersonal = await setup('secondOwner', fixture.otherSpace)
  assert.notEqual(otherPersonal, personal)
  const key = 'business_registration_number'
  const source = 'https://registry.example.invalid/fictional/sample'
  const draft = { key, label: 'Business registration number', value: 'FICTIONAL-REG-0123',
    source_label: 'Fictional register', source_url: source, revision: '0' }
  assert.equal((await post('owner', fixture.space, 'create_connection', { label: 'Wrong space', access: 'read', scope: 'profile' })).status, 404)
  assert.equal((await post('owner', personal, 'create_connection', { label: 'Wrong access', access: 'write', scope: 'profile' })).status, 400)
  assert.equal((await post('owner', personal, 'save_profile_field', draft)).status, 303)
  assert.equal((await post('owner', personal, 'save_profile_field', { key: 'phone', label: 'Phone', value: '555-0102', revision: '0' })).status, 303)
  const profile = await issue('owner', personal, 'profile')
  const notes = await issue('owner', personal, 'memory')
  const project = fixture.clients.codex.token
  const { result: profileTools } = await wire(await rpc(profile, 'tools/list'), 71)
  assert.deepEqual(profileTools.tools.map(({ name }) => name).sort(), ['find_profile_fields', 'read_profile_fields'])
  for (const token of [notes, project]) {
    const { result } = await wire(await rpc(token, 'tools/list'), 71)
    assert.ok(result.tools.every(({ name }) => !name.includes('profile')))
    const denied = await invoke(token, 'read_profile_fields', { keys: [key] })
    assert.ok(denied.error || denied.result?.isError)
  }
  assert.deepEqual(await retrieve(profile, [key, 'phone']), [])
  const verify = (client, space, revision, verified = 'yes') => post(client, space, 'verify_profile_field', { key, revision, verified })
  assert.equal((await verify('owner', personal, '1')).status, 303)
  assert.equal((await post('secondOwner', otherPersonal, 'save_profile_field', { ...draft, value: 'FICTIONAL-SECOND-01' })).status, 303)
  assert.equal((await verify('secondOwner', otherPersonal, '1')).status, 303)
  assert.equal((await verify('secondOwner', personal, '2')).status, 404)
  const otherProfile = await issue('secondOwner', otherPersonal, 'profile')
  assert.equal((await retrieve(otherProfile, [key]))[0].value, 'FICTIONAL-SECOND-01')
  const [verified, ...extra] = await retrieve(profile, [key, 'phone'])
  assert.equal(verified.value, draft.value)
  assert.equal(verified.revision, 2)
  assert.deepEqual(verified.sources, [{ label: 'Fictional register', url: source }])
  assert.deepEqual(extra, [])
  assert.deepEqual((await invoke(profile, 'find_profile_fields', { query: 'registration' })).result.structuredContent.fields,
    [{ key, label: draft.label }])
  const personalSearch = await invoke(notes, 'search_memory', { space_id: personal, query: 'FICTIONAL-REG-0123' })
  assert.deepEqual(personalSearch.result.structuredContent.records, [])

  const corrected = 'FICTIONAL-REG-0456'
  assert.equal((await post('owner', personal, 'save_profile_field', { ...draft, value: corrected, revision: '2' })).status, 303)
  assert.deepEqual(await retrieve(profile, [key]), [])
  assert.equal((await verify('owner', personal, '2')).status, 409)
  assert.equal((await verify('owner', personal, '3')).status, 303)
  assert.equal((await retrieve(profile, [key]))[0].value, corrected)

  const download = (client, space) => memory.fetch(`${origin}/vault/export?space=${space}`, { headers: cookie(client) })
  const zip = unzipSync(new Uint8Array(await (await download('owner', personal)).arrayBuffer()))
  const manifest = JSON.parse(strFromU8(zip['manifest.json']))
  assert.match(strFromU8(zip[manifest.profile.find(({ field_key }) => field_key === key).filename]), /FICTIONAL-REG-0456/)
  const projectZip = unzipSync(new Uint8Array(await (await download('owner', fixture.space)).arrayBuffer()))
  assert.equal(JSON.parse(strFromU8(projectZip['manifest.json'])).profile, undefined)
  assert.equal((await download('secondOwner', personal)).status, 404)
  assert.equal((await verify('owner', personal, '4', 'no')).status, 303)
  assert.deepEqual(await retrieve(profile, [key]), [])
  const { id } = await database.prepare('SELECT id FROM connections WHERE vault_id = ? AND scope = ?').bind(fixture.vault, 'profile').first()
  assert.equal((await post('owner', personal, 'revoke_connection', { scope: 'profile', connection: id })).status, 303)
  assert.equal((await rpc(profile, 'tools/list')).status, 401)
})

test('reviews uploaded notes, keeps provenance, and safely retries a scoped import', async () => {
  const origin = 'https://hosted-owner.example.invalid'
  const db = await emulator.getD1Database('DB', 'hosted-owner')
  const post = async (path, body) => {
    const request = new Request(origin + path, { method: 'POST', headers: { Origin: origin }, body })
    return emulator.dispatchFetch(request.url, {
      method: request.method, headers: request.headers, body: await request.arrayBuffer(), redirect: 'manual',
    })
  }
  const rpc = async (token, name, args) => (await wire(await emulator.dispatchFetch('https://hosted-anonymous.example.invalid/mcp', {
    method: 'POST', headers: { ...jsonHeaders, Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name, arguments: args } }),
  }), 77)).result.structuredContent
  async function preview(space, files) {
    const form = new FormData()
    form.set('space', space)
    for (const file of files) form.append('files', file)
    const response = await post('/vault/import/preview', form)
    const page = await response.text()
    assert.equal(response.status, 200, page.match(/role="alert" class="notice">([^<]*)/)?.[1])
    const manifest = page.match(/name="entries" value="([^"]+)"/)?.[1]
    assert.ok(manifest)
    return { page, manifest: manifest.replaceAll('&quot;', '"').replaceAll('&#39;', "'")
      .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&') }
  }
  const project = hostedFixture.clients.codex.token
  const existing = await rpc(project, 'read_memory', { record_id: hostedFixture.stateId })
  const source = { label: 'Fictional maintenance log', url: 'https://example.invalid/maintenance' }
  const privateFile = new File(['Personal planning note.'], 'personal.txt', { type: 'text/plain' })
  const { page, manifest } = await preview(hostedFixture.space, [
    new File(['# Dock wiring\r\n\r\nUnreviewed wiring draft.'], 'wiring.md', { type: 'text/markdown' }),
    privateFile,
    new File([JSON.stringify({ memories: [{ title: 'Service checklist', markdown: 'Check the spare controller.', sources: [source] }] })],
      'memories.json', { type: 'application/json' }),
    new File([existing.markdown + '\r\n'], 'already-here.md', { type: 'text/markdown' }),
  ])
  assert.match(page, /Review import/)
  assert.match(page, /Duplicate/)
  assert.equal(await db.prepare('SELECT id FROM records WHERE import_fingerprint IS NOT NULL').first(), null)

  const save = (space, data, notes) => {
    const body = new URLSearchParams({ space, entries: data })
    for (const { index, title, markdown } of notes) {
      body.append('include', index)
      body.set(`title_${index}`, title)
      body.set(`markdown_${index}`, markdown)
    }
    return post('/vault/import/save', body)
  }
  const approved = [
    { index: '0', title: 'Verified dock wiring', markdown: 'The dock uses the lower wiring channel.' },
    { index: '2', title: 'Service checklist', markdown: 'Check the spare controller.' },
    { index: '3', title: 'Duplicate state', markdown: existing.markdown },
  ]
  assert.equal((await save(hostedFixture.otherSpace, manifest, approved)).status, 404)
  const responses = await Promise.all([save(hostedFixture.space, manifest, approved), save(hostedFixture.space, manifest, approved)])
  assert.deepEqual(responses.map(({ status }) => status), [200, 200])
  const receipts = await Promise.all(responses.map((response) => response.text()))
  assert.equal(receipts.filter((receipt) => /Saved 2 notes\. Skipped 1 entry/.test(receipt)).length, 1)
  assert.equal(receipts.filter((receipt) => /Saved 0 notes\. Skipped 3 entries/.test(receipt)).length, 1)
  const imported = await db.prepare('SELECT id, title FROM records WHERE space_id = ? AND import_fingerprint IS NOT NULL ORDER BY title')
    .bind(hostedFixture.space).all()
  assert.deepEqual(imported.results.map(({ title }) => title), ['Service checklist', 'Verified dock wiring'])
  const { records: discovered } = await rpc(project, 'search_memory', { space_id: hostedFixture.space, query: 'dock wiring' })
  assert.deepEqual(discovered.map(({ id }) => id), [imported.results[1].id])
  const checklist = await rpc(project, 'read_memory', { record_id: imported.results[0].id })
  assert.deepEqual(checklist.sources, [source])
  assert.equal(checklist.imported_from.name, 'memories.json')
  const doc = await rpc(project, 'read_memory', { record_id: imported.results[1].id })
  assert.equal(doc.markdown, approved[0].markdown)
  assert.equal(doc.imported_from.name, 'wiring.md')

  const createPersonal = await post('/vault/action', new URLSearchParams({ intent: 'create_profile_space', space: hostedFixture.space }))
  assert.equal(createPersonal.status, 303)
  const personal = new URL(createPersonal.headers.get('Location'), origin).searchParams.get('space')
  assert.ok(personal && personal !== hostedFixture.space)
  const personalPreview = await preview(personal, [privateFile])
  assert.equal((await save(personal, personalPreview.manifest, [{ index: '0', title: 'Personal planning', markdown: 'Personal planning note.' }])).status, 200)
  const keyPage = await post('/vault/action', new URLSearchParams({ space: personal, intent: 'create_connection', label: 'Personal reader', access: 'read' }))
  const personalKey = (await keyPage.text()).match(/value="(uam_[a-zA-Z0-9_-]{43})"/)?.[1]
  assert.ok(personalKey)
  const personalResult = await rpc(personalKey, 'search_memory', { space_id: personal, query: 'planning' })
  assert.equal(personalResult.records[0].title, 'Personal planning')
  assert.equal((await rpc(project, 'read_memory', { record_id: personalResult.records[0].id })).code, 'not_found')
})

test('authenticates both protocol envelopes and rejects expired credentials', async () => {
  const request = { method: 'POST', headers: jsonHeaders, body: '{}' }
  for (const headers of [jsonHeaders, { ...jsonHeaders, ...auth('expired') }]) {
    const reply = await memory.fetch('https://memory.test/mcp', { ...request, headers })
    assert.equal(reply.status, 401)
  }
  const origin = await memory.fetch('https://memory.test/mcp', {
    ...request, headers: { ...jsonHeaders, ...auth('codex'), Origin: 'https://unrelated.example.invalid' },
  })
  assert.equal(origin.status, 403)
  const response = await memory.fetch('https://memory.test/mcp', {
    ...request,
    headers: {
      ...jsonHeaders, ...auth('codex'), 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/list',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 50, method: 'tools/list', params: { _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0.1.0' },
      'io.modelcontextprotocol/clientCapabilities': {},
    } } }),
  })
  const { result } = await wire(response, 50)
  assert.ok(result.tools.some((tool) => tool.name === 'read_memory' && tool.annotations.readOnlyHint))
})

test('isolates projects and accounts in discovery, search, and direct reads', async () => {
  assert.deepEqual((await call('codex', 'list_spaces')).spaces.map(({ id }) => id), [fixture.space])
  assert.equal((await call('codex', 'search_memory', { space_id: fixture.space, query: 'ultramarine' })).records.length, 0)
  assert.equal((await call('codex', 'search_memory', { space_id: fixture.privateSpace, query: '' })).code, 'not_found')
  assert.equal((await call('codex', 'read_memory', { record_id: fixture.otherId })).code, 'not_found')
  assert.equal((await call('outsider', 'read_memory', { record_id: fixture.stateId })).code, 'not_found')
  assert.equal((await call('secondOwner', 'read_memory', { record_id: fixture.stateId })).code, 'not_found')
  const visible = await call('codex', 'search_memory', { space_id: fixture.space, query: 'lighthouse display' })
  assert.equal(visible.records[0].id, fixture.stateId)
})

test('hands off a decision and preserves approvals, provenance, and prior revisions', async () => {
  const decisionInput = {
    space_id: fixture.space, path: 'decisions/timing.md', title: 'Lantern timing', type: 'decision',
    markdown: 'One turn every 37 seconds.',
    sources: [{ label: 'Trial decision', url: 'https://example.invalid/decision' }],
  }
  const decision = await call('codex', 'create_memory', decisionInput)
  assert.equal(decision.status, 'proposed')
  assert.equal((await call('claude', 'create_memory', { ...decisionInput, path: 'decisions/TIMING.md' })).code, 'path_taken')
  const approval = await owner('approvals', { record_id: decision.id, expected_revision: decision.revision })
  assert.equal(approval.status, 'approved')
  const recall = await call('claude', 'read_memory', { record_id: decision.id })
  assert.equal(recall.markdown, decision.markdown)
  assert.deepEqual(recall.sources, decisionInput.sources)
  assert.equal((await call('claude', 'update_memory', {
    record_id: decision.id, expected_revision: approval.revision, patch: { markdown: 'Changed the decision.' },
  })).code, 'protected_status')
  const proposal = await call('codex', 'read_memory', { record_id: decision.id, revision: 1 })
  assert.equal(proposal.status, 'proposed')
  assert.equal(proposal.writer, 'Codex')
})

test('rejects concurrent stale edits and enforces read-only and revocation', async () => {
  const payload = { record_id: fixture.stateId, expected_revision: 1, patch: { markdown: 'Glow test recorded.' } }
  assert.equal((await call('reader', 'update_memory', payload)).code, 'read_only')
  const results = await Promise.all([call('codex', 'update_memory', payload), call('claude', 'update_memory', payload)])
  assert.equal(results.filter((item) => item.revision === 2).length, 1)
  assert.deepEqual(results.filter((item) => item.code === 'revision_conflict').map((item) => item.current_revision), [2])
  const history = await call('claude', 'read_memory', { record_id: fixture.stateId, revision: 1 })
  assert.match(history.markdown, /lighthouse display/)
  await database.prepare('UPDATE connections SET revoked_at = ? WHERE id = ?')
    .bind(new Date().toISOString(), fixture.clients.reader.id).run()
  const reply = await memory.fetch('https://memory.test/mcp', {
    method: 'POST', headers: { ...jsonHeaders, ...auth('reader') }, body: '{}',
  })
  assert.equal(reply.status, 401)
})

test('acknowledges exact examined revisions and carries concurrent changes and deferred issues forward', async () => {
  const state = await call('codex', 'read_memory', { record_id: fixture.stateId })
  const report = { space_id: fixture.space, kind: 'ambiguous', record_ids: [fixture.stateId], reason: 'Which display was tested?' }
  const open = await call('codex', 'flag_issue', report)
  assert.equal((await call('codex', 'flag_issue', report)).issue_id, open.issue_id)
  const session = await checkup()
  assert.equal((await call('claude', 'get_checkup', { session_id: session.id })).code, 'not_found')
  const page = await call('codex', 'get_checkup', { session_id: session.id, limit: 1 })
  assert.equal(page.changes.length, 1)
  assert.deepEqual(page.issues.find((issue) => issue.id === open.issue_id).affected_revisions,
    [{ id: state.id, title: state.title, revision: state.revision, status: state.status, current_status: state.status }])
  assert.equal(page.next_after, page.changes[0].sequence)
  const later = await call('claude', 'create_memory', {
    space_id: fixture.space, path: 'notes/new-during-review.md', title: 'Later note', type: 'note',
    markdown: 'This change arrived after the checkup opened.',
  })
  const examined = page.changes.map(changeEntry)
  assert.equal((await call('codex', 'complete_checkup', {
    session_id: session.id, examined: [{ ...examined[0], revision: examined[0].revision + 1 }], summary: 'Invalid test.',
  })).code, 'invalid_review')
  const partial = {
    session_id: session.id, examined, issue_outcomes: [{ issue_id: open.issue_id, status: 'deferred' }],
    summary: 'Examined the first state and deferred the question.',
  }
  assert.equal((await call('codex', 'complete_checkup', partial)).completed, false)
  assert.equal((await call('codex', 'complete_checkup', partial)).replayed, true)
  const resumed = await call('codex', 'get_checkup', { session_id: session.id })
  assert.ok(resumed.changes.length > 0)
  assert.equal(resumed.changes.some((entry) => entry.record_id === later.id || entry.sequence === examined[0].sequence), false)
  assert.equal(resumed.issues.find((issue) => issue.id === open.issue_id).status, 'deferred')
  assert.equal((await call('codex', 'complete_checkup', {
    session_id: session.id, examined: resumed.changes.map(changeEntry), summary: 'Read the remaining revisions.',
  })).completed, true)
  const next = await checkup()
  const pending = await call('codex', 'get_checkup', { session_id: next.id })
  assert.deepEqual(pending.changes.map((entry) => entry.record_id), [later.id])
  assert.equal(pending.issues.find((issue) => issue.id === open.issue_id).status, 'deferred')
})

test('proxies Site discovery and authorized calls to the same vault', async () => {
  const send = (id, method, params, headers = {}) => site.fetch('https://site.test/mcp', {
    method: 'POST', headers: { ...jsonHeaders, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  const discover = await wire(await send(1, 'server/discover'), 1)
  assert.deepEqual(discover.result.supportedVersions, ['2026-07-28'])
  const list = await wire(await send(2, 'tools/list'), 2)
  assert.equal(list.error, undefined, JSON.stringify(list))
  assert.ok(list.result.tools.some((tool) => tool.name === 'create_memory'))
  const args = { name: 'read_memory', arguments: { record_id: fixture.stateId } }
  assert.equal((await send(3, 'tools/call', args)).status, 403)
  assert.equal((await send(4, 'tools/call', args, {
    'oai-authenticated-user-id': 'other', 'oai-authenticated-user-email': 'other@example.invalid',
  })).status, 403)
  const identity = { 'oai-authenticated-user-id': 'owner', 'oai-authenticated-user-email': 'owner@example.invalid' }
  const { result } = await wire(await send(5, 'tools/call', args, identity), 5)
  assert.equal(result.structuredContent.id, fixture.stateId)
  const created = await wire(await send(6, 'tools/call', { name: 'create_memory', arguments: {
    space_id: fixture.space, path: 'notes/from-phone.md', title: 'Phone fixture', type: 'note', markdown: 'Shared state.',
  } }, identity), 6)
  const handoff = await call('codex', 'read_memory', { record_id: created.result.structuredContent.id })
  assert.equal(handoff.writer, 'ChatGPT')
  assert.equal(handoff.markdown, 'Shared state.')
})

test('retrieves linked evidence beyond text matches and retains backlinks across a rename', async () => {
  const body = 'Night navigation depends on the [measured interval](evidence.md). `[[excluded]]`'
  const source = await call('codex', 'create_memory', {
    space_id: fixture.space, path: 'navigation/index.md', title: 'Night navigation', type: 'topic', markdown: body,
  })
  const pending = await call('codex', 'get_related_memory', { record_id: source.id })
  assert.deepEqual(pending.broken, ['navigation/evidence.md'])
  const unrelated = await call('outsider', 'create_memory', {
    space_id: fixture.privateSpace, path: 'navigation/evidence.md', title: 'Other evidence', type: 'note',
    markdown: 'An unrelated value.',
  })
  assert.deepEqual((await call('codex', 'get_related_memory', { record_id: source.id })).related, [])
  const evidence = await call('claude', 'create_memory', {
    space_id: fixture.space, path: 'navigation/evidence.md', title: 'Gearbox measurement', type: 'note',
    markdown: 'The test shaft made one turn in thirty-seven seconds.',
  })
  const query = { space_id: fixture.space, query: 'night navigation' }
  const text = await call('codex', 'search_memory', { ...query, include_related: false })
  const augmented = await call('codex', 'search_memory', query)
  assert.deepEqual(text.records.map((record) => record.id), [source.id])
  assert.deepEqual(text.related, [])
  assert.deepEqual(augmented.related.map((record) => record.id), [evidence.id])
  assert.equal(augmented.related[0].kind, 'links_to')
  assert.equal((await call('codex', 'get_related_memory', { record_id: unrelated.id })).code, 'not_found')
  const moved = await call('claude', 'update_memory', {
    record_id: evidence.id, expected_revision: 1, patch: { path: 'notes/gearbox.md' },
  })
  assert.equal(moved.id, evidence.id)
  const incoming = await call('codex', 'get_related_memory', { record_id: evidence.id })
  assert.equal(incoming.related[0].id, source.id)
  assert.equal(incoming.related[0].direction, 'incoming')
  assert.equal((await call('codex', 'get_related_memory', { record_id: source.id })).related[0].path, 'notes/gearbox.md')
  await call('codex', 'update_memory', { record_id: source.id, expected_revision: 1, patch: { markdown: 'Link removed.' } })
  assert.deepEqual((await call('codex', 'get_related_memory', { record_id: evidence.id })).related, [])
})

test('requires owner review to activate a typed relationship between scoped revisions', async () => {
  const state = await call('codex', 'read_memory', { record_id: fixture.stateId })
  const note = await call('claude', 'create_memory', {
    space_id: fixture.space, path: 'notes/typed-evidence.md', title: 'Typed evidence', type: 'note', markdown: 'Measured.',
  })
  const proposal = {
    space_id: fixture.space, source_id: state.id, target_id: note.id, source_revision: state.revision,
    target_revision: note.revision, kind: 'cites', evidence: 'The note records the same measurement.',
  }
  const crossScope = await call('codex', 'propose_relationship', { ...proposal, target_id: fixture.otherId })
  assert.equal(crossScope.code, 'invalid_relationship')
  const relation = await call('codex', 'propose_relationship', proposal)
  assert.equal(relation.status, 'proposed')
  assert.equal((await call('codex', 'propose_relationship', proposal)).id, relation.id)
  const before = await call('codex', 'get_related_memory', { record_id: state.id })
  assert.ok(before.proposed.some((item) => item.id === relation.id))
  assert.ok(before.related.every((item) => item.id !== note.id))
  const reviewed = await owner('relationships', { relationship_id: relation.id, status: 'accepted' })
  assert.equal(reviewed.status, 'accepted')
  const after = await call('codex', 'get_related_memory', { record_id: state.id })
  assert.equal(after.related.find((item) => item.id === note.id).kind, 'cites')
})

function sourceOwner(vault, space, request, headers = {}) {
  return (intent, fields) => request(vault + '/vault/action', {
    method: 'POST', redirect: 'manual', headers: { ...headers, Origin: vault },
    body: new URLSearchParams({ space, intent, ...fields }),
  })
}

async function issueSource(post, fields, intent = 'create_source') {
  const response = await post(intent, fields)
  const page = await response.text()
  assert.equal(response.status, 200, page)
  const source = page.match(/--source ([a-f0-9-]{36})/)?.[1]
  const key = page.match(/value="(uas_[A-Za-z0-9_-]{43})"/)?.[1]
  assert.ok(source && key)
  return { source, key }
}

test('refreshes only selected Notion pages, preserves provenance, and removes withdrawn evidence', async () => {
  const vault = 'https://hosted-anonymous.example.invalid'
  const ownerDomain = 'https://hosted-owner.example.invalid'
  const [overview, evidence, denied, outside] = Array.from({ length: 4 }, () => crypto.randomUUID())
  const url = (id, slug = 'Fictional') => 'https://www.notion.so/' + slug.replaceAll(' ', '-') + '-' + id.replaceAll('-', '')
  const post = sourceOwner(ownerDomain, hostedFixture.space, (value, init) => emulator.dispatchFetch(value, init))
  const issued = await issueSource(post, { kind: 'notion', label: 'Pilot Notion', pages: [url(overview), evidence, denied].join('\n') })
  const sourceUrl = vault + '/sources/' + issued.source
  const requests = []
  let providerMode = 'initial'
  const latest = '2026-12-07T16:00:00.000Z'
  const request = async (address, init) => {
    if (!address.startsWith('https://api.notion.com/')) return emulator.dispatchFetch(address, init)
    const [, , , id, endpoint] = new URL(address).pathname.split('/')
    requests.push([id, endpoint])
    assert.equal(init.method, 'GET')
    assert.equal(init.redirect, 'error')
    assert.equal(init.headers.Authorization, 'Bearer fictional-notion-token')
    assert.equal(init.headers['Notion-Version'], '2026-12-01')
    assert.ok([overview, evidence, denied].includes(id))
    if (providerMode === 'revoked') return Response.json({}, { status: 401 })
    if (id === denied) return Response.json({}, { status: providerMode === 'mixed' ? 503 : 404 })
    if (id === evidence && providerMode === 'mixed') return Response.json({}, { status: 404 })
    const name = id === overview ? providerMode === 'moved' ? 'Renamed project outline' : 'Project outline' : 'Timing evidence'
    if (endpoint) return Response.json({ id,
      markdown: id === overview ? 'notioncentralkeyword <mention url="' + url(evidence) + '">Timing</mention> [Unselected](' + url(outside) + ')' : 'pausedflywheel',
      truncated: false, unknown_block_ids: [] })
    return Response.json({ id, url: url(id, providerMode === 'moved' ? 'New-location' : name),
      last_edited_time: latest, in_trash: false, properties: { Name: { type: 'title', title: [{ plain_text: name }] } } })
  }
  const sync = (keys = issued) => refreshNoteSource({ vault, ...keys, notionToken: 'fictional-notion-token' }, request, async () => {})
  const sourceHeaders = { Authorization: 'Bearer ' + issued.key, 'Content-Type': 'application/json' }
  const mcp = async (name, args, token = hostedFixture.clients.codex.token) => {
    const reply = await request(vault + '/mcp', {
      method: 'POST', headers: { ...jsonHeaders, Authorization: 'Bearer ' + token },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    assert.equal(reply.status, 200, await reply.clone().text())
    return (await wire(reply, 1)).result.structuredContent
  }
  assert.equal((await request(sourceUrl, { headers: { Authorization: 'Bearer ' + hostedFixture.clients.codex.token } })).status, 401)
  assert.equal((await request(sourceUrl, { headers: { ...sourceHeaders, Origin: vault } })).status, 403)
  const state = await (await request(sourceUrl, { headers: sourceHeaders })).json()
  const accidental = { result: 'notion', revision: state.revision, notes: [
    { id: outside, title: 'Outside grant', markdown: 'Unselected copy', url: url(outside), upstream_updated_at: latest },
  ] }
  assert.equal((await request(sourceUrl, { method: 'POST', headers: sourceHeaders, body: JSON.stringify(accidental) })).status, 400)
  accidental.notes[0] = { ...accidental.notes[0], id: evidence, url: 'https://unrelated.example.invalid/' + evidence }
  assert.equal((await request(sourceUrl, { method: 'POST', headers: sourceHeaders, body: JSON.stringify(accidental) })).status, 400)
  const native = await mcp('create_memory', { space_id: hostedFixture.space, type: 'note',
    path: 'project-setup.md', title: 'Project setup',
    markdown: 'nativecontextanchor [Project outline](' + url(overview) + ')' })
  const outsideNote = await mcp('create_memory', { space_id: hostedFixture.privateSpace, type: 'note',
    path: 'isolated-setup.md', title: 'Isolated setup',
    markdown: 'outsidecontextanchor [Project outline](' + url(overview) + ')' }, hostedFixture.clients.outsider.token)
  const node = (record_id, token) => mcp('get_related_memory', { record_id }, token)
  assert.deepEqual((await node(native.id)).broken, ['https://www.notion.so/' + overview])
  assert.deepEqual(await sync(), { status: 'partial', notes: 2 })
  assert.deepEqual(requests, [[overview, undefined], [overview, 'markdown'], [evidence, undefined], [evidence, 'markdown'], [denied, undefined]])
  const search = await mcp('search_memory', { space_id: hostedFixture.space, query: 'notioncentralkeyword' })
  assert.equal(search.records.length, 1)
  const rootId = search.records[0].id
  const relatedId = search.related[0].id
  assert.equal(search.related[0].title, 'Timing evidence')
  assert.equal(search.related[0].connected_from.upstream_id, evidence)
  const nativeSearch = { space_id: hostedFixture.space, query: 'nativecontextanchor' }
  const textOnly = await mcp('search_memory', { ...nativeSearch, include_related: false })
  assert.deepEqual(textOnly.records.map((record) => record.id), [native.id])
  const linked = await mcp('search_memory', nativeSearch)
  assert.deepEqual(linked.related.map((record) => record.id), [rootId])
  assert.equal(linked.related[0].connected_from.upstream_id, overview)
  assert.deepEqual((await node(native.id)).broken, [])
  assert.ok((await node(rootId)).related.some((record) => record.id === native.id && record.direction === 'incoming'))
  assert.deepEqual((await node(outsideNote.id, hostedFixture.clients.outsider.token)).related, [])
  const read = await mcp('read_memory', { record_id: relatedId })
  assert.equal(read.connected_from.upstream_id, evidence)
  assert.equal(read.connected_from.upstream_updated_at, latest)
  assert.equal(read.sources[0].url, url(evidence, 'Timing evidence'))
  assert.equal((await mcp('read_memory', { record_id: relatedId }, hostedFixture.clients.outsider.token)).code, 'not_found')
  assert.equal((await mcp('update_memory', { record_id: relatedId, expected_revision: read.revision, patch: { title: 'Modified copy' } })).code, 'read_only')
  providerMode = 'moved'
  await sync()
  const moved = await mcp('read_memory', { record_id: rootId })
  assert.equal(moved.title, 'Renamed project outline')
  assert.equal(moved.path, search.records[0].path)
  assert.equal(moved.connected_from.url, url(overview, 'New-location'))
  assert.equal((await mcp('search_memory', nativeSearch)).related[0].title, moved.title)
  assert.equal((await mcp('read_memory', { record_id: rootId, revision: 1 })).connected_from.url, url(overview, 'Project outline'))
  providerMode = 'mixed'
  assert.deepEqual(await sync(), { status: 'error' })
  assert.equal((await mcp('read_memory', { record_id: relatedId, revision: 1 })).code, 'not_found')
  assert.deepEqual((await mcp('search_memory', { space_id: hostedFixture.space, query: 'pausedflywheel' })).records, [])
  assert.ok((await node(rootId)).related.every((record) => record.id !== relatedId))
  assert.equal((await mcp('read_memory', { record_id: rootId })).revision, moved.revision)
  assert.match(await (await request(ownerDomain + '/vault?view=sources')).text(), /Refresh failed/)
  const replacement = await issueSource(post, { source: issued.source }, 'replace_source_key')
  assert.equal((await request(sourceUrl, { headers: sourceHeaders })).status, 401)
  providerMode = 'revoked'
  assert.deepEqual(await sync(replacement), { status: 'revoked', notes: 0 })
  assert.equal((await mcp('read_memory', { record_id: rootId, revision: 1 })).code, 'not_found')
  assert.deepEqual((await mcp('search_memory', nativeSearch)).related, [])
  assert.deepEqual((await node(native.id)).broken, ['https://www.notion.so/' + overview])
  assert.match(await (await request(ownerDomain + '/vault?view=sources')).text(), /Notion access revoked/)
})

test('reads one Obsidian folder, keeps linked identities through moves, and removes disconnected copies', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'uam-notes-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const folder = join(temp, 'Pilot notes')
  const privateFolder = join(temp, 'Outside vault')
  await Promise.all([mkdir(join(folder, 'Drafts'), { recursive: true }), mkdir(join(folder, 'Archive'), { recursive: true }),
    mkdir(join(folder, '.obsidian'), { recursive: true }), mkdir(privateFolder)])
  const indexPath = join(folder, 'Drafts', 'Index.md')
  const evidencePath = join(folder, 'Timing Sheet.md')
  const index = 'draftscopekeyword [[Evidence Alias|timing]] and [measured timing](<../Timing Sheet.md>).'
  const evidence = '---\ntitle: Fixture evidence\naliases:\n  - Evidence Alias\ntags: [timing, rehearsal]\n---\nsteadylamp'
  await Promise.all([writeFile(indexPath, index), writeFile(evidencePath, evidence),
    writeFile(join(privateFolder, 'Private.md'), 'unsharedsidepath'),
    writeFile(join(folder, '.obsidian', 'Private.md'), 'obsidianmetadatum')])
  await symlink(privateFolder, join(folder, 'Outside'), 'junction')
  const vault = 'http://127.0.0.1:8787'
  const request = (value, init) => memory.fetch(value, init)
  const post = sourceOwner(vault, fixture.space, request, { Cookie: 'uam_trial=' + fixture.clients.owner.token })
  const issued = await issueSource(post, { kind: 'obsidian', label: 'Draft notebook' })
  const options = { vault, folder, ...issued }
  assert.deepEqual(await refreshNoteSource(options, request), { status: 'ready', notes: 2 })
  assert.equal(await readFile(indexPath, 'utf8'), index)
  assert.equal(await readFile(evidencePath, 'utf8'), evidence)
  assert.equal(await readFile(join(privateFolder, 'Private.md'), 'utf8'), 'unsharedsidepath')
  const native = await call('codex', 'create_memory', { space_id: fixture.space, title: 'Fictional rehearsal',
    type: 'note', path: 'notes/rehearsal.md', markdown: '[Draft index](../connected/' + issued.source + '/Drafts/Index.md)' })
  const results = await call('codex', 'search_memory', { space_id: fixture.space, query: 'draftscopekeyword' })
  const indexId = results.records[0].id
  const evidenceId = results.related.find((item) => item.title === 'Fixture evidence').id
  const read = await call('codex', 'read_memory', { record_id: evidenceId })
  assert.equal(read.connected_from.path, 'Timing Sheet.md')
  assert.deepEqual(read.connected_from.tags, ['timing', 'rehearsal'])
  assert.deepEqual(read.connected_from.aliases, ['Evidence Alias'])
  assert.match(read.markdown, /steadylamp/)
  assert.equal((await call('codex', 'get_related_memory', { record_id: native.id })).related[0].id, indexId)
  for (const query of ['unsharedsidepath', 'obsidianmetadatum']) {
    assert.deepEqual((await call('codex', 'search_memory', { space_id: fixture.space, query })).records, [])
  }
  const movedPath = join(folder, 'Archive', 'Revised Timing.md')
  await rename(evidencePath, movedPath)
  await writeFile(movedPath, evidence + ' updated')
  const sourcePath = vault + '/sources/' + issued.source
  const headers = { Authorization: 'Bearer ' + issued.key, 'Content-Type': 'application/json' }
  const state = await (await request(sourcePath, { headers })).json()
  const snapshot = await readObsidian(folder, issued.source, state)
  const refresh = () => request(sourcePath, { method: 'POST', headers, body: JSON.stringify({ ...snapshot, revision: state.revision }) })
  const retries = await Promise.all([refresh(), refresh()])
  assert.deepEqual(retries.map((reply) => reply.status).sort(), [200, 409])
  const moved = await call('codex', 'read_memory', { record_id: evidenceId })
  assert.equal(moved.connected_from.path, 'Archive/Revised Timing.md')
  assert.match(moved.markdown, /steadylamp updated/)
  assert.equal((await call('codex', 'get_related_memory', { record_id: indexId })).related.find((item) => item.id === evidenceId).path, moved.path)
  assert.deepEqual(await refreshNoteSource(options, request), { status: 'ready', notes: 2 })
  assert.equal((await call('codex', 'read_memory', { record_id: evidenceId })).revision, moved.revision)
  assert.deepEqual(await refreshNoteSource({ ...options, folder: privateFolder }, request), { status: 'error' })
  assert.equal((await call('codex', 'read_memory', { record_id: evidenceId })).revision, moved.revision)
  await rm(movedPath)
  assert.deepEqual(await refreshNoteSource(options, request), { status: 'ready', notes: 1 })
  assert.equal((await call('codex', 'read_memory', { record_id: evidenceId, revision: 1 })).code, 'not_found')
  assert.ok((await call('codex', 'get_related_memory', { record_id: indexId })).broken.length > 0)
  assert.equal((await post('disconnect_source', { source: issued.source })).status, 400)
  assert.equal((await post('disconnect_source', { source: issued.source, confirmed: 'yes' })).status, 303)
  assert.equal((await request(sourcePath, { headers })).status, 401)
  assert.equal((await call('codex', 'read_memory', { record_id: indexId })).code, 'not_found')
  assert.deepEqual((await call('codex', 'get_related_memory', { record_id: native.id })).related, [])
  assert.equal(await readFile(indexPath, 'utf8'), index)
})

test('prefers reviewed replacements in search and graph traversal and keeps the historical revisions', async () => {
  const space_id = fixture.space
  const decision = (path, title, markdown) => call('codex', 'create_memory', { space_id, path, title, markdown, type: 'decision' })
  const approve = (record) => owner('approvals', { record_id: record.id, expected_revision: record.revision })
  const propose = (replacement, previous) => call('codex', 'propose_relationship', {
    space_id, source_id: replacement.id, target_id: previous.id, source_revision: replacement.revision,
    target_revision: previous.revision, kind: 'supersedes', evidence: 'A later fixture review updated the measurement.',
  })
  const review = (link) => owner('relationships', { relationship_id: link.id, status: 'accepted' })
  const rejected = (link) => memory.fetch('https://memory.test/trial/relationships', {
    method: 'POST', headers: { ...jsonHeaders, ...auth('owner') },
    body: JSON.stringify({ relationship_id: link.id, status: 'accepted' }),
  })
  const original = await approve(await decision('decisions/initial-period.md', 'Initial period', 'Measured using oldperiodmarker.'))
  const secondDraft = await decision('decisions/revised-period.md', 'Revised period', 'Synchronized to five seconds.')
  const newest = await approve(await decision('decisions/final-period.md', 'Final period', 'Synchronized to six seconds.'))
  const brief = await call('codex', 'create_memory', { space_id, path: 'period-brief.md', title: 'Fixture period brief',
    type: 'note', markdown: 'Read [the first review](decisions/initial-period.md) for context.' })
  const search = () => call('codex', 'search_memory', { space_id, query: 'oldperiodmarker', include_related: false })
  assert.equal((await search()).records[0].id, original.id)
  assert.equal((await rejected(await propose(secondDraft, original))).status, 403)
  const second = await approve(secondDraft)
  await review(await propose(second, original))
  assert.equal((await search()).records[0].id, second.id)
  await review(await propose(newest, second))
  const hit = (await search()).records[0]
  assert.equal(hit.id, newest.id)
  assert.equal(hit.matched_record_id, original.id)
  assert.equal(hit.excerpt, 'Synchronized to six seconds.')
  const links = await call('codex', 'get_related_memory', { record_id: brief.id })
  assert.equal(links.related[0].id, newest.id)
  assert.equal(links.related[0].linked_record_id, original.id)
  const past = await call('codex', 'get_related_memory', { record_id: original.id })
  assert.equal(past.supersessions[0].replacement_id, second.id)
  assert.equal(past.supersessions[0].target_revision, original.revision)
  assert.match((await call('codex', 'read_memory', { record_id: original.id, revision: original.revision })).markdown, /oldperiodmarker/)
  assert.equal((await rejected(await propose(original, newest))).status, 403)
  assert.equal((await call('outsider', 'get_related_memory', { record_id: brief.id })).code, 'not_found')
  const local = 'http://127.0.0.1:8787'
  const post = sourceOwner(local, fixture.space, (url, init) => memory.fetch(url, init),
    { Cookie: 'uam_trial=' + fixture.clients.owner.token })
  assert.equal((await post('archive', { record: newest.id, revision: newest.revision })).status, 303)
  assert.equal((await search()).records[0].id, second.id)
})

async function hostedReviewFixture(name) {
  const domain = 'https://hosted-owner.example.invalid'
  const worker = await emulator.getWorker('hosted-owner')
  const db = await emulator.getD1Database('DB', 'hosted-owner')
  const space = crypto.randomUUID()
  await db.batch([
    db.prepare('INSERT INTO spaces (id, vault_id, title) VALUES (?, ?, ?)').bind(space, hostedFixture.vault, name),
    db.prepare('INSERT INTO connection_spaces (vault_id, connection_id, space_id, access) VALUES (?, ?, ?, ?)').bind(
      hostedFixture.vault, hostedFixture.clients.owner.id, space, 'write',
    ),
  ])
  const post = sourceOwner(domain, space, (url, init) => emulator.dispatchFetch(url, init), { 'CF-Connecting-IP': '192.0.2.60' })
  const open = (params = '') => emulator.dispatchFetch(domain + '/vault?space=' + space + '&view=review' + params)
  const label = name + ' reviewer'
  const agentForm = await post('create_connection', { label, access: 'write' })
  assert.equal(agentForm.status, 200)
  const token = (await agentForm.text()).match(/value="(uam_[a-zA-Z0-9_-]{43})"/)?.[1]
  assert.ok(token)
  const delegate = await db.prepare('SELECT id FROM connections WHERE label = ? AND vault_id = ?')
    .bind(label, hostedFixture.vault).first('id')
  const agent = async (name, args, accessToken = token) => {
    const reply = await worker.fetch(domain + '/mcp', {
      method: 'POST', headers: { ...jsonHeaders, Authorization: 'Bearer ' + accessToken, 'CF-Connecting-IP': '192.0.2.61' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    assert.equal(reply.status, 200)
    return (await wire(reply, 1)).result.structuredContent
  }
  const start = async (fields = {}) => {
    const response = await post('start_review', { delegate, ...fields })
    assert.equal(response.status, 303)
    return new URL(response.headers.get('Location'), domain).searchParams.get('session')
  }
  return { domain, worker, db, space, post, open, token, delegate, agent, start }
}

test('schedules, defers, dismisses, and resumes a scoped invitation in the hosted Worker', async () => {
  const { domain, worker, db, space, post, open, token, delegate, agent } = await hostedReviewFixture('Rookery log')
  const reminder = () => db.prepare('SELECT * FROM checkup_reminders WHERE space_id = ?').bind(space).first()
  const tick = async (time = Date.now() + 1000) => {
    const result = await worker.scheduled({ cron: pilotConfig.triggers.crons[0], scheduledTime: new Date(time) })
    assert.equal(result.outcome, 'ok')
  }
  assert.equal((await post('set_reminders', { cadence: '1', threshold: '0' })).status, 303)
  assert.equal(await reminder(), null)
  const cadenceDue = Date.now() - 3_600_000
  await db.prepare('UPDATE review_preferences SET configured_at = ? WHERE space_id = ?')
    .bind(new Date(cadenceDue - 86_400_000).toISOString(), space).run()
  await tick(cadenceDue - 1000)
  assert.equal(await reminder(), null)
  await Promise.all([tick(cadenceDue), tick(cadenceDue + 1000)])
  const daily = await reminder()
  assert.equal(daily.reason, 'cadence')
  assert.equal(daily.status, 'due')
  assert.match(await (await emulator.dispatchFetch(domain + '/vault?space=' + space)).text(), /Memory Checkup is due/)
  assert.equal((await post('respond_to_reminder', { space: hostedFixture.space, reminder: daily.id, response: 'dismissed' })).status, 404)
  assert.equal((await post('respond_to_reminder', { reminder: daily.id, response: 'deferred' })).status, 303)
  const snoozed = await reminder()
  assert.equal(snoozed.status, 'deferred')
  await tick(Date.parse(snoozed.deferred_until) - 1000)
  assert.equal((await reminder()).status, 'deferred')
  await tick(Date.parse(snoozed.deferred_until))
  assert.equal((await reminder()).id, daily.id)
  assert.equal((await reminder()).status, 'due')
  assert.equal((await post('respond_to_reminder', { reminder: daily.id, response: 'dismissed' })).status, 303)
  await tick()
  assert.equal((await reminder()).status, 'dismissed')
  assert.doesNotMatch(await (await open()).text(), /Checkup due/)

  assert.equal((await post('set_reminders', { cadence: '0', threshold: '2' })).status, 303)
  const write = (name) => agent('create_memory', { space_id: space, path: name + '.md',
    title: name, markdown: 'Fictional detail for ' + name, type: 'note' })
  const first = await write('First observation')
  await tick()
  assert.equal((await reminder()).id, daily.id)
  const second = await write('Second observation')
  await tick()
  const threshold = await reminder()
  assert.equal(threshold.reason, 'changes')
  assert.notEqual(threshold.id, daily.id)
  assert.equal((await post('start_review', { delegate: hostedFixture.clients.outsider.id, reminder: threshold.id })).status, 404)
  const starts = await Promise.all([0, 1].map(() => post('start_review', { delegate, reminder: threshold.id })))
  assert.deepEqual(starts.map((reply) => reply.status), [303, 303])
  assert.equal(starts[0].headers.get('Location'), starts[1].headers.get('Location'))
  const session = new URL(starts[0].headers.get('Location'), domain).searchParams.get('session')
  const later = await write('Arrived during review')
  await tick()
  assert.equal((await reminder()).status, 'started')
  const active = await agent('get_checkup', { session_id: session })
  assert.deepEqual(active.changes.map((entry) => entry.record_id), [first.id, second.id])
  assert.ok(active.changes.every((entry) => entry.record_id !== later.id))
  const page = await (await open('&session=' + session)).text()
  assert.ok(page.includes('Session ' + session))
  assert.ok(!page.includes(token))
  assert.doesNotMatch(page, /Fictional detail for/)
  assert.equal((await post('set_reminders', { cadence: '0', threshold: '0' })).status, 303)
  assert.equal((await reminder()).status, 'started')
  assert.equal((await agent('complete_checkup', { session_id: session,
    examined: active.changes.map(changeEntry), summary: 'Reviewed both fictional observations.' })).completed, true)
  await tick()
  assert.equal(await reminder(), null)
  assert.equal((await post('start_review', { delegate })).status, 303)
})

test('reviews deterministic findings with exact evidence across an interrupted hosted checkup', async () => {
  const { space, db, agent, post, open, start } = await hostedReviewFixture('Fictional buoy timing')
  const create = (title, markdown, review, type = 'note') => agent('create_memory', {
    space_id: space, path: title + '.md', title, markdown, review, type,
  })
  const check = (session_id, limit = 20) => agent('get_checkup', { session_id, limit })
  const baseline = await create('Calibration log', 'Original fixture calibration.')
  const pilotSession = await start()
  const initial = await check(pilotSession)
  assert.equal((await agent('complete_checkup', { session_id: pilotSession, examined: initial.changes.map(changeEntry),
    summary: 'Read calibration before collecting the other notes.' })).completed, true)
  const revised = await agent('update_memory', { record_id: baseline.id, expected_revision: baseline.revision,
    patch: { markdown: 'Calibrated at the new setting.', review: { review_on: '2000-04-02' } } })
  for (let count = 0; count < 2; count++) {
    const rejected = await agent('update_memory', { record_id: baseline.id, expected_revision: baseline.revision,
      patch: { markdown: 'An earlier fixture update.' } })
    assert.equal(rejected.code, 'revision_conflict')
  }

  const firstCopy = await create('Rehearsal A', 'Fixed marker\r\nAudited fixture\n')
  const secondCopy = await create('Rehearsal B', 'Fixed marker\nAudited fixture')
  const subject = (value, effective_from, effective_until) => ({ subject_key: 'buoy/period',
    structured_value: { value, unit: 'seconds' }, effective_from, effective_until })
  const choice = await create('Approved buoy decision', 'Decision by the owner.', subject(4, '2025-01-01'), 'decision')
  assert.equal((await post('approve', { record: choice.id, revision: choice.revision })).status, 303)
  const approved = await agent('read_memory', { record_id: choice.id })
  const current = await create('Current field note', 'Measurement made during rehearsal.', subject(5, '2026-01-01'))
  const proposal = await create('Draft buoy proposal', 'Suggestion awaiting approval.', subject(8), 'decision')
  const historical = await create('Archived period narrative', 'Measurement from a past project period.',
    subject(2, '2020-01-01', '2022-01-01'))
  const previous = await create('Earlier buoy value', 'Prior value changed by the decision.', subject(3))
  const replacement = await agent('propose_relationship', { space_id: space, source_id: approved.id,
    target_id: previous.id, source_revision: approved.revision, target_revision: previous.revision,
    kind: 'supersedes', evidence: 'The signed decision replaces the earlier value.' })
  assert.equal((await post('review_link', { record: approved.id, relationship: replacement.id, status: 'accepted' })).status, 303)
  const sameA = await create('Anchor note', 'Anchor specification A.',
    { subject_key: 'buoy/anchor', structured_value: { weight: 6, unit: 'kg' } })
  const sameB = await create('Anchor reference', 'Anchor specification B.',
    { subject_key: 'buoy/anchor', structured_value: { unit: 'kg', weight: 6 } })
  const ambiguity = await agent('flag_issue', { space_id: space, kind: 'ambiguous', record_ids: [choice.id],
    reason: 'Confirm whether the fictional measurement refers to a full cycle.' })
  const newRecords = [firstCopy, secondCopy, choice, current, proposal, historical, previous, sameA, sameB]
  assert.equal((await post('set_reminders', { cadence: '0', threshold: '1' })).status, 303)
  const reminder = await db.prepare('SELECT id FROM checkup_reminders WHERE space_id = ?').bind(space).first('id')
  const session = await start({ reminder })
  assert.equal((await agent('get_checkup', { session_id: session }, hostedFixture.clients.outsider.token)).code, 'not_found')
  const firstPage = await check(session, 1)
  assert.equal(firstPage.changes.length, 1)
  assert.deepEqual(firstPage.counts, { pending: newRecords.length + 2, new_records: newRecords.length, updated_records: 1, overdue_reviews: 1 })
  const grouped = Object.groupBy(firstPage.issues, (issue) => issue.origin)
  assert.equal(grouped.exact_duplicate.length, 1)
  assert.deepEqual(grouped.exact_duplicate[0].record_ids.toSorted(), [firstCopy.id, secondCopy.id].toSorted())
  assert.equal(grouped.subject_collision.length, 1)
  const collision = grouped.subject_collision[0]
  assert.deepEqual(collision.affected_revisions.map(({ id }) => id).toSorted(), [approved.id, current.id].toSorted())
  assert.deepEqual(collision.affected_revisions.map(({ status }) => status).toSorted(), ['active', 'approved'])
  assert.equal(grouped.rejected_revision.length, 1)
  assert.equal(grouped.rejected_revision[0].expected_revision, baseline.revision)
  assert.equal(grouped.rejected_revision[0].affected_revisions[0].revision, revised.revision)
  assert.equal(grouped.overdue_review[0].affected_revisions[0].id, baseline.id)
  assert.ok(grouped.reported.some((issue) => issue.id === ambiguity.issue_id))

  const partial = await agent('complete_checkup', { session_id: session, examined: firstPage.changes.map(changeEntry),
    issue_outcomes: [{ issue_id: collision.id, status: 'deferred' }], summary: 'Reviewed the first change and deferred the overlapping values.' })
  assert.equal(partial.completed, false)
  const concurrent = await agent('update_memory', { record_id: secondCopy.id, expected_revision: secondCopy.revision,
    patch: { markdown: 'An updated note arrived during this review.' } })
  const resumed = await check(session)
  assert.equal(resumed.changes.length, firstPage.counts.pending - 1)
  assert.equal(resumed.changes.find((change) => change.record_id === secondCopy.id).revision, secondCopy.revision)
  assert.equal(resumed.issues.find((issue) => issue.id === collision.id).status, 'deferred')
  assert.deepEqual(resumed.outcomes[0].issue_outcomes, [{ issue_id: collision.id, status: 'deferred' }])
  assert.equal((await agent('complete_checkup', { session_id: session, examined: resumed.changes.map(changeEntry),
    issue_outcomes: [{ issue_id: grouped.overdue_review[0].id, status: 'resolved' }],
    summary: 'Reviewed the remaining results in the original snapshot.' })).completed, true)
  const history = await (await open()).text()
  assert.match(history, /Finding outcomes/)
  assert.match(history, /Deferred.*Overlapping structured values/s)
  const next = await check(await start())
  assert.deepEqual(next.changes.map(({ record_id, revision }) => [record_id, revision]), [[concurrent.id, concurrent.revision]])
  assert.ok(next.issues.every((issue) => issue.id !== grouped.exact_duplicate[0].id))
  assert.equal(next.issues.find((issue) => issue.id === collision.id).status, 'deferred')
  assert.equal(next.counts.overdue_reviews, 0)
})
