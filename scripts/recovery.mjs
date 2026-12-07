import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { maxRecoveryDumpBytes, recoveryKey, recoveryTables, sealRecoveryDump } from './recovery-format.mjs'
import { prepareRecovery } from './recovery-plan.mjs'

const run = promisify(execFile)
const wrangler = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url))

async function readLimited(path, limit, encoding) {
  const file = await stat(path)
  if (!file.isFile() || file.size > limit) throw new Error('Expected a recovery input file within the pilot size limit.')
  return readFile(path, encoding)
}

async function snapshot(options, key) {
  if (!options.config || !options.database || !options.output || !['local', 'remote'].includes(options.mode)) {
    throw new Error('Supply --config, --database, --mode local or remote, and --output.')
  }
  const configPath = resolve(options.config)
  const config = JSON.parse(await readFile(configPath, 'utf8'))
  const databases = config.d1_databases?.filter(({ database_name }) => database_name === options.database)
  if (databases?.length !== 1) throw new Error('Select a database by its exact name in the supplied Wrangler configuration.')
  const output = resolve(options.output)
  const scratch = await mkdtemp(join(dirname(output), 'uam-'))
  const dumpPath = join(scratch, 'snapshot.sql')
  const capturedAt = new Date().toISOString()
  const { UAM_RECOVERY_KEY: _recoveryKey, ...environment } = process.env
  try {
    await run(process.execPath, [
      wrangler, 'd1', 'export', options.database, '--config', configPath, '--' + options.mode,
      '--no-schema', ...recoveryTables.flatMap((table) => ['--table', table]), '--output', dumpPath,
    ], { cwd: dirname(configPath), env: environment, windowsHide: true }).catch(() => {
      throw new Error('Wrangler could not export the selected database.')
    })
    const dump = await readLimited(dumpPath, maxRecoveryDumpBytes, 'utf8')
    const { envelope, metadata } = sealRecoveryDump(dump, key, databases[0].database_id, capturedAt)
    await writeFile(output, envelope, { flag: 'wx', mode: 0o600 })
    console.log(JSON.stringify({ ...metadata, encryptedBytes: envelope.length }))
  } finally {
    await unlink(dumpPath).catch((error) => {
      if (error.code !== 'ENOENT') throw new Error('The temporary plaintext export could not be removed.')
    })
    await rmdir(scratch)
  }
}

async function prepare(options, key) {
  if (!options.backup || !options.current || !options.output) {
    throw new Error('Supply --backup, --current, and --output.')
  }
  const [backup, current] = await Promise.all([
    readLimited(options.backup, maxRecoveryDumpBytes + 1024),
    readLimited(options.current, maxRecoveryDumpBytes + 1024),
  ])
  const { statements, report } = prepareRecovery(backup, current, key)
  await writeFile(options.output, statements.join('\n') + '\n', { flag: 'wx', mode: 0o600 })
  console.log(JSON.stringify(report))
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  if (!['snapshot', 'prepare'].includes(command)) {
    throw new Error('Use snapshot to encrypt a database export or prepare to generate a restore for an empty database.')
  }
  const options = parseArgs({
    args,
    options: command === 'snapshot'
      ? { config: { type: 'string' }, database: { type: 'string' }, mode: { type: 'string' }, output: { type: 'string' } }
      : { backup: { type: 'string' }, current: { type: 'string' }, output: { type: 'string' } },
  }).values
  const key = recoveryKey(process.env.UAM_RECOVERY_KEY)
  try {
    if (command === 'snapshot') await snapshot(options, key)
    else await prepare(options, key)
  } finally {
    key.fill(0)
  }
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
