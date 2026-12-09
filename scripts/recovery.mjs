import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { unstable_readConfig } from 'wrangler'
import {
  maxRecoveryArchiveBytes, maxRecoveryDumpBytes, recoveryDatabaseId, recoveryKey, sealRecoveryDump, snapshotTables,
} from './recovery-format.mjs'
import { prepareRecovery } from './recovery-plan.mjs'

const run = promisify(execFile)
const wrangler = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url))

async function readLimited(path, limit) {
  const file = await stat(path)
  if (!file.isFile() || file.size > limit) throw new Error('Expected a recovery input file within the size limit.')
  const contents = await readFile(path)
  if (contents.byteLength > limit) throw new Error('The recovery input exceeds the size limit.')
  return contents
}

async function snapshot(options, key) {
  if (!options.config || !options.database || !options.output || !['local', 'remote'].includes(options.mode)) {
    throw new Error('Supply --config, --database, --mode local or remote, and --output.')
  }
  const configPath = resolve(options.config)
  const config = unstable_readConfig({ config: configPath }, { hideWarnings: true })
  const matches = config.d1_databases.filter(({ database_name }) => database_name === options.database)
  if (matches.length !== 1) throw new Error('Select an exact database name from the supplied Wrangler configuration.')
  const database = matches[0]
  const databaseId = recoveryDatabaseId(options.mode === 'local' ? database.preview_database_id ?? database.database_id : database.database_id)
  const tables = snapshotTables()
  const output = resolve(options.output)
  const scratch = await mkdtemp(join(dirname(output), 'uam-'))
  const dumpPath = join(scratch, 'snapshot.sql')
  const capturedAt = new Date().toISOString()
  const { UAM_RECOVERY_KEY: _recoveryKey, ...environment } = process.env
  try {
    await run(process.execPath, [
      wrangler, 'd1', 'export', options.database, '--config', configPath, '--' + options.mode,
      '--no-schema', ...tables.flatMap((table) => ['--table', table]), '--output', dumpPath,
    ], { cwd: dirname(configPath), env: environment, windowsHide: true }).catch(() => {
      throw new Error('Wrangler could not export the selected database.')
    })
    const dump = await readLimited(dumpPath, maxRecoveryDumpBytes)
    const { envelope, metadata } = sealRecoveryDump(dump.toString('utf8'), key, databaseId, capturedAt, { sourceMode: options.mode })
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
  if (!options.backup || !options.current || !options['target-database-id'] || !options.output) {
    throw new Error('Supply --backup, --current, --target-database-id, and --output.')
  }
  const backups = await Promise.all([
    readLimited(options.backup, maxRecoveryArchiveBytes),
    readLimited(options.current, maxRecoveryArchiveBytes),
  ])
  const { statements, attachments, report } = prepareRecovery(...backups, key, options['target-database-id'])
  const manifest = options['attachment-manifest']
  if (attachments.length && !manifest) {
    throw new Error('Supply --attachment-manifest so retained attachment objects can be verified before restoring.')
  }
  if (manifest) {
    if (resolve(manifest) === resolve(options.output)) throw new Error('Choose distinct SQL and attachment manifest paths.')
    await writeFile(manifest, JSON.stringify({ targetDatabaseId: report.targetDatabaseId, attachments }, null, 2) + '\n',
      { flag: 'wx', mode: 0o600 })
  }
  await writeFile(options.output, statements.join('\n') + '\n', { flag: 'wx', mode: 0o600 })
  console.log(JSON.stringify(report))
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  if (!['snapshot', 'prepare'].includes(command)) {
    throw new Error('Use snapshot to encrypt a database export or prepare to generate SQL for an empty target.')
  }
  const options = parseArgs({
    args,
    options: command === 'snapshot'
      ? { config: { type: 'string' }, database: { type: 'string' }, mode: { type: 'string' }, output: { type: 'string' } }
      : { backup: { type: 'string' }, current: { type: 'string' }, 'target-database-id': { type: 'string' },
        output: { type: 'string' }, 'attachment-manifest': { type: 'string' } },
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
