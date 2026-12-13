import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { stat, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const portableAgentClients = Object.freeze(['codex', 'claude'])

const fixtureCredential = 'UAM_PORTABLE_RECEIVER_TOKEN'
const environmentKeys = ['PATH', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SystemRoot', 'WINDIR',
  'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR']
const timeoutMs = 90_000
const stdoutLimit = 4 * 1024 * 1024
const diagnosticLimit = 16 * 1024

async function cleanCodexProfile(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new TypeError('Provide a clean authenticated Codex profile.')
  }
  const profile = resolve(input)
  if (!(await stat(profile)).isDirectory()) {
    throw new TypeError('Provide a clean authenticated Codex profile directory.')
  }
  for (const name of ['AGENTS.md', 'AGENTS.override.md']) {
    try {
      if ((await stat(join(profile, name))).size) {
        throw new Error('Use a Codex profile without global agent instructions.')
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  return profile
}

function codexArgs(endpoint) {
  return ['-a', 'never', 'exec', '--ignore-user-config', '--ignore-rules', '--disable', 'memories',
    '--disable', 'apps', '--disable', 'plugins', '--ephemeral', '--json', '--skip-git-repo-check',
    '--sandbox', 'read-only', '-c', 'project_doc_max_bytes=0', '-c', 'web_search="disabled"',
    '-c', `mcp_servers.recipient.url=${JSON.stringify(endpoint)}`,
    '-c', `mcp_servers.recipient.bearer_token_env_var="${fixtureCredential}"`,
    '-c', 'mcp_servers.recipient.required=true', '-c', 'model_reasoning_effort="low"']
}

function claudeArgs(config, allowed = 'mcp__recipient__read_copied_notes') {
  return ['--print', '--restricted', '--strict-mcp-config', '--mcp-config', config, '--no-session-persistence',
    '--settings', '{"autoMemoryEnabled":false,"disableClaudeAiConnectors":true,"syncClaudeAiSkills":false,"syncClaudeAiPlugins":false}',
    '--disable-slash-commands', '--output-format', 'stream-json', '--verbose', '--tools', '',
    '--allowedTools', allowed, '--permission-prompts', 'none', '--effort', 'low']
}

function captureAgent(executable, args, cwd, env) {
  return new Promise((complete) => {
    const child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    let diagnostics = ''
    let bytes = 0
    let failure = ''
    const timer = setTimeout(() => stop('The client timed out.'), timeoutMs)

    function stop(message) {
      if (failure) return
      failure = message
      child.kill('SIGKILL')
      child.stdout.destroy()
      child.stderr.destroy()
    }

    child.stdout.setEncoding('utf8').on('data', (text) => {
      bytes += Buffer.byteLength(text)
      if (bytes > stdoutLimit) stop('The client exceeded the output limit.')
      else output += text
    })
    child.stderr.setEncoding('utf8').on('data', (text) => {
      diagnostics = (diagnostics + text).slice(-diagnosticLimit)
    })
    child.once('error', () => {
      clearTimeout(timer)
      complete({ exitCode: null, output: '', failure: 'The client could not be launched.' })
    })
    child.once('close', (exitCode) => {
      clearTimeout(timer)
      if (exitCode !== 0 && !failure) {
        failure = /\b(?:401|403|unauthorized|authentication|log in|login)\b/iu.test(diagnostics)
          ? 'The client reported an authentication error.' : 'The client exited unsuccessfully.'
      }
      complete({ exitCode, output, failure })
    })
  })
}

function stripCredentials(text, token) {
  return (token ? text.replaceAll(token, '[redacted]') : text)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, 'Bearer [redacted]')
    .replace(/\b((?:(?:access|refresh|id)[_ -]?token|api[_ -]?key)["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{12,}/giu,
      '$1[redacted]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/gu, '[redacted]')
}

function readOutcome(output, token) {
  let answer = ''
  let session = ''
  for (const line of output.split(/\r?\n/u)) {
    if (!line.startsWith('{')) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event.type === 'thread.started') session = event.thread_id
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') answer = event.item.text
    if (event.type === 'result') {
      session = event.session_id
      if (!event.is_error) answer = event.result
    }
  }
  return { session: typeof session === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/iu.test(session) &&
      (!token || !session.includes(token)) ? session : '',
    answer: typeof answer === 'string' ? stripCredentials(answer, token) : '' }
}

export async function runPortableAgent(client, { endpoint, token, directory, prompt, codexHome }) {
  if (!portableAgentClients.includes(client)) throw new TypeError('Choose codex or claude.')
  if (typeof token !== 'string' || token.length > 512 || !/^[A-Za-z0-9._~+/-]+=*$/u.test(token) ||
    typeof prompt !== 'string' || !prompt.trim() || prompt.includes('\0')) {
    throw new TypeError('Provide a fixture bearer and a prompt.')
  }
  const url = URL.parse(endpoint)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new TypeError('Provide an HTTP or HTTPS recipient endpoint without embedded credentials.')
  }
  const env = Object.fromEntries(environmentKeys.filter((name) => process.env[name] !== undefined)
    .map((name) => [name, process.env[name]]))
  if (client === 'codex') env.CODEX_HOME = await cleanCodexProfile(codexHome)
  env[fixtureCredential] = token
  const cwd = resolve(directory)
  const executable = process.platform === 'win32' ? `${client}.exe` : client
  const config = client === 'claude' ? join(cwd, `recipient-mcp-${randomUUID()}.json`) : undefined
  if (config) {
    await writeFile(config, JSON.stringify({ mcpServers: { recipient: { url: url.href, type: 'http',
      headers: { Authorization: 'Bearer ${' + fixtureCredential + '}' } } } }), { flag: 'wx', mode: 0o600 })
  }
  try {
    const args = config ? claudeArgs(config) : codexArgs(url.href)
    const { exitCode, output, failure } = await captureAgent(executable, [...args, '--', prompt], cwd, env)
    const outcome = readOutcome(output, token)
    return { client, exitCode, ...outcome, failure: failure ||
      (outcome.session && outcome.answer ? '' : 'The client returned no completed answer.') }
  } finally {
    if (config) await unlink(config)
  }
}

export async function runClaudeMemorySearch({ directory, prompt, graphFile, searchServer, responseFields, choiceTrial }) {
  const tool = 'mcp__graph__search_nodes'
  const server = fileURLToPath(new URL('../integrations/mcp-memory/node_modules/@modelcontextprotocol/server-memory/dist/index.js', import.meta.url))
  const config = join(directory, `graph-mcp-${randomUUID()}.json`)
  const env = Object.fromEntries(environmentKeys.filter((key) => process.env[key] !== undefined)
    .map((key) => [key, process.env[key]]))
  const graph = searchServer ?? { args: [server], env: { MEMORY_FILE_PATH: graphFile } }
  const mcpServers = { graph: { command: process.execPath, ...graph } }
  const allowed = [tool]
  if (choiceTrial) {
    const checks = fileURLToPath(new URL('../integrations/mcp-memory/outcome-checks.mjs', import.meta.url))
    mcpServers.graph = { command: process.execPath, args: [checks, choiceTrial.fixture, choiceTrial.trace, graphFile] }
    allowed.push('mcp__graph__check_choice')
  }
  await writeFile(config, JSON.stringify({ mcpServers }),
    { flag: 'wx', mode: 0o600 })
  try {
    const executable = process.platform === 'win32' ? 'claude.exe' : 'claude'
    const schema = { type: 'object', additionalProperties: false, required: responseFields,
      properties: Object.fromEntries(responseFields.map((name) => [name, { type: 'string' }])) }
    const { exitCode, output, failure } = await captureAgent(executable,
      [...claudeArgs(config, allowed.join(',')), '--json-schema', JSON.stringify(schema), '--', prompt], directory, env)
    const events = output.split(/\r?\n/u).filter((line) => line.startsWith('{')).map((line) => JSON.parse(line))
    const calls = events.flatMap((event) => event.message?.content ?? []).filter((item) => item.type === 'tool_use')
    const searches = calls.filter(({ name }) => name === tool).length
    const result = events.findLast(({ type }) => type === 'result')
    if (exitCode !== 0 || !searches || !result?.structured_output || result.is_error ||
      calls.some(({ name }) => !allowed.includes(name) && name !== 'StructuredOutput')) {
      const summary = { exitCode, failure, tools: calls.map(({ name }) => name), result: result?.subtype, structured: Boolean(result?.structured_output) }
      throw new Error('Expected a structured answer using only permitted trial tools. ' + JSON.stringify(summary))
    }
    if (choiceTrial && calls[0]?.name !== tool) throw new Error('The session acted before consulting the graph.')
    return { ...readOutcome(output), structured: result.structured_output, searches }
  } finally {
    await unlink(config)
  }
}
