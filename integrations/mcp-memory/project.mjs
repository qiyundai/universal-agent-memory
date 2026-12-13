import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { graphLimitsFromEnv, KnowledgeGraphManager } from '@modelcontextprotocol/server-memory/dist/index.js'
import { priorMarkdownFingerprint, readReceiverRequest, receiveSignedCopies } from '../../scripts/portable-signed-interop-receiver.mjs'
import { withMarkdownHistory } from './plain.mjs'

const entityType = 'uam.signed-copy.v1'
const marker = 'UAM/1 '
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function requireValid(condition) {
  if (!condition) throw new TypeError('Invalid memory projection configuration or graph.')
}

async function regularFile(path, optional = false) {
  requireValid(isAbsolute(path))
  try {
    const info = await lstat(path)
    requireValid(info.isFile() && info.nlink === 1)
    return await realpath(path)
  } catch (error) {
    if (!optional || error.code !== 'ENOENT') throw error
    return join(await realpath(dirname(path)), basename(path))
  }
}

function replaceCopies(graph, prefix, records, removeOnly) {
  const wanted = new Map(records.map(({ id, revision, title, markdown }) =>
    [prefix + digest(id), marker + JSON.stringify({ revision, title, markdown })]))
  const seen = new Set()
  let changes = 0
  for (const node of graph.entities) {
    if (!node.name.startsWith(prefix)) continue
    requireValid(node.entityType === entityType && !seen.has(node.name))
    seen.add(node.name)
    const value = wanted.get(node.name)
    wanted.delete(node.name)
    const managed = node.observations.filter((text) => text.startsWith(marker))
    if (!managed.length && (removeOnly || !value)) continue
    if (managed.length === 1 && managed[0] === value) continue
    node.observations = node.observations.filter((text) => !text.startsWith(marker))
    if (value && !removeOnly) node.observations.push(value)
    changes++
  }
  if (removeOnly) return changes
  for (const [name, value] of wanted) graph.entities.push({ name, entityType, observations: [value] })
  return changes + wanted.size
}

export async function updateGraph(manager, prefix, records) {
  const result = await saveChanges(manager, (graph, removeOnly) => ({
    changed: replaceCopies(graph, prefix, records, removeOnly),
  }))
  return result.changed
}

export async function saveChanges(manager, replace) {
  return manager.withLock(async () => {
    const apply = async (removeOnly) => {
      await regularFile(manager.memoryFilePath, true)
      const { graph, unreadable, size, mode } = await manager.loadGraphWithUnreadable()
      requireValid(unreadable.length === 0)
      const changes = replace(graph, removeOnly)
      if (changes.changed) await manager.saveGraph(graph, unreadable, size, mode)
      return changes
    }
    try {
      return await apply(false)
    } catch (error) {
      await apply(true)
      throw error
    }
  })
}

