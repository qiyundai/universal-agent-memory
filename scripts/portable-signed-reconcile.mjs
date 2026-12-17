import { createHash, createPrivateKey, createPublicKey, KeyObject, randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { issuerFingerprint } from './portable-attestations.mjs'
import { PortableReceiver } from './portable-receiver.mjs'
import { signRevisionCheckpoint, verifyRevisionCheckpoint } from './portable-revision-proof.mjs'
import { retryDeadline } from './portable-retry-after.mjs'
import { publishPortableNote, publishPortableNotes } from './portable-signed-publisher.mjs'
import { readWitnessAudit } from './portable-witness-audit.mjs'
import { writeTransaction } from './portable-witness-state.mjs'

const maxPages = 8
const maxSourceGroupRecords = 256
const maxAuditRecords = 100
const maxPublicationWorkers = 4
const maxPublicationRecords = 16
const publicationLeaseMs = 120_000
const maxDeliveryRecords = 100
const maxDeliveryBatches = 8
const deliveryWindowMs = 40
const auditLeaseMs = 10_000
const maxAcknowledgmentBytes = 4096
const deliveryTimeout = 5_000
const deliveryLeaseMs = 10_000
const deliveryBlocked = Symbol()
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const loopback = new Set(['127.0.0.1', '[::1]'])

const schema = `
  CREATE TABLE IF NOT EXISTS publication_feed (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    binding TEXT NOT NULL,
    selection TEXT NOT NULL,
    selection_generation INTEGER NOT NULL DEFAULT 0,
    sequence INTEGER NOT NULL DEFAULT 0,
    dispatch_sequence INTEGER NOT NULL DEFAULT 0,
    correction_turn INTEGER NOT NULL DEFAULT 1 CHECK (correction_turn IN (0, 1)),
    filtered_initialized INTEGER NOT NULL DEFAULT 0 CHECK (filtered_initialized IN (0, 1)),
    initialized INTEGER NOT NULL DEFAULT 0 CHECK(initialized IN (0, 1)),
    cursor TEXT,
    through TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS publication_feed_groups (
    record_ids TEXT PRIMARY KEY CHECK(json_valid(record_ids)),
    initialized INTEGER NOT NULL DEFAULT 0 CHECK(initialized IN (0, 1)),
    cursor TEXT,
    through TEXT,
    visited INTEGER NOT NULL DEFAULT 0
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS publication_work (
    source_id TEXT PRIMARY KEY,
    requested INTEGER NOT NULL CHECK(requested >= completed),
    completed INTEGER NOT NULL DEFAULT 0 CHECK(completed >= 0),
    record_id TEXT,
    revision INTEGER,
    checkpoint_key TEXT,
    payload TEXT,
    signature TEXT,
    dispatch_order INTEGER NOT NULL DEFAULT 0,
    dispatch_claim TEXT,
    dispatch_lease_until INTEGER NOT NULL DEFAULT 0,
    correction_pending INTEGER NOT NULL DEFAULT 0 CHECK (correction_pending IN (0, 1))
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS publication_acks (
    source_id TEXT NOT NULL REFERENCES publication_work(source_id),
    witness_key TEXT NOT NULL,
    checkpoint_key TEXT NOT NULL,
    audit_due INTEGER NOT NULL DEFAULT 0,
    audit_claim TEXT,
    PRIMARY KEY (source_id, witness_key)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS publication_auditors (
    witness_key TEXT PRIMARY KEY,
    audit_key TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS publication_delivery_batches (
    witness_key TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    signature TEXT NOT NULL,
    members TEXT NOT NULL CHECK(json_valid(members))
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS publication_delivery_pacing (
    witness_key TEXT PRIMARY KEY,
    retry_at INTEGER NOT NULL DEFAULT 0,
    lease_until INTEGER NOT NULL DEFAULT 0,
    claim TEXT
  ) STRICT, WITHOUT ROWID;
`

const enqueueRecords = `INSERT INTO publication_work (source_id, requested, dispatch_order)
  SELECT value, 1, ? FROM json_each(?) WHERE true
  ON CONFLICT(source_id) DO UPDATE SET requested = requested + 1,
    dispatch_order = CASE WHEN requested = completed THEN excluded.dispatch_order ELSE dispatch_order END,
    correction_pending = CASE WHEN ? AND checkpoint_key IS NOT NULL THEN 1 ELSE correction_pending END,
    dispatch_claim = NULL, dispatch_lease_until = 0`
const selectedRecords = 'source_id IN (SELECT value FROM json_each(?))'
const pendingPublications = `SELECT source_id, requested, dispatch_order, correction_pending FROM publication_work
  WHERE ${selectedRecords} AND requested > completed AND dispatch_lease_until <= ?
  ORDER BY dispatch_order, source_id`
const pendingDeliveries = `SELECT source_id, record_id, revision, checkpoint_key, payload, signature FROM publication_work
  WHERE ${selectedRecords} AND checkpoint_key IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM publication_acks a WHERE a.source_id = publication_work.source_id
      AND a.witness_key = ? AND a.checkpoint_key = publication_work.checkpoint_key
  ) ORDER BY source_id`
const dueAudits = `SELECT a.source_id, a.checkpoint_key, w.record_id, w.revision
  FROM publication_acks a JOIN publication_work w ON w.source_id = a.source_id AND w.checkpoint_key = a.checkpoint_key
  WHERE a.witness_key = ? AND a.audit_due <= ? AND a.${selectedRecords}
  ORDER BY a.audit_due, a.source_id LIMIT ?`

function auditCounts() {
  return { auditRequests: 0, auditRecords: 0, auditFailures: 0, retentionLosses: 0 }
}

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function validText(value, length) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= length &&
    value.isWellFormed() && !value.includes('\0')
}

