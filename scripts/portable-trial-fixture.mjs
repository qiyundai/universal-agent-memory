import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { z } from 'zod'
import { memoryBundle } from './bundle.mjs'
import { fixtureSql, makeFixture } from './fixture.mjs'

export async function openPortablePublisher(bundle, fixture = makeFixture(), { requestLimit = 120 } = {}) {
  fixture.clients.claude.access = 'read'
  const emulator = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1', cf: false, telemetry: { enabled: false }, workers: [{
      name: 'memory', ...memoryBundle(bundle), compatibilityDate: '2026-12-01',
      compatibilityFlags: ['nodejs_compat'], d1Databases: ['DB'], bindings: { TRIAL_MODE: 'enabled' },
      ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: requestLimit, period: 60 } } },
    }],
  }))
  try {
    const db = await emulator.getD1Database('DB', 'memory')
    const migrations = new URL('../migrations/', import.meta.url)
    for (const name of (await readdir(migrations)).sort()) {
      const sql = await readFile(new URL(name, migrations), 'utf8')
      await db.batch(sql.trim().split(/\r?\n\s*\r?\n/u).map((statement) => db.prepare(statement)))
    }
    await db.batch(fixtureSql(fixture).trim().split(/;\n/u).map((statement) => db.prepare(statement)))
    return { db, fixture, worker: await emulator.getWorker('memory'), endpoint: new URL('/mcp', await emulator.ready).href,
      close: () => emulator.dispose() }
  } catch (error) {
    await emulator.dispose()
    throw error
  }
}

export async function callPortablePublisher(worker, client, tool, args) {
  const reply = await worker.fetch('https://memory.test/mcp', {
    method: 'POST', headers: { Authorization: `Bearer ${client.token}`,
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
  })
  assert.equal(reply.status, 200, `${tool} failed with HTTP ${reply.status}.`)
  const body = await reply.text()
  const wire = reply.headers.get('Content-Type')?.includes('text/event-stream')
    ? body.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : body
  const { result, error } = JSON.parse(wire)
  assert.ok(result && !error && !result.isError, `${tool} failed on the disposable publisher.`)
  return result.structuredContent
}

export async function openPortableRecipient(readers) {
  const routes = new Map([...readers].map(([name, read]) => {
    const token = randomBytes(32).toString('base64url')
    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: 'Sample Memory Store', version: '0.1.0' }, {
        instructions: 'Consult copied notes for requests about the subjects they cover.',
      })
      server.registerTool('read_copied_notes', {
        description: 'Read the current usable notes in this memory store.', inputSchema: z.object({}),
        annotations: { readOnlyHint: true },
      }, async () => {
        const result = await read()
        return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] }
      })
      return server
    })
    return [`/${name}/mcp`, { token, handler }]
  }))
  const server = createServer(async (incoming, outgoing) => {
    const route = routes.get(incoming.url)
    if (!route) return outgoing.writeHead(404).end()
    if (incoming.headers.authorization !== `Bearer ${route.token}`) return outgoing.writeHead(401).end()
    if (incoming.method !== 'POST') return outgoing.writeHead(405, { Allow: 'POST' }).end()
    try {
      const chunks = []
      let size = 0
      for await (const chunk of incoming) {
        size += chunk.length
        if (size > 128 * 1024) return outgoing.writeHead(413).end()
        chunks.push(chunk)
      }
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
  return { url: (name) => `http://127.0.0.1:${server.address().port}/${name}/mcp`,
    token: (name) => routes.get(`/${name}/mcp`).token, close: () => new Promise((resolve) => server.close(resolve)) }
}
