import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { issuerFingerprint } from './portable-attestations.mjs'
import { PortableDerivations } from './portable-derivations.mjs'
import { collectPublicationChecks, maxPublicationCheckRecords } from './portable-publication-checks.mjs'
import { retryDeadline } from './portable-retry-after.mjs'
import { normalizeRevisionWitnesses } from './portable-witness-agreement.mjs'
import { epochWitnessPolicy } from './portable-witness-epochs.mjs'

const maxRecords = 100
const maxSourceFeedRecords = 256
const maxSourceFeedGroups = 8
const changePageSize = 40
const pipelinePageSize = 160
const deferredBodyBatchSize = 8
const stagedCheckBytes = 192 * 1024
const maxChangePages = 256
const activeStatuses = new Set(['active', 'approved'])
const publicationCheckScope = new AsyncLocalStorage()
const receiverSchema = `
  CREATE TABLE IF NOT EXISTS receiver_source (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    endpoint TEXT NOT NULL,
    space_id TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_source_pacing (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1) REFERENCES receiver_source(singleton),
    retry_at INTEGER NOT NULL CHECK(retry_at BETWEEN 0 AND 9007199254740991)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_records (
    id TEXT PRIMARY KEY NOT NULL,
    path TEXT NOT NULL,
    title TEXT NOT NULL,
    markdown TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    status TEXT NOT NULL CHECK(status IN ('active', 'approved'))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_follow (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    cursor TEXT,
    witness TEXT,
    version INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_hidden (
    id TEXT PRIMARY KEY REFERENCES receiver_records(id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_pending (
    id TEXT PRIMARY KEY REFERENCES receiver_records(id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_staged_page (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    id TEXT NOT NULL,
    base_version INTEGER NOT NULL,
    step INTEGER NOT NULL DEFAULT 0,
    page_json TEXT NOT NULL,
    witness TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_staged_checks (
    record_id TEXT PRIMARY KEY,
    check_json TEXT NOT NULL
  ) STRICT;
`

const searchSchema = `
  CREATE VIRTUAL TABLE receiver_search USING fts5(path, title, markdown, tokenize = 'unicode61');
  INSERT INTO receiver_search(rowid, path, title, markdown)
    SELECT rowid, path, title, markdown FROM receiver_records;
  CREATE TRIGGER receiver_search_insert AFTER INSERT ON receiver_records BEGIN
    INSERT INTO receiver_search(rowid, path, title, markdown) VALUES (new.rowid, new.path, new.title, new.markdown);
  END;
  CREATE TRIGGER receiver_search_update AFTER UPDATE ON receiver_records BEGIN
    DELETE FROM receiver_search WHERE rowid = old.rowid;
    INSERT INTO receiver_search(rowid, path, title, markdown)
      SELECT new.rowid, new.path, new.title, new.markdown
      WHERE NOT EXISTS (SELECT 1 FROM receiver_hidden WHERE id = new.id);
  END;
  CREATE TRIGGER receiver_search_hide AFTER INSERT ON receiver_hidden BEGIN
    DELETE FROM receiver_search WHERE rowid = (SELECT rowid FROM receiver_records WHERE id = new.id);
  END;
  CREATE TRIGGER receiver_search_show AFTER DELETE ON receiver_hidden BEGIN
    INSERT INTO receiver_search(rowid, path, title, markdown)
      SELECT rowid, path, title, markdown FROM receiver_records WHERE id = old.id;
  END;
`

function transaction(db, action) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = action()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function followState(db) {
  return db.prepare('SELECT cursor, witness, version FROM receiver_follow').get()
}

function clearStage(db) {
  db.exec('DELETE FROM receiver_staged_checks; DELETE FROM receiver_staged_page;')
}

function stageIsCurrent(db, stage) {
  return Boolean(db.prepare('SELECT 1 FROM receiver_staged_page WHERE id = ? AND step = ?').get(stage.id, stage.step))
}

function discardStaleStage(db, version) {
  if (db.prepare('SELECT 1 FROM receiver_staged_page WHERE base_version <> ?').get(version)) clearStage(db)
}

function saveCopies(db, records) {
  if (!records.length) return
  const save = db.prepare(`
    INSERT INTO receiver_records (id, path, title, markdown, revision, status) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      path = excluded.path, title = excluded.title, markdown = excluded.markdown,
      revision = excluded.revision, status = excluded.status
    WHERE excluded.revision > receiver_records.revision
  `)
  for (const { id, path, title, markdown, revision, status } of records) {
    save.run(id, path, title, markdown, revision, status)
  }
}

function validRevision(value) {
  return Number.isSafeInteger(value) && value > 0
}

function recordIdsForRequest(recordIds, limit = maxRecords) {
  if (!Array.isArray(recordIds) || recordIds.some((id) => typeof id !== 'string' || !id)) {
    throw new TypeError('Provide record IDs as an array of nonempty strings.')
  }
  const ids = [...new Set(recordIds)]
  if (ids.length > limit) throw new RangeError(`Request at most ${limit} records at a time.`)
  return ids
}

function readRecord(value, id, spaceId) {
  if (!value || typeof value.id !== 'string' || !value.id || value.id !== id || value.space_id !== spaceId ||
    typeof value.path !== 'string' || typeof value.title !== 'string' || typeof value.markdown !== 'string' ||
    !validRevision(value.revision) || !activeStatuses.has(value.status)) return undefined
  const { space_id, path, title, markdown, revision, status } = value
  return { id, space_id, path, title, markdown, revision, status }
}

