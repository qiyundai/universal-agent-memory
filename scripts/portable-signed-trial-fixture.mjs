import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { z } from 'zod'

const maxRequestBytes = 128 * 1024
const text = (length) => z.string().min(1).max(length).refine((value) => value.isWellFormed() && !value.includes('\0'))
const recordId = text(128)
const cursor = text(256)
const revision = z.number().int().positive()
const recordIds = (limit) => z.array(recordId).min(1).max(limit)

const checkRequest = z.strictObject({ record_ids: z.array(recordId).max(100) })
const watchRequest = z.strictObject({
  subscription: z.uuid(), record_ids: recordIds(250), membership: cursor.optional(),
})
const changesRequest = z.strictObject({
  after: cursor.nullable().optional(), through: cursor.optional(), limit: revision.optional(),
  subscription: z.uuid(), membership: cursor,
})
const checkResult = z.array(z.discriminatedUnion('status', [
  z.strictObject({ record_id: recordId, status: z.literal('unavailable') }),
  z.strictObject({ record_id: recordId, status: z.literal('available'), revision, digest: z.string().regex(/^[a-f\d]{64}$/u),
    commitment: z.string().regex(/^[a-f\d]{64}$/u).optional() }),
]))
const resetResult = z.strictObject({ error: z.enum(['cursor_reset_required', 'subscription_not_found']) })
const watchResult = z.union([resetResult, z.strictObject({
  subscription: z.uuid(), membership: cursor, revisions: z.array(z.strictObject({ record_id: recordId, revision: revision.nullable() })).max(250),
})])
const changesResult = z.union([resetResult, z.strictObject({
  changes: z.array(z.strictObject({ record_id: recordId, revision })).max(250),
  cursor, through: cursor, has_more: z.boolean(),
})])
const revisionWitnessRequest = z.strictObject({ issuer: text(256), issuer_key: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  epoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(), policy: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  nonce: z.string().regex(/^[0-9a-f]{32}$/u), record_ids: recordIds(100) })
  .refine(({ epoch, policy }) => (epoch === undefined) === (policy === undefined))

class InvalidRequest extends Error {
  constructor(status, code) {
    super(code)
    this.status = status
  }
}

async function jsonInput(request, schema) {
  const chunks = []
  let size = 0
  if (Number(request.headers['content-length']) > maxRequestBytes) {
    request.resume()
    throw new InvalidRequest(413, 'request_too_large')
  }
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxRequestBytes) {
      request.resume()
      throw new InvalidRequest(413, 'request_too_large')
    }
    chunks.push(chunk)
  }
  try {
    return schema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))))
  } catch {
    throw new InvalidRequest(400, 'invalid_request')
  }
}

function matchesBearer(candidate, bearer) {
  if (typeof candidate !== 'string') return false
  const received = Buffer.from(candidate, 'utf8')
  return received.length === bearer.length && timingSafeEqual(received, bearer)
}

function jsonResponse(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json',
    ...(status === 405 ? { Allow: 'POST' } : {}) }).end(JSON.stringify(body))
}

function safeObservation(value, tokens) {
  let trace = JSON.stringify(value)
  for (const token of tokens) trace = trace.replaceAll(token, '[redacted]')
  return JSON.parse(trace)
}

