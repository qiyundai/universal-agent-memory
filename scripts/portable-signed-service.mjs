import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { z } from 'zod'
import { maxReportedRetryMs } from './portable-retry-after.mjs'
import { maxExchangeBytes } from './portable-witness-evidence.mjs'

const requestTimeout = 10_000
const maxRequestBytes = 128 * 1024
const maxCheckpointBytes = 256 * 1024
const maxBundlePayload = 1024 * 1024
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const text = (length) => z.string().min(1).max(length).refine((value) => value.isWellFormed() && !value.includes('\0'))
const recordId = text(128)
const cursor = text(256)
const revision = z.int().positive()
const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const subscription = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu)
const usableText = (schema) => schema.refine((value) => value.trim().length > 0)
const uniqueIds = (schema, limit) => z.array(schema).min(1).max(limit).refine((ids) => ids.length === new Set(ids).size)
const base64url = (max) => z.string().min(1).max(max).regex(/^[A-Za-z0-9_-]+$/u)
  .refine((value) => Buffer.from(value, 'base64url').toString('base64url') === value)
const signedEnvelope = (limit) => z.strictObject({ payload: base64url(limit), signature: base64url(86).length(86) })
const envelope = signedEnvelope(maxRequestBytes)

const checkRequest = z.strictObject({ record_ids: z.array(recordId).max(100) })
const bundleRequest = z.strictObject({ record_id: usableText(recordId),
  after_revision: z.int().nonnegative().refine((value) => !Object.is(value, -0)) })
const historyHead = z.strictObject({ record_id: usableText(recordId), revision, commitment: digest })
const historyRequest = z.strictObject({ records: z.array(historyHead).min(1).max(16)
  .refine((records) => records.length === new Set(records.map(({ record_id }) => record_id)).size) })
const pageRequest = z.strictObject({ records: z.array(historyHead.extend({ digests: uniqueIds(digest, 16) })).min(1).max(100)
  .refine((records) => records.length === new Set(records.map(({ record_id }) => record_id)).size &&
    records.reduce((total, record) => total + record.digests.length, 0) <= 100) })
const historyPage = z.array(z.tuple([revision, digest, digest])).length(64)
const retryAfter = z.int().min(1).max(maxReportedRetryMs)
const bundleResult = z.union([
  z.strictObject({ bundle: signedEnvelope(maxBundlePayload).nullable() }),
  z.strictObject({ bundle: z.null(), retry_after_ms: retryAfter }),
])
const checkResult = z.array(z.discriminatedUnion('status', [
  z.strictObject({ record_id: recordId, status: z.literal('unavailable'), retry_after_ms: retryAfter.optional() }),
  z.strictObject({ record_id: recordId, status: z.literal('available'), revision, digest, commitment: digest.optional() }),
])).max(100)
const watchRequest = z.strictObject({ subscription, record_ids: uniqueIds(recordId, 250), membership: cursor.optional() })
const changesRequest = z.strictObject({ after: cursor.nullable().optional(), through: cursor.optional(),
  limit: revision.optional(), subscription, membership: cursor })
const resetResult = z.strictObject({ error: z.enum(['cursor_reset_required', 'subscription_not_found']) })
const watchResult = z.union([resetResult, z.strictObject({ subscription, membership: cursor,
  revisions: z.array(z.strictObject({ record_id: recordId, revision: revision.nullable() })).max(250) })])
const changesResult = z.union([resetResult, z.strictObject({
  changes: z.array(z.strictObject({ record_id: recordId, revision })).max(250), cursor, through: cursor, has_more: z.boolean(),
})])
const witnessRequest = z.strictObject({ issuer: usableText(text(256)), issuer_key: base64url(43).length(43),
  epoch: z.int().nonnegative().refine((value) => !Object.is(value, -0)).optional(), policy: digest.optional(),
  nonce: z.string().regex(/^[a-f0-9]{32}$/u), record_ids: uniqueIds(usableText(recordId), 100),
}).refine(({ epoch, policy }) => (epoch === undefined) === (policy === undefined))
const exchangeScope = z.strictObject({ issuer: usableText(text(256)), issuer_key: base64url(43).length(43),
  record_ids: uniqueIds(usableText(recordId), 100) })
const claim = z.strictObject({ record_id: usableText(recordId), revision })
const claims = z.array(claim).min(1).max(100)
const conflictReport = z.strictObject({ claims, checkpoints: z.tuple([envelope, envelope]) })
const evidencePage = exchangeScope.extend({ claims }).refine(({ record_ids, claims }) =>
  new Set(claims.map(({ record_id }) => record_id)).size === claims.length && claims.every(({ record_id }) => record_ids.includes(record_id)))
const conflictPage = exchangeScope.extend({ reports: z.array(conflictReport).min(1).max(100) })
  .refine(({ reports }) => reports.reduce((count, report) => count + report.claims.length, 0) <= 100)
