import { randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'

const maxRecords = 100
const activeStatuses = new Set(['active', 'approved'])
const receiverSchema = `
  CREATE TABLE IF NOT EXISTS receiver_source (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    endpoint TEXT NOT NULL,
    space_id TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_records (
    id TEXT PRIMARY KEY NOT NULL,
    path TEXT NOT NULL,
    title TEXT NOT NULL,
    markdown TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    status TEXT NOT NULL CHECK(status IN ('active', 'approved'))
  ) STRICT;
`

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

  #database(action) {
    mkdirSync(dirname(this.#file), { recursive: true })
    try {
      closeSync(openSync(this.#file, 'wx', 0o600))
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    const db = new DatabaseSync(this.#file)
    try {
      db.exec('PRAGMA busy_timeout = 5000')
      db.exec(receiverSchema)
      const source = db.prepare('SELECT endpoint, space_id FROM receiver_source WHERE singleton = 1')
      if (!source.get()) {
        db.prepare('INSERT INTO receiver_source VALUES (1, ?, ?) ON CONFLICT(singleton) DO NOTHING')
          .run(this.#endpoint, this.#spaceId)
      }
      const binding = source.get()
      if (binding?.endpoint !== this.#endpoint || binding.space_id !== this.#spaceId) {
        throw new Error('The receiver file belongs to a different source or has invalid metadata.')
      }
      return action(db)
    } finally {
      db.close()
    }
  }

  #select(db, ids) {
    const filter = ids ? `WHERE id IN (${ids.map(() => '?').join(', ')})` : ''
    const rows = db.prepare(`SELECT id, path, title, markdown, revision, status FROM receiver_records ${filter} ORDER BY id`)
      .all(...(ids ?? []))
    const records = new Map()
    for (const row of rows) {
      const record = readRecord({ ...row, space_id: this.#spaceId }, row.id, this.#spaceId)
      if (!record) throw new Error('The receiver file contains invalid records.')
      records.set(record.id, record)
    }
    return records
  }

  #admittedRecords(candidates, changed) {
    if (!candidates.length) return new Map()
    const ids = candidates.map(({ id }) => id)
    return this.#database((db) => {
      if (!changed.length) return this.#select(db, ids)
      const save = db.prepare(`
        INSERT INTO receiver_records (id, path, title, markdown, revision, status) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          path = excluded.path, title = excluded.title, markdown = excluded.markdown,
          revision = excluded.revision, status = excluded.status
        WHERE excluded.revision > receiver_records.revision
      `)
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const { id, path, title, markdown, revision, status } of changed) {
          save.run(id, path, title, markdown, revision, status)
        }
        const admitted = this.#select(db, ids)
        db.exec('COMMIT')
        return admitted
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    })
  }

  async #check(args) {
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
        body: JSON.stringify({
          jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'check_memory_revisions', arguments: args },
        }),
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
    const ids = recordIdsForRequest(recordIds)
    const records = []
    const unavailable = []
    if (!ids.length) return { records, unavailable }
    const local = this.#database((db) => this.#select(db, ids))
    const eligible = ids.filter((id) => importMissing || local.has(id))
    for (const id of ids) {
      if (!importMissing && !local.has(id)) unavailable.push({ record_id: id, reason: 'not_imported' })
    }
    if (!eligible.length) return { records, unavailable }

    const knownRevisions = importMissing ? [] : eligible.map((id) => ({ record_id: id, revision: local.get(id).revision }))
    const status = await this.#check({ space_id: this.#spaceId, record_ids: eligible, known_revisions: knownRevisions })
    const revisions = checkedRevisions(status.payload, eligible)
    if (!revisions) {
      for (const id of eligible) unavailable.push({ record_id: id, reason: status.reason ?? 'invalid_source_response' })
      return { records, unavailable }
    }

    const candidates = []
    const changed = []
    for (const id of eligible) {
      const current = revisions.get(id)
      const copy = local.get(id)
      if (current.status === 'unavailable') {
        unavailable.push({ record_id: id, reason: 'source_unavailable' })
      } else if (copy && copy.revision > current.revision) {
        unavailable.push({ record_id: id, reason: 'source_rollback' })
      } else {
        const sameRevision = copy?.revision === current.revision
        const metadataOnly = sameRevision && !importMissing
        const record = metadataOnly ? copy : readRecord(current.record, id, this.#spaceId)
        if ((metadataOnly && current.record !== undefined) || !record || record.revision !== current.revision ||
          (sameRevision && !isDeepStrictEqual(copy, record))) {
          unavailable.push({ record_id: id, reason: 'invalid_source_response' })
          continue
        }
        if (!sameRevision) changed.push(record)
        candidates.push(record)
      }
    }
    const admitted = this.#admittedRecords(candidates, changed)
    for (const candidate of candidates) {
      const checked = admitted.get(candidate.id)
      if (isDeepStrictEqual(checked, candidate)) {
        records.push(checked)
      } else {
        const reason = checked?.revision > candidate.revision ? 'superseded_during_recall' : 'invalid_source_response'
        unavailable.push({ record_id: candidate.id, reason })
      }
    }
    return { records, unavailable }
  }

  importRecords(recordIds) {
    return this.#serial(() => this.#recall(recordIds, true))
  }

  recall(recordIds) {
    return this.#serial(() => this.#recall(recordIds, false))
  }

  snapshot() {
    return this.#serial(() => this.#database((db) => ({
      endpoint: this.#endpoint,
      space_id: this.#spaceId,
      records: [...this.#select(db).values()],
    })))
  }
}
