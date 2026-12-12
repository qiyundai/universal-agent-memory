import { createHash, createPrivateKey, createPublicKey, KeyObject } from 'node:crypto'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { issuerFingerprint } from './portable-attestations.mjs'
import { verifyRevisionCheckpoint } from './portable-revision-proof.mjs'
import { publishPortableNote } from './portable-signed-publisher.mjs'
import { writeTransaction } from './portable-witness-state.mjs'

const maxPages = 8
const maxAcknowledgmentBytes = 4096
const deliveryTimeout = 5_000
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const loopback = new Set(['127.0.0.1', '[::1]'])

const schema = `
  CREATE TABLE IF NOT EXISTS publication_feed (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    binding TEXT NOT NULL,
    selection TEXT NOT NULL,
    sequence INTEGER NOT NULL DEFAULT 0,
    initialized INTEGER NOT NULL DEFAULT 0 CHECK(initialized IN (0, 1)),
    cursor TEXT,
    through TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS publication_work (
    source_id TEXT PRIMARY KEY,
    requested INTEGER NOT NULL CHECK(requested >= completed),
    completed INTEGER NOT NULL DEFAULT 0 CHECK(completed >= 0),
    record_id TEXT,
    revision INTEGER,
    checkpoint_key TEXT,
    payload TEXT,
    signature TEXT
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS publication_acks (
    source_id TEXT NOT NULL REFERENCES publication_work(source_id),
    witness_key TEXT NOT NULL,
    checkpoint_key TEXT NOT NULL,
    PRIMARY KEY (source_id, witness_key)
  ) STRICT, WITHOUT ROWID;
`

const enqueueRecords = `INSERT INTO publication_work (source_id, requested)
  SELECT value, 1 FROM json_each(?) WHERE true
  ON CONFLICT(source_id) DO UPDATE SET requested = requested + 1`
const selectedRecords = 'source_id IN (SELECT value FROM json_each(?))'
const pendingPublications = `SELECT source_id, requested FROM publication_work
  WHERE ${selectedRecords} AND requested > completed ORDER BY source_id`
const pendingDeliveries = `SELECT source_id, checkpoint_key, payload, signature FROM publication_work
  WHERE ${selectedRecords} AND checkpoint_key IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM publication_acks a WHERE a.source_id = publication_work.source_id
      AND a.witness_key = ? AND a.checkpoint_key = publication_work.checkpoint_key
  ) ORDER BY source_id`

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
  const targets = witnesses.map(({ endpoint: value, token }) => {
    const url = endpoint(value, true)
    if (typeof token !== 'string' || token.length > 4096 || !/^[A-Za-z0-9._~+/-]+=*$/u.test(token)) {
      throw new TypeError('Provide a valid witness writer credential.')
    }
    return { url, token, key: sha256(url) }
  })
  if (new Set(targets.map(({ key }) => key)).size !== targets.length) throw new TypeError('Use distinct witness endpoints.')
  const selected = JSON.stringify([...recordIds].sort())
  return { binding, selected, selection: sha256(selected), targets, privateKey, publicKey }
}

function openState(file, { binding, selected, selection }) {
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
      const prior = db.prepare('SELECT binding, selection FROM publication_feed WHERE singleton = 1').get()
      if (prior && prior.binding !== binding) throw new Error('The publication state is pinned to a different source or issuer.')
      if (prior?.selection === selection) return
      db.prepare(`INSERT INTO publication_feed (singleton, binding, selection) VALUES (1, ?, ?)
        ON CONFLICT(singleton) DO UPDATE SET selection = excluded.selection, sequence = sequence + 1`).run(binding, selection)
      db.prepare(enqueueRecords).run(selected)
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

async function readAcknowledgment(response) {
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
  return value && Object.keys(value).length === 1 && (Object.is(value.accepted, 0) || value.accepted === 1)
}

async function deliverCheckpoint({ url, token }, { payload, signature }, signal) {
  try {
    const response = await fetch(url, { method: 'POST', redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(deliveryTimeout)]),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ payload, signature }) })
    return await readAcknowledgment(response)
  } catch {
    return false
  }
}