const acceptedResult = z.strictObject({ accepted: z.int().nonnegative() })
const tokenSchema = z.string().max(4096).regex(/^[A-Za-z0-9._~+/-]+=*$/u)
const identityName = usableText(text(256))
const readerSchema = z.array(z.strictObject({ token: tokenSchema, principal: identityName,
  bundleRecordIds: z.array(usableText(recordId)).refine((ids) => ids.length === new Set(ids).size).optional(),
  historyRecordIds: z.array(usableText(recordId)).refine((ids) => ids.length === new Set(ids).size).optional(),
  pagedHistoryRecordIds: z.array(usableText(recordId)).refine((ids) => ids.length === new Set(ids).size).optional(),
}).refine(({ pagedHistoryRecordIds, historyRecordIds }) => !pagedHistoryRecordIds || pagedHistoryRecordIds.every((id) => historyRecordIds?.includes(id)))
  .refine(({ historyRecordIds, bundleRecordIds }) => !historyRecordIds || historyRecordIds.every((id) => bundleRecordIds?.includes(id)))).min(1)
const portSchema = z.int().min(0).max(65535)

class RequestError extends Error {
  constructor(status, code) {
    super(code)
    this.status = status
  }
}

function authorizationDigest(value) {
  return createHash('sha256').update(value).digest()
}

function grant(token, context = Object.freeze({})) {
  return { bearer: authorizationDigest(`Bearer ${token}`), context }
}

function authorize(request, grants) {
  const headers = request.headersDistinct.authorization
  if (headers?.length !== 1) throw new RequestError(401, 'unauthorized')
  const presented = authorizationDigest(headers[0])
  let context
  for (const candidate of grants) {
    if (timingSafeEqual(presented, candidate.bearer)) context = candidate.context
  }
  if (!context) throw new RequestError(401, 'unauthorized')
  return context
}

async function readJson(request, schema, limit) {
  const { 'content-type': contentType, 'content-encoding': encoding, 'content-length': length } = request.headers
  if (!/^application\/json(?:\s*;\s*charset=(?:utf-8|"utf-8"))?$/iu.test(contentType ?? '') || (encoding && encoding !== 'identity')) {
    throw new RequestError(415, 'unsupported_media_type')
  }
  if (Number(length) > limit) throw new RequestError(413, 'request_too_large')
  const chunks = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > limit) throw new RequestError(413, 'request_too_large')
    chunks.push(chunk)
  }
  try {
    return schema.parse(JSON.parse(utf8.decode(Buffer.concat(chunks, size))))
  } catch {
    throw new RequestError(400, 'invalid_request')
  }
}

function sendJson(response, status, body) {
  if (response.destroyed || response.writableEnded) return
  const data = JSON.stringify(body)
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    ...(status >= 400 ? { Connection: 'close' } : {}), ...(status === 405 ? { Allow: 'POST' } : {}),
    ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}) }).end(data)
}

async function serve(request, response, routes) {
  try {
    const route = routes.get(request.url)
    if (!route) throw new RequestError(404, 'not_found')
    const context = authorize(request, route.grants)
    if (request.method !== 'POST') throw new RequestError(405, 'method_not_allowed')
    const input = await readJson(request, route.input, route.limit ?? maxRequestBytes)
    if (response.destroyed || response.writableEnded) return
    const result = await route.run(input, context)
    if (!response.destroyed && !response.writableEnded) sendJson(response, 200, route.output.parse(result))
  } catch (error) {
    if (error instanceof RequestError) sendJson(response, error.status, { error: error.message })
    else sendJson(response, 503, { error: 'service_unavailable' })
  }
}

async function openService(port, routes) {
  const server = createServer({ headersTimeout: 5_000, requestTimeout, connectionsCheckingInterval: 1_000 }, (request, response) => {
    const timer = setTimeout(() => sendJson(response, 408, { error: 'request_timeout' }), requestTimeout)
    const clear = () => clearTimeout(timer)
    response.once('close', clear).once('finish', clear)
    void serve(request, response, routes)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject).listen(portSchema.parse(port), '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  let closing
  return { endpoint: `http://127.0.0.1:${server.address().port}`, close() {
    closing ??= new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
      server.closeAllConnections()
    })
    return closing
  } }
}

