import { createReadStream } from 'node:fs'
import { isAbsolute } from 'node:path'
import { parseArgs } from 'node:util'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { SearchNodesQuerySchema } from '@modelcontextprotocol/server-memory/dist/index.js'
import { z } from 'zod'
import { readReceiverRequest } from '../../scripts/portable-signed-interop-receiver.mjs'
import { openProjection } from './project.mjs'

class MissingCoverage extends Error {
  constructor() {
    super('Missing a recognized copy for the selection. Check the graph, type and signed import history.')
  }
}

function gatherCandidates(entities, resolve, matches, requiredSources, verifiedOnly) {
  const covered = new Map()
  const aliases = new Set()
  const candidates = []
  for (const node of entities) {
    const { name, entityType } = node
    const metadata = matches(name) || matches(entityType)
    const approved = new Map()
    const local = []
    for (const text of node.observations) {
      const copy = resolve(node, text)
      if (!copy) {
        if (!verifiedOnly && !text.startsWith('UAM/withheld/')) local.push(text)
        continue
      }
      if (copy.ambiguous) continue
      if (!text.startsWith('UAM/withheld/') && matches(text)) aliases.add(copy.owner)
      if (copy.current) {
        approved.set(copy.owner, copy.current)
        covered.set(copy.owner, copy.signedText)
      }
    }
    if (!verifiedOnly && (approved.size || metadata || local.some(matches))) {
      candidates.push({ name, entityType, metadata, approved, local })
    }
  }
  if (covered.size < requiredSources) throw new MissingCoverage()
  if (verifiedOnly) {
    for (const [owner, text] of covered) {
      candidates.push({ name: 'verified:' + owner, entityType: 'Verified reference', metadata: false,
        approved: new Map([[owner, text]]), local: [] })
    }
  }
  return { candidates, aliases }
}

function orderMatches({ candidates, aliases }, matches) {
  const direct = []
  const redirected = []
  const other = []
  for (const { name, entityType, metadata, approved, local } of candidates) {
    const current = []
    const prior = []
    const rest = []
    for (const [owner, text] of approved) {
      if (matches(text)) current.push({ owner, text })
      else if (aliases.has(owner)) prior.push({ owner, text })
      else rest.push(text)
    }
    const hits = local.filter(matches)
    if (!current.length && !prior.length && !hits.length && !metadata) continue
    const row = { name, entityType, copies: [...current, ...prior],
      local: [...hits, ...rest, ...local.filter((text) => !matches(text))] }
    if (current.length) direct.push(row)
    else if (prior.length) redirected.push(row)
    else other.push(row)
  }
  return [...direct, ...redirected, ...other]
}

function preferDistinctSources(rows, observationLimit) {
  const seen = new Set()
  const distinct = []
  const repeated = []
  const locals = []
  for (const { name, entityType, copies, local } of rows) {
    const fresh = copies.filter(({ owner }) => !seen.has(owner))
    const ordered = [...fresh, ...copies.filter(({ owner }) => seen.has(owner))]
    const observations = [...ordered.map(({ text }) => text), ...local]
    const entity = { name, entityType, observations: observations.slice(0, observationLimit) }
    if (observationLimit !== undefined) entity.observationCount = observations.length
    for (const { owner } of ordered.slice(0, observationLimit)) seen.add(owner)
    if (fresh.length) distinct.push(entity)
    else if (copies.length) repeated.push(entity)
    else locals.push(entity)
  }
  return [...distinct, ...repeated, ...locals]
}

export function searchCurrent(graph, resolve, { query, limit, observationLimit, verifiedOnly = false }, requiredSources = 0) {
  const needle = query.toLowerCase()
  const matches = (text) => text.toLowerCase().includes(needle)
  const candidates = gatherCandidates(graph.entities, resolve, matches, requiredSources, verifiedOnly)
  const rows = orderMatches(candidates, matches)
  const entities = preferDistinctSources(rows, observationLimit).slice(0, limit)
  if (verifiedOnly) return { entities, relations: [] }
  const names = new Set(entities.map((entity) => entity.name))
  const relations = graph.relations.filter(({ from, to }) => names.has(from) || names.has(to))
    .map(({ from, to, relationType }) => ({ from, to, relationType }))
  return { entities, relations }
}

function createSearchServer(search, verifiedOnly) {
  const server = new McpServer({ name: 'uam-memory-search', version: '1.0.0' })
  server.registerTool('search_nodes', {
    description: verifiedOnly
      ? 'Search current verified references only. Known prior wording can match. Unknown or expired notes may have no match.'
      : 'Search the local graph. Current copies rank first. Matches on known earlier text can return the corrected wording. Other local notes can be unverified.',
    inputSchema: {
      query: SearchNodesQuerySchema,
      limit: z.number().int().positive().optional(),
      observationLimit: z.number().int().nonnegative().optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  }, async (options) => {
    try {
      const graph = await search(options)
      return { content: [{ type: 'text', text: JSON.stringify(graph) }], structuredContent: graph }
    } catch (error) {
      const text = error instanceof MissingCoverage ? error.message : 'Current memory could not be verified.'
      return { isError: true, content: [{ type: 'text', text }] }
    }
  })
  return server
}

function cap(value) {
  if (value === undefined) return
  const maximum = Number(value)
  if (!Number.isSafeInteger(maximum) || maximum < 1) throw new TypeError()
  return maximum
}

async function main() {
  const { values } = parseArgs({ options: {
    graph: { type: 'string' }, 'store-root': { type: 'string' }, request: { type: 'string' },
    'issuer-history': { type: 'boolean' }, 'verified-only': { type: 'boolean' },
    'prior-import': { type: 'string', multiple: true, default: [] },
    'max-results': { type: 'string' }, 'max-observations': { type: 'string' },
    'follow-plain-type': { type: 'string' }, 'portable-text': { type: 'boolean' },
  } })
  if (!isAbsolute(values.request) || !values['follow-plain-type']) throw new TypeError()
  const verifiedOnly = values['verified-only'] === true
  const maxResults = cap(values['max-results'])
  const maxObservations = cap(values['max-observations'])
  const request = await readReceiverRequest(createReadStream(values.request))
  if (!request.record_ids?.length) throw new TypeError()
  const projection = await openProjection({ graphFile: values.graph, storeRoot: values['store-root'], request,
    issuerHistory: values['issuer-history'], plainType: values['follow-plain-type'], priorImports: values['prior-import'], portableText: values['portable-text'] })
  let pending = Promise.resolve()
  function search(options) {
    if (maxResults) options.limit = Math.min(options.limit ?? maxResults, maxResults)
    if (maxObservations) options.observationLimit = Math.min(options.observationLimit ?? maxObservations, maxObservations)
    const result = pending.then(() => projection.readCurrent(
      (graph, resolve, count) => searchCurrent(graph, resolve, { ...options, verifiedOnly }, count)))
    pending = result.then(() => {}, () => {})
    return result
  }
  serveStdio(() => createSearchServer(search, verifiedOnly), { onerror: () => { process.exitCode = 1 } })
}

if (import.meta.main) {
  process.umask(0o077)
  await main().catch(() => {
    console.error('Cannot start memory search. Check the graph, store root and private request file.')
    process.exitCode = 1
  })
}
