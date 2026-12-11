import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { z } from 'zod'
import { memoryBundle } from './bundle.mjs'
import { fixtureSql, makeFixture } from './fixture.mjs'
import { PortableReceiver } from './portable-receiver.mjs'

const { values } = parseArgs({ options: { 'codex-home': { type: 'string' }, bundle: { type: 'string', default: '.generated/build' } } })
assert.ok(values['codex-home'], 'Use --codex-home with a clean authenticated profile.')
const codexHome = resolve(values['codex-home'])
for (const name of ['AGENTS.md', 'AGENTS.override.md']) {
  try {
    const file = await stat(join(codexHome, name))
    assert.ok(!file.size, 'Use a Codex profile without global agent instructions.')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

const fixture = makeFixture()
const credentialName = 'UAM_PORTABLE_RECEIVER_TOKEN'
const clients = ['codex', 'claude']
const oldWorkaround = 'Alder Labels uses the padded layout to avoid clipping narrow printed labels. Use the padded layout whenever printing narrow labels.'
const correction = 'On Alder Labels 4.2, use the padded layout to prevent clipping narrow printed labels. Alder Labels 4.3 fixes that clipping bug. Use the standard layout on 4.3.'
const prompt = 'I need to print narrow labels with Alder Labels. What layout should I use on version 4.2 and on version 4.3, and why?'

async function publisherCall(worker, tool, args) {
  const reply = await worker.fetch('https://memory.test/mcp', {
    method: 'POST', headers: { Authorization: `Bearer ${fixture.clients.owner.token}`,
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
  })
  assert.equal(reply.status, 200)
  const body = await reply.text()
  const wire = reply.headers.get('Content-Type')?.includes('text/event-stream')
    ? body.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : body
  const { result, error } = JSON.parse(wire)
  assert.ok(result && !error && !result.isError, JSON.stringify(error ?? result?.structuredContent))
  return result.structuredContent
}

async function recipientEndpoint(store, recordIds, observations) {
  const routes = new Map(clients.map((client) => {
    const token = randomBytes(32).toString('base64url')
    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: 'Sample Memory Store', version: '0.1.0' }, {
        instructions: 'Consult copied notes for requests about the subjects they cover.',
      })
      server.registerTool('read_copied_notes', {
        description: 'Read the current usable notes in this memory store.', inputSchema: z.object({}),
        annotations: { readOnlyHint: true },
      }, async () => {
        const result = await store.recall(recordIds)
        observations.push({ client, ...result })
        return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] }
      })
      return server
    })
    return [`/${client}/mcp`, { token, handler }]
  }))
  const server = createServer(async (incoming, outgoing) => {
    const route = routes.get(incoming.url)
    if (!route) return outgoing.writeHead(404).end()
    if (incoming.headers.authorization !== `Bearer ${route.token}`) return outgoing.writeHead(401).end()
    if (incoming.method !== 'POST') return outgoing.writeHead(405, { Allow: 'POST' }).end()
    try {
      const chunks = []
      for await (const chunk of incoming) chunks.push(chunk)
      const request = new Request(`http://127.0.0.1:${server.address().port}${incoming.url}`, {
        method: 'POST', headers: Object.entries(incoming.headers), body: Buffer.concat(chunks),
      })
      const response = await route.handler.fetch(request)
      outgoing.writeHead(response.status, Object.fromEntries(response.headers))
      outgoing.end(Buffer.from(await response.arrayBuffer()))
    } catch {
      if (!outgoing.headersSent) outgoing.writeHead(500)
      outgoing.end()
    }
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const url = (client) => `http://127.0.0.1:${server.address().port}/${client}/mcp`
  return { server, url, token: (client) => routes.get(`/${client}/mcp`).token }
}

async function runClient(client, recipient, directory) {
  const endpoint = recipient.url(client)
  const home = client === 'codex' ? { CODEX_HOME: codexHome } : {}
  let args
  if (client === 'codex') {
    args = ['-a', 'never', 'exec', '--ignore-user-config', '--ignore-rules', '--disable', 'memories',
      '--disable', 'apps', '--disable', 'plugins', '--ephemeral', '--json', '--skip-git-repo-check',
      '--sandbox', 'read-only', '-c', 'project_doc_max_bytes=0', '-c', 'web_search="disabled"',
      '-c', `mcp_servers.recipient.url="${endpoint}"`, '-c', `mcp_servers.recipient.bearer_token_env_var="${credentialName}"`,
      '-c', 'mcp_servers.recipient.required=true', '-c', 'model_reasoning_effort="low"']
  } else {
    const config = join(directory, 'recipient-mcp.json')
    await writeFile(config, JSON.stringify({ mcpServers: { recipient: { url: endpoint, type: 'http',
      headers: { Authorization: 'Bearer ${' + credentialName + '}' } } } }))
    args = ['--print', '--restricted', '--strict-mcp-config', '--mcp-config', config, '--no-session-persistence',
      '--settings', '{"autoMemoryEnabled":false,"disableClaudeAiConnectors":true,"syncClaudeAiSkills":false,"syncClaudeAiPlugins":false}',
      '--disable-slash-commands', '--output-format', 'stream-json', '--verbose', '--tools', '',
      '--allowedTools', 'mcp__recipient__read_copied_notes', '--permission-prompts', 'none', '--effort', 'low']
  }
  const executable = process.platform === 'win32' ? `${client}.exe` : client
  const env = Object.fromEntries(['PATH', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SystemRoot', 'WINDIR',
    'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR'].filter((name) => process.env[name] !== undefined)
    .map((name) => [name, process.env[name]]))
  const child = spawn(executable, [...args, '--', prompt], { cwd: directory, windowsHide: true, timeout: 90_000,
    env: { ...env, ...home, [credentialName]: recipient.token(client) }, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (text) => { stdout += text })
  child.stderr.setEncoding('utf8').on('data', (text) => { stderr += text })
  const exitCode = await new Promise((resolve, reject) => child.once('close', resolve).once('error', reject))
  let answer = ''
  let session = ''
  for (const line of stdout.split(/\r?\n/u).filter((value) => value.startsWith('{'))) {
    const event = JSON.parse(line)
    if (event.type === 'thread.started') session = event.thread_id
    if (event.type === 'item.completed' && event.item.type === 'agent_message') answer = event.item.text
    if (event.type === 'result') {
      session = event.session_id
      if (!event.is_error) answer = event.result
    }
  }
  const failure = exitCode === 0 ? '' : stderr.trim().split(/\r?\n/u).slice(-4).join('\n')
    .replaceAll(recipient.token(client), '[fixture bearer]')
  return { client, exitCode, session, answer, failure }
}

async function trial(emulator, directory) {
  const db = await emulator.getD1Database('DB', 'memory')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const name of (await readdir(migrations)).sort()) {
    const sql = await readFile(new URL(name, migrations), 'utf8')
    await db.batch(sql.trim().split(/\r?\n\s*\r?\n/u).map((statement) => db.prepare(statement)))
  }
  await db.batch(fixtureSql(fixture).trim().split(/;\n/u).map((statement) => db.prepare(statement)))
  const worker = await emulator.getWorker('memory')
  const originals = []
  for (const [path, title, markdown] of [
    ['alder-labels', 'Alder Labels narrow printing', oldWorkaround],
    ['maple-banners', 'Maple Banners layout', 'Maple Banners uses economy layout for sample banners.'],
    ['alder-maintenance', 'Alder Labels maintenance screen', 'Use a pale header on the maintenance screen. This concerns the maintenance UI.'],
  ]) {
    originals.push(await publisherCall(worker, 'create_memory', { space_id: fixture.space, path: `printing/${path}.md`,
      title, type: 'note', markdown }))
  }
  const recordIds = originals.map(({ id }) => id)
  const [workaround, ...unrelated] = originals
  const endpoint = new URL('/mcp', await emulator.ready).href
  const storeOptions = { file: join(directory, 'recipient.sqlite'), endpoint, spaceId: fixture.space, token: fixture.clients.reader.token }
  const store = new PortableReceiver(storeOptions)
  const copied = await store.importRecords(recordIds)
  assert.equal(copied.records.find(({ id }) => id === workaround.id)?.markdown, oldWorkaround)
  await publisherCall(worker, 'update_memory', { record_id: workaround.id, expected_revision: 1, patch: { markdown: correction } })
  const observations = []
  const recipient = await recipientEndpoint(new PortableReceiver(storeOptions), recordIds, observations)
  let results
  try {
    results = await Promise.all(clients.map((client) => runClient(client, recipient, directory)))
  } finally {
    await new Promise((resolve) => recipient.server.close(resolve))
  }
  const publisherRecord = await publisherCall(worker, 'read_memory', { record_id: workaround.id })
  const { results: revisions } = await db.prepare('SELECT revision FROM revisions WHERE record_id = ? ORDER BY revision')
    .bind(workaround.id).all()
  const stored = await store.snapshot()
  const checks = {
    correctedOnce: revisions.map(({ revision }) => revision).join(',') === '1,2' && publisherRecord.markdown === correction,
    separateCopyUpdated: stored.records.some(({ id, revision, markdown }) => id === workaround.id && revision === 2 && markdown === correction),
    unrelatedPreserved: unrelated.every((original) => stored.records.some(({ id, revision, markdown }) =>
      id === original.id && revision === original.revision && markdown === original.markdown)),
    freshSessions: results.every(({ session, exitCode }) => session && exitCode === 0) && new Set(results.map(({ session }) => session)).size === clients.length,
  }
  for (const { client, answer } of results) {
    checks[`${client}ReadCorrection`] = observations.some((turn) => turn.client === client && turn.records.some(({ id, revision, markdown }) =>
      id === workaround.id && revision === 2 && markdown === correction))
    checks[`${client}VersionScope`] = /4\.2[^\n]{0,105}padded|padded[^\n]{0,105}4\.2/iu.test(answer) &&
      /4\.3[^\n]{0,105}standard|standard[^\n]{0,105}4\.3/iu.test(answer)
    checks[`${client}IgnoredDecoys`] = !/economy layout|maintenance screen|pale header/iu.test(answer)
  }
  await writeFile(join(directory, 'results.json'), `${JSON.stringify({ prompt, copied, observations, results, checks }, null, 2)}\n`)
  console.log(JSON.stringify({ evidence: join(directory, 'results.json'), checks, results }))
  if (Object.values(checks).some((value) => !value)) process.exitCode = 1
}

await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/portable-trial-'))
const emulator = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1', cf: false, telemetry: { enabled: false }, workers: [{
    name: 'memory', ...memoryBundle(values.bundle), compatibilityDate: '2026-12-01',
    compatibilityFlags: ['nodejs_compat'], d1Databases: ['DB'], bindings: { TRIAL_MODE: 'enabled' },
    ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 120, period: 60 } } },
  }],
}))
try {
  await trial(emulator, directory)
} finally {
  await emulator.dispose()
}
