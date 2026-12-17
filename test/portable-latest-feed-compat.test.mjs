import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { PortableReceiver } from '../scripts/portable-receiver.mjs'

const tool = 'read_memory_change_groups'
const selections = [
  { recordIds: ['record-b', 'record-a'], after: 'start', through: 'frozen-head' },
  { recordIds: ['record-c'], after: null },
]
const args = { space_id: 'fixture-space', groups: [
  { record_ids: ['record-a', 'record-b'], after: 'start', through: 'frozen-head' },
  { record_ids: ['record-c'], after: null },
] }
const latestArgs = { ...args, latest_per_record: true }
const pages = [
  { record_ids: ['record-a', 'record-b'], changes: [
    { record_id: 'record-a', revision: 2 },
    { record_id: 'record-a', revision: 3 },
  ], cursor: 'frozen-head', through: 'frozen-head', has_more: false },
  { record_ids: ['record-c'], changes: [{ record_id: 'record-c', revision: 1 }],
    cursor: 'peer-head', through: 'peer-head', has_more: false },
]
const invalidParams = { error: { code: -32602, message: 'Unexpected option latest_per_record' } }
const strictModeError = `Input validation error: Invalid arguments for tool ${tool}: Unrecognized key: "latest_per_record"`

function success(groups = pages, mode = {}) {
  return { result: { structuredContent: { groups, ...mode } } }
}

function fixture(reply) {
  const calls = []
  const receiver = new PortableReceiver({
    endpoint: 'http://127.0.0.1:1/mcp', spaceId: args.space_id, token: 'fixture',
    file: 'unused-portable-latest-feed.sqlite',
    async fetch(_url, request) {
      assert.equal(request.headers.Authorization, 'Bearer fixture')
      const envelope = JSON.parse(request.body)
      assert.equal(envelope.params.name, tool)
      const parameters = envelope.params.arguments
      calls.push(parameters)
      const response = reply(parameters, calls.length)
      return response instanceof Response ? response : new Response(JSON.stringify({
        jsonrpc: '2.0', id: envelope.id, ...response,
      }), { headers: { 'Content-Type': 'application/json' } })
    },
  })
  return { receiver, calls }
}

test('an opted-in RPC argument rejection retries identical groups and caches a validated plain reply', async () => {
  const { receiver, calls } = fixture((parameters) => parameters.latest_per_record ? invalidParams : success())
  assert.deepEqual(await receiver.readSourceChangeGroups(selections, { latestPerRecord: true }), { pages })
  assert.deepEqual(calls, [latestArgs, args])
  assert.deepEqual(await receiver.readSourceChangeGroups(selections, { latestPerRecord: true }), { pages })
  assert.deepEqual(calls, [latestArgs, args, args])
})

test('a malformed plain retry does not cache the fallback mode', async () => {
  const wrongGroup = { ...pages[1], record_ids: ['outside-selection'] }
  const { receiver, calls } = fixture((parameters, attempt) => {
    if (parameters.latest_per_record) return invalidParams
    return success(attempt === 2 ? [pages[0], wrongGroup] : pages)
  })
  assert.deepEqual(await receiver.readSourceChangeGroups(selections, { latestPerRecord: true }), { pages: [pages[0], undefined] })
  assert.deepEqual(await receiver.readSourceChangeGroups(selections, { latestPerRecord: true }), { pages })
  assert.deepEqual(calls, [latestArgs, args, latestArgs, args])
})

