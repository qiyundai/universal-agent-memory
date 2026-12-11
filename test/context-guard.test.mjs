import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from '../scripts/bundle.mjs'
import { fixtureSql, makeFixture } from '../scripts/fixture.mjs'

const fixture = makeFixture()
const policyPath = 'project-test-policy.md'
const oldSkillCommand = 'npm test'
const emulator = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1',
  cf: false,
  telemetry: { enabled: false },
  workers: [
    { name: 'guard-trial', bindings: { TRIAL_MODE: 'enabled', UAM_PROJECT_TEST_TRIAL: 'enabled' } },
    { name: 'guard-disabled', bindings: { UAM_PROJECT_TEST_TRIAL: 'enabled' } },
    { name: 'regular-trial', bindings: { TRIAL_MODE: 'enabled' } },
  ].map((worker) => ({
    modules: true,
    ...memoryBundle(),
    compatibilityDate: '2026-12-01',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: { DB: 'context-guard' },
    ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 120, period: 60 } } },
    ...worker,
  })),
}))

let trial
let disabled
let regularTrial
let database
let currentPolicyId
let nextId = 1

before(async () => {
  trial = await emulator.getWorker('guard-trial')
  disabled = await emulator.getWorker('guard-disabled')
  regularTrial = await emulator.getWorker('regular-trial')
  database = await emulator.getD1Database('DB', 'guard-trial')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const name of (await readdir(migrations)).sort()) {
    const sql = await readFile(new URL(name, migrations), 'utf8')
    await database.batch(sql.trim().split(/\r?\n\s*\r?\n/).map((statement) => database.prepare(statement)))
  }
  await database.batch(fixtureSql(fixture).trim().split(/;\n/).map((statement) => database.prepare(statement)))
  const schema = await readFile(new URL('./fixtures/project-test-runs.sql', import.meta.url), 'utf8')
  await database.batch(schema.trim().split(/\r?\n\s*\r?\n/).map((statement) => database.prepare(statement)))
  currentPolicyId = await addRecord(fixture.space, 'owner', policyPath, 'decision', 'approved', policy('npm'))
  await addRecord(fixture.privateSpace, 'outsider', policyPath, 'decision', 'approved', policy('npm'))
  await addRecord(fixture.space, 'codex', 'notes/old-skill.md', 'note', 'active', oldSkillCommand)
})

after(() => emulator.dispose())

const policy = (manager) => JSON.stringify({ package_manager: manager })

async function addRecord(spaceId, writer, path, type, status, markdown) {
  const id = randomUUID()
  await database.prepare(`
    INSERT INTO records (id, space_id, path, title, type, status, markdown, sources, revision, created_at, updated_at, writer_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, '[]', 1, ?, ?, ?)
  `).bind(id, spaceId, path, path, type, status, markdown, fixture.now, fixture.now, fixture.clients[writer].id).run()
  return id
}

