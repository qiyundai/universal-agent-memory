import { spawnSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fixtureSql, makeFixture } from './fixture.mjs'

const { positionals: [action], values } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: 'string' },
    remote: { type: 'boolean', default: false },
    url: { type: 'string' },
    delegate: { type: 'string', default: 'codex' },
    record: { type: 'string' },
    revision: { type: 'string' },
  },
})

const directory = resolve('.trial')
const fixturePath = resolve(directory, values.remote ? 'remote.json' : 'local.json')

async function readFixture() {
  return JSON.parse(await readFile(fixturePath, 'utf8'))
}

function runWrangler(args) {
  const result = spawnSync(process.execPath, [
    'node_modules/wrangler/bin/wrangler.js', ...args, values.remote ? '--remote' : '--local',
    ...(values.config ? ['--config', values.config] : []),
  ], {
    stdio: 'inherit',
    env: { ...process.env, WRANGLER_LOG_PATH: resolve(directory, 'wrangler.log'), WRANGLER_SEND_METRICS: 'false' },
  })
  if (result.status !== 0) throw new Error('Wrangler could not finish the trial setup.')
}

async function seed() {
  if (values.remote && !values.config) throw new Error('Provide the dedicated trial Worker config for remote seeding.')
  await mkdir(directory, { recursive: true })
  let fixture
  try {
    fixture = await readFixture()
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    fixture = makeFixture()
    await writeFile(fixturePath, JSON.stringify(fixture, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  }
  const sql = resolve(directory, values.remote ? 'remote.sql' : 'local.sql')
  await writeFile(sql, fixtureSql(fixture), { mode: 0o600 })
  runWrangler(['d1', 'migrations', 'apply', 'DB'])
  runWrangler(['d1', 'execute', 'DB', '--file', sql])
  console.log(`Harbor Sketch is ready. Trial credentials are stored locally in ${fixturePath}.`)
}

async function ownerRequest(path, body, token) {
  const base = new URL(values.url ?? 'http://127.0.0.1:8787')
  const hostname = base.hostname
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(hostname))) {
    throw new Error('Use HTTPS for a remote trial Worker.')
  }
  const response = await fetch(new URL(path, base), {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
  })
  if (!response.ok) throw new Error(`The trial Worker returned HTTP ${response.status}.`)
  return response.json()
}

async function main() {
  if (action === 'seed') return seed()
  if (action !== 'checkup' && action !== 'approve') {
    throw new Error('Use trial seed, trial checkup, or trial approve.')
  }
  const fixture = await readFixture()
  if (action === 'checkup') {
    const delegate = fixture.clients[values.delegate]
    if (!delegate) throw new Error('Choose an existing trial connection.')
    const session = await ownerRequest('/trial/checkups', {
      space_id: fixture.space,
      delegate_id: delegate.id,
    }, fixture.clients.owner.token)
    console.log(`Run a Universal Agent Memory checkup for Harbor Sketch. Session ${session.id}. Load the bounded change list, read the exact revisions you examine, and report what you verified. Record only examined entries. Leave unsettled issues open.`)
    return
  }
  const approved = await ownerRequest('/trial/approvals', {
    record_id: values.record,
    expected_revision: Number(values.revision),
  }, fixture.clients.owner.token)
  console.log(`Approved ${approved.id} at revision ${approved.revision}.`)
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
