import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

const maxRecords = 100
const activeStatuses = new Set(['active', 'approved'])
const inactiveStatuses = new Set(['archived', 'superseded', 'proposed'])

function validRevision(value) {
  return Number.isSafeInteger(value) && value > 0
}

function recordIdsForRequest(recordIds) {
  if (!Array.isArray(recordIds) || recordIds.some((id) => typeof id !== 'string' || !id)) {
    throw new TypeError('Provide record IDs as an array of nonempty strings.')
  }
  const ids = [...new Set(recordIds)]
  if (ids.length > maxRecords) throw new RangeError(`Request at most ${maxRecords} records at a time.`)
  return ids
}

function readRecord(value, id, spaceId) {
  if (!value || typeof value.id !== 'string' || !value.id || value.id !== id || value.space_id !== spaceId ||
    typeof value.path !== 'string' || typeof value.title !== 'string' || typeof value.markdown !== 'string' ||
    !validRevision(value.revision) || !activeStatuses.has(value.status)) return undefined
  const { space_id, path, title, markdown, revision, status } = value
  return { id, space_id, path, title, markdown, revision, status }
}

function responseEnvelope(body, contentType, id) {
  if (!contentType.includes('text/event-stream')) return JSON.parse(body)
  for (const event of body.split(/\r?\n\r?\n/gu)) {
    const data = event.split(/\r?\n/gu).filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /u, '')).join('\n')
    if (!data) continue
    const envelope = JSON.parse(data)
    if (envelope?.id === id) return envelope
  }
}

function checkedRevisions(value, ids) {
  if (!Array.isArray(value?.records) || value.records.length !== ids.length) return undefined
  const requested = new Set(ids)
  const checked = new Map()
  for (const row of value.records) {
    if (!row || !requested.has(row.record_id) || checked.has(row.record_id)) return undefined
    if (row.status === 'available' && !validRevision(row.revision)) return undefined
    if (row.status !== 'available' && row.status !== 'unavailable') return undefined
    checked.set(row.record_id, row)
  }
  return checked
}

export class PortableReceiver {
  #file
  #endpoint
  #spaceId
  #token
  #fetch
  #queue = Promise.resolve()

  constructor({ file, endpoint, spaceId, token, fetch: fetchImpl = globalThis.fetch }) {
    const url = new URL(endpoint)
    const loopback = new Set(['localhost', '127.0.0.1', '[::1]'])
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback.has(url.hostname))) ||
      url.username || url.password || url.search || url.hash) {
      throw new TypeError('Use an HTTPS or loopback HTTP endpoint with a separate bearer credential.')
    }
    if (typeof spaceId !== 'string' || !spaceId || typeof token !== 'string' || !token) {
      throw new TypeError('Provide the source space and bearer credential.')
    }
    this.#file = resolve(file)
    this.#endpoint = url.href
    this.#spaceId = spaceId
    this.#token = token
    this.#fetch = fetchImpl
  }

  #serial(action) {
    const result = this.#queue.then(action)
    this.#queue = result.then(() => undefined, () => undefined)
    return result
  }

  async #load() {
    let buffer
    try {
      buffer = await readFile(this.#file, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return new Map()
      throw error
    }
    const state = JSON.parse(buffer)
    if (state?.endpoint !== this.#endpoint || state.space_id !== this.#spaceId || !Array.isArray(state.records)) {
      throw new Error('The receiver file belongs to a different source or has invalid metadata.')
    }
    const records = new Map()
    for (const row of state.records) {
      const record = readRecord(row, row?.id, this.#spaceId)
      if (!record || records.has(record.id)) throw new Error('The receiver file contains invalid records.')
      records.set(record.id, record)
    }
    return records
  }

  #state(records) {
    return { endpoint: this.#endpoint, space_id: this.#spaceId, records: [...records.values()] }
  }

  async #save(records) {
    const directory = dirname(this.#file)
    const temporary = join(directory, `.${basename(this.#file)}.${randomUUID()}.tmp`)
    await mkdir(directory, { recursive: true })
    try {
      await writeFile(temporary, `${JSON.stringify(this.#state(records), null, 2)}\n`, { flag: 'wx', mode: 0o600 })
      await rename(temporary, this.#file)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
  }

  async #call(name, args) {
    const id = randomUUID()
    let response
    let body
    try {
      response = await this.#fetch(this.#endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: {
          Authorization: `Bearer ${this.#token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
      })
      if (!response.ok) return { reason: 'source_unavailable' }
      body = await response.text()
    } catch {
      return { reason: 'source_unavailable' }
    }
    try {
      const envelope = responseEnvelope(body, response.headers.get('content-type') ?? '', id)
      if (envelope?.jsonrpc !== '2.0' || envelope.id !== id) return { reason: 'invalid_source_response' }
      if (envelope.error || envelope.result?.isError) return { reason: 'source_unavailable' }
      if (!envelope.result?.structuredContent) return { reason: 'invalid_source_response' }
      return { payload: envelope.result.structuredContent }
    } catch {
      return { reason: 'invalid_source_response' }
    }
  }

  async #recall(recordIds, importMissing) {
    const local = await this.#load()
    const ids = recordIdsForRequest(recordIds)
    const records = []
    const unavailable = []
    const eligible = ids.filter((id) => importMissing || local.has(id))
    for (const id of ids) {
      if (!importMissing && !local.has(id)) unavailable.push({ record_id: id, reason: 'not_imported' })
    }
    if (!eligible.length) return { records, unavailable }

    const status = await this.#call('check_memory_revisions', { space_id: this.#spaceId, record_ids: eligible })
    const revisions = checkedRevisions(status.payload, eligible)
    if (!revisions) {
      for (const id of eligible) unavailable.push({ record_id: id, reason: status.reason ?? 'invalid_source_response' })
      return { records, unavailable }
    }

    let changed = false
    for (const id of eligible) {
      const current = revisions.get(id)
      const copy = local.get(id)
      if (current.status === 'unavailable') {
        unavailable.push({ record_id: id, reason: 'source_unavailable' })
      } else if (copy && copy.revision > current.revision) {
        unavailable.push({ record_id: id, reason: 'source_rollback' })
      } else if (copy && copy.revision === current.revision) {
        records.push(copy)
      } else {
        const source = await this.#call('read_memory', { record_id: id })
        const record = readRecord(source.payload, id, this.#spaceId)
        if (!record || record.revision < current.revision) {
          const inactive = source.payload?.id === id && source.payload.space_id === this.#spaceId &&
            inactiveStatuses.has(source.payload.status)
          unavailable.push({ record_id: id, reason: source.reason ?? (inactive ? 'source_unavailable' : 'invalid_source_response') })
          continue
        }
        local.set(id, record)
        records.push(record)
        changed = true
      }
    }
    if (changed) await this.#save(local)
    return { records, unavailable }
  }

  importRecords(recordIds) {
    return this.#serial(() => this.#recall(recordIds, true))
  }

  recall(recordIds) {
    return this.#serial(() => this.#recall(recordIds, false))
  }

  snapshot() {
    return this.#serial(async () => this.#state(await this.#load()))
  }
}