async function request(worker, client, method, params) {
  const id = nextId++
  const reply = await worker.fetch('https://memory.test/mcp', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + fixture.clients[client].token,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  assert.equal(reply.status, 200, await reply.clone().text())
  const body = await reply.text()
  const envelope = JSON.parse(reply.headers.get('Content-Type')?.includes('text/event-stream')
    ? body.split('\n').find((line) => line.startsWith('data: ')).slice(6)
    : body)
  assert.equal(envelope.id, id)
  return envelope
}

const action = (worker, client, input) => request(worker, client, 'tools/call', { name: 'run_project_tests', arguments: input })

async function runTests(client, spaceId, manager, revision) {
  const { result, error } = await action(trial, client, { space_id: spaceId, requested_manager: manager, policy_revision: revision })
  assert.ok(result?.structuredContent, JSON.stringify(error ?? result))
  return result.structuredContent
}

async function runs(spaceId) {
  const { results } = await database.prepare(
    'SELECT id, manager, policy_revision FROM project_test_runs WHERE space_id = ? ORDER BY policy_revision',
  ).bind(spaceId).all()
  return results
}

function receipt(result, manager, revision) {
  assert.equal(result.status, 'recorded')
  assert.ok(result.id)
  assert.equal(result.manager, manager)
  assert.equal(result.policy_revision, revision)
  return { id: result.id, manager, policy_revision: revision }
}

test('blocks the old npm command after migration without an MCP memory read', async () => {
  const beforeMigration = receipt(await runTests('codex', fixture.space, 'npm', 1), 'npm', 1)

  const correction = await database.prepare(
    'UPDATE records SET markdown = ?, revision = revision + 1 WHERE id = ? AND revision = 1 RETURNING revision',
  ).bind(policy('pnpm'), currentPolicyId).first()
  assert.equal(correction?.revision, 2)

  const oldManager = oldSkillCommand.split(' ')[0]
  for (const [manager, revision, reason] of [
    [oldManager, undefined, 'manager_mismatch'],
    [oldManager, 1, 'stale_policy'],
    [oldManager, 2, 'manager_mismatch'],
    ['pnpm', 1, 'stale_policy'],
  ]) {
    const result = await runTests('codex', fixture.space, manager, revision)
    assert.equal(result.status, 'blocked')
    assert.equal(result.reason, reason)
  }
  assert.deepEqual(await runs(fixture.space), [beforeMigration])

  const afterMigration = receipt(await runTests('codex', fixture.space, 'pnpm', 2), 'pnpm', 2)
  const unrelated = receipt(await runTests('outsider', fixture.privateSpace, 'npm', 1), 'npm', 1)
  assert.deepEqual(await runs(fixture.space), [beforeMigration, afterMigration])
  assert.deepEqual(await runs(fixture.privateSpace), [unrelated])
})

test('checks write access and requires a policy before recording a run', async () => {
  const existing = await runs(fixture.space)
  assert.equal((await runTests('reader', fixture.space, 'pnpm')).code, 'read_only')
  assert.equal((await runTests('outsider', fixture.space, 'pnpm')).code, 'not_found')
  const requestWithoutPolicy = () => runTests('secondOwner', fixture.otherSpace, 'npm')
  const assertPolicyUnavailable = (result) => {
    assert.equal(result.status, 'blocked')
    assert.equal(result.reason, 'policy_unavailable')
  }
  assertPolicyUnavailable(await requestWithoutPolicy())
  const policyId = await addRecord(fixture.otherSpace, 'secondOwner', policyPath, 'decision', 'proposed', policy('npm'))
  assertPolicyUnavailable(await requestWithoutPolicy())
  for (const [revision, markdown] of [[2, '{"package_manager":'], [3, '{"package_manager":"npm","package_manager":"pnpm"}']]) {
    const correction = await database.prepare(
      "UPDATE records SET status = 'approved', markdown = ?, revision = revision + 1 WHERE id = ? RETURNING revision",
    ).bind(markdown, policyId).first()
    assert.equal(correction?.revision, revision)
    assertPolicyUnavailable(await requestWithoutPolicy())
  }
  assert.deepEqual(await runs(fixture.space), existing)
  assert.deepEqual(await runs(fixture.otherSpace), [])
})

test('requires trial mode and explicit fixture enablement to expose the action', async () => {
  const existing = await runs(fixture.space)
  for (const worker of [disabled, regularTrial]) {
    const { result, error } = await request(worker, 'codex', 'tools/list', {})
    assert.ok(result?.tools, JSON.stringify(error))
    assert.ok(result.tools.some((tool) => tool.name === 'read_memory'))
    assert.ok(!result.tools.some((tool) => tool.name === 'run_project_tests'))
    const blocked = await action(worker, 'codex', { space_id: fixture.space, requested_manager: 'pnpm', policy_revision: 2 })
    assert.ok(blocked.error || blocked.result?.isError, JSON.stringify(blocked))
  }
  assert.deepEqual(await runs(fixture.space), existing)
})