export async function openProjection({ graphFile, storeRoot, request: input, plainType, portableText = false,
  priorImports = [], issuerHistory = false }) {
  requireValid(typeof issuerHistory === 'boolean' && (!issuerHistory || plainType !== undefined))
  requireValid(typeof portableText === 'boolean' && (!portableText || plainType !== undefined))
  requireValid(plainType === undefined || (typeof plainType === 'string' && plainType.length <= 128 &&
    plainType.trim().length > 0 && plainType !== entityType && plainType.isWellFormed()))
  const request = structuredClone(input)
  requireValid(isAbsolute(storeRoot) && graphFile.endsWith('.jsonl') && request?.api_version === 1 &&
    request.operation === 'recall' && request.issuer?.pull === true && !Object.hasOwn(request, 'bundle') &&
    Array.isArray(request.record_ids) && request.record_ids.length <= 100 &&
    request.record_ids.every((id) => typeof id === 'string' && id.trim() && id.length <= 128) &&
    new Set(request.record_ids).size === request.record_ids.length)
  const root = await realpath(storeRoot)
  const file = await regularFile(request.file)
  request.file = file
  const segment = relative(root, file)
  requireValid(!isAbsolute(segment) && segment !== '..' && !segment.startsWith('..' + sep))
  const path = await regularFile(graphFile, true)
  const state = await regularFile(path + '.uam.sqlite', true)
  requireValid(file !== path && file !== state)
  const { name, public_key, endpoint } = request.issuer
  requireValid([name, public_key, endpoint, request.issuer.bearer].every((item) => typeof item === 'string' && item.trim()) &&
    Array.isArray(request.publishers) && (request.revision_witness || request.revision_witnesses))
  requireValid(Array.isArray(priorImports) && priorImports.length <= 100 && (!priorImports.length || plainType))
  const history = []
  for (const path of priorImports) {
    const archive = await readReceiverRequest(createReadStream(await regularFile(path)))
    history.push(priorMarkdownFingerprint(archive.bundle ?? archive, request.issuer, portableText))
  }
  const identity = digest([file, name, public_key, endpoint, ...(plainType ? [plainType] : []),
    ...(portableText ? ['portable-text-v1'] : [])])
  const prefix = 'uam:' + digest([name, public_key]) + ':'
  const manager = new KnowledgeGraphManager(path, { timeoutMs: 5000 }, graphLimitsFromEnv())
  const db = new DatabaseSync(state)
  try {
    db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS projection (slot INTEGER PRIMARY KEY CHECK(slot = 1), identity TEXT NOT NULL) STRICT`)
    const slot = db.prepare('SELECT identity FROM projection WHERE slot = 1')
    if (!slot.get()) db.prepare('INSERT OR IGNORE INTO projection VALUES (1, ?)').run(identity)
    requireValid(slot.get()?.identity === identity)
  } catch (error) {
    db.close()
    throw error
  }

  const pendingPages = new Map()
  async function withPlainCopies(apply, prior = []) {
    requireValid(plainType && db.isOpen && await regularFile(state) === state)
    return withMarkdownHistory(state, identity, plainType, async (onStoredDigests, issuerCache) => {
      if (issuerCache) issuerCache.pendingPages = pendingPages
      const result = await receiveSignedCopies(request, root, { onStoredDigests, portableText, history: issuerCache })
      if (prior.length) {
        requireValid(result.complete && result.records.length === request.record_ids.length)
        const revisions = new Map(result.records.map(({ id, revision }) => [id, revision]))
        requireValid(prior.every(({ id, revision }) => revisions.get(id) > revision))
        onStoredDigests(prior)
      }
      return result
    }, apply, { portableText, issuerHistory })
  }

  async function readCurrent(read) {
    const { changes } = await withPlainCopies(async (_, resolve, result) => {
      requireValid(result.complete && result.records.length === request.record_ids.length)
      requireValid(await regularFile(path) === path)
      const { graph, unreadable } = await manager.loadGraphWithUnreadable()
      requireValid(!unreadable.length)
      return read(graph, resolve, result.records.length)
    }, history)
    return changes
  }

  async function refresh() {
    if (plainType) {
      const { result, changes } = await withPlainCopies((replace) => saveChanges(manager, replace))
      return { complete: result.complete && !changes.ambiguous, available: result.records.length,
        withheld: request.record_ids.length - result.records.length, ...changes }
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      const { records, complete } = await receiveSignedCopies(request, root)
      const changed = await updateGraph(manager, prefix, records)
      db.exec('COMMIT')
      return { complete, available: records.length, withheld: request.record_ids.length - records.length, changed }
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK')
    }
  }
  function close() {
    pendingPages.clear()
    db.close()
  }
  return { refresh, readCurrent, close }
}

async function main() {
  const { values } = parseArgs({ options: {
    graph: { type: 'string' }, 'store-root': { type: 'string' }, 'interval-ms': { type: 'string' },
    'issuer-history': { type: 'boolean' },
    'follow-plain-type': { type: 'string' }, 'portable-text': { type: 'boolean' },
  } })
  const interval = Number(values['interval-ms'] ?? 0)
  requireValid(values['interval-ms'] === undefined || (Number.isSafeInteger(interval) && interval >= 1000 && interval <= 86_400_000))
  const projection = await openProjection({ graphFile: values.graph, storeRoot: values['store-root'],
    issuerHistory: values['issuer-history'], plainType: values['follow-plain-type'], portableText: values['portable-text'], request: await readReceiverRequest() })
  try {
    do {
      const result = await projection.refresh().catch(() => ({ complete: false, error: 'refresh_failed' }))
      console.log(JSON.stringify(result))
      if (!interval) {
        if (!result.complete || result.withheld) process.exitCode = 2
        return
      }
      await delay(interval)
    } while (true)
  } finally {
    projection.close()
  }
}

if (import.meta.main) {
  process.umask(0o077)
  await main().catch(() => {
    console.error('Cannot start memory projection. Check the graph, store root and signed recall request.')
    process.exitCode = 1
  })
}
