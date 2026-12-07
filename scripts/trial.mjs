import { spawnSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { fixtureSql, makeFixture, quote } from './fixture.mjs'
import { createTrialConfig, trialConfigPath, trialName, trialTarget, verifyTrialDatabase } from './trial-config.mjs'

const { positionals: [action], values } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: 'string' },
    remote: { type: 'boolean', default: false },
    'account-id': { type: 'string' },
    'database-id': { type: 'string' },
    url: { type: 'string' },
    delegate: { type: 'string', default: 'codex' },
    record: { type: 'string' },
    revision: { type: 'string' },
  },
})

const directory = resolve('.trial')
const fixturePath = resolve(directory, values.remote ? 'remote.json' : 'local.json')
const configPath = values.config ?? (values.remote ? trialConfigPath : undefined)

async function readFixture() {
  return JSON.parse(await readFile(fixturePath, 'utf8'))
}

function runWrangler(args, capture = false) {
  const result = spawnSync(process.execPath, [
    'node_modules/wrangler/bin/wrangler.js', ...args,
    ...(configPath ? ['--config', configPath] : []),
  ], {
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    env: { ...process.env, WRANGLER_LOG_PATH: resolve(directory, 'wrangler.log'), WRANGLER_SEND_METRICS: 'false' },
  })
  if (capture && result.status !== 0) throw new Error('Wrangler could not verify the dedicated pilot database.')
  if (result.status !== 0) throw new Error('Wrangler could not finish the trial setup.')
  return result.stdout
}

async function configure() {
  const base = JSON.parse(await readFile('wrangler.jsonc', 'utf8'))
  const config = createTrialConfig(base, {
    accountId: values['account-id'],
    databaseId: values['database-id'],
  })
  const path = resolve(values.config ?? trialConfigPath)
  const relativeToConfig = (file) => relative(dirname(path), resolve(file)).split(sep).join('/')
  config.$schema = relativeToConfig(config.$schema)
  config.main = relativeToConfig(config.main)
  config.d1_databases[0].migrations_dir = relativeToConfig(config.d1_databases[0].migrations_dir)
  const contents = JSON.stringify(config, null, 2) + '\n'
  try {
    await writeFile(path, contents, { mode: 0o600, flag: 'wx' })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    if (await readFile(path, 'utf8') !== contents) {
      throw new Error('The pilot config exists with different settings. Choose a different --config path.')
    }
  }
  console.log(`Hosted pilot settings written locally to ${path}.`)
}

async function hostedOwnerTarget() {
  const target = trialTarget(JSON.parse(await readFile(configPath, 'utf8')))
  const ownerEmail = process.env.UAM_TRIAL_OWNER_EMAIL?.trim().toLowerCase()
  if (!ownerEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ownerEmail)) {
    throw new Error('Set UAM_TRIAL_OWNER_EMAIL to the email allowed by Cloudflare Access.')
  }
  const database = JSON.parse(runWrangler(['d1', 'info', trialName, '--json'], true))
  verifyTrialDatabase(target, database)
  return { ...target, ownerEmail }
}

async function seed() {
  await mkdir(directory, { recursive: true })
  const hosted = values.remote ? await hostedOwnerTarget() : undefined
  let fixture
  try {
    fixture = await readFixture()
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    fixture = { ...makeFixture(), hosted }
    await writeFile(fixturePath, JSON.stringify(fixture, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  }
  if (hosted && (fixture.hosted?.accountId !== hosted.accountId ||
      fixture.hosted?.databaseId !== hosted.databaseId || fixture.hosted?.ownerEmail !== hosted.ownerEmail)) {
    throw new Error('The saved synthetic fixture belongs to a different database or owner. Use an isolated trial checkout.')
  }
  const sql = resolve(directory, values.remote ? 'remote.sql' : 'local.sql')
  const target = values.remote ? '--remote' : '--local'
  await writeFile(sql, fixtureSql(fixture), { mode: 0o600 })
  runWrangler(['d1', 'migrations', 'apply', 'DB', target])
  runWrangler(['d1', 'execute', 'DB', '--file', sql, target])
  console.log(`Harbor Sketch is ready. Trial credentials are stored locally in ${fixturePath}.`)
}

async function invite() {
  if (!values.remote) throw new Error('Use --remote to invite an owner to the hosted pilot.')
  await mkdir(directory, { recursive: true })
  const { ownerEmail } = await hostedOwnerTarget()
  const email = quote(ownerEmail)
  const expires = quote(new Date(Date.now() + 7 * 86_400_000).toISOString())
  runWrangler(['d1', 'migrations', 'apply', 'DB', '--remote'])
  runWrangler(['d1', 'execute', 'DB', '--remote', '--command', `
    INSERT INTO owner_invites (email, expires_at)
    SELECT ${email}, ${expires} WHERE NOT EXISTS (SELECT 1 FROM vaults WHERE lower(owner_email) = ${email})
    ON CONFLICT (email) DO UPDATE SET expires_at = excluded.expires_at
  `])
  console.log('Owner access is ready in D1. Allow the sign-in email in the pilot Access policy.')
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
  if (action === 'configure') return configure()
  if (action === 'seed') return seed()
  if (action === 'invite') return invite()
  if (action !== 'checkup' && action !== 'approve') {
    throw new Error('Use trial configure, trial seed, trial invite, trial checkup, or trial approve.')
  }
  if (values.remote) throw new Error('Open the hosted vault with Access to start checkups or approve decisions.')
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