test('a real strict legacy MCP tool negotiates and caches plain mode without changing groups', async () => {
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'strict-legacy-feed-fixture', version: '1.0.0' })
    server.registerTool(tool, { inputSchema: z.strictObject({
      space_id: z.string(), groups: z.array(z.strictObject({
        record_ids: z.array(z.string()), after: z.string().nullable().optional(), through: z.string().optional(),
      })),
    }) }, async () => ({ content: [], structuredContent: { groups: pages } }))
    return server
  })
  const calls = []
  const replies = []
  const receiver = new PortableReceiver({
    endpoint: 'http://127.0.0.1:1/mcp', spaceId: args.space_id, token: 'fixture',
    file: 'unused-portable-latest-feed.sqlite',
    async fetch(url, request) {
      assert.equal(request.headers.Authorization, 'Bearer fixture')
      calls.push(JSON.parse(request.body).params.arguments)
      const response = await handler.fetch(new Request(url, request))
      assert.equal(response.status, 200)
      const body = await response.clone().text()
      const wire = response.headers.get('content-type')?.includes('text/event-stream')
        ? body.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : body
      replies.push(JSON.parse(wire))
      return response
    },
  })
  assert.deepEqual(await receiver.readSourceChangeGroups(selections, { latestPerRecord: true }), { pages })
  assert.equal(replies[0].error, undefined)
  assert.equal(replies[0].result.isError, true)
  assert.deepEqual(replies[0].result.content, [{ type: 'text', text: strictModeError }])
  assert.deepEqual(calls, [latestArgs, args])
  assert.deepEqual(await receiver.readSourceChangeGroups(selections, { latestPerRecord: true }), { pages })
  assert.deepEqual(calls, [latestArgs, args, args])
})

test('ordinary history omits the opt-in and an absent echo preserves compatible history', async () => {
  const { receiver, calls } = fixture(() => success())
  assert.deepEqual(await receiver.readSourceChangeGroups(selections), { pages })
  assert.deepEqual(await receiver.readSourceChangeGroups(selections, { latestPerRecord: true }), { pages })
  assert.deepEqual(await receiver.readSourceChangeGroups(selections, { latestPerRecord: true }), { pages })
  assert.deepEqual(calls, [args, latestArgs, latestArgs])
})

test('unknown tools and unrelated reply errors do not select a plain retry', async (t) => {
  const cases = [
    ['unknown tool', () => ({ error: { code: -32602, message: 'Tool ' + tool + ' not found' } }), { batchUnsupported: true }],
    ['HTTP 400', () => new Response(null, { status: 400 })],
    ['HTTP 401', () => new Response(null, { status: 401 })],
    ['HTTP 429', () => new Response(null, { status: 429 })],
    ['mismatched RPC response ID', () => ({ ...invalidParams, id: 'not-the-request-id' })],
    ['transport error', () => { throw new Error('Fixture transport failed.') }],
    ['strict error names another key', () => ({ result: { isError: true,
      content: [{ type: 'text', text: strictModeError.replace('latest_per_record', 'other_key') }] } })],
    ['extra text alongside a strict error', () => ({ result: { isError: true,
      content: [{ type: 'text', text: strictModeError }, { type: 'text', text: 'Unrelated error.' }] } })],
    ['strict error in a structured failure', () => ({ result: { isError: true, structuredContent: { code: 'not_found' },
      content: [{ type: 'text', text: strictModeError }] } })],
    ['explicit false mode', () => success(pages, { latest_per_record: false })],
    ['malformed mode', () => success(pages, { latest_per_record: 'true' })],
  ]
  for (const [name, reply, expected] of cases) {
    await t.test(name, async () => {
      const { receiver, calls } = fixture(reply)
      assert.deepEqual(await receiver.readSourceChangeGroups(selections, { latestPerRecord: true }), expected)
      assert.deepEqual(calls, [latestArgs])
    })
  }
})

test('mode confirmation cannot silently reshape a historical reply or carry repeated IDs', async () => {
  const { receiver, calls } = fixture(() => success(pages, { latest_per_record: true }))
  assert.equal(await receiver.readSourceChangeGroups(selections), undefined)
  assert.deepEqual(await receiver.readSourceChangeGroups(selections, { latestPerRecord: true }), { pages: [undefined, pages[1]] })
  assert.deepEqual(calls, [args, latestArgs])
})

test('history replies must omit the mode and a malformed plain retry cannot cache it', async () => {
  const { receiver, calls } = fixture((parameters, attempt) => {
    if (parameters.latest_per_record) return invalidParams
    return attempt <= 3 ? success(pages, { latest_per_record: false }) : success()
  })
  assert.equal(await receiver.readSourceChangeGroups(selections), undefined)
  assert.equal(await receiver.readSourceChangeGroups(selections, { latestPerRecord: true }), undefined)
  assert.deepEqual(await receiver.readSourceChangeGroups(selections, { latestPerRecord: true }), { pages })
  assert.deepEqual(calls, [args, latestArgs, args, latestArgs, args])
})
