import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from '../scripts/bundle.mjs'
import { fixtureSql, makeFixture } from '../scripts/fixture.mjs'
import { createRecoveryDatabase, openRecoveryDump, sealRecoveryDump, serializeRecoveryDatabase } from '../scripts/recovery-format.mjs'
import { prepareRecovery } from '../scripts/recovery-plan.mjs'

const before = '2026-12-07T17:00:00.000Z'
const after = '2026-12-07T17:02:00.000Z'
const hash = (value) => createHash('sha256').update(value).digest('hex')
const recoveryOwner = 'recovery-owner@example.invalid'
const secondOwner = 'recovery-second@example.invalid'
const removedOwner = 'recovery-removed@example.invalid'

function recoveryFixture(migration) {
  const fixture = { ...makeFixture(), hosted: { ownerEmail: recoveryOwner } }
  const db = createRecoveryDatabase(migration)
  db.exec(fixtureSql(fixture))
  db.prepare('UPDATE vaults SET owner_email = ? WHERE id = ?').run(secondOwner, fixture.otherVault)
  const owner = fixture.clients.owner.id
  const removedVault = randomUUID()
  const removedSpace = randomUUID()
  const removedOwnerId = randomUUID()
  const deletedNote = randomUUID()
  const lostNote = randomUUID()
  const activeMirror = randomUUID()
  const withdrawnMirror = randomUUID()
  const source = randomUUID()
  const sourceKey = 'uas_' + randomBytes(32).toString('base64url')
  const profile = randomUUID()
  const session = randomUUID()
  const reminder = 1
  db.prepare('INSERT INTO vaults (id, owner_email) VALUES (?, ?)').run(removedVault, removedOwner)
  db.prepare("INSERT INTO spaces (id, vault_id, title) VALUES (?, ?, 'Closed fixture')").run(removedSpace, removedVault)
  db.prepare(`
    INSERT INTO connections (id, vault_id, label, role, token_hash, expires_at)
    VALUES (?, ?, 'Closed owner', 'owner', ?, ?)
  `).run(removedOwnerId, removedVault, hash(randomUUID()), fixture.now)
  db.prepare("INSERT INTO connection_spaces (vault_id, connection_id, space_id, access) VALUES (?, ?, ?, 'write')")
    .run(removedVault, removedOwnerId, removedSpace)
  db.prepare("INSERT INTO spaces (id, vault_id, title, kind) VALUES (?, ?, 'Recovery profile', 'personal')").run(profile, fixture.vault)
  db.prepare("INSERT INTO connection_spaces (vault_id, connection_id, space_id, access) VALUES (?, ?, ?, 'write')")
    .run(fixture.vault, owner, profile)
  db.prepare(`
    INSERT INTO profile_revisions (space_id, field_key, revision, label, value_text, sources, verified_at, committed_at, writer_id)
    VALUES (?, 'business_name', 1, 'Business name', 'Prior fictional company', '[]', ?, ?, ?)
  `).run(profile, before, before, owner)
  db.prepare(`
    INSERT INTO note_sources (id, space_id, kind, label, selected_pages, writer_id, token_hash, expires_at, status)
    VALUES (?, ?, 'obsidian', 'Lamp source', '[]', ?, ?, '2099-01-01T00:00:00Z', 'ready')
  `).run(source, fixture.space, owner, hash(sourceKey))
  const insert = db.prepare(`
    INSERT INTO records (id, space_id, path, title, type, status, markdown, sources, revision, created_at, updated_at,
                         writer_id, connected_source_id, connected_note_id, connected_origin)
    VALUES (?, ?, ?, ?, 'note', 'active', ?, '[]', 1, ?, ?, ?, ?, ?, ?)
  `)
  const add = (id, path, title, body, space = fixture.space, writer = owner) =>
    insert.run(id, space, path, title, body, before, before, writer, null, null, null)
  add(deletedNote, 'removed.md', 'Intentionally removed', 'fixture-erased-native')
  add(lostNote, 'lost.md', 'Accidentally lost', 'fixture-recoverable')
  add(randomUUID(), 'closed.md', 'Closed account', 'fixture-erased-account', removedSpace, removedOwnerId)
  function mirror(id, path, title, body) {
    const upstream = randomUUID()
    insert.run(id, fixture.space, `connected/${source}/${path}`, title, body, before, before, owner, source, upstream,
      JSON.stringify({ source_id: source, kind: 'obsidian', label: 'Lamp source', upstream_id: upstream,
        upstream_updated_at: before, path }))
  }
  mirror(activeMirror, 'original.md', 'Stable lamp note', 'fixture-lamp-evidence')
  mirror(withdrawnMirror, 'withdrawn.md', 'Withdrawn source note', 'fixture-erased-source')
  db.prepare('UPDATE records SET linked_paths = ?, revision = 2, updated_at = ? WHERE id = ?')
    .run(JSON.stringify([`connected/${source}/original.md`]), before, fixture.stateId)
  db.prepare('UPDATE records SET path = ?, revision = 2, updated_at = ? WHERE id = ?')
    .run(`connected/${source}/renamed.md`, before, activeMirror)
  const { sequence } = db.prepare('SELECT sequence FROM changes WHERE record_id = ? AND revision = 1').get(fixture.stateId)
  const horizon = db.prepare('SELECT MAX(sequence) AS seq FROM changes').get().seq
  db.prepare(`
    INSERT INTO checkup_reminders (id, space_id, status, reason, through_sequence, invited_at, updated_at)
    VALUES (?, ?, 'due', 'changes', ?, ?, ?)
  `).run(reminder, fixture.space, horizon, before, before)
  db.prepare(`
    INSERT INTO checkups (id, space_id, delegate_id, through_sequence, created_at, reminder_id) VALUES (?, ?, ?, ?, ?, ?)
  `).run(session, fixture.space, fixture.clients.codex.id, horizon, before, reminder)
  db.prepare('INSERT INTO reviewed_changes (sequence, checkup_id, reviewed_at) VALUES (?, ?, ?)').run(sequence, session, before)
  db.prepare(`
    INSERT INTO checkup_outcomes (id, checkup_id, completed_at, examined_sequences, summary)
    VALUES (?, ?, ?, ?, 'Reviewed the first fictional revision.')
  `).run(randomUUID(), session, before, JSON.stringify([sequence]))
  return { db, fixture, removedVault, removedSpace, deletedNote, lostNote, activeMirror, withdrawnMirror, source, sourceKey, profile, session }
}