function publicationBodyDigest({ id, space_id, path, title, markdown, revision, status }) {
  return createHash('sha256').update(JSON.stringify([id, space_id, path, title, markdown, revision, status])).digest('base64url')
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

function validCursor(value) {
  return value === null || (typeof value === 'string' && value.length > 0 && value.length <= 128)
}

function validRevisionWitness(revisions, observed, previous) {
  if (!validCursor(observed)) return false
  return observed !== null || (!previous && ![...revisions.values()].some(({ status }) => status === 'available'))
}

function checkedPage(page, after, through, pageSize = changePageSize, selection) {
  if (!page || !Array.isArray(page.changes) || page.changes.length > pageSize ||
    !validCursor(page.cursor) || !validCursor(page.through) || typeof page.has_more !== 'boolean' ||
    (through !== undefined && page.through !== through)) return undefined
  if (after === undefined) {
    return !page.changes.length && page.cursor === page.through && !page.has_more ? page : undefined
  }
  if (!page.changes.length) {
    if (selection) {
      return !page.has_more && page.cursor === page.through && (after === null || page.cursor !== null) ? page : undefined
    }
    return page.cursor === after && page.through === after && !page.has_more ? page : undefined
  }
  if (!page.cursor || !page.through || page.cursor === after || page.has_more !== (page.cursor !== page.through)) {
    return undefined
  }
  return page.changes.every((entry) => entry && typeof entry.record_id === 'string' && entry.record_id && entry.record_id.length <= 128 &&
    (!selection || selection.has(entry.record_id)) && validRevision(entry.revision)) ? page : undefined
}

function checkedPipeline(value, ids, witness) {
  if (!Array.isArray(value?.deferred_record_ids)) return undefined
  const wanted = new Set(ids)
  const deferred = new Set(value.deferred_record_ids)
  if (deferred.size !== value.deferred_record_ids.length || [...deferred].some((id) => !wanted.has(id))) return undefined
  const checks = checkedRevisions(value, ids.filter((id) => !deferred.has(id)))
  if (!checks || !validRevisionWitness(checks, value.cursor, witness)) return undefined
  return { checks, deferred: [...deferred], witness: value.cursor }
}

function pageIdentity(page) {
  return { changes: page.changes.map(({ record_id, revision }) => ({ record_id, revision })),
    cursor: page.cursor, through: page.through, has_more: page.has_more }
}

function sourceFeedSelection(recordIds) {
  const ids = recordIdsForRequest(recordIds, maxSourceFeedRecords).sort()
  if (!ids.length || ids.some((id) => id.length > 128)) throw new TypeError('Provide a nonempty selection of source record IDs.')
  return ids
}

function checkedSourceGroup(page, { record_ids, after, through }) {
  if (!isDeepStrictEqual(page?.record_ids, record_ids)) return undefined
  if (page.error !== undefined) {
    return page.error === 'cursor_reset_required' && Object.keys(page).length === 2 ? { error: page.error } : undefined
  }
  const checked = checkedPage(page, after, through, changePageSize, new Set(record_ids))
  return checked && { ...pageIdentity(checked), record_ids }
}

function latestChanges(page) {
  const latest = new Map()
  for (const { record_id, revision } of page.changes) {
    latest.set(record_id, Math.max(latest.get(record_id) ?? 0, revision))
  }
  return latest
}

export class PortableReceiver {
  #file
  #endpoint
  #spaceId
  #token
  #fetch
  #paceSource
  #plainSourceGroups = false
  #plainPublicationBodies = false
  #derivations
  #queue = Promise.resolve()

  constructor({ file, endpoint, spaceId, token, fetch: fetchImpl = globalThis.fetch, paceSource = false, publishers = {}, issuers = {} }) {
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
    this.#paceSource = paceSource
    const scopedPublisher = (receiver) => ({
      authority: JSON.stringify([receiver.#endpoint, receiver.#spaceId]),
      captureCopies: (ids) => receiver.#serial(() => receiver.#recall(ids, false, 'capture')),
      check: (ids, witness, reportDeferred) => receiver.#checkDerivedInputs(ids, witness, reportDeferred),
      localRevisions: (ids) => receiver.#database((db) => receiver.#localCopyRevisions(db, ids)),
    })
    if (!publishers || typeof publishers !== 'object' || Array.isArray(publishers)) {
      throw new TypeError('Provide named portable receivers as publishers.')
    }
    const local = scopedPublisher(this)
    const connections = new Map([['default', local]])
    const authorities = new Set([local.authority])
    for (const [name, receiver] of Object.entries(publishers)) {
      if (!name.trim() || name === 'default' || !(receiver instanceof PortableReceiver)) {
        throw new TypeError('Use an additional publisher name and a portable receiver.')
      }
      const connection = scopedPublisher(receiver)
      if (authorities.has(connection.authority)) throw new TypeError('Each publisher space can be configured once.')
      authorities.add(connection.authority)
      connections.set(name, connection)
    }
    if (!issuers || typeof issuers !== 'object' || Array.isArray(issuers)) {
      throw new TypeError('Provide named derived attestation issuers.')
    }
    const trustedIssuers = new Map(Object.entries(issuers).map(([name, issuer]) => {
      if (!name.trim() || !issuer?.publicKey || typeof issuer.check !== 'function') {
        throw new TypeError('Each issuer needs a pinned public key and an authenticated status reader.')
      }
      const fingerprint = issuerFingerprint(issuer.publicKey)
      if (issuer.changes !== undefined && (typeof issuer.changes !== 'function' || !fingerprint)) {
        throw new TypeError('An issuer change reader needs a pinned Ed25519 public key and an authenticated journal reader.')
      }
      if (issuer.watch !== undefined && (typeof issuer.watch !== 'function' || !issuer.changes)) {
        throw new TypeError('Scoped issuer enrollment needs an authenticated enrollment and journal reader.')
      }
      const revisionWitness = issuer.revisionWitness
      if (revisionWitness !== undefined && issuer.revisionWitnesses !== undefined) {
        throw new TypeError('Choose one revision witness policy per issuer.')
      }
      if (revisionWitness !== undefined) {
        const witnessKey = issuerFingerprint(revisionWitness?.publicKey)
        if (!fingerprint || !witnessKey || witnessKey === fingerprint || typeof revisionWitness.check !== 'function') {
          throw new TypeError('A revision witness needs its own pinned Ed25519 key and an authenticated reader.')
        }
      }
      return [name, { publicKey: issuer.publicKey, fingerprint, check: issuer.check.bind(issuer), changes: issuer.changes?.bind(issuer),
        watch: issuer.watch?.bind(issuer), revisionWitness: revisionWitness &&
          { publicKey: revisionWitness.publicKey, check: revisionWitness.check.bind(revisionWitness) },
        revisionWitnesses: issuer.revisionWitnesses === undefined ? undefined :
          epochWitnessPolicy(normalizeRevisionWitnesses(issuer.revisionWitnesses, fingerprint), issuer.revisionWitnesses.epoch) }]
    }))
    this.#derivations = new PortableDerivations({
      database: (action) => this.#database(action),
      write: (action) => this.#database((db) => transaction(db, () => action(db))),
      spaceId,
      publishers: connections,
      localRevisions: (db, ids) => this.#localCopyRevisions(db, ids),
      issuers: trustedIssuers,
    })
  }

  #serial(action) {
    const result = this.#queue.then(action)
    this.#queue = result.then(() => undefined, () => undefined)
    return result
  }

  static coalescePublicationChecks(anchor, signal) {
    const native = (receiver) => receiver instanceof PortableReceiver && #endpoint in receiver &&
      Object.getPrototypeOf(receiver) === PortableReceiver.prototype &&
      receiver.sourceRetryAt === PortableReceiver.prototype.sourceRetryAt
    if (!native(anchor)) return undefined
    const { check, expedite } = collectPublicationChecks(signal,
      (ids, witness, kind, signal) => anchor.#readPublicationCheck(ids, witness, kind, signal))
    const activeProofs = new Set()
    return async (receiver, publish) => {
      if (!native(receiver) || receiver.#endpoint !== anchor.#endpoint ||
        receiver.#spaceId !== anchor.#spaceId || receiver.#token !== anchor.#token || receiver.#file !== anchor.#file ||
        receiver.#paceSource !== anchor.#paceSource || receiver.#fetch !== anchor.#fetch) return publish()
      const { promise, resolve } = Promise.withResolvers()
      const markProof = () => activeProofs.add(promise)
      let result
      try {
        result = await publicationCheckScope.run({ receiver, check, markProof, digestVerifiedIds: new Set() }, publish)
      } finally {
        activeProofs.delete(promise)
        resolve()
      }
      if (!result.size) {
        expedite()
        await Promise.all(activeProofs)
      }
      return result
    }
  }

  #publicationScope(ids, witness) {
    const scope = publicationCheckScope.getStore()
    return scope?.receiver === this && typeof witness === 'string' && validCursor(witness) &&
      ids.length <= maxPublicationCheckRecords ? scope : undefined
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

  #unverified(db, ids) {
    const requested = JSON.stringify(ids)
    return new Set(db.prepare(`
      SELECT id FROM receiver_hidden WHERE id IN (SELECT value FROM json_each(?1))
      UNION SELECT id FROM receiver_pending WHERE id IN (SELECT value FROM json_each(?1))
    `).all(requested).map(({ id }) => id))
  }

  #localCopyRevisions(db, ids) {
    const rows = db.prepare(`SELECT r.id, r.revision, h.id AS hidden FROM receiver_records r
      LEFT JOIN receiver_hidden h ON h.id = r.id
      WHERE r.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids))
    return new Map(rows.map(({ id, revision, hidden }) => [id, hidden ? Infinity : revision]))
  }

  #admittedRecords(candidates, changed, following, witness) {
    if (!candidates.length) return new Map()
    const ids = candidates.map(({ id }) => id)
    return this.#database((db) => transaction(db, () => {
      if (followState(db)?.version !== following?.version) return new Map()
      saveCopies(db, changed)
      const admitted = this.#select(db, ids)
      if (following) {
        const show = db.prepare('DELETE FROM receiver_hidden WHERE id = ?')
        let unhidden = 0
        for (const candidate of candidates) {
          if (isDeepStrictEqual(candidate, admitted.get(candidate.id))) unhidden += Number(show.run(candidate.id).changes)
        }
        if (changed.length || unhidden || witness !== following.witness) {
          db.prepare('UPDATE receiver_follow SET witness = ?, version = version + 1').run(witness)
          clearStage(db)
        }
      }
      return admitted
    }))
  }

  sourceRetryAt() {
    if (!this.#paceSource) return 0
    return this.#database((db) => db.prepare('SELECT retry_at FROM receiver_source_pacing WHERE singleton = 1').get()?.retry_at ?? 0)
  }

  async #call(name, args, signal) {
    if (signal?.aborted) return { reason: 'source_unavailable' }
    const pausedUntil = this.sourceRetryAt()
    if (pausedUntil > Date.now()) return { reason: 'source_unavailable', retryAt: pausedUntil }
    const id = randomUUID()
    const timeout = AbortSignal.timeout(5000)
    let response
    let body
    try {
      response = await this.#fetch(this.#endpoint, {
        method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: {
          Authorization: `Bearer ${this.#token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args },
        }),
      })
    } catch {
      return { reason: 'source_unavailable' }
    }
    if (!response.ok) {
      if (response.status === 413 && name === 'check_memory_revisions') {
        void response.body?.cancel().catch(() => {})
        return { reason: 'source_unavailable', payloadTooLarge: true }
      }
      if (response.status === 429 || response.status === 503) {
        const retryAt = retryDeadline(response.headers.get('retry-after'), Date.now())
        if (this.#paceSource) {
          this.#database((db) => db.prepare(`
            INSERT INTO receiver_source_pacing (singleton, retry_at) VALUES (1, ?)
            ON CONFLICT(singleton) DO UPDATE SET retry_at = excluded.retry_at
            WHERE excluded.retry_at > receiver_source_pacing.retry_at
          `).run(retryAt))
        }
        void response.body?.cancel().catch(() => {})
        return { reason: 'source_unavailable', retryAt }
      }
      return { reason: 'source_unavailable', rejectedArguments: response.status === 400 }
    }
    if (signal?.aborted) {
      void response.body?.cancel().catch(() => {})
      return { reason: 'source_unavailable' }
    }
    try {
      body = await response.text()
    } catch {
      return { reason: 'source_unavailable' }
    }
    try {
      const envelope = responseEnvelope(body, response.headers.get('content-type') ?? '', id)
      if (envelope?.jsonrpc !== '2.0' || envelope.id !== id) return { reason: 'invalid_source_response' }
      if (envelope.error || envelope.result?.isError) {
        const cursorResetRequired = !envelope.error && envelope.result?.isError === true &&
          envelope.result.structuredContent?.code === 'cursor_reset_required'
        const rejectedArguments = envelope.error?.code === -32602
        const toolNotFound = rejectedArguments && envelope.error.message === `Tool ${name} not found`
        const content = envelope.result?.content
        const option = name === 'read_memory_change_groups' ? 'latest_per_record'
          : name === 'check_memory_revisions' ? 'include_body_digests' : undefined
        const strictArgumentRejected = option && !envelope.error && envelope.result?.isError === true &&
          envelope.result.structuredContent === undefined &&
          Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' &&
          content[0].text === `Input validation error: Invalid arguments for tool ${name}: Unrecognized key: "${option}"`
        return { reason: 'source_unavailable', rejectedArguments, rpcInvalidParams: rejectedArguments,
          cursorResetRequired, toolNotFound, strictArgumentRejected }
      }
      if (!envelope.result?.structuredContent) return { reason: 'invalid_source_response' }
      return { payload: envelope.result.structuredContent }
    } catch {
      return { reason: 'invalid_source_response' }
    }
  }

  async #readPublicationCheck(ids, witness, kind, signal) {
    const digests = kind === 'digest'
    const { payload, payloadTooLarge } = await this.#call('check_memory_revisions', {
      space_id: this.#spaceId, record_ids: ids, include_cursor: true, witness,
      ...(digests ? { include_body_digests: true } : {}),
    }, signal)
    if (payloadTooLarge) return { payloadTooLarge }
    const checks = checkedRevisions(payload, ids)
    if (!checks || !payload.cursor || !validRevisionWitness(checks, payload.cursor, witness) ||
      (digests ? payload.includes_body_digests !== true : Object.hasOwn(payload, 'includes_body_digests')) ||
      Object.hasOwn(payload, 'verified_witnesses')) return undefined
    const rows = new Map()
    for (const [id, { status, revision, record, body_digest }] of checks) {
      if (record !== undefined || (!digests && body_digest !== undefined)) continue
      const validDigest = digests && status === 'available' && typeof body_digest === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(body_digest)
      rows.set(id, { record_id: id, status, ...(status === 'available' ? { revision } : {}),
        ...(validDigest ? { body_digest } : {}) })
    }
    return { cursor: payload.cursor, rows }
  }

  async #checkDerivedInputs(ids, witness, reportDeferred) {
    const multiple = Array.isArray(witness)
    const scope = this.#publicationScope(ids, witness)
    const canShare = !reportDeferred && scope?.exporting && ids.every((id) => scope.digestVerifiedIds.has(id))
    const { payload, rejectedArguments, retryAt } = canShare ? await scope.check(ids, witness, 'status') ?? {}
      : await this.#call('check_memory_revisions', { space_id: this.#spaceId, record_ids: ids, include_cursor: true,
        ...(multiple ? { witnesses: witness } : { witness }) })
    if (reportDeferred && retryAt) return { retryAt }
    if (multiple && rejectedArguments) return { unsupported: true }
    const checks = checkedRevisions(payload, ids)
    if (!checks || !validRevisionWitness(checks, payload.cursor, witness) || !payload.cursor ||
      [...checks.values()].some(({ record }) => record !== undefined)) return undefined
    const revisions = new Map([...checks].map(([id, row]) => [id, row.status === 'available' ? row.revision : null]))
    if (!multiple) return { revisions, witness: payload.cursor }
    if (payload.verified_witnesses === undefined) return { unsupported: true }
    if (!Array.isArray(payload.verified_witnesses)) return undefined
    const verified = new Set(payload.verified_witnesses)
    if (verified.size !== payload.verified_witnesses.length || [...verified].some((value) => !witness.includes(value))) return undefined
    return { revisions, witness: payload.cursor, verified }
  }

  async #verifyPublicationBodies(records, witness, digests) {
    const ids = records.map(({ id }) => id)
    const scope = this.#publicationScope(ids, witness)
    scope?.markProof()
    const { payload } = scope ? await scope.check(ids, witness, 'digest') ?? {}
      : await this.#call('check_memory_revisions', { space_id: this.#spaceId, record_ids: ids,
        include_cursor: true, witness, include_body_digests: true })
    const checks = checkedRevisions(payload, ids)
    if (!checks || payload.includes_body_digests !== true || !payload.cursor ||
      !validRevisionWitness(checks, payload.cursor, witness)) return undefined
    const revisions = new Map()
    for (const { id, revision } of records) {
      const row = checks.get(id)
      if (row.status === 'available' && row.record === undefined && row.revision === revision &&
        row.body_digest === digests.get(id)) {
        revisions.set(id, revision)
        scope?.digestVerifiedIds.add(id)
      }
    }
    return { revisions, witness: payload.cursor }
  }

  async #recall(recordIds, importMissing, evidence, { reportPayloadLimit = false, publicationCapture } = {}) {
    const ids = recordIdsForRequest(recordIds)
    const records = []
    const unavailable = []
    if (!ids.length) return { records, unavailable }
    const { local, following, unverified } = this.#database((db) => ({
      local: this.#select(db, ids), following: followState(db), unverified: this.#unverified(db, ids),
    }))
    const eligible = ids.filter((id) => importMissing || local.has(id))
    for (const id of ids) {
      if (!importMissing && !local.has(id)) unavailable.push({ record_id: id, reason: 'not_imported' })
    }
    if (!eligible.length) return { records, unavailable }

    const capture = evidence === 'capture'
    const requestDigests = publicationCapture === 'conditional' && !this.#plainPublicationBodies
    const knownRevisions = (requestDigests || (!importMissing && !capture)) ? eligible
      .filter((id) => local.has(id) && !unverified.has(id))
      .map((id) => ({ record_id: id, revision: local.get(id).revision }))
      : []
    const includeCursor = following || evidence
    const args = { space_id: this.#spaceId, record_ids: eligible, known_revisions: knownRevisions,
      ...(includeCursor ? { include_cursor: true, witness: following?.witness ?? undefined } : {}) }
    let status = await this.#call('check_memory_revisions', requestDigests ? { ...args, include_body_digests: true } : args)
    const retryPlain = requestDigests && !status.toolNotFound && (status.rpcInvalidParams || status.strictArgumentRejected)
    if (retryPlain) status = await this.#call('check_memory_revisions', { ...args, known_revisions: [] })
    const { payload } = status
    const revisions = checkedRevisions(payload, eligible)
    const witness = payload?.cursor
    const echoedDigests = publicationCapture && payload && Object.hasOwn(payload, 'includes_body_digests')
    const digests = echoedDigests && requestDigests && !retryPlain && payload.includes_body_digests === true ? new Map() : undefined
    if (!revisions || (includeCursor && !validRevisionWitness(revisions, witness, following?.witness)) ||
      (echoedDigests && !digests) || (publicationCapture && !digests &&
        [...revisions.values()].some((row) => Object.hasOwn(row, 'body_digest')))) {
      for (const id of eligible) unavailable.push({ record_id: id, reason: status.reason ?? 'invalid_source_response' })
      return { records, unavailable, ...(reportPayloadLimit && status.payloadTooLarge ? { payloadTooLarge: true } : {}) }
    }

    const candidates = []
    const changed = []
    const omittedLegacyBodies = []
    const advertised = requestDigests && !retryPlain
      ? new Map(knownRevisions.map(({ record_id, revision }) => [record_id, revision])) : undefined
    for (const id of eligible) {
      const current = revisions.get(id)
      const copy = local.get(id)
      if (current.status === 'unavailable') {
        const reason = publicationCapture && current.record !== undefined ? 'invalid_source_response' : 'source_unavailable'
        unavailable.push({ record_id: id, reason })
      } else if (copy && copy.revision > current.revision) {
        unavailable.push({ record_id: id, reason: 'source_rollback' })
      } else {
        const sameRevision = copy?.revision === current.revision
        const metadataOnly = sameRevision && !importMissing && !capture && !unverified.has(id)
        const omittedAdvertisedBody = current.record === undefined && advertised?.get(id) === current.revision
        if (omittedAdvertisedBody && !digests) {
          omittedLegacyBodies.push(id)
          continue
        }
        const record = metadataOnly || omittedAdvertisedBody ? copy : readRecord(current.record, id, this.#spaceId)
        if ((metadataOnly && current.record !== undefined) || !record || record.revision !== current.revision ||
          (sameRevision && !isDeepStrictEqual(copy, record)) ||
          (digests && current.body_digest !== publicationBodyDigest(record))) {
          unavailable.push({ record_id: id, reason: 'invalid_source_response' })
          continue
        }
        digests?.set(id, current.body_digest)
        if (!sameRevision) changed.push(record)
        candidates.push(record)
      }
    }
    if (omittedLegacyBodies.length) {
      if (unavailable.every(({ reason }) => reason === 'source_unavailable')) {
        return this.#recall(ids, importMissing, evidence, { reportPayloadLimit, publicationCapture: 'full' })
      }
      for (const id of omittedLegacyBodies) unavailable.push({ record_id: id, reason: 'invalid_source_response' })
    }
    const admitted = this.#admittedRecords(candidates, changed, following, witness)
    for (const candidate of candidates) {
      const checked = admitted.get(candidate.id)
      if (isDeepStrictEqual(checked, candidate)) {
        records.push(checked)
      } else {
        const reason = checked?.revision > candidate.revision ? 'superseded_during_recall' : 'invalid_source_response'
        unavailable.push({ record_id: candidate.id, reason })
      }
    }
    if (retryPlain && records.length && unavailable.every(({ reason }) => reason === 'source_unavailable')) {
      this.#plainPublicationBodies = true
    }
    return { records, unavailable, ...(evidence ? { witness } : {}), ...(digests ? { digests } : {}) }
  }

  async #beginFollowing() {
    if (this.#database(followState)) return true
    const response = await this.#call('read_memory_changes', { space_id: this.#spaceId })
    const head = checkedPage(response.payload)
    if (!head) return false
    return this.#database((db) => transaction(db, () => {
      if (followState(db)) return true
      db.exec(searchSchema)
      db.exec('INSERT INTO receiver_pending(id) SELECT id FROM receiver_records')
      db.prepare('INSERT INTO receiver_follow(singleton, cursor, witness) VALUES (1, ?, ?)').run(head.cursor, head.cursor)
      return true
    }))
  }

  #copiesToVerify(latest, pending = false) {
    if (!latest.size) return { local: new Map(), unverified: new Set(), knownRevisions: [] }
    const affectedIds = [...latest.keys()]
    const { local, unverified } = this.#database((db) => ({
      local: this.#select(db, affectedIds), unverified: pending ? new Set(affectedIds) : this.#unverified(db, affectedIds),
    }))
    const knownRevisions = [...local.values()].filter(({ id }) => !unverified.has(id))
      .map(({ id, revision }) => ({ record_id: id, revision }))
    return { local, unverified, knownRevisions }
  }

  async #finishChecks(selection, initial, batchSize, saveBatch) {
    const { local, knownRevisions } = selection
    const { checks, deferred } = initial
    let observed = initial.witness
    for (let offset = 0; offset < deferred.length; offset += batchSize) {
      const group = deferred.slice(offset, offset + batchSize)
      if (group.some((id) => !local.has(id))) return undefined
      const inGroup = new Set(group)
      const response = await this.#call('check_memory_revisions', { space_id: this.#spaceId, record_ids: group,
        known_revisions: knownRevisions.filter(({ record_id }) => inGroup.has(record_id)),
        include_cursor: true, witness: observed ?? undefined })
      const revisions = checkedRevisions(response.payload, group)
      if (!revisions || !validRevisionWitness(revisions, response.payload.cursor, observed)) return undefined
      observed = response.payload.cursor
      if (saveBatch && !saveBatch(revisions, observed)) return undefined
      for (const [id, revision] of revisions) checks.set(id, revision)
    }
    return { checks, witness: observed }
  }

  #verifiedStageRows(latest, selection, checks, witness) {
    const local = new Map()
    for (const id of checks.keys()) {
      const copy = selection.local.get(id)
      if (!copy) return undefined
      local.set(id, copy)
    }
    const resolved = this.#resolveChanges(latest, { ...selection, local }, { checks, witness })
    if (!resolved) return undefined
    const rows = []
    for (const [id, row] of checks) {
      const record = readRecord(row.record, id, this.#spaceId)
      const proof = row.status === 'unavailable' ? { record_id: id, status: row.status } :
        { record_id: id, status: row.status, revision: row.revision, ...(record && { record }) }
      const checkJson = JSON.stringify(proof)
      if (Buffer.byteLength(checkJson) > stagedCheckBytes) return undefined
      rows.push([id, checkJson])
    }
    return rows
  }

  #writeStage(state, page, witness, rows, { prior, remove = [] } = {}) {
    return this.#database((db) => transaction(db, () => {
      if (followState(db)?.version !== state.version) return undefined
      if (prior) {
        if (!stageIsCurrent(db, prior)) return undefined
        db.prepare('UPDATE receiver_staged_page SET step = step + 1, witness = ?').run(witness)
      } else {
        discardStaleStage(db, state.version)
        if (db.prepare('SELECT 1 FROM receiver_staged_page').get()) return undefined
        db.prepare('INSERT INTO receiver_staged_page(singleton, id, base_version, page_json, witness) VALUES (1, ?, ?, ?, ?)')
          .run(randomUUID(), state.version, JSON.stringify(pageIdentity(page)), witness)
      }
      if (remove.length) {
        db.prepare('DELETE FROM receiver_staged_checks WHERE record_id IN (SELECT value FROM json_each(?))')
          .run(JSON.stringify(remove))
      }
      const save = db.prepare(`INSERT INTO receiver_staged_checks VALUES (?, ?)
        ON CONFLICT(record_id) DO UPDATE SET check_json = excluded.check_json`)
      for (const row of rows) save.run(...row)
      return db.prepare('SELECT id, step FROM receiver_staged_page').get()
    }))
  }

  #readStage(db, state) {
    const stage = db.prepare('SELECT id, step, page_json, witness FROM receiver_staged_page WHERE base_version = ?').get(state.version)
    if (!stage) return undefined
    const page = JSON.parse(stage.page_json)
    const rows = db.prepare('SELECT record_id, check_json FROM receiver_staged_checks ORDER BY record_id').all()
    const checks = checkedRevisions({ records: rows.map(({ check_json }) => JSON.parse(check_json)) }, rows.map(({ record_id }) => record_id))
    return { id: stage.id, step: stage.step, page, checks, witness: stage.witness }
  }

  async #resumeStage(state, stage) {
    const page = checkedPage(stage.page, state.cursor, stage.page.through, pipelinePageSize)
    if (!page || !stage.checks || !validCursor(stage.witness) || !stage.witness) return undefined
    const latest = latestChanges(page)
    const selection = this.#copiesToVerify(latest)
    const stagedIds = [...stage.checks.keys()]
    if (stagedIds.some((id) => !selection.local.has(id))) return undefined
    const known = [...stage.checks.values()].filter(({ status }) => status === 'available')
      .map(({ record_id, revision }) => ({ record_id, revision }))
    const args = { space_id: this.#spaceId, after: state.cursor, through: page.through, witness: stage.witness }
    const response = await this.#call('read_memory_changes', { ...args,
      pipeline: { record_ids: stagedIds, known_revisions: known, limit: page.changes.length } })
    if (response.rejectedArguments || (response.payload && response.payload.checked_revisions === undefined)) {
      const ordinary = response.payload ? response : await this.#call('read_memory_changes', args)
      if (!checkedPage(ordinary.payload, state.cursor, page.through)) return undefined
      const cleared = this.#database((db) => transaction(db, () => {
        if (!stageIsCurrent(db, stage)) return false
        clearStage(db)
        return true
      }))
      return cleared ? { useOrdinaryPages: true } : undefined
    }
    const replayed = checkedPage(response.payload, state.cursor, page.through, pipelinePageSize)
    if (!replayed || !isDeepStrictEqual(pageIdentity(replayed), page)) return undefined
    const verified = checkedPipeline(response.payload.checked_revisions, stagedIds, stage.witness)
    if (!verified) return undefined
    for (const [id, row] of verified.checks) {
      const prior = stage.checks.get(id)
      if (row.status !== 'available' || prior.status !== 'available') continue
      if (row.revision < prior.revision) return undefined
      if (row.revision === prior.revision) {
        if (row.record !== undefined) return undefined
        verified.checks.set(id, prior)
      }
    }
    const rows = this.#verifiedStageRows(latest, selection, verified.checks, verified.witness)
    if (!rows) return undefined
    const saved = this.#writeStage(state, page, verified.witness, rows, { prior: stage, remove: verified.deferred })
    if (!saved) return undefined
    const deferred = [...selection.local.keys()].filter((id) => !verified.checks.has(id))
    return { page, latest, selection, start: { ...verified, deferred }, stage: saved }
  }

  async #verifyPage(state, page, latest, selection, initial, { stage, pipelined = false } = {}) {
    const { checks, deferred, witness } = initial
    if (!stage && deferred.length && checks.size) {
      const rows = this.#verifiedStageRows(latest, selection, checks, witness)
      if (!rows || !witness) return undefined
      stage = this.#writeStage(state, page, witness, rows)
      if (!stage) return undefined
    }
    const saveBatch = stage && ((revisions, observed) => {
      const rows = this.#verifiedStageRows(latest, selection, revisions, observed)
      if (!rows || !observed) return false
      stage = this.#writeStage(state, page, observed, rows, { prior: stage })
      return Boolean(stage)
    })
    const batchSize = stage || pipelined ? deferredBodyBatchSize : maxRecords
    const verified = await this.#finishChecks(selection, initial, batchSize, saveBatch)
    if (!verified) return undefined
    const changes = this.#resolveChanges(latest, selection, verified)
    return changes ? { changes, stage } : undefined
  }

  #resolveChanges(latest, selection, { checks, witness }, pending = false) {
    const { local, unverified } = selection
    const records = []
    const hidden = []
    for (const [id, saved] of local) {
      const current = checks.get(id)
      if (current.status === 'unavailable') {
        hidden.push(id)
        continue
      }
      const metadataOnly = current.revision === saved.revision && !unverified.has(id)
      const record = metadataOnly ? saved : readRecord(current.record, id, this.#spaceId)
      if (!record || record.revision !== current.revision || (metadataOnly && current.record !== undefined)) return undefined
      if (current.revision < Math.max(saved.revision, latest.get(id)) ||
        (current.revision === saved.revision && !isDeepStrictEqual(saved, record))) {
        if (!pending && !unverified.has(id)) return undefined
        hidden.push(id)
        continue
      }
      records.push(record)
    }
    return { records, hidden, witness }
  }

  #applyChanges(state, page, changes, match, { pendingIds = [], stage } = {}) {
    return this.#database((db) => transaction(db, () => {
      if (followState(db).version !== state.version) return undefined
      const stageChanged = stage ? !stageIsCurrent(db, stage) :
        db.prepare('SELECT 1 FROM receiver_staged_page WHERE base_version = ?').get(state.version)
      if (stageChanged) return undefined
      saveCopies(db, changes.records)
      const hide = db.prepare('INSERT INTO receiver_hidden(id) VALUES (?) ON CONFLICT DO NOTHING')
      const show = db.prepare('DELETE FROM receiver_hidden WHERE id = ?')
      for (const id of changes.hidden) hide.run(id)
      for (const { id } of changes.records) show.run(id)
      if (pendingIds.length) {
        const verified = db.prepare('DELETE FROM receiver_pending WHERE id = ?')
        for (const id of pendingIds) verified.run(id)
      }
      if (pendingIds.length || state.cursor !== page.cursor || state.witness !== changes.witness) {
        db.prepare('UPDATE receiver_follow SET cursor = ?, witness = ?, version = version + 1')
          .run(page.cursor, changes.witness)
        clearStage(db)
      }
      const complete = !pendingIds.length && !page.has_more && page.cursor === changes.witness
      if (!complete || !match) return { records: [], complete, witness: changes.witness }
      const ids = db.prepare(`
        SELECT r.id FROM receiver_search JOIN receiver_records r ON r.rowid = receiver_search.rowid
        WHERE receiver_search MATCH ? ORDER BY rank, r.id LIMIT 20
      `).all(match).map(({ id }) => id)
      const records = ids.length ? this.#select(db, ids) : new Map()
      return { records: ids.map((id) => records.get(id)), complete, witness: changes.witness }
    }))
  }

  async #searchCopiedNotes(match) {
    const incomplete = { records: [], complete: false }
    if (!await this.#beginFollowing()) return incomplete
    let continuation
    let pipelineAvailable = true
    for (let step = 0; step < maxChangePages; step++) {
      const { state, pending, staged } = this.#database((db) => {
        const state = followState(db)
        return { state, staged: this.#readStage(db, state),
          pending: db.prepare('SELECT id FROM receiver_pending ORDER BY id LIMIT ?').all(changePageSize).map(({ id }) => id) }
      })
      if (pending.length) {
        const withPending = new Map(pending.map((id) => [id, 0]))
        const selection = this.#copiesToVerify(withPending, true)
        const verified = await this.#finishChecks(selection, { checks: new Map(), deferred: [...selection.local.keys()], witness: state.witness }, maxRecords)
        if (!verified) return incomplete
        const changes = this.#resolveChanges(withPending, selection, verified, true)
        if (!changes) return incomplete
        this.#applyChanges(state, { cursor: state.cursor, has_more: false }, changes, match, { pendingIds: pending })
        continue
      }
      if (staged) {
        const resumed = await this.#resumeStage(state, staged)
        if (!resumed) return incomplete
        if (resumed.useOrdinaryPages) {
          pipelineAvailable = false
          continuation = undefined
          continue
        }
        const { page, latest, selection, start, stage } = resumed
        const applied = await this.#verifyPage(state, page, latest, selection, start, { stage })
        if (!applied) return incomplete
        const result = this.#applyChanges(state, page, applied.changes, match, { stage: applied.stage })
        if (result?.complete) return result
        continuation = result && page.has_more ? { after: page.cursor, through: page.through } : undefined
        continue
      }
      if (continuation?.after !== state.cursor) continuation = undefined
      const through = continuation?.through
      let page = continuation?.page
      if (!page) {
        const response = await this.#call('read_memory_changes', { space_id: this.#spaceId, after: state.cursor,
          through, witness: state.witness ?? undefined, limit: changePageSize })
        page = checkedPage(response.payload, state.cursor, through)
      }
      if (!page || (state.witness && !page.through)) return incomplete
      const witness = through === undefined ? page.through : state.witness
      const latest = latestChanges(page)
      const selection = this.#copiesToVerify(latest)
      let prefetched
      let checks
      if (pipelineAvailable && (page.has_more || selection.local.size > maxRecords)) {
        const next = { space_id: this.#spaceId, after: page.cursor, through: page.through,
          witness: witness ?? undefined, limit: changePageSize }
        let response = await this.#call('read_memory_changes', { ...next,
          pipeline: { record_ids: [...selection.local.keys()], known_revisions: selection.knownRevisions, limit: pipelinePageSize } })
        if (response.rejectedArguments) response = await this.#call('read_memory_changes', next)
        checks = response.payload?.checked_revisions
        pipelineAvailable = checks !== undefined
        prefetched = checkedPage(response.payload, page.cursor, page.through, pipelineAvailable ? pipelinePageSize : changePageSize)
        if (!prefetched) return incomplete
      }
      const ids = [...selection.local.keys()]
      const start = checks === undefined ? { checks: new Map(), deferred: ids, witness } : checkedPipeline(checks, ids, witness)
      if (!start) return incomplete
      const applied = await this.#verifyPage(state, page, latest, selection, start, { pipelined: checks !== undefined })
      if (!applied) return incomplete
      const result = this.#applyChanges(state, page, applied.changes, match, { stage: applied.stage })
      if (result?.complete) return result
      continuation = result && page.has_more ? { after: page.cursor, through: page.through, page: prefetched } : undefined
    }
    return incomplete
  }

  beginFollowing() {
    return this.#serial(() => this.#beginFollowing())
  }

  async readSourceChanges({ after, through, recordIds } = {}) {
    const ids = recordIds === undefined ? undefined : sourceFeedSelection(recordIds)
    const { payload, cursorResetRequired, rejectedArguments } = await this.#call('read_memory_changes', {
      space_id: this.#spaceId, after, through, limit: changePageSize, record_ids: ids,
    })
    if (cursorResetRequired) return { error: 'cursor_reset_required' }
    if (ids) {
      if (rejectedArguments) return { filterUnsupported: true }
      if (!payload) return undefined
      if (!Object.hasOwn(payload, 'record_ids')) {
        return checkedPage(payload, after, through) && { filterUnsupported: true }
      }
      return checkedSourceGroup(payload, { record_ids: ids, after, through })
    }
    const page = checkedPage(payload, after, through)
    return page && pageIdentity(page)
  }

  async readSourceChangeGroups(selections, { latestPerRecord = false } = {}) {
    if (!Array.isArray(selections) || !selections.length || selections.length > maxSourceFeedGroups) {
      throw new TypeError(`Provide one to ${maxSourceFeedGroups} source selections.`)
    }
    if (typeof latestPerRecord !== 'boolean') throw new TypeError('Set latestPerRecord to a boolean.')
    const groups = selections.map(({ recordIds, after, through }) => ({ record_ids: sourceFeedSelection(recordIds), after, through }))
    if (new Set(groups.map(({ record_ids }) => JSON.stringify(record_ids))).size !== groups.length) {
      throw new TypeError('Provide distinct source selections.')
    }
    const args = { space_id: this.#spaceId, groups }
    const requestedLatest = latestPerRecord && !this.#plainSourceGroups
    let response = await this.#call('read_memory_change_groups', requestedLatest ? { ...args, latest_per_record: true } : args)
    if (response.toolNotFound) return { batchUnsupported: true }
    const retryPlain = requestedLatest && (response.rpcInvalidParams || response.strictArgumentRejected)
    if (retryPlain) response = await this.#call('read_memory_change_groups', args)
    if (response.toolNotFound) return { batchUnsupported: true }
    const { payload } = response
    if (!Array.isArray(payload?.groups) || payload.groups.length !== groups.length) return undefined
    if (Object.hasOwn(payload, 'latest_per_record') && (!requestedLatest || retryPlain || payload.latest_per_record !== true)) return undefined
    const pages = payload.groups.map((raw, index) => {
      const page = checkedSourceGroup(raw, groups[index])
      if (payload.latest_per_record === true && page?.changes &&
        new Set(page.changes.map(({ record_id }) => record_id)).size !== page.changes.length) return undefined
      return page
    })
    if (retryPlain && pages.every((page) => page !== undefined) && pages.some(({ changes }) => changes)) this.#plainSourceGroups = true
    return { pages }
  }

  searchCopiedNotes(query) {
    if (typeof query !== 'string') throw new TypeError('Provide search text.')
    const terms = query.normalize('NFKC').match(/[\p{L}\p{N}]+/gu) ?? []
    const match = [...new Set(terms)].slice(0, 16).map((term) => `"${term}"`).join(' AND ')
    return this.#serial(async () => {
      const copied = await this.#searchCopiedNotes(match)
      const derived = await this.#derivations.search(match, copied.witness, !copied.complete)
      const records = derived.primaryComplete ? [...copied.records, ...derived.records] : derived.records
      return { records, complete: copied.complete && derived.complete }
    })
  }

  importRecords(recordIds) {
    return this.#serial(() => this.#recall(recordIds, true))
  }

  recall(recordIds) {
    const ids = recordIdsForRequest(recordIds)
    const derivedIds = ids.filter((id) => id.startsWith('derived:'))
    if (!derivedIds.length) return this.#serial(() => this.#recall(ids, false))
    return this.#serial(async () => {
      const copiedIds = ids.filter((id) => !id.startsWith('derived:'))
      const copied = await this.#recall(copiedIds, false, 'witness')
      const local = await this.#derivations.recall(derivedIds, copied.witness)
      const available = local.primaryComplete ? [...copied.records, ...local.records] : local.records
      const unavailable = local.primaryComplete ? copied.unavailable : copiedIds.map((id) => ({ record_id: id, reason: 'source_unavailable' }))
      const records = new Map(available.map((record) => [record.id, record]))
      return { records: ids.flatMap((id) => records.has(id) ? [records.get(id)] : []),
        unavailable: [...unavailable, ...local.unavailable] }
    })
  }

  derive(output, render) {
    return this.#derivations.derive(output, render)
  }

  async copyPublishedMarkdown(sourceId) {
    const { records: [source], unavailable } = await this.importRecords([sourceId])
    if (!source || source.id !== sourceId || unavailable.length) throw new Error('The source note is unavailable.')
    return this.#derivations.copyPublishedMarkdown(source)
  }

  copyPublishedMarkdownBatch(sourceIds) {
    return this.#serial(() => this.#capturePublicationBatch(recordIdsForRequest(sourceIds)))
  }

  async #capturePublicationBatch(sourceIds) {
    const imported = await this.#recall(sourceIds, true, 'capture', { reportPayloadLimit: true, publicationCapture: 'conditional' })
    if (imported.digests) return this.#derivations.copyPublishedMarkdownBatch(imported.records, imported,
      (records, witness) => this.#verifyPublicationBodies(records, witness, imported.digests))
    const captured = imported.payloadTooLarge ? imported : await this.#recall(imported.records.map(({ id }) => id),
      false, 'capture', { reportPayloadLimit: true })
    if (!captured.payloadTooLarge) return this.#derivations.copyPublishedMarkdownBatch(imported.records, captured)
    if (sourceIds.length <= 1) return new Map()
    const midpoint = Math.ceil(sourceIds.length / 2)
    const copies = await this.#capturePublicationBatch(sourceIds.slice(0, midpoint))
    for (const [sourceId, copyId] of await this.#capturePublicationBatch(sourceIds.slice(midpoint))) copies.set(sourceId, copyId)
    return copies
  }

  exportDerived(id, options) {
    recordIdsForRequest([id])
    return this.#derivations.exportDerived(id, options)
  }

  exportDerivedBatch(ids, options) {
    const validated = recordIdsForRequest(ids)
    const scope = publicationCheckScope.getStore()
    if (scope?.receiver !== this) return this.#derivations.exportDerivedBatch(validated, options)
    return publicationCheckScope.run({ ...scope, exporting: true }, () => this.#derivations.exportDerivedBatch(validated, options))
  }

  savePublishedBundle(bundle, signer) {
    this.#derivations.savePublishedBundle(bundle, signer)
  }

  readPublishedBundle(issuer, id, afterRevision, options) {
    recordIdsForRequest([id])
    if (!Number.isSafeInteger(afterRevision) || afterRevision < 0 || Object.is(afterRevision, -0)) {
      throw new TypeError('Provide a nonnegative revision to read a published bundle.')
    }
    return this.#derivations.readPublishedBundle(issuer, id, afterRevision, options)
  }

  readPublishedHistories(issuer, heads) {
    recordIdsForRequest(heads.map(({ record_id }) => record_id), 16)
    return this.#derivations.readPublishedHistories(issuer, heads)
  }

  readPublishedHistoryPages(issuer, heads) {
    recordIdsForRequest(heads.map(({ record_id }) => record_id), 100)
    return this.#derivations.readPublishedHistories(issuer, heads, true)
  }

  checkDerivedExports(recordIds, options) {
    return this.#derivations.checkExports(recordIdsForRequest(recordIds), options)
  }

  readDerivedExportChanges(options, authorization) {
    return this.#derivations.readExportChanges(options, authorization)
  }

  watchDerivedExportChanges(options, authorization) {
    return this.#derivations.watchExportChanges(options, authorization)
  }

  exportDerivedRevisionCheckpoint(recordIds, options) {
    return this.#derivations.exportRevisionCheckpoint(recordIdsForRequest(recordIds), options)
  }

  importDerived(attestation) {
    return this.#serial(() => this.#derivations.importDerived(attestation))
  }

  adoptWitnessHandoff(issuer, predecessor, handoff) {
    return this.#serial(() => this.#derivations.adoptWitnessHandoff(issuer, predecessor, handoff))
  }

  stageWitnessHandoff(issuer, predecessor, page) {
    return this.#serial(() => this.#derivations.stageWitnessHandoff(issuer, predecessor, page))
  }

  discardWitnessHandoff(issuer, predecessor, page) {
    return this.#serial(() => this.#derivations.discardWitnessHandoff(issuer, predecessor, page))
  }

  snapshot() {
    return this.#serial(() => this.#database((db) => {
      const hidden = new Set(db.prepare('SELECT id FROM receiver_hidden UNION SELECT id FROM receiver_pending').all().map(({ id }) => id))
      return { endpoint: this.#endpoint, space_id: this.#spaceId,
        records: [...this.#select(db).values()].filter(({ id }) => !hidden.has(id)) }
    }))
  }
}