export function openPublicationReconciler({ file, source, receiver, signing, recordIds, witnesses }) {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error('Publication reconciliation requires TLS verification.')
  const config = configuration({ source, signing, recordIds, witnesses })
  const { selected, selection, targets, privateKey, publicKey } = config
  const issuing = { issuer: signing.issuer, privateKey }
  const chosenIds = new Set(JSON.parse(selected))
  const db = openState(file, config)
  const closingSignal = new AbortController()
  let active
  let closing

  function scope() {
    const state = db.prepare('SELECT selection, sequence, initialized, cursor, through FROM publication_feed WHERE singleton = 1').get()
    if (state?.selection !== selection) throw new Error('The configured publication records changed in another process.')
    return state
  }

  async function catchUp(signal) {
    let pages = 0
    for (let count = 0; count < maxPages && !signal.aborted; count++) {
      const prior = scope()
      let anchored = !prior.initialized
      let page = await readPage(receiver, anchored ? {} : { after: prior.cursor, through: prior.through ?? undefined })
      if (page?.error === 'cursor_reset_required' && !anchored && !signal.aborted) {
        anchored = true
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
        db.prepare(enqueueRecords).run(noticed)
        return true
      })
      if (!applied) continue
      pages++
      if (!page.has_more && (anchored || prior.through === null)) return { pages, sourceComplete: true }
    }
    return { pages, sourceComplete: false }
  }

  function savePublication({ source_id, requested }, { record_id, revision, checkpoint }) {
    const { payload, signature } = checkpoint
    const checkpointKey = sha256(`${payload}.${signature}`)
    return writeTransaction(db, () => {
      scope()
      const stored = db.prepare('SELECT record_id, revision, checkpoint_key FROM publication_work WHERE source_id = ?').get(source_id)
      if (stored.record_id !== null && (stored.record_id !== record_id || stored.revision > revision ||
        (stored.revision === revision && stored.checkpoint_key !== checkpointKey))) return false
      db.prepare(`UPDATE publication_work SET completed = max(completed, ?),
        record_id = ?, revision = ?, checkpoint_key = ?, payload = ?, signature = ? WHERE source_id = ?`)
        .run(requested, record_id, revision, checkpointKey, payload, signature, source_id)
      if (stored.checkpoint_key === checkpointKey) return false
      db.prepare('DELETE FROM publication_acks WHERE source_id = ?').run(source_id)
      return true
    })
  }

  async function publishPending(signal) {
    let published = 0
    for (const job of db.prepare(pendingPublications).all(selected)) {
      if (signal.aborted) break
      scope()
      let result
      try {
        result = await publishPortableNote(receiver, job.source_id, issuing)
      } catch {
        continue
      }
      const proof = verifyRevisionCheckpoint(result.checkpoint, publicKey)
      const [row] = proof?.records ?? []
      if (proof?.issuer !== issuing.issuer || proof.records.length !== 1 || row.record_id !== result.record_id ||
        row.revision !== result.revision || !row.commitment) continue
      if (savePublication(job, result)) published++
    }
    return published
  }

  function acknowledge(target, delivery) {
    return writeTransaction(db, () => {
      scope()
      return db.prepare(`INSERT INTO publication_acks (source_id, witness_key, checkpoint_key)
        SELECT source_id, ?, checkpoint_key FROM publication_work WHERE source_id = ? AND checkpoint_key = ?
        ON CONFLICT(source_id, witness_key) DO UPDATE SET checkpoint_key = excluded.checkpoint_key
        WHERE checkpoint_key <> excluded.checkpoint_key`).run(target.key, delivery.source_id, delivery.checkpoint_key).changes
    })
  }

  async function deliverPending(signal) {
    const counts = await Promise.allSettled(targets.map(async (target) => {
      let acknowledged = 0
      for (const delivery of db.prepare(pendingDeliveries).all(selected, target.key)) {
        if (signal.aborted) break
        scope()
        if (await deliverCheckpoint(target, delivery, signal)) acknowledged += acknowledge(target, delivery)
      }
      return acknowledged
    }))
    const failed = counts.find(({ status }) => status === 'rejected')
    if (failed) throw failed.reason
    return counts.reduce((sum, count) => sum + count.value, 0)
  }

  async function reconcile(signal) {
    const progress = await catchUp(signal)
    const published = await publishPending(signal)
    const acknowledged = await deliverPending(signal)
    scope()
    const remaining = db.prepare(`SELECT count(*) AS count FROM publication_work WHERE ${selectedRecords} AND requested > completed`)
    const remainingReceipts = db.prepare(`SELECT count(*) AS count FROM (${pendingDeliveries})`)
    return { ...progress, published, acknowledged, pendingPublications: remaining.get(selected).count,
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