export async function openSignedIssuerService(receiver, { port = 0, issuer, readers } = {}) {
  const configured = readerSchema.parse(readers)
  if (new Set(configured.map(({ token }) => token)).size !== configured.length ||
    new Set(configured.map(({ principal }) => principal)).size !== configured.length) {
    throw new TypeError('Provide one distinct token per distinct issuer principal.')
  }
  if (configured.some(({ bundleRecordIds }) => bundleRecordIds?.length)) identityName.parse(issuer)
  const grants = configured.map(({ token, principal, bundleRecordIds, historyRecordIds, pagedHistoryRecordIds }) => grant(token,
    Object.freeze({ authorization: Object.freeze({ principal }), bundleRecordIds: new Set(bundleRecordIds),
      historyRecordIds: new Set(historyRecordIds), pagedHistoryRecordIds: new Set(pagedHistoryRecordIds) })))
  return openService(port, new Map([
    ['/check', { grants, input: checkRequest, output: checkResult,
      run: ({ record_ids }) => receiver.checkDerivedExports(record_ids, { reportDeferred: true }) }],
    ['/watch', { grants, input: watchRequest, output: watchResult,
      run: (input, { authorization }) => receiver.watchDerivedExportChanges(input, authorization) }],
    ['/changes', { grants, input: changesRequest, output: changesResult,
      run: (input, { authorization }) => receiver.readDerivedExportChanges(input, authorization) }],
    ['/history', { grants, input: historyRequest, output: z.strictObject({ histories: z.array(envelope).max(16).nullable() }),
      async run({ records }, { historyRecordIds, pagedHistoryRecordIds }) {
        if (!records.every(({ record_id }) => historyRecordIds.has(record_id))) return { histories: null }
        const histories = await receiver.readPublishedHistories(issuer, records)
        if (histories?.some(({ payload }, i) => !pagedHistoryRecordIds.has(records[i].record_id) &&
          JSON.parse(Buffer.from(payload, 'base64url')).version !== 1)) return { histories: null }
        return { histories }
      } }],
    ['/history-pages', { grants, input: pageRequest, output: z.strictObject({ pages: z.array(historyPage).max(100).nullable() }),
      async run({ records }, { pagedHistoryRecordIds }) {
        if (!records.every(({ record_id }) => pagedHistoryRecordIds.has(record_id))) return { pages: null }
        return { pages: await receiver.readPublishedHistoryPages(issuer, records) }
      } }],
    ['/bundle', { grants, input: bundleRequest, output: bundleResult,
      async run({ record_id, after_revision }, { bundleRecordIds }) {
        if (!bundleRecordIds.has(record_id)) return { bundle: null }
        let retry_after_ms
        const bundle = await receiver.readPublishedBundle(issuer, record_id, after_revision, {
          onDeferred: (value) => { retry_after_ms = value },
        })
        return { bundle, ...(bundle === null && retry_after_ms ? { retry_after_ms } : {}) }
      } }],
  ]))
}

export async function openRevisionWitnessService(witness, { port = 0, readToken, checkpointToken, exchangeToken } = {}) {
  const readers = [grant(tokenSchema.parse(readToken))]
  const writers = [grant(tokenSchema.parse(checkpointToken))]
  if (timingSafeEqual(readers[0].bearer, writers[0].bearer)) {
    throw new TypeError('Provide distinct witness read and checkpoint tokens.')
  }
  const routes = new Map()
  if (exchangeToken !== undefined) {
    const exchange = grant(tokenSchema.parse(exchangeToken))
    if ([...readers, ...writers].some(({ bearer }) => timingSafeEqual(bearer, exchange.bearer))) {
      throw new TypeError('Provide a separate witness exchange token.')
    }
    readers.push(exchange)
    const guards = [exchange]
    routes.set('/evidence', { grants: guards, input: exchangeScope.extend(claim.shape), output: z.array(envelope).max(2),
      run: (input) => witness.evidence(input) })
    routes.set('/evidence-batch', { grants: guards, input: evidencePage, limit: maxExchangeBytes,
      output: z.strictObject({ processed: z.int().min(1).max(100), checkpoints: z.array(envelope).max(200) }),
      run: (input) => witness.evidenceBatch(input) })
    routes.set('/conflict-batch', { grants: guards, input: conflictPage, limit: maxExchangeBytes,
      output: z.strictObject({ accepted: z.array(z.int().nonnegative().nullable()).max(100) }),
      run: (input) => ({ accepted: witness.reportConflicts(input) }) })
    routes.set('/conflict', { grants: guards, input: exchangeScope.extend(conflictReport.shape),
      output: acceptedResult, limit: maxExchangeBytes,
      run(input) {
        try {
          return { accepted: witness.reportConflict(input) }
        } catch (error) {
          if (error instanceof TypeError) throw new RequestError(400, 'invalid_conflict')
          throw error
        }
      } })
  }
  return openService(port, new Map([
    ...routes,
    ['/check', { grants: readers, input: witnessRequest, output: envelope, run: (input) => witness.check(input) }],
    ['/checkpoint', { grants: writers, input: envelope, output: acceptedResult, limit: maxCheckpointBytes,
      async run(input) {
        try {
          return { accepted: await witness.accept(input) }
        } catch (error) {
          if (error instanceof TypeError) throw new RequestError(400, 'invalid_checkpoint')
          throw error
        }
      } }],
  ]))
}