function currentRecoveryControls(state) {
  const { db, fixture, removedVault, deletedNote, lostNote, withdrawnMirror, profile } = state
  const owner = fixture.clients.owner.id
  db.prepare(`
    INSERT INTO changes (space_id, record_id, revision, kind, committed_at, writer_id) VALUES (?, ?, 2, 'deleted', ?, ?)
  `).run(fixture.space, deletedNote, after, owner)
  for (const id of [deletedNote, lostNote, withdrawnMirror]) db.prepare('DELETE FROM records WHERE id = ?').run(id)
  db.prepare('DELETE FROM vaults WHERE id = ?').run(removedVault)
  db.prepare('UPDATE connections SET revoked_at = ? WHERE id = ?').run(after, fixture.clients.reader.id)
  db.prepare('UPDATE vault_usage SET request_limit = 80, content_limit_bytes = 2000000 WHERE vault_id = ?').run(fixture.vault)
  db.prepare("UPDATE connection_spaces SET access = 'read' WHERE connection_id = ? AND space_id = ?")
    .run(fixture.clients.claude.id, fixture.space)
  db.prepare('DELETE FROM connection_spaces WHERE connection_id = ? AND space_id = ?')
    .run(owner, profile)
  db.prepare(`
    INSERT INTO profile_revisions (space_id, field_key, revision, label, value_text, sources, committed_at, writer_id)
    VALUES (?, 'business_name', 2, 'Business name', 'New fictional company', '[]', ?, ?)
  `).run(profile, after, owner)
  db.prepare(`
    INSERT INTO records (id, space_id, path, title, type, status, markdown, sources, revision, created_at, updated_at, writer_id)
    VALUES (?, ?, 'newer.md', 'Newer record', 'note', 'active', 'fixture-after-snapshot', '[]', 1, ?, ?, ?)
  `).run(randomUUID(), fixture.space, after, after, owner)
}