function endpoint(value, witness) {
  const url = validText(value, 2048) && URL.parse(value)
  const local = url && (loopback.has(url.hostname) || (!witness && url.hostname === 'localhost'))
  if (!url || !/^https?:/u.test(url.protocol) || (url.protocol === 'http:' && !local) ||
    url.username || url.password || value.includes('?') || value.includes('#') || (witness && url.href !== value)) {
    throw new TypeError('Use an HTTPS endpoint or loopback HTTP for publication reconciliation.')
  }
  return url.href
}

function validToken(token) {
  return typeof token === 'string' && token.length <= 4096 && /^[A-Za-z0-9._~+/-]+=*$/u.test(token)
}

function auditTarget(audit, issuerKey) {
  if (audit === undefined) return undefined
  const url = endpoint(audit?.endpoint, true)
  const fingerprint = issuerFingerprint(audit.publicKey)
  if (!validToken(audit.token) || !fingerprint || fingerprint === issuerKey) {
    throw new TypeError('Provide a witness audit credential and a distinct pinned Ed25519 public key.')
  }
  return { endpoint: url, token: audit.token, publicKey: audit.publicKey, key: sha256(JSON.stringify([url, fingerprint])) }
}

function configuration({ source, signing, recordIds, witnesses }) {
  if (!validText(source?.spaceId, 128) || !validText(signing?.issuer, 256) ||
    !Array.isArray(recordIds) || !recordIds.length || recordIds.some((id) => !validText(id, 128)) ||
    new Set(recordIds).size !== recordIds.length || !Array.isArray(witnesses) || !witnesses.length) {
    throw new TypeError('Provide a source space, issuer, distinct source IDs, and witness endpoints.')
  }
  const privateKey = signing.privateKey instanceof KeyObject ? signing.privateKey : createPrivateKey(signing.privateKey)
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') {
    throw new TypeError('Provide an Ed25519 private issuer key for publication reconciliation.')
  }
  const publicKey = createPublicKey(privateKey)
  const fingerprint = issuerFingerprint(publicKey)
  if (!fingerprint) throw new TypeError('Provide an Ed25519 issuer key for publication reconciliation.')
  const binding = sha256(JSON.stringify([endpoint(source.endpoint, false), source.spaceId, signing.issuer, fingerprint]))
  const targets = witnesses.map(({ endpoint: value, token, audit }) => {
    const url = endpoint(value, true)
    if (!validToken(token)) {
      throw new TypeError('Provide a valid witness writer credential.')
    }
    return { url, token, key: sha256(url), audit: auditTarget(audit, fingerprint) }
  })
  if (new Set(targets.map(({ key }) => key)).size !== targets.length) throw new TypeError('Use distinct witness endpoints.')
  const selected = JSON.stringify([...recordIds].sort())
  return { binding, selected, selection: sha256(selected), targets, privateKey, publicKey, issuerKey: fingerprint }
}

function initializeAudits(db, targets) {
  const columns = new Set(db.prepare('PRAGMA table_info(publication_acks)').all().map(({ name }) => name))
  if (!columns.has('audit_due')) db.exec('ALTER TABLE publication_acks ADD COLUMN audit_due INTEGER NOT NULL DEFAULT 0')
  if (!columns.has('audit_claim')) db.exec('ALTER TABLE publication_acks ADD COLUMN audit_claim TEXT')
  db.exec('CREATE INDEX IF NOT EXISTS publication_ack_due ON publication_acks(witness_key, audit_due, source_id)')
  const auditedTargets = targets.filter(({ audit }) => audit)
  db.prepare('DELETE FROM publication_auditors WHERE witness_key NOT IN (SELECT value FROM json_each(?))')
    .run(JSON.stringify(auditedTargets.map(({ key }) => key)))
  const read = db.prepare('SELECT audit_key FROM publication_auditors WHERE witness_key = ?')
  const bind = db.prepare(`INSERT INTO publication_auditors VALUES (?, ?)
    ON CONFLICT(witness_key) DO UPDATE SET audit_key = excluded.audit_key`)
  const recheck = db.prepare('UPDATE publication_acks SET audit_due = 0, audit_claim = NULL WHERE witness_key = ?')
  for (const { key, audit } of auditedTargets) {
    const prior = read.get(key)
    if (prior?.audit_key === audit.key) continue
    bind.run(key, audit.key)
    recheck.run(key)
  }
}

