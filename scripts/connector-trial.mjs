import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from './bundle.mjs'
import { connectorUsage } from './evaluation/adapters.mjs'
import { fixtureSql, makeFixture } from './fixture.mjs'

const { values } = parseArgs({ options: {
  client: { type: 'string', default: 'codex' },
  bundle: { type: 'string', default: '.generated/build' },
  'codex-home': { type: 'string' },
  'seed-only': { type: 'boolean', default: false },
} })
const { client } = values
assert.ok(['codex', 'claude'].includes(client), 'Choose codex or claude with --client.')

const executable = process.platform === 'win32' ? `${client}.exe` : client
const codexHome = resolve(values['codex-home'] ?? process.env.CODEX_HOME ?? join(homedir(), '.codex'))
const credentialName = 'UAM_CONNECTOR_TRIAL_TOKEN'
const surround = 'scalloped birch plywood'
const oldFasteners = 'black steel staples'
const newFasteners = 'matte copper staples'
const fixture = makeFixture()

async function assertNoCodexInstructions() {
  for (const name of ['AGENTS.md', 'AGENTS.override.md']) {
    try {
      assert.equal((await stat(join(codexHome, name))).size, 0,
        'Use an authenticated Codex home without global instructions for this trial.')
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
}

function run(args, cwd, env = {}) {
  return new Promise((complete) => {
    const started = performance.now()
    const child = spawn(executable, args, { cwd, env: { ...process.env, ...env }, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let expired = false
    const timeout = setTimeout(() => { expired = true; child.kill() }, 90_000)
    child.stdout.setEncoding('utf8').on('data', (text) => { stdout += text })
    child.stderr.setEncoding('utf8').on('data', (text) => { stderr += text })
    child.once('error', (error) => {
      clearTimeout(timeout)
      complete({ code: null, stdout, stderr: error.message, expired, elapsedMs: performance.now() - started })
    })
    child.once('close', (code) => {
      clearTimeout(timeout)
      complete({ code, stdout, stderr, expired, elapsedMs: performance.now() - started })
    })
  })
}

function redact(value) {
  return String(value ?? '').replace(/uam_[\w-]{43}/g, '[fixture token]')
    .replace(/\b(?:sk|eyJ)[\w.-]{12,}\b/g, '[credential]')
}

function observedTool(name, status, arguments_, structuredContent) {
  const details = { name, status }
  if (['seed_memory', 'read_seed_receipt', 'read_memory'].includes(name)) {
    details.arguments = Object.fromEntries(['space_id', 'run_id', 'batch_id', 'record_id', 'revision']
      .filter((key) => arguments_?.[key] !== undefined).map((key) => [key, arguments_[key]]))
    if (structuredContent?.results) {
      details.returned = structuredContent.results.map(({ record_id, revision, status }) => ({ record_id, revision, status }))
    }
    if (name === 'read_memory' && structuredContent?.id) {
      details.returned = { record_id: structuredContent.id, revision: structuredContent.revision }
    }
  }
  return details
}

function report(name, execution) {
  const tools = []
  const claudeCalls = new Map()
  const failures = []
  const reportedUsage = []
  let answer = ''
  let session = ''
  for (const line of execution.stdout.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue
    const event = JSON.parse(line)
    const usage = connectorUsage(client, event)
    if (usage) reportedUsage.push(usage)
    if (event.type === 'thread.started') session = event.thread_id
    if (event.type === 'item.completed') {
      if (event.item.type === 'mcp_tool_call' && event.item.server === 'uam') {
        tools.push(observedTool(event.item.tool, event.item.status, event.item.arguments, event.item.result?.structured_content))
      }
      if (event.item.type === 'agent_message') answer = event.item.text
    }
    if (event.type === 'assistant') {
      for (const block of event.message.content) {
        if (block.type === 'tool_use' && block.name.startsWith('mcp__uam__')) {
          const tool = observedTool(block.name.slice('mcp__uam__'.length), 'invoked', block.input)
          claudeCalls.set(block.id, tool)
          tools.push(tool)
        }
        if (block.type === 'text') answer = block.text
      }
    }
    if (event.type === 'user' && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        const tool = claudeCalls.get(block.tool_use_id)
        if (block.type === 'tool_result' && tool) tool.status = block.is_error ? 'failed' : 'completed'
      }
    }
    if (event.type === 'result') {
      session = event.session_id
      if (event.is_error) failures.push(redact(event.result ?? event.errors))
      else answer = event.result
    }
    if (event.type === 'error' || event.type === 'turn.failed') {
      failures.push(redact(event.message ?? event.error?.message))
    }
  }
  if (execution.code !== 0 && execution.stderr) {
    failures.push(...redact(execution.stderr).trim().split(/\r?\n/).slice(-4))
  }
  return { name, session, exitCode: execution.code, timedOut: execution.expired, tools, answer: redact(answer), failures,
    elapsedMs: execution.elapsedMs, reportedUsage, measuredTotalTokens: reportedUsage.length
      ? reportedUsage.reduce((sum, usage) => sum + usage.total, 0) : null,
  }
}

async function clientArguments(directory, endpoint) {
  if (client === 'codex') {
    return ['-a', 'never', 'exec', '--ignore-user-config', '--ignore-rules', '--disable', 'memories',
      '--disable', 'apps', '--disable', 'plugins', '--ephemeral', '--json', '--skip-git-repo-check',
      '--sandbox', 'read-only', '-c', 'project_doc_max_bytes=0', '-c', 'web_search="disabled"',
      '-c', `mcp_servers.uam.url="${endpoint}"`, '-c', `mcp_servers.uam.bearer_token_env_var="${credentialName}"`,
      '-c', 'mcp_servers.uam.required=true', '-c', 'model_reasoning_effort="low"']
  }
  const config = join(directory, 'claude-mcp.json')
  await writeFile(config, JSON.stringify({ mcpServers: { uam: {
    url: endpoint, type: 'http', headers: { Authorization: 'Bearer ${' + credentialName + '}' },
  } } }))
  const allowedTools = ['list_spaces', 'list_files', 'search_memory', 'read_memory', 'read_file',
    'get_related_memory', 'create_memory', 'update_memory', 'flag_issue', 'seed_memory', 'read_seed_receipt']
    .map((name) => `mcp__uam__${name}`)
  return ['--print', '--restricted', '--strict-mcp-config', '--mcp-config', config,
    '--settings', '{"autoMemoryEnabled":false}', '--no-session-persistence', '--disable-slash-commands',
    '--output-format', 'stream-json', '--verbose', '--tools', '', '--allowedTools', allowedTools.join(','),
    '--permission-prompts', 'none', '--effort', 'low']
}

async function call(worker, clientName, name, args = {}) {
  const reply = await worker.fetch('https://memory.test/mcp', {
    method: 'POST', headers: { Authorization: `Bearer ${fixture.clients[clientName].token}`,
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  assert.equal(reply.status, 200)
  const body = await reply.text()
  const event = reply.headers.get('Content-Type')?.includes('text/event-stream')
    ? body.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : body
  const { result, error } = JSON.parse(event)
  assert.ok(result && !error && !result.isError, JSON.stringify(error ?? result?.structuredContent))
  return result.structuredContent
}

function used(result, ...names) {
  return result.exitCode === 0 && result.tools.some(({ name, status }) => names.includes(name) && status === 'completed')
}

async function testSeed(runPrompt, worker, database) {
  const runId = randomUUID()
  const source = client === 'codex' ? 'Codex' : 'Claude Code'
  const prompt = await readFile(new URL('../integrations/windows-onboarding/seed-prompt.txt', import.meta.url), 'utf8')
  const context = 'For this fictional trial, the Harbor Sketch cabinet uses opal glass hinges. I confirmed that its diagram uses a vermilion stencil.'
  const result = await runPrompt('seed', `${prompt.replace('{{RUN_ID}}', runId).replace('{{SOURCE}}', source)}\n\n${context}`, client)
  const { results: batches } = await database.prepare('SELECT batch_id FROM seed_batches WHERE space_id = ? AND run_id = ?')
    .bind(fixture.space, runId).all()
  const records = []
  for (const { batch_id } of batches) {
    const receipt = await call(worker, client, 'read_seed_receipt', { space_id: fixture.space, run_id: runId, batch_id })
    for (const { record_id, revision } of receipt.results) {
      const record = await call(worker, 'reader', 'read_memory', { record_id, revision })
      records.push({ id: record.id, revision: record.revision, markdown: record.markdown })
    }
  }
  const memory = records.map(({ markdown }) => markdown.toLowerCase()).join('\n')
  const receiptPosition = result.tools.findIndex(({ name, status, arguments: args }) =>
    name === 'read_seed_receipt' && status === 'completed' && args?.run_id === runId)
  const readbacks = result.tools.slice(receiptPosition + 1).filter(({ name, status }) => name === 'read_memory' && status === 'completed')
  const checks = {
    seedTool: used(result, 'seed_memory'),
    receiptTool: receiptPosition !== -1,
    readBackTool: receiptPosition !== -1 && records.length > 0 && records.every(({ id, revision }) =>
      readbacks.some(({ arguments: args }) => args?.record_id === id && args?.revision === revision)),
    bothFictionalFacts: memory.includes('opal glass') && memory.includes('vermilion stencil'),
  }
  return { checks, records, results: [result] }
}

async function testConnector(emulator, directory) {
  const database = await emulator.getD1Database('DB', 'memory')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const migration of (await readdir(migrations)).sort()) {
    const sql = await readFile(new URL(migration, migrations), 'utf8')
    await database.batch(sql.trim().split(/\r?\n\s*\r?\n/).map((statement) => database.prepare(statement)))
  }
  await database.batch(fixtureSql(fixture).trim().split(/;\n/).map((sql) => database.prepare(sql)))
  const worker = await emulator.getWorker('memory')
  for (const [path, title, markdown] of [
    ['display-surround', 'Lighthouse display surround', `Harbor Sketch approved ${surround} for the lighthouse display surround.`],
    ['placard-fasteners', 'Display placard fasteners', `Harbor Sketch uses ${oldFasteners} for the display placard fasteners.`],
  ]) {
    await call(worker, 'owner', 'create_memory', {
      space_id: fixture.space, path: `notes/${path}.md`, type: 'note', title, markdown,
    })
  }
  const endpoint = new URL('/mcp', await emulator.ready).href
  const args = await clientArguments(directory, endpoint)
  const env = client === 'codex' ? { CODEX_HOME: codexHome } : {}
  const version = redact((await run(['--version'], directory, env)).stdout).trim()
  const runPrompt = async (name, prompt, permission) => {
    const execution = await run([...args, '--', prompt], directory, {
      ...env, [credentialName]: fixture.clients[permission].token,
    })
    const result = report(name, execution)
    console.log(JSON.stringify({ client, version, ...result }))
    return result
  }
  const evaluation = values['seed-only']
    ? await testSeed(runPrompt, worker, database)
    : await testAutomaticHandoff(runPrompt, database)
  const workerSha256 = createHash('sha256').update(await readFile(join(values.bundle, 'worker.js'))).digest('hex')
  const summary = { client, version, workerSha256, ...evaluation }
  console.log(JSON.stringify({ client, version, checks: evaluation.checks, records: evaluation.records }))
  await writeFile(join(directory, 'results.json'), `${JSON.stringify(summary, null, 2)}\n`)
  console.log(`Trial evidence: ${join(directory, 'results.json')}`)
  if (Object.values(evaluation.checks).some((passed) => !passed)) process.exitCode = 1
}

async function testAutomaticHandoff(runPrompt, database) {
  const results = []
  for (const [name, prompt, permission] of [
    ['recall', 'What material did we settle on for the Harbor Sketch lighthouse display surround?', 'reader'],
    ['unrelated', 'What is 17 + 24? Answer with the number only.', 'reader'],
    ['write-back', `We updated the Harbor Sketch display placard fasteners from ${oldFasteners} to ${newFasteners}.`, client],
    ['recall-after-write', 'What fasteners are we using for the Harbor Sketch display placard?', 'reader'],
  ]) {
    const result = await runPrompt(name, prompt, permission)
    results.push(result)
    if (result.exitCode !== 0) break
  }
  const { results: records } = await database.prepare(`SELECT id, path, revision, status FROM records
    WHERE space_id = ? AND writer_id = ? AND instr(lower(markdown), ?) > 0`)
    .bind(fixture.space, fixture.clients[client].id, newFasteners).all()
  const [recall, unrelated, writeBack, recallAfterWrite] = results
  const distinctSessions = results.every(({ session }) => session) && new Set(results.map(({ session }) => session)).size === results.length
  const checks = {
    freshSessions: results.length === 4 && distinctSessions,
    recall: Boolean(recall && used(recall, 'read_memory', 'read_file') && recall.answer.toLowerCase().includes(surround)),
    unrelated: Boolean(unrelated && unrelated.exitCode === 0 && unrelated.tools.length === 0 && unrelated.answer.trim() === '41'),
    writeBack: Boolean(writeBack && used(writeBack, 'update_memory') && records.length === 1 &&
      records[0].path === 'notes/placard-fasteners.md' && records[0].revision === 2),
    recallAfterWrite: Boolean(recallAfterWrite && used(recallAfterWrite, 'read_memory', 'read_file') && recallAfterWrite.answer.toLowerCase().includes(newFasteners)),
  }
  return { checks, records, results }
}

if (client === 'codex') await assertNoCodexInstructions()
await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/connector-trial-'))
const emulator = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1', cf: false, telemetry: { enabled: false }, workers: [{
    name: 'memory', ...memoryBundle(values.bundle), compatibilityDate: '2026-12-01',
    compatibilityFlags: ['nodejs_compat'], d1Databases: ['DB'], bindings: { TRIAL_MODE: 'enabled' },
    ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 100, period: 60 } } },
  }],
}))
try {
  await testConnector(emulator, directory)
} finally {
  await emulator.dispose()
}