async function recoveredWorker(t) {
  const emulator = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1',
    port: 0,
    cf: false,
    telemetry: { enabled: false },
    workers: [
      ['recovery-owner', recoveryOwner], ['recovery-second', secondOwner], ['recovery-removed', removedOwner],
    ].map(([name, email]) => ({
      name, modules: true, ...memoryBundle(), compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
      routes: [name + '.example.invalid/*'],
      bindings: { TRIAL_MODE: 'disabled' },
      d1Databases: { DB: 'fictional-recovery-target' },
      ratelimits: { REQUEST_LIMIT: { namespace_id: '1015', simple: { limit: 120, period: 60 } } },
      access: { aud: 'recovery-test', identity: { email } },
    })),
  }))
  t.after(() => emulator.dispose())
  const db = await emulator.getD1Database('DB', 'recovery-owner')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const name of (await readdir(migrations)).sort()) {
    const sql = await readFile(new URL(name, migrations), 'utf8')
    await db.batch(sql.trim().split(/\r?\n\s*\r?\n/).map((statement) => db.prepare(statement)))
  }
  return { db, emulator }
}

test('restores a pre-migration archive into an empty Worker with current access and removals', async (t) => {
  const start = performance.now()
  const backupMigration = '0012_record_removals.sql'
  const state = recoveryFixture(backupMigration)
  const { db: original, fixture } = state
  t.after(() => original.close())
  const key = randomBytes(32)
  const sourceId = randomUUID()
  const oldDump = serializeRecoveryDatabase(original).join('\n')
  const backup = sealRecoveryDump(oldDump, key, sourceId, before, backupMigration)
  const staleSchema = sealRecoveryDump(oldDump, key, sourceId, after, backupMigration)
  const migrations = new URL('../migrations/', import.meta.url)
  const newerMigrations = (await readdir(migrations)).sort().filter((name) => name > backupMigration)
  assert.ok(newerMigrations.length)
  for (const name of newerMigrations) original.exec(await readFile(new URL(name, migrations), 'utf8'))
  currentRecoveryControls(state)
  const current = sealRecoveryDump(serializeRecoveryDatabase(original).join('\n'), key, sourceId, after)
  const { statements, report } = prepareRecovery(backup.envelope, current.envelope, key, after)
  assert.equal(report.backupMigration, backupMigration)
  assert.equal(report.targetMigration, newerMigrations.at(-1))
  assert.equal(report.snapshotGapSeconds, 120)
  assert.equal(report.newerRecordedChanges, 2)
  assert.equal(report.omittedVaults, 1)
  assert.equal(report.omittedRecords, 3)
  const sql = statements.join('\n')
  assert.doesNotMatch(sql, /fixture-erased-|fixture-after-snapshot|Closed fixture|Closed account/)
  assert.ok(!sql.includes(hash(fixture.clients.codex.token)))
  assert.ok(!sql.includes(hash(state.sourceKey)))

  assert.throws(() => prepareRecovery(backup.envelope, staleSchema.envelope, key), /latest migration schema/)
  assert.throws(() => prepareRecovery(current.envelope, current.envelope, key), /captured after/)
  const corrupted = Buffer.from(backup.envelope)
  corrupted[corrupted.length - 1] ^= 1
  assert.throws(() => openRecoveryDump(corrupted, key), /failed authentication/)
  assert.throws(() => openRecoveryDump(backup.envelope, randomBytes(32)), /failed authentication/)
  assert.throws(() => sealRecoveryDump('CREATE TABLE unexpected(data TEXT);', key, sourceId, before), /data-only export/)

  const { emulator, db } = await recoveredWorker(t)
  const apply = () => db.batch(statements.map((statement) => db.prepare(statement)))
  const importStart = performance.now()
  await apply()
  const importMs = performance.now() - importStart
  await assert.rejects(apply)
  const origin = 'https://recovery-owner.example.invalid'
  const getVault = (domain, space) => emulator.dispatchFetch(domain + '/vault?space=' + space)
  assert.equal((await getVault(origin, fixture.space)).status, 200)
  const restoredUsage = await db.prepare(`
    SELECT u.content_bytes, u.content_limit_bytes, u.request_limit, s.bytes
    FROM vault_usage u JOIN vault_revision_storage s USING (vault_id) WHERE u.vault_id = ?
  `).bind(fixture.vault).first()
  assert.equal(restoredUsage.content_bytes, restoredUsage.bytes)
  assert.equal(restoredUsage.content_limit_bytes, 2_000_000)
  assert.equal(restoredUsage.request_limit, 80)
  assert.equal((await getVault(origin, fixture.otherSpace)).status, 404)
  assert.equal((await getVault(origin, state.profile)).status, 404)
  assert.equal((await getVault('https://recovery-second.example.invalid', fixture.otherSpace)).status, 200)
  assert.equal((await getVault('https://recovery-second.example.invalid', fixture.space)).status, 404)
  assert.equal((await getVault('https://recovery-removed.example.invalid', state.removedSpace)).status, 401)

  const replace = (connection, space = fixture.space) => emulator.dispatchFetch(origin + '/vault/action', {
    method: 'POST', redirect: 'manual', headers: { Origin: origin },
    body: new URLSearchParams({ intent: 'replace_connection', space, connection }),
  })
  const call = (token, name, args = {}) => emulator.dispatchFetch(origin + '/mcp', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const tool = async (token, name, args) => {
    const reply = await call(token, name, args)
    assert.equal(reply.status, 200)
    const data = reply.headers.get('content-type')?.includes('text/event-stream')
      ? JSON.parse((await reply.text()).split('\n').find((line) => line.startsWith('data: ')).slice(6))
      : await reply.json()
    return data.result.structuredContent
  }
  assert.equal((await call(fixture.clients.codex.token, 'list_spaces')).status, 401)
  assert.equal((await call(fixture.clients.reader.token, 'list_spaces')).status, 401)
  assert.equal((await replace(fixture.clients.reader.id)).status, 404)
  assert.equal((await emulator.dispatchFetch(origin + '/sources/' + state.source, {
    headers: { Authorization: 'Bearer ' + state.sourceKey },
  })).status, 401)
  const renewed = await replace(fixture.clients.codex.id)
  assert.equal(renewed.status, 200)
  const keyAfter = (await renewed.text()).match(/value="(uam_[A-Za-z0-9_-]{43})"/)?.[1]
  assert.ok(keyAfter)
  const scopes = await tool(keyAfter, 'list_spaces')
  assert.deepEqual(scopes.spaces.map(({ id, access }) => [id, access]), [[fixture.space, 'write']])
  const old = await tool(keyAfter, 'read_memory', { record_id: fixture.stateId, revision: 1 })
  assert.equal(old.id, fixture.stateId)
  assert.match(old.markdown, /lighthouse display/)
  const related = await tool(keyAfter, 'get_related_memory', { record_id: fixture.stateId })
  const mirror = related.related.find(({ id }) => id === state.activeMirror)
  assert.match(mirror.path, /renamed\.md$/)
  assert.equal(mirror.connected_from.label, 'Lamp source')
  assert.equal((await tool(keyAfter, 'search_memory', { space_id: fixture.space, query: 'fixture lamp evidence' })).records[0].id, state.activeMirror)
  for (const id of [state.deletedNote, state.withdrawnMirror, fixture.otherId, fixture.privateId]) {
    assert.equal((await tool(keyAfter, 'read_memory', { record_id: id, revision: 1 })).code, 'not_found')
  }
  assert.equal((await tool(keyAfter, 'read_memory', { record_id: state.lostNote })).markdown, 'fixture-recoverable')
  const checkup = await tool(keyAfter, 'get_checkup', { session_id: state.session })
  assert.equal(checkup.outcomes[0].summary, 'Reviewed the first fictional revision.')
  assert.equal(checkup.changes.find(({ record_id }) => record_id === fixture.stateId).revision, 2)
  assert.equal(await db.prepare('SELECT verified_at FROM current_profile_fields WHERE space_id = ?').bind(state.profile).first('verified_at'), null)
  assert.equal(await db.prepare('SELECT COUNT(*) FROM record_removals WHERE space_id = ? AND record_id = ?')
    .bind(fixture.space, state.deletedNote).first('COUNT(*)'), 1)
  t.diagnostic(JSON.stringify({ fixtureRecoveryMs: Math.round(performance.now() - start), importMs: Math.round(importMs), ...report }))
})