function initializeWorkState(db) {
  const feed = new Set(db.prepare('PRAGMA table_info(publication_feed)').all().map(({ name }) => name))
  if (!feed.has('selection_generation')) {
    db.exec('ALTER TABLE publication_feed ADD COLUMN selection_generation INTEGER NOT NULL DEFAULT 0')
  }
  if (!feed.has('filtered_initialized')) {
    db.exec('ALTER TABLE publication_feed ADD COLUMN filtered_initialized INTEGER NOT NULL DEFAULT 0 CHECK (filtered_initialized IN (0, 1))')
  }
  if (!feed.has('dispatch_sequence')) {
    db.exec('ALTER TABLE publication_feed ADD COLUMN dispatch_sequence INTEGER NOT NULL DEFAULT 0')
  }
  if (!feed.has('correction_turn')) {
    db.exec('ALTER TABLE publication_feed ADD COLUMN correction_turn INTEGER NOT NULL DEFAULT 1 CHECK (correction_turn IN (0, 1))')
  }
  const work = new Set(db.prepare('PRAGMA table_info(publication_work)').all().map(({ name }) => name))
  if (!work.has('dispatch_order')) db.exec('ALTER TABLE publication_work ADD COLUMN dispatch_order INTEGER NOT NULL DEFAULT 0')
  if (!work.has('dispatch_claim')) db.exec('ALTER TABLE publication_work ADD COLUMN dispatch_claim TEXT')
  if (!work.has('dispatch_lease_until')) {
    db.exec('ALTER TABLE publication_work ADD COLUMN dispatch_lease_until INTEGER NOT NULL DEFAULT 0')
  }
  if (!work.has('correction_pending')) {
    db.exec('ALTER TABLE publication_work ADD COLUMN correction_pending INTEGER NOT NULL DEFAULT 0 CHECK (correction_pending IN (0, 1))')
  }
}

function nextDispatchOrder(db) {
  return db.prepare(`UPDATE publication_feed SET dispatch_sequence = dispatch_sequence + 1
    WHERE singleton = 1 RETURNING dispatch_sequence`).get().dispatch_sequence
}

function enqueuePublications(db, ids, advancingFeed = false) {
  if (ids === '[]') return
  db.prepare(enqueueRecords).run(nextDispatchOrder(db), ids, Number(advancingFeed))
}

function hasQueuedPublications({ jobs, position }) {
  return position < jobs.length
}

function publicationGroups(ids) {
  const groups = []
  for (let start = 0; start < ids.length; start += maxSourceGroupRecords) {
    groups.push(JSON.stringify(ids.slice(start, start + maxSourceGroupRecords)))
  }
  return groups
}

function matchesGroupWindow(group, page) {
  if (group.through !== null && page.through !== group.through) return false
  if (!group.initialized) return page.changes.length === 0 && !page.has_more && page.cursor === page.through
  if (!page.changes.length) {
    return !page.has_more && page.cursor === page.through && (group.cursor === null || page.cursor !== null)
  }
  return page.cursor !== null && page.through !== null && page.cursor !== group.cursor &&
    page.has_more === (page.cursor !== page.through)
}

function echoesGroupSelection(page, ids) {
  return Array.isArray(page?.record_ids) && page.record_ids.length === ids.length &&
    ids.every((id, index) => page.record_ids[index] === id)
}

function confirmsGroupHead(page, cursor) {
  return page && page.error === undefined && page.filterUnsupported !== true && Array.isArray(page.changes) &&
    page.changes.length === 0 && page.has_more === false && page.cursor === cursor && page.through === cursor
}

function initializeSourceGroups(db, groups, previous, selection, filterSourceChanges) {
  if (previous?.selection !== selection) {
    db.prepare('DELETE FROM publication_feed_groups WHERE record_ids NOT IN (SELECT value FROM json_each(?))')
      .run(JSON.stringify(groups))
  }
  if (!filterSourceChanges) return
  const inherit = previous?.selection === selection && previous.initialized && !previous.filtered_initialized
  const insert = db.prepare(`INSERT INTO publication_feed_groups (record_ids, initialized, cursor, through) VALUES (?, ?, ?, ?)
    ON CONFLICT(record_ids) DO NOTHING`)
  for (const group of groups) insert.run(group, Number(Boolean(inherit)), inherit ? previous.cursor : null, inherit ? previous.through : null)
  if (!previous?.filtered_initialized) db.prepare('UPDATE publication_feed SET filtered_initialized = 1 WHERE singleton = 1').run()
}