async function openLoopback(handler) {
  const server = createServer((request, response) => {
    handler(request, response).catch(() => {
      if (!response.headersSent) jsonResponse(response, 500, { error: 'fixture_unavailable' })
      else response.end()
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  let closing
  return { endpoint: `http://127.0.0.1:${server.address().port}`,
    close: () => closing ??= new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) }
}

export async function openSignedIssuerEndpoint(receiver, { observe } = {}) {
  const token = randomBytes(32).toString('base64url')
  const bearer = Buffer.from(`Bearer ${token}`, 'utf8')
  const authorization = Object.freeze({ principal: `signed-trial:${randomUUID()}` })
  const methods = new Map([
    ['/check', { operation: 'check', input: checkRequest, output: checkResult,
      run: ({ record_ids }) => receiver.checkDerivedExports(record_ids),
      traceResult: (rows) => rows.map(({ record_id, status, revision }) => ({ record_id, status, revision })) }],
    ['/watch', { operation: 'watch', input: watchRequest, output: watchResult,
      run: (body) => receiver.watchDerivedExportChanges(body, authorization) }],
    ['/changes', { operation: 'changes', input: changesRequest, output: changesResult,
      run: (body) => receiver.readDerivedExportChanges(body, authorization) }],
  ])
  const endpoint = await openLoopback(async (incoming, outgoing) => {
    const route = methods.get(incoming.url)
    if (!route) return jsonResponse(outgoing, 404, { error: 'not_found' })
    let request
    let result
    let status = 200
    try {
      if (!matchesBearer(incoming.headers.authorization, bearer)) throw new InvalidRequest(401, 'unauthorized')
      if (incoming.method !== 'POST') throw new InvalidRequest(405, 'method_not_allowed')
      request = await jsonInput(incoming, route.input)
      result = route.output.parse(await route.run(request))
    } catch (error) {
      status = error instanceof InvalidRequest ? error.status : 500
      result = { error: error instanceof InvalidRequest ? error.message : 'issuer_unavailable' }
    }
    if (observe) await observe(safeObservation({ operation: route.operation, request,
      result: status === 200 && route.traceResult ? route.traceResult(result) : result, status }, [token]))
    jsonResponse(outgoing, status, result)
  })
  return { ...endpoint, token }
}

export async function openRevisionWitnessEndpoint(check, { observe } = {}) {
  const token = randomBytes(32).toString('base64url')
  const bearer = Buffer.from(`Bearer ${token}`, 'utf8')
  const server = await openLoopback(async (incoming, outgoing) => {
    if (incoming.url !== '/check') return jsonResponse(outgoing, 404, { error: 'not_found' })
    let status = 200
    let body
    let result
    try {
      if (!matchesBearer(incoming.headers.authorization, bearer)) throw new InvalidRequest(401, 'unauthorized')
      if (incoming.method !== 'POST') throw new InvalidRequest(405, 'method_not_allowed')
      body = await jsonInput(incoming, revisionWitnessRequest)
      result = await check(body)
    } catch (error) {
      status = error instanceof InvalidRequest ? error.status : 503
      result = { error: error instanceof InvalidRequest ? error.message : 'witness_unavailable' }
    }
    if (observe) await observe(safeObservation({ request: body, status }, [token]))
    jsonResponse(outgoing, status, result)
  })
  return { ...server, endpoint: `${server.endpoint}/check`, token }
}

const witnessRequest = z.strictObject({
  space_id: recordId, record_ids: recordIds(100), include_cursor: z.literal(true),
  witness: cursor.optional(), witnesses: z.array(cursor).min(1).max(100).optional(),
}).refine(({ witness, witnesses }) => (witness === undefined) !== (witnesses === undefined))
const receiptRequest = z.strictObject({
  jsonrpc: z.literal('2.0'), id: z.union([text(128), z.number().int()]), method: z.literal('tools/call'),
  params: z.strictObject({ name: z.literal('check_memory_revisions'), arguments: witnessRequest }),
})
const receiptResult = z.strictObject({
  records: z.array(z.discriminatedUnion('status', [
    z.strictObject({ record_id: recordId, status: z.literal('unavailable') }),
    z.strictObject({ record_id: recordId, status: z.literal('available'), revision }),
  ])).max(100),
  cursor: cursor.nullable(), verified_witnesses: z.array(cursor).max(100).optional(),
})

function publisherEnvelope(body, type, id) {
  if (!type?.includes('text/event-stream')) return JSON.parse(body)
  for (const event of body.split(/\r?\n\r?\n/u)) {
    const value = event.split(/\r?\n/u).filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /u, '')).join('\n')
    if (!value) continue
    const rpc = JSON.parse(value)
    if (rpc.id === id) return rpc
  }
}

function publisherError(id, code = -32603) {
  return { jsonrpc: '2.0', id, error: { code, message: 'Publisher revision check failed.' } }
}

async function forwardReceipt(publisher, rpc, grant) {
  const reply = await publisher.worker.fetch('https://memory.test/mcp', {
    method: 'POST', headers: { Authorization: `Bearer ${grant.token}`, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream' }, body: JSON.stringify(rpc),
  })
  const { id } = rpc
  if (!reply.ok) return { status: reply.status, body: publisherError(id), summary: { bodyCount: 0, toolError: true } }
  const envelope = publisherEnvelope(await reply.text(), reply.headers.get('content-type'), id)
  if (envelope?.id !== id || envelope.jsonrpc !== '2.0') {
    return { status: 502, body: publisherError(id), summary: { bodyCount: 0, toolError: true } }
  }
  if (envelope.error || envelope.result?.isError) {
    const code = envelope.error?.code === -32602 ? -32602 : -32603
    return { status: reply.status, body: publisherError(id, code), summary: { bodyCount: 0, toolError: true } }
  }
  const payload = envelope.result?.structuredContent
  const bodyCount = Array.isArray(payload?.records)
    ? payload.records.filter((row) => row && Object.hasOwn(row, 'record')).length : 0
  const checked = receiptResult.safeParse(payload)
  if (!checked.success) return { status: 502, body: publisherError(id), summary: { bodyCount, toolError: true } }
  return { status: reply.status, summary: { bodyCount, toolError: false, records: checked.data.records },
    body: { jsonrpc: '2.0', id, result: { isError: false, structuredContent: checked.data,
      content: [{ type: 'text', text: JSON.stringify(checked.data) }] } } }
}

export async function openSignedReceiptRelay(publisher, clients, { observe } = {}) {
  const grants = Object.entries(clients).map(([actor, { token }]) => {
    if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/u.test(token)) {
      throw new TypeError('Provide a disposable signed-receipt fixture grant.')
    }
    return { actor, token, bearer: Buffer.from(`Bearer ${token}`, 'utf8') }
  })
  const tokens = grants.map(({ token }) => token)
  if (!grants.length || new Set(tokens).size !== grants.length) {
    throw new TypeError('Use a separate signed-receipt grant per caller.')
  }
  const relay = await openLoopback(async (incoming, outgoing) => {
    if (incoming.url !== '/mcp') return jsonResponse(outgoing, 404, { error: 'not_found' })
    const grant = grants.find(({ bearer }) => matchesBearer(incoming.headers.authorization, bearer))
    let request
    let rpc
    let result
    try {
      if (!grant) throw new InvalidRequest(401, 'unauthorized')
      if (incoming.method !== 'POST') throw new InvalidRequest(405, 'method_not_allowed')
      rpc = await jsonInput(incoming, receiptRequest)
      const { space_id, record_ids, include_cursor, witness, witnesses } = rpc.params.arguments
      const witnessCount = witnesses?.length ?? Number(witness !== undefined)
      request = { space_id, record_ids, include_cursor, witnessPresent: witnessCount > 0, witnessCount }
      result = await forwardReceipt(publisher, rpc, grant)
    } catch (error) {
      const status = error instanceof InvalidRequest ? error.status : 502
      result = { status, body: rpc ? publisherError(rpc.id) : { error: error instanceof InvalidRequest ? error.message : 'publisher_unavailable' },
        summary: { bodyCount: 0, toolError: true } }
    }
    if (observe) await observe(safeObservation({ operation: 'check_memory_revisions', actor: grant?.actor,
      request, result: result.summary, status: result.status }, tokens))
    jsonResponse(outgoing, result.status, result.body)
  })
  return { endpoint: `${relay.endpoint}/mcp`, close: relay.close }
}