function openState(file, { binding, selected, selection, targets }, groups, filterSourceChanges) {
  if (!validText(file, 32_767)) throw new TypeError('Provide a durable publication state file path.')
  const location = resolve(file)
  mkdirSync(dirname(location), { recursive: true })
  try {
    closeSync(openSync(location, 'wx', 0o600))
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  const db = new DatabaseSync(location)
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL')
    writeTransaction(db, () => {
      db.exec(schema)
      initializeWorkState(db)
      const prior = db.prepare('SELECT * FROM publication_feed WHERE singleton = 1').get()
      if (prior && prior.binding !== binding) throw new Error('The publication state is pinned to a different source or issuer.')
      initializeAudits(db, targets)
      if (prior?.selection !== selection) {
        db.prepare(`INSERT INTO publication_feed (singleton, binding, selection) VALUES (1, ?, ?)
          ON CONFLICT(singleton) DO UPDATE SET selection = excluded.selection, sequence = sequence + 1,
            selection_generation = selection_generation + 1`).run(binding, selection)
        enqueuePublications(db, selected)
        db.prepare(`DELETE FROM publication_delivery_batches WHERE EXISTS (
          SELECT 1 FROM json_each(members) member WHERE NOT EXISTS (
            SELECT 1 FROM json_each(?) chosen WHERE chosen.value = json_extract(member.value, '$.source_id')
          )
        )`).run(selected)
      }
      initializeSourceGroups(db, groups, prior, selection, filterSourceChanges)
    })
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

async function readPage(receiver, options) {
  try {
    return await receiver.readSourceChanges(options)
  } catch {
    return undefined
  }
}

async function readGroupPages(receiver, options) {
  try {
    return await receiver.readSourceChangeGroups(options, { latestPerRecord: true })
  } catch {
    return undefined
  }
}

async function readAcknowledgment(response, batchSize) {
  if (response.status !== 200 || response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json' ||
    Number(response.headers.get('content-length')) > maxAcknowledgmentBytes || !response.body) {
    await response.body?.cancel()
    return false
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > maxAcknowledgmentBytes) return false
    chunks.push(chunk)
  }
  const value = JSON.parse(utf8.decode(Buffer.concat(chunks, size)))
  return value && Object.keys(value).length === 1 && Number.isSafeInteger(value.accepted) &&
    !Object.is(value.accepted, -0) && value.accepted >= 0 && value.accepted <= batchSize
}

async function deliverCheckpoint({ url, token }, { payload, signature, members }, signal) {
  try {
    const response = await fetch(url, { method: 'POST', redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(deliveryTimeout)]),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ payload, signature }) })
    if (response.status === 429 || response.status === 503) {
      const retryAt = retryDeadline(response.headers.get('retry-after'), Date.now())
      await response.body?.cancel().catch(() => {})
      return { acknowledged: false, retryAt }
    }
    return { acknowledged: await readAcknowledgment(response, members.length) }
  } catch {
    return { acknowledged: false }
  }
}

async function settleLanes(lanes, stop) {
  const results = await Promise.allSettled(lanes.map(async (lane) => {
    try {
      return await lane()
    } catch (error) {
      stop.abort()
      throw error
    }
  }))
  const failed = results.find(({ status }) => status === 'rejected')
  if (failed) throw failed.reason
  return results.map(({ value }) => value)
}

export function openPublicationReconciler({ file, source, receiver, createPublicationReceiver, signing, recordIds, witnesses,
  witnessAuditIntervalMs = 60_000, batchPublications = false, filterSourceChanges = false }) {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error('Publication reconciliation requires TLS verification.')
  if (createPublicationReceiver !== undefined && typeof createPublicationReceiver !== 'function') {
    throw new TypeError('Provide a publication receiver factory.')
  }
  if (typeof batchPublications !== 'boolean') throw new TypeError('Set batchPublications to a boolean.')
  if (typeof filterSourceChanges !== 'boolean') throw new TypeError('Set filterSourceChanges to a boolean.')
  if (!Number.isSafeInteger(witnessAuditIntervalMs) || witnessAuditIntervalMs < 1 || witnessAuditIntervalMs > 2_147_483_647) {
    throw new RangeError('Provide a positive witness audit interval in milliseconds.')
  }
  const config = configuration({ source, signing, recordIds, witnesses })
  const { selected, selection, targets, privateKey, publicKey, issuerKey } = config
  const auditsEnabled = targets.some(({ audit }) => audit)
  const issuing = { issuer: signing.issuer, privateKey, retainMarkdownHistory: signing.retainMarkdownHistory }
  const ids = JSON.parse(selected)
  const chosenIds = new Set(ids)
  const groups = publicationGroups(ids)
  const groupKeys = new Set(groups)
  const db = openState(file, config, groups, filterSourceChanges)
  const closingSignal = new AbortController()
  let filterUnsupported = false
  let batchUnsupported = false
  let active
  let closing

  function scope() {
    const state = db.prepare(`SELECT selection, selection_generation, sequence, initialized, cursor, through, correction_turn
      FROM publication_feed WHERE singleton = 1`).get()
    if (state?.selection !== selection) throw new Error('The configured publication records changed in another process.')
    return state
  }

  function sourcePaused() {
    return receiver.sourceRetryAt?.() > Date.now()
  }

  function canReadSource(signal, budget) {
    return budget.remaining > 0 && !signal.aborted && !sourcePaused()
  }

  async function catchUpGlobal(signal, budget) {
    let pages = 0
    while (canReadSource(signal, budget)) {
      const prior = scope()
      let anchored = !prior.initialized
      budget.remaining--
      let page = await readPage(receiver, anchored ? {} : { after: prior.cursor, through: prior.through ?? undefined })
      if (page?.error === 'cursor_reset_required' && !anchored && canReadSource(signal, budget)) {
        anchored = true
        budget.remaining--
        page = await readPage(receiver, {})
      }
      if (!page || page.error || signal.aborted) break
      if (!anchored && !page.changes.length && !page.has_more && prior.through === null && page.cursor === prior.cursor) {
        if (scope().sequence !== prior.sequence) continue
        return { pages: pages + 1, sourceComplete: true }
      }
      const noticed = anchored ? selected : JSON.stringify([...new Set(page.changes.map(({ record_id }) => record_id)
        .filter((id) => chosenIds.has(id)))])
      const applied = writeTransaction(db, () => {
        if (scope().sequence !== prior.sequence) return false
        db.prepare('UPDATE publication_feed SET initialized = 1, cursor = ?, through = ?, sequence = sequence + 1 WHERE singleton = 1')
          .run(page.cursor, page.has_more ? page.through : null)
        enqueuePublications(db, noticed, !anchored && page.cursor !== prior.cursor)
        return true
      })
      if (!applied) continue
      pages++
      if (!page.has_more && (anchored || prior.through === null)) return { pages, sourceComplete: true }
    }
    return { pages, sourceComplete: false }
  }

  function groupsShareHead(rows, cursor) {
    return groups.length > 1 && validText(cursor, 128) && rows.length === groups.length &&
      rows.every((row) => groupKeys.has(row.record_ids) && row.initialized === 1 && row.through === null && row.cursor === cursor)
  }

  function applyGroupPage(group, ids, page, generation, probe) {
    const allowed = new Set(ids)
    const valid = echoesGroupSelection(page, ids) && !page.error && (page.cursor === null || validText(page.cursor, 128)) &&
      (page.through === null || validText(page.through, 128)) && typeof page.has_more === 'boolean' && Array.isArray(page.changes) &&
      page.changes.every((change) => allowed.has(change?.record_id) && Number.isSafeInteger(change.revision) && change.revision > 0) &&
      matchesGroupWindow(group, page)
    return writeTransaction(db, () => {
      if (scope().selection_generation !== generation) return undefined
      const current = db.prepare('SELECT visited FROM publication_feed_groups WHERE record_ids = ?').get(group.record_ids)
      if (current?.visited !== group.visited) return undefined
      if (page?.filterUnsupported === true) return { unsupported: true }
      const { next } = db.prepare('SELECT coalesce(max(visited), 0) + 1 AS next FROM publication_feed_groups').get()
      if (page?.error === 'cursor_reset_required' && group.initialized) {
        db.prepare('UPDATE publication_feed_groups SET initialized = 0, cursor = NULL, through = NULL, visited = ? WHERE record_ids = ?')
          .run(next, group.record_ids)
        return { reset: true }
      }
      if (!valid) {
        db.prepare('UPDATE publication_feed_groups SET visited = ? WHERE record_ids = ?').run(next, group.record_ids)
        return { failed: true }
      }
      const sharedHead = probe && confirmsGroupHead(page, group.cursor) &&
        groupsShareHead(db.prepare('SELECT record_ids, initialized, cursor, through FROM publication_feed_groups').all(), group.cursor)
      db.prepare('UPDATE publication_feed_groups SET initialized = 1, cursor = ?, through = ?, visited = ? WHERE record_ids = ?')
        .run(page.cursor, page.has_more ? page.through : null, next, group.record_ids)
      const noticed = group.initialized ? JSON.stringify([...new Set(page.changes.map(({ record_id }) => record_id))]) : group.record_ids
      enqueuePublications(db, noticed, Boolean(group.initialized) && page.cursor !== group.cursor)
      return { complete: !page.has_more && (!group.initialized || group.through === null), sharedHead }
    })
  }

  async function catchUpFiltered(signal, budget) {
    const stopped = new Set()
    let generation
    let complete = 0
    let pages = 0
    let queriedScopes = false
    while (stopped.size < groups.length && canReadSource(signal, budget)) {
      const current = scope().selection_generation
      if (generation !== current) {
        stopped.clear()
        complete = 0
        generation = current
      }
      const snapshots = db.prepare('SELECT * FROM publication_feed_groups ORDER BY visited, record_ids').all()
      const pending = snapshots.filter(({ record_ids }) => !stopped.has(record_ids))
      if (!pending.length) break
      const firstIds = JSON.parse(pending[0].record_ids)
      const batch = !batchUnsupported && (pending.length > 1 || firstIds.length > 1) && typeof receiver.readSourceChangeGroups === 'function'
      const planned = pending.slice(0, batch ? budget.remaining : 1).map((group, index) => {
        const recordIds = index === 0 ? firstIds : JSON.parse(group.record_ids)
        const options = group.initialized
          ? { after: group.cursor, ...(group.through === null ? {} : { through: group.through }), recordIds } : { recordIds }
        return { group, options }
      })
      const probe = !queriedScopes && groupsShareHead(snapshots, planned[0].group.cursor)
      let responses
      if (batch) {
        const result = await readGroupPages(receiver, planned.map(({ options }) => options))
        if (signal.aborted) break
        if (result?.batchUnsupported === true) {
          budget.remaining--
          if (scope().selection_generation === generation) batchUnsupported = true
          continue
        }
        budget.remaining -= planned.length
        if (Array.isArray(result?.pages) && result.pages.length === planned.length) responses = result.pages
      } else {
        budget.remaining--
        responses = [await readPage(receiver, planned[0].options)]
      }
      if (signal.aborted) break
      queriedScopes = true
      const sharedProbe = probe && (!batch || planned.every(({ group, options: { recordIds } }, index) => {
        const page = responses?.[index]
        return echoesGroupSelection(page, recordIds) && confirmsGroupHead(page, group.cursor)
      }))
      for (const [index, { group, options: { recordIds } }] of planned.entries()) {
        const page = responses?.[index]
        const trustedPage = batch && page?.filterUnsupported === true ? undefined : page
        const applied = applyGroupPage(group, recordIds, trustedPage, generation, sharedProbe && index === 0)
        if (!applied || applied.reset) continue
        if (applied.unsupported) return { pages, unsupported: true }
        if (!applied.failed) pages++
        if (applied.sharedHead) return { pages, sourceComplete: true }
        if (applied.complete) complete++
        if (applied.complete || applied.failed) stopped.add(group.record_ids)
      }
    }
    return { pages, sourceComplete: complete === groups.length }
  }

  async function catchUp(signal) {
    const budget = { remaining: maxPages }
    if (!filterSourceChanges || filterUnsupported) return catchUpGlobal(signal, budget)
    const filtered = await catchUpFiltered(signal, budget)
    if (!filtered.unsupported) return filtered
    filterUnsupported = true
    const global = await catchUpGlobal(signal, budget)
    return { ...global, pages: filtered.pages + global.pages }
  }

  function reservePublications(queues, limit) {
    return writeTransaction(db, () => {
      const { correction_turn: previousTurn } = scope()
      const now = Date.now()
      const order = nextDispatchOrder(db)
      const claim = randomUUID()
      const reserve = db.prepare(`UPDATE publication_work SET dispatch_order = ?, dispatch_claim = ?, dispatch_lease_until = ?
        WHERE source_id = ? AND requested = ? AND dispatch_order = ? AND correction_pending = ?
          AND requested > completed AND dispatch_lease_until <= ?`)
      const batch = []
      let turn = previousTurn
      for (let checked = 0; checked < limit * 2 && batch.length < limit; checked++) {
        const lane = hasQueuedPublications(queues[turn]) ? turn : 1 - turn
        const queue = queues[lane]
        if (!hasQueuedPublications(queue)) break
        const job = queue.jobs[queue.position++]
        if (!reserve.run(order, claim, now + publicationLeaseMs, job.source_id, job.requested, job.dispatch_order, lane, now).changes) continue
        batch.push(job)
        turn = 1 - lane
      }
      if (turn !== previousTurn) db.prepare('UPDATE publication_feed SET correction_turn = ? WHERE singleton = 1').run(turn)
      return { batch, claim, order }
    })
  }

  function savePublication({ source_id, requested }, { record_id, revision, checkpoint }, stored) {
    const { payload, signature } = checkpoint
    const checkpointKey = sha256(`${payload}.${signature}`)
    if (stored.record_id !== null && (stored.record_id !== record_id || stored.revision > revision ||
      (stored.revision === revision && stored.checkpoint_key !== checkpointKey))) return false
    db.prepare(`UPDATE publication_work SET completed = ?, record_id = ?, revision = ?, checkpoint_key = ?,
      payload = ?, signature = ?, correction_pending = 0
      WHERE source_id = ?`).run(requested, record_id, revision, checkpointKey, payload, signature, source_id)
    if (stored.checkpoint_key === checkpointKey) return false
    db.prepare('DELETE FROM publication_acks WHERE source_id = ?').run(source_id)
    return true
  }

  function completePublications({ batch, claim, order }, results, completedAttempt) {
    const verified = new Map()
    for (const { source_id } of batch) {
      const result = results?.get(source_id)
      if (!result) continue
      const proof = verifyRevisionCheckpoint(result.checkpoint, publicKey)
      const [row] = proof?.records ?? []
      if (proof?.issuer === issuing.issuer && proof.records.length === 1 && row.record_id === result.record_id &&
        row.revision === result.revision && row.commitment) verified.set(source_id, result)
    }
    return writeTransaction(db, () => {
      scope()
      const release = db.prepare(`UPDATE publication_work SET dispatch_claim = NULL, dispatch_lease_until = 0,
        correction_pending = CASE WHEN ? THEN 0 ELSE correction_pending END
        WHERE source_id = ? AND requested = ? AND dispatch_order = ? AND dispatch_claim = ?
        RETURNING record_id, revision, checkpoint_key`)
      let published = 0
      for (const job of batch) {
        const stored = release.get(Number(completedAttempt), job.source_id, job.requested, order, claim)
        const result = verified.get(job.source_id)
        if (stored && result && savePublication(job, result, stored)) published++
      }
      return published
    })
  }

  async function publishPending(signal, notify, stop) {
    if (signal.aborted || sourcePaused()) return 0
    const jobs = db.prepare(pendingPublications).all(selected, Date.now())
    if (!jobs.length) return 0
    const availableWorkers = createPublicationReceiver ? maxPublicationWorkers : 1
    const batchSize = batchPublications ? Math.min(maxPublicationRecords, Math.ceil(jobs.length / availableWorkers)) : 1
    const workers = Math.min(Math.ceil(jobs.length / batchSize), availableWorkers)
    const withPublicationChecks = batchPublications && workers > 1
      ? PortableReceiver.coalescePublicationChecks(receiver, signal) : undefined
    const grouped = Map.groupBy(jobs, ({ correction_pending }) => correction_pending)
    const queues = [0, 1].map((lane) => ({ jobs: grouped.get(lane) ?? [], position: 0 }))
    const publish = async () => {
      if (signal.aborted) return 0
      const publisher = createPublicationReceiver ? await createPublicationReceiver() : receiver
      let published = 0
      while (queues.some(hasQueuedPublications) && !signal.aborted && !sourcePaused()) {
        const reservation = reservePublications(queues, batchSize)
        const { batch } = reservation
        if (!batch.length) continue
        let results
        try {
          if (batchPublications) {
            const publishBatch = () => publishPortableNotes(publisher, batch.map(({ source_id }) => source_id), issuing)
            results = withPublicationChecks ? await withPublicationChecks(publisher, publishBatch) : await publishBatch()
          } else {
            const [{ source_id }] = batch
            results = new Map([[source_id, await publishPortableNote(publisher, source_id, issuing)]])
          }
        } catch {}
        const completed = completePublications(reservation, signal.aborted ? undefined : results, !signal.aborted && !sourcePaused())
        published += completed
        if (completed) notify()
      }
      return published
    }
    const counts = await settleLanes(Array.from({ length: workers }, () => publish), stop)
    return counts.reduce((count, value) => count + value, 0)
  }

  function hasAuditPin(target) {
    return Boolean(target.audit && db.prepare('SELECT audit_key FROM publication_auditors WHERE witness_key = ?')
      .get(target.key)?.audit_key === target.audit.key)
  }

  function reserveAudit(target) {
    return writeTransaction(db, () => {
      scope()
      if (!hasAuditPin(target)) return undefined
      const now = Date.now()
      const due = db.prepare(dueAudits).all(target.key, now, selected, maxAuditRecords)
      if (!due.length) return undefined
      const claim = randomUUID()
      const reserve = db.prepare('UPDATE publication_acks SET audit_due = ?, audit_claim = ? WHERE source_id = ? AND witness_key = ?')
      for (const { source_id } of due) reserve.run(now + auditLeaseMs, claim, source_id, target.key)
      return { due, claim }
    })
  }

  function completeAudit(target, { due, claim }, proof) {
    return writeTransaction(db, () => {
      scope()
      if (!hasAuditPin(target)) return 0
      const lost = db.prepare(`DELETE FROM publication_acks WHERE source_id = ? AND witness_key = ?
        AND checkpoint_key = ? AND audit_claim = ? AND EXISTS (
          SELECT 1 FROM publication_work w WHERE w.source_id = publication_acks.source_id
            AND w.checkpoint_key = publication_acks.checkpoint_key
        )`)
      let losses = 0
      for (const item of due) {
        const row = proof?.get(item.record_id)
        if (row?.conflict === false && (row.revision === null || row.revision < item.revision)) {
          losses += lost.run(item.source_id, target.key, item.checkpoint_key, claim).changes
        }
      }
      db.prepare(`UPDATE publication_acks SET audit_due = ?, audit_claim = NULL WHERE witness_key = ? AND audit_claim = ?
        AND ${selectedRecords}`).run(Date.now() + witnessAuditIntervalMs, target.key, claim,
        JSON.stringify(due.map(({ source_id }) => source_id)))
      return losses
    })
  }

  async function auditPending(target, signal) {
    if (!target.audit || signal.aborted) return auditCounts()
    const reserved = reserveAudit(target)
    if (!reserved) return auditCounts()
    const recordIds = reserved.due.map(({ record_id }) => record_id)
    const proof = await readWitnessAudit(target.audit, { issuer: issuing.issuer, issuerKey, recordIds, signal })
    return { auditRequests: 1, auditRecords: recordIds.length, auditFailures: Number(!proof),
      retentionLosses: completeAudit(target, reserved, signal.aborted ? undefined : proof) }
  }

  function signDelivery(rows) {
    for (let size = rows.length; size > 1; size = Math.floor(size / 2)) {
      const batch = rows.slice(0, size)
      try {
        const envelope = signRevisionCheckpoint({ issuer: issuing.issuer, records: batch.map(({ record }) => record) }, privateKey)
        return { ...envelope, members: batch.map(({ member }) => member) }
      } catch (error) {
        if (!(error instanceof RangeError)) throw error
      }
    }
    const [{ envelope, member }] = rows
    return { ...envelope, members: [member] }
  }

  function stagedDelivery(target) {
    const staged = db.prepare(`SELECT batch_id, payload, signature, members FROM publication_delivery_batches
      WHERE witness_key = ?`).get(target.key)
    if (staged) return { ...staged, members: JSON.parse(staged.members) }

    const rows = []
    const ids = new Set()
    for (const entry of db.prepare(pendingDeliveries).iterate(selected, target.key)) {
      const { source_id, record_id, revision, checkpoint_key, payload, signature } = entry
      const envelope = { payload, signature }
      const proof = verifyRevisionCheckpoint(envelope, publicKey)
      const [record] = proof?.records ?? []
      if (proof?.version !== 2 || proof.issuer !== issuing.issuer || proof.records.length !== 1 ||
        record.record_id !== record_id || record.revision !== revision || !record.commitment || ids.has(record_id) ||
        sha256(`${payload}.${signature}`) !== checkpoint_key) continue
      rows.push({ envelope, record, member: { source_id, checkpoint_key } })
      ids.add(record_id)
      if (rows.length === maxDeliveryRecords) break
    }
    if (!rows.length) return undefined
    const batch = { batch_id: randomUUID(), ...signDelivery(rows) }
    db.prepare('INSERT INTO publication_delivery_batches VALUES (?, ?, ?, ?, ?)')
      .run(target.key, batch.batch_id, batch.payload, batch.signature, JSON.stringify(batch.members))
    return batch
  }

  function reserveDelivery(target) {
    return writeTransaction(db, () => {
      scope()
      const now = Date.now()
      const pacing = db.prepare('SELECT retry_at, lease_until FROM publication_delivery_pacing WHERE witness_key = ?').get(target.key)
      if (pacing && (pacing.retry_at > now || pacing.lease_until > now)) return deliveryBlocked
      const batch = stagedDelivery(target)
      if (!batch) return undefined
      const claim = randomUUID()
      db.prepare(`INSERT INTO publication_delivery_pacing (witness_key, lease_until, claim) VALUES (?, ?, ?)
        ON CONFLICT(witness_key) DO UPDATE SET lease_until = excluded.lease_until, claim = excluded.claim`)
        .run(target.key, Math.min(Date.now() + deliveryLeaseMs, Number.MAX_SAFE_INTEGER), claim)
      return { ...batch, claim }
    })
  }

  function completeDelivery(target, batch, { acknowledged, retryAt }) {
    return writeTransaction(db, () => {
      if (retryAt !== undefined) {
        db.prepare(`UPDATE publication_delivery_pacing SET retry_at = ?, lease_until = 0, claim = NULL
          WHERE witness_key = ? AND claim = ?`).run(retryAt, target.key, batch.claim)
        return 0
      }
      const released = db.prepare('DELETE FROM publication_delivery_pacing WHERE witness_key = ? AND claim = ?')
        .run(target.key, batch.claim)
      if (!released.changes || !acknowledged ||
        db.prepare('SELECT selection FROM publication_feed WHERE singleton = 1').get()?.selection !== selection) return 0
      const completed = db.prepare('DELETE FROM publication_delivery_batches WHERE witness_key = ? AND batch_id = ?')
        .run(target.key, batch.batch_id)
      if (!completed.changes) return 0
      const auditDue = hasAuditPin(target) ? Date.now() + witnessAuditIntervalMs : 0
      const save = db.prepare(`INSERT INTO publication_acks (source_id, witness_key, checkpoint_key, audit_due)
        SELECT source_id, ?, checkpoint_key, ? FROM publication_work WHERE source_id = ? AND checkpoint_key = ?
        ON CONFLICT(source_id, witness_key) DO UPDATE SET checkpoint_key = excluded.checkpoint_key,
          audit_due = excluded.audit_due, audit_claim = NULL
        WHERE checkpoint_key <> excluded.checkpoint_key OR audit_claim IS NOT NULL`)
      return batch.members.reduce((count, { source_id, checkpoint_key }) =>
        count + save.run(target.key, auditDue, source_id, checkpoint_key).changes, 0)
    })
  }

  async function deliverTarget(target, signal, publication) {
    const audited = await auditPending(target, signal)
    let acknowledged = 0
    let attempts = 0
    let waitForPublication = false
    while (attempts < maxDeliveryBatches && !signal.aborted) {
      if (batchPublications && waitForPublication && !publication.windowSignal.aborted) {
        await delay(deliveryWindowMs, undefined, { signal: publication.windowSignal }).catch((error) => {
          if (error.name !== 'AbortError') throw error
        })
        if (signal.aborted) break
      }
      const available = publication.available.promise
      const batch = reserveDelivery(target)
      if (batch === deliveryBlocked) break
      if (!batch) {
        if (publication.finished.signal.aborted) break
        await available
        waitForPublication = true
        continue
      }
      attempts++
      const result = await deliverCheckpoint(target, batch, signal)
      acknowledged += completeDelivery(target, batch, result)
      if (!result.acknowledged) break
      waitForPublication = true
    }
    return { ...audited, acknowledged }
  }

  async function reconcile(signal) {
    const stop = new AbortController()
    const laneSignal = AbortSignal.any([signal, stop.signal])
    const finished = new AbortController()
    const publication = { finished, windowSignal: AbortSignal.any([laneSignal, finished.signal]), available: Promise.withResolvers() }
    const notify = () => {
      publication.available.resolve()
      publication.available = Promise.withResolvers()
    }
    const sourceLane = async () => {
      try {
        const progress = await catchUp(laneSignal)
        return { ...progress, published: await publishPending(laneSignal, notify, stop) }
      } finally {
        finished.abort()
        notify()
      }
    }
    const lanes = [sourceLane, ...targets.map((target) => () => deliverTarget(target, laneSignal, publication))]
    laneSignal.addEventListener('abort', notify, { once: true })
    let results
    try {
      results = await settleLanes(lanes, stop)
    } finally {
      laneSignal.removeEventListener('abort', notify)
    }
    const [progress, ...targetsResults] = results
    const delivered = { ...auditCounts(), acknowledged: 0 }
    for (const value of targetsResults) for (const name of Object.keys(delivered)) delivered[name] += value[name]
    const deliveries = auditsEnabled ? delivered : { acknowledged: delivered.acknowledged }
    scope()
    const remaining = db.prepare(`SELECT count(*) AS count FROM publication_work WHERE ${selectedRecords} AND requested > completed`)
    const remainingReceipts = db.prepare(`SELECT count(*) AS count FROM (${pendingDeliveries})`)
    return { ...progress, ...deliveries, pendingPublications: remaining.get(selected).count,
      pendingDeliveries: targets.reduce((sum, target) => sum + remainingReceipts.get(selected, target.key).count, 0) }
  }

  return {
    run({ signal } = {}) {
      if (closing) throw new Error('The publication reconciler is closed.')
      const runSignal = signal ? AbortSignal.any([signal, closingSignal.signal]) : closingSignal.signal
      active ??= reconcile(runSignal).finally(() => { active = undefined })
      return active
    },
    close() {
      if (!closing) {
        closingSignal.abort()
        closing = Promise.resolve(active).finally(() => db.close())
      }
      return closing
    },
  }
}
