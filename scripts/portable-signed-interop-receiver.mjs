import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'

const maxInput = 2 * 1024 * 1024
const maxReply = 2 * 1024 * 1024
const pageSize = 250
const pageBudget = 8

const retryFallbackMs = 5_000
const minimumRetryMs = 1_000
export const maxReportedRetryMs = 86_400_000
const weekdayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const imfDate = /^(?<weekday>[A-Z][a-z]{2}), (?<day>\d{2}) (?<month>[A-Z][a-z]{2}) (?<year>\d{4}) (?<clock>\d{2}:\d{2}:\d{2}) GMT$/u
const rfc850Date = /^(?<weekday>Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (?<day>\d{2})-(?<month>[A-Z][a-z]{2})-(?<year>\d{2}) (?<clock>\d{2}:\d{2}:\d{2}) GMT$/u
const asctimeDate = /^(?<weekday>[A-Z][a-z]{2}) (?<month>[A-Z][a-z]{2}) (?<day>\d{2}| \d) (?<clock>\d{2}:\d{2}:\d{2}) (?<year>\d{4})$/u

function parseHttpDate(value, now) {
  const date = (imfDate.exec(value) ?? rfc850Date.exec(value) ?? asctimeDate.exec(value))?.groups
  if (!date) return undefined
  const month = monthNames.indexOf(date.month)
  const day = Number(date.day)
  const [hour, minute, second] = date.clock.split(':').map(Number)
  if (month < 0 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) return undefined
  let year = Number(date.year)
  const time = new Date(0)
  time.setUTCHours(hour, minute, Math.min(second, 59), 0)
  if (date.year.length === 2) {
    const limit = new Date(now)
    limit.setUTCFullYear(limit.getUTCFullYear() + 50)
    year += Math.floor(limit.getUTCFullYear() / 100) * 100
    if (time.setUTCFullYear(year, month, day) > limit.getTime()) year -= 100
  }
  const deadline = time.setUTCFullYear(year, month, day)
  if (year < 1900 || time.getUTCDate() !== day || weekdayNames[time.getUTCDay()] !== date.weekday.slice(0, 3)) return undefined
  return deadline + (second === 60 ? 1000 : 0)
}

export function retryDeadline(header, now) {
  const value = header?.trim() ?? ''
  const latest = Number.MAX_SAFE_INTEGER
  const floor = Math.min(now + minimumRetryMs, latest)
  if (/^\d+$/u.test(value)) {
    const seconds = Number(value)
    if (seconds > Math.floor((latest - now) / 1000)) return latest
    return seconds === 0 ? floor : now + seconds * 1000
  }
  const date = parseHttpDate(value, now)
  if (date === undefined) return Math.min(now + retryFallbackMs, latest)
  return date > now ? date : floor
}

export function reportedRetryDuration(deadline, now) {
  return Math.min(maxReportedRetryMs, Math.max(minimumRetryMs, deadline - now))
}

const payloadFields = ['version', 'issuer', 'record', 'receipts', 'ancestors']
const recordFields = ['id', 'space_id', 'path', 'title', 'markdown', 'revision', 'status', 'derived']
const receiptFields = ['endpoint', 'space_id', 'record_id', 'revision', 'witness']
const ancestorFields = ['id', 'revision']
const committedAncestorFields = [...ancestorFields, 'commitment']
const witnessFields = ['version', 'issuer', 'issuer_key', 'nonce', 'records']
const epochWitnessFields = ['version', 'issuer', 'issuer_key', 'epoch', 'policy', 'nonce', 'records']
const witnessRecordFields = ['record_id', 'revision']
const committedWitnessRecordFields = [...witnessRecordFields, 'commitment', 'conflict']
const checkpointFields = ['version', 'issuer', 'issuer_key', 'records']
const committedCheckpointRecordFields = [...witnessRecordFields, 'commitment']
const handoffFields = ['version', 'issuer', 'issuer_key', 'from_epoch', 'to_epoch', 'from_policy', 'to_policy', 'snapshot']
const maxHandoffMembers = 16
const maxHandoffCheckpoints = 1024
const maxStagedBytes = 32 * 1024 * 1024
const maxStageBatchBytes = 1024 * 1024
const handoffInputs = new Map([
  ['stage_witness_handoff', ['checkpoints']],
  ['discard_witness_handoff', []],
  ['adopt_witness_handoff', ['checkpoints', 'retirement', 'installation']],
])

const schema = `
  CREATE TABLE IF NOT EXISTS authority (slot INTEGER PRIMARY KEY, binding TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS recall_retry (scope TEXT PRIMARY KEY, retry_at INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS witness_authority (slot INTEGER PRIMARY KEY, binding TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS copies (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, payload TEXT NOT NULL, signature TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS untracked_copy_writes (slot INTEGER PRIMARY KEY, generation INTEGER NOT NULL) STRICT;
  INSERT OR IGNORE INTO untracked_copy_writes VALUES (1, 0);
  ${['INSERT', 'UPDATE', 'DELETE'].map((action) => `CREATE TRIGGER IF NOT EXISTS count_copy_${action.toLowerCase()}
    AFTER ${action} ON copies BEGIN UPDATE untracked_copy_writes SET generation = generation + 1 WHERE slot = 1; END;`).join('\n  ')}
  CREATE TABLE IF NOT EXISTS publisher_observed (
    authority TEXT NOT NULL, record_id TEXT NOT NULL, revision INTEGER NOT NULL, unavailable INTEGER NOT NULL,
    PRIMARY KEY (authority, record_id)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS observed (id TEXT PRIMARY KEY, revision INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS issuer_unavailable (id TEXT PRIMARY KEY, generation INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS witness_observed (
    id TEXT PRIMARY KEY, revision INTEGER NOT NULL, commitment TEXT, conflict INTEGER NOT NULL DEFAULT 0 CHECK(conflict IN (0, 1))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS quorum_observed (
    member_key TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, commitment TEXT,
    conflict INTEGER NOT NULL CHECK(conflict IN (0, 1)), PRIMARY KEY (member_key, id)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS targets (id TEXT PRIMARY KEY, subscription TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS watch_intent (slot INTEGER PRIMARY KEY, subscription TEXT NOT NULL, membership TEXT, record_ids TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS scope (
    slot INTEGER PRIMARY KEY, subscription TEXT NOT NULL, membership TEXT, cursor TEXT, through TEXT, pending INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS watch_progress (
    slot INTEGER PRIMARY KEY, generation INTEGER NOT NULL, drained INTEGER NOT NULL CHECK(drained IN (0, 1))
  ) STRICT;
  INSERT OR IGNORE INTO watch_progress VALUES (1, 0, 0);
  CREATE TRIGGER IF NOT EXISTS reset_watch_progress
    AFTER UPDATE OF subscription, membership ON scope
    WHEN old.subscription IS NOT new.subscription OR old.membership IS NOT new.membership
    BEGIN UPDATE watch_progress SET generation = generation + 1, drained = 0 WHERE slot = 1; END;
  CREATE TABLE IF NOT EXISTS witness_handoff_pending (slot INTEGER PRIMARY KEY, payload TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS witness_handoff_activation (slot INTEGER PRIMARY KEY, payload TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS witness_handoff_checkpoints (digest TEXT PRIMARY KEY, encoded_bytes INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS witness_handoff_rows (
    id TEXT PRIMARY KEY, revision INTEGER NOT NULL, commitment TEXT, conflict INTEGER NOT NULL CHECK(conflict IN (0, 1))
  ) STRICT, WITHOUT ROWID;
`

const conflictingCommitments = `previous.conflict OR excluded.conflict OR
  (previous.commitment IS NOT NULL AND excluded.commitment IS NOT NULL AND previous.commitment <> excluded.commitment)`

function mergeWitnessRows(table, identity, source) {
  const keys = identity.join(', ')
  const parameters = identity.map(() => '?').join(', ')
  const commitment = `CASE WHEN excluded.revision > previous.revision THEN excluded.commitment
    WHEN ${conflictingCommitments} THEN NULL ELSE coalesce(previous.commitment, excluded.commitment) END`
  const conflict = `CASE WHEN excluded.revision > previous.revision THEN excluded.conflict ELSE (${conflictingCommitments}) END`
  return `INSERT INTO ${table} AS previous (${keys}, revision, commitment, conflict) ${source ?? `VALUES (${parameters}, ?, ?, ?)`}
  ON CONFLICT(${keys}) DO UPDATE SET revision = excluded.revision, commitment = ${commitment}, conflict = ${conflict}
  WHERE excluded.revision > previous.revision OR (excluded.revision = previous.revision AND
    ((${commitment}) IS NOT previous.commitment OR (${conflict}) IS NOT previous.conflict))`
}

const clearHandoff = `DELETE FROM witness_handoff_rows;
  DELETE FROM witness_handoff_checkpoints;
  DELETE FROM witness_handoff_pending;`

class ResetScope extends Error {}
class SnapshotChanged extends Error {}
class RecallDeferred extends Error {}
class StoreChanged extends Error {}

function requireValue(condition) {
  if (!condition) throw new Error('Invalid adapter input or authority proof.')
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function text(value, limit) {
  return typeof value === 'string' && value.length <= limit && value.trim().length > 0 && !value.includes('\0') && value.isWellFormed()
}

function avoidsSecrets(value, secrets) {
  return typeof value !== 'string' || secrets.every((secret) => !value.includes(secret))
}

function revision(value) {
  return Number.isSafeInteger(value) && value > 0
}

function validEpoch(value) {
  return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

function isCommitment(value) {
  return typeof value === 'string' && value.length === 64 && /^[a-f0-9]{64}$/u.test(value)
}

function fields(value, names) {
  requireValue(object(value) && Reflect.ownKeys(value).length === names.length && names.every((name) => Object.hasOwn(value, name)))
  return Object.fromEntries(names.map((name) => [name, value[name]]))
}

function canonicalBase64(value, limit) {
  requireValue(typeof value === 'string' && value.length <= limit && /^[A-Za-z0-9_-]+$/u.test(value))
  const decoded = Buffer.from(value, 'base64url')
  requireValue(decoded.toString('base64url') === value)
  return decoded
}

function endpoint(value, bareOrigin = false) {
  requireValue(text(value, 2048) && !value.includes('?') && !value.includes('#'))
  const url = new URL(value)
  const loopbackHttp = url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)
  requireValue((url.href === value || (bareOrigin && url.href === value + '/')) &&
    (url.protocol === 'https:' || loopbackHttp) && !url.username && !url.password)
  return url
}

function credential(value) {
  requireValue(typeof value === 'string' && /^[!-~]{1,4096}$/u.test(value) && !/\s/u.test(value))
  return value
}

function authorityKey(url, space) {
  return JSON.stringify([url, space])
}

function signingKey(value) {
  const bytes = canonicalBase64(value, 128)
  const key = createPublicKey({ key: bytes, format: 'der', type: 'spki' })
  requireValue(key.asymmetricKeyType === 'ed25519' && key.export({ format: 'der', type: 'spki' }).equals(bytes))
  return { key, fingerprint: createHash('sha256').update(bytes).digest('base64url') }
}

function signingAuthority(value) {
  requireValue(object(value))
  return { ...signingKey(value.public_key), url: endpoint(value.endpoint, true), bearer: credential(value.bearer) }
}

function configuredIssuer(value) {
  const authority = signingAuthority(value)
  requireValue(text(value.name, 256) && (value.pull === undefined || typeof value.pull === 'boolean'))
  return { ...authority, name: value.name, pull: value.pull === true,
    binding: JSON.stringify([value.name, authority.url.href, value.public_key]) }
}

function configuredWitness(value) {
  const authority = signingAuthority(value)
  return { ...authority, binding: JSON.stringify([authority.url.href, value.public_key]) }
}

function witnessRoster(members, max_faults, epoch, issuer) {
  requireValue(Number.isSafeInteger(max_faults) && max_faults >= 0 && members.length > max_faults)
  const keys = new Set(members.map(({ fingerprint }) => fingerprint))
  requireValue(keys.size === members.length && !keys.has(issuer.fingerprint))
  const fingerprints = [...keys].sort()
  const binding = JSON.stringify({ members: fingerprints, max_faults, ...(epoch === undefined ? {} : { epoch }) })
  const digest = createHash('sha256').update(JSON.stringify([fingerprints, max_faults]), 'utf8').digest('hex')
  return { members, epoch, minimum: Math.floor((members.length + max_faults) / 2) + 1, binding, digest }
}

function configuredQuorum(value, issuer, secrets) {
  const epochBound = object(value) && Object.hasOwn(value, 'epoch')
  const { members, max_faults, epoch } = fields(value, epochBound ? ['members', 'max_faults', 'epoch'] : ['members', 'max_faults'])
  requireValue(Array.isArray(members) && (!epochBound || (validEpoch(epoch) && members.length <= maxHandoffMembers)))
  const configured = members.map(signingAuthority)
  requireValue(configured.every(({ url }) => avoidsSecrets(url.href, secrets)))
  return witnessRoster(configured, max_faults, epoch, issuer)
}

function configuredPredecessor(value, issuer) {
  const { epoch, max_faults, members } = fields(value, ['epoch', 'max_faults', 'members'])
  requireValue(validEpoch(epoch) && Array.isArray(members) && members.length <= maxHandoffMembers)
  return witnessRoster(members.map((member) => signingKey(fields(member, ['public_key']).public_key)), max_faults, epoch, issuer)
}

function configuredPublishers(values) {
  requireValue(Array.isArray(values) && values.length <= 100)
  const publishers = new Map()
  for (const value of values) {
    requireValue(object(value) && text(value.space_id, 128))
    const url = endpoint(value.endpoint)
    const identity = authorityKey(url.href, value.space_id)
    requireValue(!publishers.has(identity))
    publishers.set(identity, { url, bearer: credential(value.bearer) })
  }
  return publishers
}

function signedPayload(value, key, domain, limit, versions = [1, 2]) {
  const bundle = fields(value, ['payload', 'signature'])
  const bytes = canonicalBase64(bundle.payload, limit)
  const signature = canonicalBase64(bundle.signature, 86)
  const json = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  const decoded = JSON.parse(json)
  requireValue(object(decoded) && versions.includes(decoded.version) && signature.length === 64 &&
    verify(null, Buffer.from(`${domain}-v${decoded.version}.${bundle.payload}`, 'ascii'), key, signature))
  return { bundle, decoded, json }
}

function checkpointRows(envelope, issuer) {
  const { decoded, json } = signedPayload(envelope, issuer.key, 'uam-revision-checkpoint', 128 * 1024)
  const payload = fields(decoded, checkpointFields)
  requireValue(payload.issuer === issuer.name && payload.issuer_key === issuer.fingerprint &&
    Array.isArray(payload.records) && payload.records.length > 0 && payload.records.length <= 100)
  const records = payload.records.map((value) => fields(value, payload.version === 1 ? witnessRecordFields : committedCheckpointRecordFields))
  requireValue(records.every((row) => text(row.record_id, 128) && avoidsSecrets(row.record_id, issuer.secrets) && revision(row.revision) &&
    (payload.version === 1 || row.commitment === null || isCommitment(row.commitment))) &&
    new Set(records.map(({ record_id }) => record_id)).size === records.length && JSON.stringify({ ...payload, records }) === json)
  return records
}

function checkpointSnapshot(envelopes, issuer) {
  requireValue(Array.isArray(envelopes) && envelopes.length <= maxHandoffCheckpoints)
  const rows = new Map()
  for (const envelope of envelopes) {
    for (const { record_id, revision, commitment = null } of checkpointRows(envelope, issuer)) {
      const previous = rows.get(record_id)
      if (!previous || revision > previous.revision) {
        rows.set(record_id, { record_id, revision, commitment, conflict: false })
      } else if (previous.revision === revision && !previous.conflict && commitment !== null && commitment !== previous.commitment) {
        previous.conflict = previous.commitment !== null
        previous.commitment = previous.conflict ? null : commitment
      }
    }
  }
  const records = [...rows.values()].map((row) => ({ key: Buffer.from(row.record_id, 'utf8'), row }))
    .sort((left, right) => Buffer.compare(left.key, right.key)).map(({ row }) => row)
  return { records, digest: snapshotDigest(records, issuer) }
}

function snapshotDigest(records, issuer) {
  const header = JSON.stringify({ issuer: issuer.name, issuer_key: issuer.fingerprint })
  const hash = createHash('sha256').update(`uam-witness-snapshot-v1.${header.slice(0, -1)},"records":[`)
  let separator = ''
  for (const { record_id, revision, commitment, conflict } of records) {
    hash.update(separator + JSON.stringify({ record_id, revision, commitment, conflict: Boolean(conflict) }))
    separator = ','
  }
  return hash.update(']}').digest('hex')
}

function handoffQuorum(proofs, roster, payload, role) {
  requireValue(Array.isArray(proofs) && proofs.length <= maxHandoffMembers)
  const keys = new Map(roster.members.map(({ fingerprint, key }) => [fingerprint, key]))
  const message = Buffer.from(`uam-witness-handoff-${role}-v1.${payload}`, 'ascii')
  const verified = new Set()
  for (const entry of proofs) {
    try {
      const { fingerprint, envelope } = fields(entry, ['fingerprint', 'envelope'])
      const key = keys.get(fingerprint)
      if (!key || verified.has(fingerprint)) continue
      const { payload: claimed, signature: encoded } = fields(envelope, ['payload', 'signature'])
      if (claimed !== payload) continue
      const signature = canonicalBase64(encoded, 86)
      if (signature.length === 64 && verify(null, message, key, signature)) verified.add(fingerprint)
    } catch {}
  }
  return verified.size >= roster.minimum
}

function configuredHandoff(value, successor, issuer, operation) {
  requireValue(successor?.epoch > 0)
  const adopting = operation === 'adopt_witness_handoff'
  const staged = adopting && value?.staged === true
  const inputs = staged ? ['staged', 'retirement', 'installation'] : handoffInputs.get(operation)
  const { predecessor, transition, checkpoints, retirement, installation } = fields(value, ['predecessor', 'transition', ...inputs])
  const from = configuredPredecessor(predecessor, issuer)
  const handoff = fields(transition, handoffFields)
  requireValue(handoff.version === 1 && handoff.issuer === issuer.name && handoff.issuer_key === issuer.fingerprint &&
    validEpoch(handoff.from_epoch) && validEpoch(handoff.to_epoch) && handoff.from_epoch === from.epoch &&
    handoff.to_epoch === successor.epoch && successor.epoch === from.epoch + 1 && handoff.from_policy === from.digest &&
    handoff.to_policy === successor.digest && from.digest !== successor.digest && isCommitment(handoff.snapshot))
  const payload = Buffer.from(JSON.stringify(handoff), 'utf8').toString('base64url')
  if (adopting) requireValue(handoffQuorum(retirement, from, payload, 'retired') && handoffQuorum(installation, successor, payload, 'installed'))
  return { previousBinding: from.binding, payload, digest: handoff.snapshot, checkpoints, staged }
}

function signedRecord(value, issuer, secrets) {
  const { bundle, decoded, json } = signedPayload(value, issuer.key, 'uam-derived', 1024 * 1024)
  const payload = fields(decoded, payloadFields)
  const { version } = payload
  requireValue(payload.issuer === issuer.name)
  const record = fields(payload.record, recordFields)
  const lengths = { id: 128, space_id: 128, path: 512, title: 256, markdown: 24_000 }
  requireValue(Object.entries(lengths).every(([key, maximum]) => text(record[key], maximum)) &&
    revision(record.revision) && record.status === 'active' && record.derived === true)
  requireValue(Array.isArray(payload.receipts) && payload.receipts.length > 0 && payload.receipts.length <= 100 &&
    Array.isArray(payload.ancestors) && payload.ancestors.length <= 100)
  const receipts = payload.receipts.map((receipt) => fields(receipt, receiptFields))
  const ancestors = payload.ancestors.map((ancestor) => fields(ancestor, version === 2 ? committedAncestorFields : ancestorFields))
  const receiptIds = new Set()
  const witnesses = new Map()
  for (const receipt of receipts) {
    endpoint(receipt.endpoint)
    requireValue(text(receipt.space_id, 128) && text(receipt.record_id, 128) && text(receipt.witness, 128) && revision(receipt.revision))
    const key = authorityKey(receipt.endpoint, receipt.space_id)
    const id = JSON.stringify([key, receipt.record_id])
    requireValue(!receiptIds.has(id) && (!witnesses.has(key) || witnesses.get(key) === receipt.witness))
    witnesses.set(key, receipt.witness)
    receiptIds.add(id)
  }
  const ids = new Set([record.id])
  for (const ancestor of ancestors) {
    requireValue(text(ancestor.id, 128) && revision(ancestor.revision) && !ids.has(ancestor.id) &&
      (version === 1 || isCommitment(ancestor.commitment)))
    ids.add(ancestor.id)
  }
  requireValue(JSON.stringify({ ...payload, record, receipts, ancestors }) === json)
  const values = [payload.issuer, ...Object.values(record), ...receipts.flatMap(Object.values), ...ancestors.flatMap(Object.values)]
  requireValue(values.every((value) => avoidsSecrets(value, secrets)))
  const commitment = createHash('sha256').update(JSON.stringify({ version, record, receipts, ancestors }), 'utf8').digest('hex')
  return { bundle, version, record, receipts, origins: [{ id: record.id, revision: record.revision, commitment }, ...ancestors] }
}

function eventMessage(block) {
  const data = block.split(/\r?\n/u).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /u, ''))
  if (!data.length) return undefined
  const message = JSON.parse(data.join('\n'))
  requireValue(object(message) && message.jsonrpc === '2.0')
  if (Object.hasOwn(message, 'id')) return message
  requireValue(typeof message.method === 'string' && !Object.hasOwn(message, 'error') && !Object.hasOwn(message, 'result'))
  return undefined
}

async function responseJson(response, eventsAllowed) {
  requireValue(response.status === 200 && response.body)
  const type = response.headers.get('content-type')?.split(';')[0].trim()
  const events = type === 'text/event-stream' && eventsAllowed
  requireValue(events || type === 'application/json')
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = ''
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      requireValue(size <= maxReply)
      buffer += decoder.decode(value, { stream: true })
      if (events) {
        let boundary
        while ((boundary = /\r?\n\r?\n/u.exec(buffer))) {
          const message = eventMessage(buffer.slice(0, boundary.index))
          if (message) return message
          buffer = buffer.slice(boundary.index + boundary[0].length)
        }
      }
    }
    buffer += decoder.decode()
    const reply = events ? eventMessage(buffer) : JSON.parse(buffer)
    requireValue(reply !== undefined)
    return reply
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

function retryScope(role, ...binding) {
  return role + ':' + createHash('sha256').update(JSON.stringify(binding)).digest('hex')
}

function writeTransaction(db, run) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = run()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

function recallStore(db, issuerBinding, witnessBinding) {
  const version = db.prepare('PRAGMA data_version')
  const expected = version.get().data_version
  const issuer = db.prepare('SELECT binding FROM authority WHERE slot = 1')
  const witness = db.prepare('SELECT binding FROM witness_authority WHERE slot = 1')
  const isCurrent = () => version.get().data_version === expected
  const assertCurrent = () => {
    if (!isCurrent()) throw new StoreChanged()
  }
  const observe = (run) => writeTransaction(db, () => {
    if (issuer.get()?.binding !== issuerBinding || witness.get()?.binding !== witnessBinding) throw new StoreChanged()
    return run()
  })
  return {
    assertCurrent,
    isCurrent,
    observe,
    write(run, observeOnChange) {
      try {
        return writeTransaction(db, () => {
          assertCurrent()
          return run()
        })
      } catch (error) {
        if (error instanceof StoreChanged && observeOnChange) observe(observeOnChange)
        throw error
      }
    },
  }
}

function recallPacing(db) {
  db.prepare('DELETE FROM recall_retry WHERE retry_at <= ?').run(Date.now())
  const read = db.prepare('SELECT retry_at FROM recall_retry WHERE scope = ?')
  const write = db.prepare(`INSERT INTO recall_retry (scope, retry_at) VALUES (?, ?)
    ON CONFLICT(scope) DO UPDATE SET retry_at = excluded.retry_at WHERE excluded.retry_at > recall_retry.retry_at`)
  return {
    paused(scope) {
      return (read.get(scope)?.retry_at ?? 0) > Date.now()
    },
    save(scope, deadline) {
      write.run(scope, deadline)
    },
  }
}

async function post({ signal, store }, target, url, data, events, checkCurrent = store.assertCurrent) {
  const { pacing, scope } = target
  checkCurrent()
  if (pacing.paused(scope)) throw new RecallDeferred()
  const reply = await fetch(url, { method: 'POST', redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${target.bearer}`,
      Accept: events ? 'application/json, text/event-stream' : 'application/json' },
    body: JSON.stringify(data) })
  if (reply.status === 429 || reply.status === 503) {
    pacing.save(scope, retryDeadline(reply.headers.get('Retry-After'), Date.now()))
    void reply.body?.cancel().catch(() => undefined)
    throw new RecallDeferred()
  }
  return responseJson(reply, events)
}

function issuerCall(config, operation, data, checkCurrent) {
  const { issuer } = config
  const url = new URL(issuer.url.href)
  url.pathname = url.pathname.replace(/\/+$/u, '') + '/' + operation
  return post(config, issuer, url, data, false, checkCurrent)
}

function byId(rows, ids) {
  requireValue(Array.isArray(rows) && rows.length === ids.length)
  const allowed = new Set(ids)
  const result = new Map()
  for (const row of rows) {
    requireValue(object(row) && allowed.has(row.record_id) && !result.has(row.record_id))
    result.set(row.record_id, row)
  }
  return result
}

function batches(ids, size) {
  const groups = []
  for (let offset = 0; offset < ids.length; offset += size) groups.push(ids.slice(offset, offset + size))
  return groups
}

function remember(db, rows) {
  const write = db.prepare(`INSERT INTO observed VALUES (?, ?)
    ON CONFLICT(id) DO UPDATE SET revision = excluded.revision WHERE excluded.revision > observed.revision`)
  for (const row of rows) if (row.revision !== null) write.run(row.record_id, row.revision)
}

function knownCurrent(db, candidate) {
  const observed = db.prepare('SELECT revision FROM observed WHERE id = ?')
  return candidate.origins.every(({ id, revision: expected }) => (observed.get(id)?.revision ?? 0) <= expected)
}

function knownWitnessCurrent(db, candidate) {
  const observed = db.prepare('SELECT revision, commitment, conflict FROM witness_observed WHERE id = ?')
  return candidate.origins.every(({ id, revision: expected, commitment }) => {
    const floor = observed.get(id)
    return !floor || floor.revision < expected || (floor.revision === expected && !floor.conflict &&
      (!commitment || !floor.commitment || floor.commitment === commitment))
  })
}

async function witnessRevisions(config, ids, witness, checkCurrent) {
  const { issuer, secrets, quorum } = config
  const nonce = randomBytes(16).toString('hex')
  const epoch = quorum?.epoch
  const epochBound = epoch !== undefined
  const scope = epochBound ? { epoch, policy: quorum.digest } : {}
  const request = { issuer: issuer.name, issuer_key: issuer.fingerprint, ...scope, nonce, record_ids: ids }
  const reply = await post(config, witness, witness.url, request, false, checkCurrent)
  const { decoded, json } = signedPayload(reply, witness.key, 'uam-revision-witness', maxReply, epochBound ? [3] : [1, 2])
  const payload = fields(decoded, epochBound ? epochWitnessFields : witnessFields)
  requireValue(payload.issuer === request.issuer && payload.issuer_key === request.issuer_key &&
    payload.nonce === nonce && (!epochBound || (validEpoch(payload.epoch) && payload.epoch === epoch && payload.policy === quorum.digest)))
  const committed = payload.version !== 1
  const records = [...byId(payload.records, ids).values()].map((row) => fields(row, committed ? committedWitnessRecordFields : witnessRecordFields))
  requireValue(records.every((row) => row.revision === null || revision(row.revision)) &&
    JSON.stringify({ ...payload, records }) === json)
  if (!committed) return records.map((row) => ({ ...row, commitment: null, conflict: false }))
  requireValue(records.every((row) => typeof row.conflict === 'boolean' &&
    (row.revision === null ? row.commitment === null && !row.conflict :
      row.commitment === null || (!row.conflict && isCommitment(row.commitment) && avoidsSecrets(row.commitment, secrets)))))
  return records
}

function exactWitness(reference, proof) {
  return isCommitment(reference.commitment) && proof?.revision === reference.revision &&
    !proof.conflict && proof.commitment === reference.commitment
}

function matchCandidates(eligible, matches) {
  const candidates = []
  const missing = []
  for (const candidate of eligible) {
    (matches(candidate) ? candidates : missing).push(candidate)
  }
  return { candidates, missing }
}

async function witnessedCandidates(db, config, candidates, checkCurrent) {
  const current = (candidate) => knownCurrent(db, candidate) && knownWitnessCurrent(db, candidate)
  let eligible = candidates.filter(current)
  if (!eligible.length) return { candidates: [], missing: [] }
  const rememberWitness = db.prepare(mergeWitnessRows('witness_observed', ['id']))
  const ids = [...new Set(eligible.flatMap((candidate) => candidate.origins.map(({ id }) => id)))]
  const verified = new Map()
  for (const group of batches(ids, 100)) {
    const records = await witnessRevisions(config, group, config.witness, checkCurrent)
    config.store.observe(() => {
      for (const row of records) {
        verified.set(row.record_id, row)
        if (row.revision !== null) rememberWitness.run(row.record_id, row.revision, row.commitment, Number(row.conflict))
      }
    })
    eligible = eligible.filter(current)
    if (!eligible.length) return { candidates: [], missing: [] }
  }
  return matchCandidates(eligible, (candidate) => candidate.origins.every((reference) => exactWitness(reference, verified.get(reference.id))))
}

function quorumMemberKey({ epoch }, { fingerprint }) {
  return epoch === undefined ? fingerprint : `${epoch}:${fingerprint}`
}

function readQuietWitnesses(config, groups, checkCurrent, recordProof) {
  const pending = new AbortController()
  const signal = AbortSignal.any([config.signal, pending.signal])
  const requestConfig = { ...config, signal }
  const threshold = Promise.withResolvers()
  const finished = Promise.allSettled(config.quorum.members.map(async (member, index) => {
    try {
      for (const ids of groups) {
        if (signal.aborted) return
        const records = await witnessRevisions(requestConfig, ids, member, checkCurrent).catch(() => undefined)
        if (records && recordProof(index, records)) threshold.resolve()
      }
    } catch (error) {
      pending.abort()
      throw error
    }
  }))
  return {
    ready: Promise.race([threshold.promise, finished]),
    async finish(cancelPending) {
      if (cancelPending) pending.abort()
      const failed = (await finished).find(({ status }) => status === 'rejected')
      if (failed) throw failed.reason
    },
  }
}

async function quorumCandidates(db, config, candidates, checkCurrent) {
  const { members, minimum } = config.quorum
  const { store } = config
  const memberKey = (member) => quorumMemberKey(config.quorum, member)
  const retained = db.prepare('SELECT revision, commitment, conflict FROM quorum_observed WHERE member_key = ? AND id = ?')
  const current = (candidate) => knownCurrent(db, candidate) && knownWitnessCurrent(db, candidate) && !candidate.origins.some(({ id, revision }) =>
    members.filter((member) => retained.get(memberKey(member), id)?.revision > revision).length >= minimum)
  let eligible = candidates.filter(current)
  if (!eligible.length) return { candidates: [], missing: [] }
  const rememberMember = db.prepare(mergeWitnessRows('quorum_observed', ['member_key', 'id']))
  const ids = [...new Set(eligible.flatMap((candidate) => candidate.origins.map(({ id }) => id)))]
  const groups = batches(ids, 100)
  const fresh = members.map(() => new Map())
  const remember = (index, records) => {
    const key = memberKey(members[index])
    for (const row of records) {
      fresh[index].set(row.record_id, row)
      if (row.revision !== null) rememberMember.run(key, row.record_id, row.revision, row.commitment, Number(row.conflict))
    }
  }
  const supports = (candidate, index) => candidate.origins.every((reference) => exactWitness(reference, fresh[index].get(reference.id)))
  const matching = (candidate) => members.filter((member, index) => supports(candidate, index) &&
    candidate.origins.every((reference) => exactWitness(reference, retained.get(memberKey(member), reference.id))))
  const freshCohort = (candidate) => {
    const verified = matching(candidate)
    return verified.length >= minimum ? new Set(verified.map(memberKey)) : undefined
  }
  const agreement = () => {
    const cohorts = new Map()
    const result = matchCandidates(eligible.filter(current), (candidate) => {
      const cohort = freshCohort(candidate)
      if (!cohort) return false
      cohorts.set(candidate, cohort)
      return true
    })
    return { ...result, cohorts }
  }
  function decided(candidate) {
    if (hasNewerRoot(db, config, candidate.record)) return true
    if (members.filter((_, index) => supports(candidate, index)).length >= minimum) {
      return current(candidate) && matching(candidate).length >= minimum
    }
    const possible = members.filter((_, index) => candidate.origins.every((reference) =>
      !fresh[index].has(reference.id) || exactWitness(reference, fresh[index].get(reference.id))))
    if (possible.length >= minimum) return false
    const { id, revision } = candidate.record
    const possibleNewer = members.filter((member, index) => !fresh[index].has(id) ||
      retained.get(memberKey(member), id)?.revision > revision)
    return possibleNewer.length < minimum && current(candidate)
  }
  if (checkCurrent && eligible.length === candidates.length && minimum < members.length) {
    const reads = readQuietWitnesses(config, groups, checkCurrent, (index, records) => store.observe(() => {
      remember(index, records)
      return eligible.every(decided)
    }))
    try {
      await reads.ready
      return { ...store.observe(agreement), finish: reads.finish,
        allDecided: () => store.observe(() => eligible.every(decided)),
        replacementCohort: (candidate) => store.observe(() => current(candidate) ? freshCohort(candidate) : undefined) }
    } catch (error) {
      await reads.finish(true)
      throw error
    }
  }
  for (const group of groups) {
    const replies = await Promise.allSettled(members.map((member) => witnessRevisions(config, group, member, checkCurrent)))
    config.store.observe(() => {
      for (const [index, reply] of replies.entries()) {
        if (reply.status === 'fulfilled') remember(index, reply.value)
      }
    })
    eligible = eligible.filter(current)
    if (!eligible.length) return { candidates: [], missing: [] }
  }
  return config.store.observe(agreement)
}

function availableCandidates(db, config, candidates, checkCurrent) {
  if (config.quorum) return quorumCandidates(db, config, candidates, checkCurrent)
  if (config.witness) return witnessedCandidates(db, config, candidates, checkCurrent)
  return { candidates, missing: [] }
}

function currentScope(db) {
  return db.prepare('SELECT subscription, membership, cursor, through, pending FROM scope WHERE slot = 1').get()
}

function currentWatchProgress(db) {
  return db.prepare('SELECT generation, drained FROM watch_progress WHERE slot = 1').get()
}

function checkScopeReset(reply) {
  if (reply?.error === 'cursor_reset_required' || reply?.error === 'subscription_not_found') throw new ResetScope()
}

function currentWatchIntent(db) {
  return db.prepare('SELECT subscription, membership, record_ids FROM watch_intent WHERE slot = 1').get()
}

async function watchRecords(db, config, { subscription, membership }, ids, intent) {
  const { issuer, store } = config
  store.assertCurrent()
  const reply = await issuerCall(config, 'watch', { subscription, record_ids: ids, ...(membership === null ? {} : { membership }) })
  checkScopeReset(reply)
  requireValue(object(reply) && reply.subscription === subscription && text(reply.membership, 256) && avoidsSecrets(reply.membership, issuer.secrets))
  const rows = byId(reply.revisions, ids)
  requireValue([...rows.values()].every((row) => row.revision === null || revision(row.revision)))
  const floor = db.prepare('SELECT revision FROM observed WHERE id = ?')
  const advancing = [...rows.values()].filter((row) => row.revision !== null && row.revision > (floor.get(row.record_id)?.revision ?? 0))
  if (intent || advancing.length || reply.membership !== membership) {
    store.write(() => {
      const scope = currentScope(db)
      requireValue(scope.subscription === subscription && scope.membership === membership)
      let added = 0
      if (intent) {
        const pending = currentWatchIntent(db)
        requireValue(pending?.subscription === subscription && pending.membership === membership && pending.record_ids === intent)
        const target = db.prepare(`INSERT INTO targets VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET subscription = excluded.subscription
          WHERE targets.subscription <> excluded.subscription`)
        for (const id of ids) added += target.run(id, subscription).changes
        db.exec('DELETE FROM watch_intent WHERE slot = 1')
      }
      remember(db, advancing)
      if (reply.membership !== membership) db.prepare('UPDATE scope SET membership = ? WHERE slot = 1').run(reply.membership)
      if (added) {
        const extendsMembership = membership !== null && reply.membership !== membership
        db.prepare('UPDATE watch_progress SET generation = generation - ?, drained = 0 WHERE slot = 1').run(Number(extendsMembership))
      }
    }, advancing.length ? () => remember(db, advancing) : undefined)
  } else store.assertCurrent()
  return rows
}

async function resumeWatch(db, config) {
  const intent = currentWatchIntent(db)
  if (!intent) return undefined
  const { subscription, membership, record_ids } = intent
  const scope = currentScope(db)
  const ids = JSON.parse(record_ids)
  requireValue(scope.subscription === subscription && scope.membership === membership && Array.isArray(ids) &&
    ids.length > 0 && ids.length <= pageSize && new Set(ids).size === ids.length &&
    ids.every((id) => text(id, 128) && avoidsSecrets(id, config.issuer.secrets)) && JSON.stringify(ids) === record_ids)
  return watchRecords(db, config, scope, ids, record_ids)
}

async function enroll(db, config, ids) {
  const recovered = await resumeWatch(db, config)
  if (recovered && ids.every((id) => recovered.has(id))) return new Map(ids.map((id) => [id, recovered.get(id)]))
  const scope = currentScope(db)
  const watched = db.prepare('SELECT 1 FROM targets WHERE id = ? AND subscription = ?')
  let intent
  if (scope.membership === null || ids.some((id) => !watched.get(id, scope.subscription))) {
    intent = JSON.stringify(ids)
    config.store.write(() => {
      db.prepare('INSERT INTO watch_intent VALUES (1, ?, ?, ?)').run(scope.subscription, scope.membership, intent)
    })
  }
  return watchRecords(db, config, scope, ids, intent)
}

async function enrollPending(db, config) {
  await resumeWatch(db, config)
  const { subscription } = currentScope(db)
  const ids = db.prepare('SELECT id FROM targets WHERE subscription <> ? ORDER BY id LIMIT 1000').all(subscription).map(({ id }) => id)
  for (const group of batches(ids, pageSize)) await enroll(db, config, group)
  return !hasPendingTargets(db, subscription)
}

function hasPendingTargets(db, subscription) {
  return Boolean(db.prepare('SELECT 1 FROM targets WHERE subscription <> ? LIMIT 1').get(subscription))
}

async function prepareRecallScope(db, config) {
  const { subscription, membership } = currentScope(db)
  return (membership !== null && !hasPendingTargets(db, subscription)) || enrollPending(db, config)
}

async function repairScope(db, config) {
  config.store.write(() => {
    db.prepare('UPDATE scope SET subscription = ?, membership = NULL, cursor = NULL, through = NULL, pending = 0 WHERE slot = 1').run(randomUUID())
    db.exec('DELETE FROM watch_intent WHERE slot = 1')
  })
  try {
    await enrollPending(db, config)
  } catch {}
}

async function drain(db, config, checkCurrent) {
  const { issuer, store } = config
  const watched = db.prepare('SELECT 1 FROM targets WHERE id = ? AND subscription = ?')
  for (let step = 0; step < pageBudget; step++) {
    (checkCurrent ?? store.assertCurrent)()
    const { subscription, membership, cursor, through, pending } = currentScope(db)
    if (membership === null) return true
    const request = { subscription, membership, after: cursor, limit: pageSize, ...(pending ? { through } : {}) }
    const reply = await issuerCall(config, 'changes', request, checkCurrent)
    checkScopeReset(reply)
    requireValue(object(reply) && Array.isArray(reply.changes) && reply.changes.length <= pageSize &&
      text(reply.cursor, 256) && text(reply.through, 256) && typeof reply.has_more === 'boolean' &&
      avoidsSecrets(reply.cursor, issuer.secrets) && avoidsSecrets(reply.through, issuer.secrets) &&
      (!pending || reply.through === through) && reply.has_more === (reply.cursor !== reply.through) &&
      (!reply.has_more || reply.changes.length > 0) && (!reply.changes.length || reply.cursor !== cursor))
    requireValue(reply.changes.every((row) => object(row) && text(row.record_id, 128) && revision(row.revision)))
    const changed = cursor !== reply.cursor || through !== reply.through || pending !== Number(reply.has_more)
    const finished = !reply.has_more && !pending
    const covered = () => reply.changes.every((row) => watched.get(row.record_id, subscription))
    const advance = () => {
      if (!covered()) throw new ResetScope()
      remember(db, reply.changes)
      db.prepare('UPDATE scope SET cursor = ?, through = ?, pending = ? WHERE slot = 1').run(reply.cursor, reply.through, Number(reply.has_more))
    }
    const accept = () => {
      if (changed) advance()
      if (finished) db.exec('UPDATE watch_progress SET drained = 1 WHERE slot = 1 AND drained = 0')
    }
    if (checkCurrent) {
      const accepted = store.observe(() => {
        const scope = currentScope(db)
        if (scope.subscription !== subscription || scope.membership !== membership || currentWatchIntent(db)) throw new StoreChanged()
        if (scope.cursor !== cursor || scope.through !== through || scope.pending !== pending) {
          if (!covered()) throw new ResetScope()
          if (reply.changes.length) remember(db, reply.changes)
          return false
        }
        accept()
        return true
      })
      if (!accepted) continue
    } else if (changed || (finished && !currentWatchProgress(db).drained)) {
      store.write(accept, reply.changes.length ? () => {
        const scope = currentScope(db)
        if (scope.subscription === subscription && scope.membership === membership && covered()) remember(db, reply.changes)
      } : undefined)
    } else store.assertCurrent()
    if (finished) return true
  }
  return false
}

function requiresOriginCommitment({ witness, quorum }, candidate) {
  return candidate.version === 2 || Boolean(witness || quorum)
}

function exportScope(issuer, id) {
  return retryScope('export', issuer.binding, id)
}

function candidateDeferred({ issuer, pacing, publishers }, candidate) {
  return candidate.origins.some(({ id }) => pacing.paused(exportScope(issuer, id))) ||
    candidate.receipts.some(({ endpoint, space_id }) => {
      const scope = publishers.get(authorityKey(endpoint, space_id))?.scope
      return scope !== undefined && pacing.paused(scope)
    })
}

function rememberExportDelay({ issuer, pacing }, id, delay) {
  if (Number.isSafeInteger(delay) && delay >= 1 && delay <= maxReportedRetryMs) {
    pacing.save(exportScope(issuer, id), Date.now() + delay)
  }
}

function deferredOrigin(row) {
  return row.status === 'unavailable' && Object.hasOwn(row, 'retry_after_ms')
}

function rememberIssuerStatuses(db, rows) {
  remember(db, rows.filter(({ status }) => status === 'available'))
  const count = db.prepare(`INSERT INTO issuer_unavailable VALUES (?, 1)
    ON CONFLICT(id) DO UPDATE SET generation = generation + 1`)
  for (const row of rows) {
    if (row.status === 'unavailable' && Object.keys(row).length === 2) count.run(row.record_id)
  }
}

async function originStatuses(config, ids, requiresCommitment, checkCurrent) {
  const rows = byId(await issuerCall(config, 'check', { record_ids: ids }, checkCurrent), ids)
  for (const [id, row] of rows) {
    requireValue(row.status === 'unavailable' || (row.status === 'available' && revision(row.revision) &&
      isCommitment(row.digest) && (!requiresCommitment(id) || isCommitment(row.commitment)) &&
      !Object.hasOwn(row, 'retry_after_ms')))
  }
  for (const [id, row] of rows) if (deferredOrigin(row)) rememberExportDelay(config, id, row.retry_after_ms)
  return rows
}

function matchesOriginStatus(statuses, candidate, requiresCommitment) {
  const expectedDigest = createHash('sha256').update(candidate.record.markdown, 'utf8').digest('hex')
  return statuses.get(candidate.record.id)?.digest === expectedDigest && candidate.origins.every(({ id, revision, commitment }) => {
    const row = statuses.get(id)
    return row?.status === 'available' && row.revision === revision && (!requiresCommitment || row.commitment === commitment)
  })
}

async function liveOrigin(db, config, candidate, checkCurrent) {
  const requiresCommitment = requiresOriginCommitment(config, candidate)
  const statuses = new Map()
  for (const group of batches(candidate.origins.map(({ id }) => id), 100)) {
    for (const [id, row] of await originStatuses(config, group, () => requiresCommitment, checkCurrent)) statuses.set(id, row)
  }
  config.store.observe(() => rememberIssuerStatuses(db, [...statuses.values()]))
  if ([...statuses.values()].some(deferredOrigin)) throw new RecallDeferred()
  return matchesOriginStatus(statuses, candidate, requiresCommitment)
}

async function verifyQuietOrigins(db, config, candidates, checkCurrent) {
  const requested = new Map()
  for (const candidate of candidates) {
    const requiresCommitment = requiresOriginCommitment(config, candidate)
    for (const { id } of candidate.origins) requested.set(id, requested.get(id) || requiresCommitment)
  }
  const statuses = new Map()
  let complete = true
  for (const ids of batches([...requested.keys()], 100)) {
    let rows
    try {
      rows = await originStatuses(config, ids, (id) => requested.get(id), checkCurrent)
    } catch {
      complete = false
      continue
    }
    config.store.observe(() => rememberIssuerStatuses(db, [...rows.values()]))
    if ([...rows.values()].some(deferredOrigin)) complete = false
    for (const [id, row] of rows) statuses.set(id, row)
  }
  return { verified: candidates.filter((candidate) => knownCurrent(db, candidate) &&
    matchesOriginStatus(statuses, candidate, requiresOriginCommitment(config, candidate))), complete }
}

function rememberPublisher(db, authority, rows, verified, receipts) {
  const proven = new Set(receipts.filter(({ witness }) => verified.has(witness)).map(({ record_id }) => record_id))
  const write = db.prepare(`INSERT INTO publisher_observed AS previous VALUES (?, ?, ?, ?)
    ON CONFLICT(authority, record_id) DO UPDATE SET revision = MAX(previous.revision, excluded.revision),
      unavailable = previous.unavailable + excluded.unavailable
    WHERE excluded.revision > previous.revision OR excluded.unavailable > 0`)
  for (const id of proven) {
    const row = rows.get(id)
    const available = row.status === 'available'
    write.run(authority, id, available ? row.revision : 0, Number(!available))
  }
}

function publisherProofRows(proof, ids, witnesses) {
  const rows = byId(proof.records, ids)
  requireValue([...rows.values()].every((row) => !Object.hasOwn(row, 'record') &&
    (row.status === 'unavailable' || (row.status === 'available' && revision(row.revision)))))
  const requested = new Set(witnesses)
  if (witnesses.length === 1) return { rows, verified: requested }
  if (!Object.hasOwn(proof, 'verified_witnesses')) return undefined
  requireValue(Array.isArray(proof.verified_witnesses) && proof.verified_witnesses.every((value) => requested.has(value)))
  const verified = new Set(proof.verified_witnesses)
  requireValue(verified.size === proof.verified_witnesses.length)
  return { rows, verified }
}

async function publisherProof(db, config, key, receipts, checkCurrent) {
  const { publishers, publisherHeads, store } = config
  const { space_id } = receipts[0]
  const ids = [...new Set(receipts.map(({ record_id }) => record_id))]
  const witnesses = [...new Set(receipts.map(({ witness }) => witness))]
  const host = publishers.get(key)
  requireValue(host)
  const id = randomUUID()
  const grouped = witnesses.length > 1
  const proofArgs = grouped ? { witnesses } : { witness: witnesses[0] }
  const reply = await post(config, host, host.url, { jsonrpc: '2.0', id, method: 'tools/call', params: {
    name: 'check_memory_revisions', arguments: { space_id, record_ids: ids, include_cursor: true, ...proofArgs },
  } }, true, checkCurrent)
  requireValue(object(reply) && reply.jsonrpc === '2.0' && reply.id === id)
  if (grouped) {
    if (!Object.hasOwn(reply, 'result') && reply.error?.code === -32602) return undefined
    const content = reply.result?.content
    if (!Object.hasOwn(reply, 'error') && reply.result?.isError === true && reply.result.structuredContent === undefined &&
      Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' &&
      content[0].text === 'Input validation error: Invalid arguments for tool check_memory_revisions: Unrecognized key: "witnesses"') {
      return undefined
    }
  }
  requireValue(!Object.hasOwn(reply, 'error') && object(reply.result) &&
    (reply.result.isError === undefined || reply.result.isError === false))
  const proof = reply.result.structuredContent
  requireValue(object(proof) && text(proof.cursor, 128))
  const changed = publisherHeads.has(key) && publisherHeads.get(key) !== proof.cursor
  let result
  try {
    result = publisherProofRows(proof, ids, witnesses)
  } catch (error) {
    if (changed) throw new SnapshotChanged()
    throw error
  }
  if (result?.verified.size) store.observe(() => rememberPublisher(db, key, result.rows, result.verified, receipts))
  if (changed) throw new SnapshotChanged()
  if (result) publisherHeads.set(key, proof.cursor)
  return result
}

function publisherMatches({ rows, verified }, receipts) {
  return verified.has(receipts[0].witness) && receipts.every(({ record_id, revision }) => {
    const row = rows.get(record_id)
    return row.status === 'available' && row.revision === revision
  })
}

function* publisherBatches(entries) {
  let group = []
  let ids = new Set()
  for (const entry of entries) {
    const sources = entry.receipts.map(({ record_id }) => record_id)
    if (new Set([...ids, ...sources]).size > 100) {
      yield group
      group = []
      ids = new Set()
    }
    group.push(entry)
    for (const id of sources) ids.add(id)
  }
  if (group.length) yield group
}

async function verifyQuietPublishers(db, config, candidates, checkCurrent) {
  const scopes = new Map()
  for (const candidate of candidates) {
    for (const [key, receipts] of Map.groupBy(candidate.receipts, ({ endpoint, space_id }) => authorityKey(endpoint, space_id))) {
      const entry = { candidate, receipts }
      if (scopes.has(key)) scopes.get(key).push(entry)
      else scopes.set(key, [entry])
    }
  }
  const verified = new Set(candidates)
  let complete = true
  async function checkGroup(key, group) {
    try {
      const proof = await publisherProof(db, config, key, group.flatMap(({ receipts }) => receipts), checkCurrent)
      if (proof) {
        for (const { candidate, receipts } of group) if (!publisherMatches(proof, receipts)) verified.delete(candidate)
        return
      }
      for (const entries of Map.groupBy(group, ({ receipts }) => receipts[0].witness).values()) {
        await checkGroup(key, entries)
      }
    } catch (error) {
      if (error instanceof SnapshotChanged) throw error
      complete = false
      for (const { candidate } of group) verified.delete(candidate)
    }
  }
  const outcomes = await Promise.allSettled([...scopes].map(async ([key, entries]) => {
    for (const group of publisherBatches(entries)) await checkGroup(key, group)
  }))
  const failure = outcomes.find((entry) => entry.status === 'rejected')
  if (failure) throw failure.reason
  return { verified, complete }
}

async function livePublishers(db, config, candidate, checkCurrent) {
  const groups = Map.groupBy(candidate.receipts, ({ endpoint, space_id }) => authorityKey(endpoint, space_id))
  const checks = [...groups].map(async ([key, receipts]) => {
    const proof = await publisherProof(db, config, key, receipts, checkCurrent)
    return publisherMatches(proof, receipts)
  })
  const outcomes = await Promise.allSettled(checks)
  const changed = outcomes.find((outcome) => outcome.status === 'rejected' && outcome.reason instanceof SnapshotChanged)
  if (changed) throw changed.reason
  const failed = outcomes.find((outcome) => outcome.status === 'rejected')
  if (failed) throw failed.reason
  return outcomes.every(({ value }) => value)
}

async function verifyLive(db, config, candidate, checkCurrent) {
  return knownCurrent(db, candidate) && await liveOrigin(db, config, candidate, checkCurrent) &&
    await livePublishers(db, config, candidate, checkCurrent)
}

function* savedCopies(db, { ids, issuer, secrets }) {
  const read = db.prepare('SELECT payload, signature FROM copies WHERE id = ?')
  for (const id of ids) {
    const saved = read.get(id)
    if (!saved) continue
    const copy = signedRecord(saved, issuer, secrets)
    requireValue(copy.record.id === id)
    yield copy
  }
}

function hasNewerRoot(db, { witness, quorum }, { id, revision }) {
  if (db.prepare('SELECT revision FROM observed WHERE id = ?').get(id)?.revision > revision) return true
  if ((witness || quorum) && db.prepare('SELECT revision FROM witness_observed WHERE id = ?').get(id)?.revision > revision) return true
  if (!quorum) return false
  const read = db.prepare('SELECT revision FROM quorum_observed WHERE member_key = ? AND id = ?')
  return quorum.members.filter((member) => read.get(quorumMemberKey(quorum, member), id)?.revision > revision).length >= quorum.minimum
}

function stillAdmitted(db, { witness, quorum }, candidate, cohort) {
  if (!knownCurrent(db, candidate) || ((witness || quorum) && !knownWitnessCurrent(db, candidate))) return false
  const source = db.prepare('SELECT revision FROM publisher_observed WHERE authority = ? AND record_id = ?')
  if (!candidate.receipts.every(({ endpoint, space_id, record_id, revision }) =>
    source.get(authorityKey(endpoint, space_id), record_id)?.revision === revision)) return false
  if (!quorum) return true
  const read = db.prepare('SELECT revision, commitment, conflict FROM quorum_observed WHERE member_key = ? AND id = ?')
  return quorum.members.filter((member) => {
    const key = quorumMemberKey(quorum, member)
    return (!cohort || cohort.has(key)) && candidate.origins.every((reference) => exactWitness(reference, read.get(key, reference.id)))
  }).length >= quorum.minimum
}

async function admitCopy(db, config, candidate, cohort, previousCopy) {
  const { id, revision } = candidate.record
  const saved = db.prepare('SELECT payload, signature, revision FROM copies WHERE id = ?').get(id)
  if (saved && (saved.revision > revision || (saved.revision === revision &&
    (saved.payload !== candidate.bundle.payload || saved.signature !== candidate.bundle.signature)))) return { records: [], complete: true }
  const baselines = await enroll(db, config, candidate.origins.map(({ id }) => id))
  if (!await drain(db, config)) return { records: [], complete: false }
  if (!candidate.origins.every(({ id, revision }) => baselines.get(id).revision === revision)) return { records: [], complete: true }
  const proof = previousCopy && config.store.write(() => captureQuietProof(db, config, [candidate], [previousCopy], []))
  const before = proof && { ...proof, candidates: new Set() }
  if (!await verifyLive(db, config, candidate, quietReadCheck(db, config, before))) return { records: [], complete: true }
  const install = () => {
    if (before && !stillCurrentQuietResult(db, config, before)) throw new StoreChanged()
    if (candidateDeferred(config, candidate) || !stillAdmitted(db, config, candidate, cohort)) return { records: [], complete: false }
    const { changes } = db.prepare(`INSERT INTO copies VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET revision = excluded.revision,
      payload = excluded.payload, signature = excluded.signature WHERE excluded.revision > copies.revision`).run(
      id, revision, candidate.bundle.payload, candidate.bundle.signature)
    if (changes) db.exec('UPDATE untracked_copy_writes SET generation = generation - 1 WHERE slot = 1')
    const installed = proof && { ...proof, copies: [candidate], cohorts: new Map([[candidate, cohort]]) }
    return { records: [candidate.record], complete: true, installed }
  }
  return before ? config.store.observe(install) : config.store.write(install)
}

function replacementConfig(db, config, before, candidate) {
  if (config.store.isCurrent()) return config
  const { originIds, sourceIds } = quietDependencies([candidate], [])
  if (!before || !originIds.every((id) => before.state.origins.has(id)) ||
    !sourceIds.every((key) => before.state.sources.has(JSON.stringify(key)))) throw new StoreChanged()
  const store = config.store.observe(() => {
    if (!stillCurrentQuietResult(db, config, { ...before, candidates: new Set() }) ||
      candidateDeferred(config, candidate)) throw new StoreChanged()
    return recallStore(db, config.issuer.binding, config.quorum?.binding ?? config.witness?.binding)
  })
  return { ...config, store }
}

async function pullCopy(db, config, previousCopy, replacementCohort) {
  const { id, revision } = previousCopy.record
  const { issuer, secrets } = config
  const before = captureQuietProof(db, config, [previousCopy], [previousCopy], [])
  const reply = await issuerCall(config, 'bundle', { record_id: id, after_revision: revision })
  if (object(reply) && Object.hasOwn(reply, 'retry_after_ms')) {
    const deferred = fields(reply, ['bundle', 'retry_after_ms'])
    requireValue(deferred.bundle === null)
    rememberExportDelay(config, id, deferred.retry_after_ms)
    throw new RecallDeferred()
  }
  const { bundle } = fields(reply, ['bundle'])
  if (bundle === null) return undefined
  const candidate = signedRecord(bundle, issuer, secrets)
  requireValue(candidate.record.id === id && candidate.record.revision > revision)
  if (candidateDeferred(config, candidate)) throw new RecallDeferred()
  const replacement = replacementConfig(db, config, before, candidate)
  let cohort = replacementCohort?.(candidate)
  if (!cohort) {
    const agreement = await availableCandidates(db, replacement, [candidate])
    if (!agreement.candidates.length) return undefined
    cohort = agreement.cohorts?.get(candidate)
  }
  const result = await admitCopy(db, replacement, candidate, cohort, previousCopy)
  return result.records.length ? { candidate, cohort, proof: result.installed } : undefined
}

const quietRecallProof = Symbol()
const replacementRecallProof = Symbol()

function quietDependencyState(db, { witness, quorum }, { originIds, sourceIds }) {
  const observed = db.prepare('SELECT revision FROM observed WHERE id = ?')
  const unavailable = db.prepare('SELECT generation FROM issuer_unavailable WHERE id = ?')
  const aggregate = witness || quorum
    ? db.prepare('SELECT revision, commitment, conflict FROM witness_observed WHERE id = ?')
    : undefined
  const members = quorum?.members.map((member) => quorumMemberKey(quorum, member)) ?? []
  const memberProof = quorum
    ? db.prepare('SELECT revision, commitment, conflict FROM quorum_observed WHERE member_key = ? AND id = ?')
    : undefined
  const source = db.prepare('SELECT unavailable FROM publisher_observed WHERE authority = ? AND record_id = ?')
  return {
    untrackedCopies: db.prepare('SELECT generation FROM untracked_copy_writes WHERE slot = 1').get().generation,
    origins: new Map(originIds.map((id) => [id, JSON.stringify([observed.get(id), unavailable.get(id), aggregate?.get(id),
      ...members.map((key) => memberProof.get(key, id))])])),
    sources: new Map(sourceIds.map(([authority, id]) =>
      [JSON.stringify([authority, id]), source.get(authority, id)?.unavailable ?? 0])),
  }
}

function quietDependencies(candidates, copies) {
  const originIds = new Set(copies.map(({ record }) => record.id))
  const sources = new Map()
  for (const candidate of candidates) {
    for (const { id } of candidate.origins) originIds.add(id)
    for (const { endpoint, space_id, record_id } of candidate.receipts) {
      const key = [authorityKey(endpoint, space_id), record_id]
      sources.set(JSON.stringify(key), key)
    }
  }
  return { originIds: [...originIds], sourceIds: [...sources.values()] }
}

function captureQuietProof(db, config, candidates, copies, missingIds) {
  if (!candidates.length) return undefined
  const { subscription, membership, pending } = currentScope(db)
  if (!membership || pending || currentWatchIntent(db) || hasPendingTargets(db, subscription)) return undefined
  config.store.assertCurrent()
  const proof = {
    subscription, membership, candidates: new Set(candidates), copies, missingIds,
    watch: currentWatchProgress(db),
    schemaVersion: db.prepare('PRAGMA schema_version').get().schema_version,
    ...quietDependencies(candidates, copies),
  }
  proof.state = quietDependencyState(db, config, proof)
  config.store.assertCurrent()
  return proof
}

function selectQuietProof(proof, candidates, cohorts, copies) {
  if (!proof || (!candidates.length && !copies) || !candidates.every((candidate) => proof.candidates.has(candidate))) return undefined
  const saved = copies ?? proof.copies
  return { ...proof, candidates: new Set(candidates), cohorts, copies: saved, ...quietDependencies(candidates, saved) }
}

function sameQuietCopies(db, config, proof) {
  const saved = db.prepare('SELECT payload, signature, revision FROM copies WHERE id = ?')
  return proof.missingIds.every((id) => !saved.get(id)) && proof.copies.every((candidate) => {
    const row = saved.get(candidate.record.id)
    if (row?.revision !== candidate.record.revision || row.payload !== candidate.bundle.payload ||
      row.signature !== candidate.bundle.signature) return false
    return !proof.candidates.has(candidate) || (!candidateDeferred(config, candidate) &&
      stillAdmitted(db, config, candidate, proof.cohorts?.get(candidate)))
  })
}

function stillCurrentQuietResult(db, config, proof, { allowPending = false, allowLocalMembershipChange = false } = {}) {
  const { subscription, membership, pending } = currentScope(db)
  const { witness, quorum, issuer, pacing } = config
  const watch = currentWatchProgress(db)
  const extendsMembership = !allowPending && proof.watch.drained && watch.drained
  if (config.signal.aborted || !membership || (pending && !allowPending) || currentWatchIntent(db) ||
    subscription !== proof.subscription || watch.generation !== proof.watch.generation ||
    (!allowPending && proof.watch.drained && !watch.drained) ||
    (membership !== proof.membership && !allowLocalMembershipChange && !extendsMembership) ||
    proof.schemaVersion !== db.prepare('PRAGMA schema_version').get().schema_version || pacing.paused(issuer.scope) ||
    (quorum?.members ?? (witness ? [witness] : [])).some(({ scope }) => pacing.paused(scope))) return false
  const state = quietDependencyState(db, config, proof)
  if (state.untrackedCopies !== proof.state.untrackedCopies ||
    [...state.origins].some(([id, value]) => value !== proof.state.origins.get(id)) ||
    [...state.sources].some(([key, value]) => value !== proof.state.sources.get(key))) return false
  const watched = db.prepare('SELECT 1 FROM targets WHERE id = ? AND subscription = ?')
  return proof.originIds.every((id) => watched.get(id, subscription)) && sameQuietCopies(db, config, proof)
}

function quietReadCheck(db, config, proof, allowPending = false) {
  if (!proof) return undefined
  return () => {
    try {
      config.store.assertCurrent()
    } catch (error) {
      if (!(error instanceof StoreChanged) ||
        !config.store.observe(() => stillCurrentQuietResult(db, config, proof, { allowPending }))) throw error
    }
  }
}

export function markdownFingerprint(markdown, portableText = false) {
  let body = markdown
  let style = 'raw'
  if (portableText) {
    const bom = markdown.startsWith('\uFEFF')
    const crlf = markdown.includes('\r\n')
    const lines = crlf ? markdown.replaceAll('\r\n', '\n') : markdown
    const final = lines.endsWith('\n')
    const candidate = lines.slice(Number(bom), final ? -1 : undefined)
    if (!candidate.startsWith('\uFEFF') && !candidate.endsWith('\n') && !candidate.includes('\r') &&
      (!crlf || !/(?:^|[^\r])\n/u.test(markdown))) {
      body = candidate
      style = (bom ? 'bom-' : '') + (crlf ? 'crlf' : 'lf') + (final ? '-final' : '')
    }
  }
  return { body, style, digest: createHash('sha256').update(body).digest('hex') }
}

export function priorMarkdownFingerprint(bundle, issuerConfig, portableText) {
  const issuer = configuredIssuer(issuerConfig)
  const { record } = signedRecord(bundle, issuer, [issuerConfig.bearer])
  const { id, revision } = record
  return { id, revision, digest: markdownFingerprint(record.markdown, portableText).digest }
}

export const maxMarkdownHistory = 256
export const markdownPageSize = 64
export const maxMarkdownPages = 16

function checkHistoryRows(rows, previous, before) {
  for (const row of rows) {
    requireValue(Array.isArray(row) && row.length === 3 && revision(row[0]) &&
      row[0] > previous && row[0] < before && isCommitment(row[1]) && isCommitment(row[2]))
    previous = row[0]
  }
}

export function markdownPageDigest(rows) {
  return createHash('sha256').update('uam-markdown-page-v1.').update(JSON.stringify(rows)).digest('hex')
}

export function verifiedMarkdownPage(rows, [first, last, digest]) {
  requireValue(Array.isArray(rows) && rows.length === markdownPageSize && rows[0]?.[0] === first &&
    rows.at(-1)?.[0] === last && markdownPageDigest(rows) === digest)
  checkHistoryRows(rows, 0, Infinity)
  return rows
}

export function verifiedMarkdownManifest(envelope, { name, key }, head) {
  const { decoded, json } = signedPayload(envelope, key, 'uam-markdown-history', 128 * 1024)
  const names = ['version', 'issuer', 'record_id', 'revision', 'commitment', 'prior']
  if (decoded.version === 2) names.push('pages')
  const data = fields(decoded, names)
  requireValue(data.issuer === name && data.record_id === head.id && data.revision === head.revision &&
    data.commitment === head.commitment && isCommitment(data.commitment) && JSON.stringify(data) === json)
  const paged = data.version === 2
  requireValue(Array.isArray(data.prior) && data.prior.length <= (paged ? markdownPageSize - 1 : maxMarkdownHistory))
  if (paged) requireValue(Array.isArray(data.pages) && data.pages.length <= maxMarkdownPages)
  let previous = 0
  for (const ref of data.pages ?? []) {
    requireValue(Array.isArray(ref) && ref.length === 3 && revision(ref[0]) && revision(ref[1]) &&
      ref[0] > previous && ref[1] - ref[0] >= markdownPageSize - 1 && ref[1] < head.revision && isCommitment(ref[2]))
    previous = ref[1]
  }
  checkHistoryRows(data.prior, previous, head.revision)
  return data
}

export function verifiedMarkdownHistory(envelope, authority, head) {
  const manifest = verifiedMarkdownManifest(envelope, authority, head)
  requireValue(manifest.version === 1)
  return manifest.prior
}

async function* historyReplies(config, operation, items, batchSize, requestRecords) {
  for (const group of batches(batches(items, batchSize), 8)) {
    config.signal.throwIfAborted()
    const outcomes = await Promise.allSettled(group.map(async (batch) => {
      const records = requestRecords(batch)
      const reply = await issuerCall(config, operation, { records })
      return { batch, records, reply }
    }))
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') throw outcome.reason
      yield outcome.value
    }
  }
}

function historyHeads(batch) {
  return batch.map(({ id, revision, commitment }) => ({ record_id: id, revision, commitment }))
}

function historyPageRequests(batch) {
  const groups = new Map()
  for (const { record, ref } of batch) {
    if (!groups.has(record)) groups.set(record, { ...record, digests: [] })
    groups.get(record).digests.push(ref[2])
  }
  return [...groups.values()]
}

async function collectMarkdownHistory(config, copies) {
  const entries = []
  const pending = []
  const staged = config.history.pendingPages
  const reusable = new Set()
  const column = config.portableText ? 2 : 1
  const needed = copies.map(({ origins }) => origins[0]).filter((head) => !config.history.has(head.id, head.commitment))
  for await (const { batch, records, reply } of historyReplies(config, 'history', needed, 16, historyHeads)) {
    const { histories } = fields(reply, ['histories'])
    requireValue(Array.isArray(histories) && histories.length === batch.length)
    for (const [index, head] of batch.entries()) {
      const { prior, pages = [] } = verifiedMarkdownManifest(histories[index], config.issuer, head)
      const entry = { id: head.id, commitment: head.commitment, digests: prior.map((row) => row[column]), pages }
      entries.push(entry)
      for (const ref of pages) {
        if (config.history.hasPage?.(head.id, ref)) continue
        const key = JSON.stringify([head.id, ref])
        const cached = staged?.get(key)
        if (cached === undefined) pending.push({ record: records[index], ref, entry, key })
        else {
          const rows = verifiedMarkdownPage(JSON.parse(cached), ref)
          entry.digests.push(...rows.map((row) => row[column]))
          reusable.add(key)
        }
      }
    }
  }
  if (staged) {
    for (const key of staged.keys()) if (!reusable.has(key)) staged.delete(key)
  }
  for await (const { batch, reply } of historyReplies(config, 'history-pages', pending, 100, historyPageRequests)) {
    const { pages } = fields(reply, ['pages'])
    requireValue(Array.isArray(pages) && pages.length === batch.length)
    for (const [index, { entry, ref, key }] of batch.entries()) {
      const rows = verifiedMarkdownPage(pages[index], ref)
      staged?.set(key, JSON.stringify(rows))
      entry.digests.push(...rows.map((row) => row[column]))
    }
  }
  return entries
}

async function recallAndPull(db, config) {
  const copies = [...savedCopies(db, config)]
  if (!copies.length) return { records: [], complete: true }
  if (config.onStoredDigests) {
    config.onStoredDigests(copies.map(({ record }) => ({
      id: record.id, digest: markdownFingerprint(record.markdown, config.portableText).digest,
    })))
  }
  const copyIds = new Set(copies.map(({ record }) => record.id))
  const missingIds = config.ids.filter((id) => !copyIds.has(id))
  const ready = copies.filter((copy) => !candidateDeferred(config, copy))
  if (!ready.length) return { records: [], complete: false }
  const initialProof = captureQuietProof(db, config, ready, copies, missingIds)
  const agreement = await availableCandidates(db, config, ready, quietReadCheck(db, config, initialProof))
  const cohorts = agreement.cohorts ?? new Map()
  try {
    if (agreement.missing.length && !agreement.candidates.length && !ready.some(({ record }) => hasNewerRoot(db, config, record))) {
      return { records: [], complete: false }
    }
    const quietProof = selectQuietProof(initialProof, agreement.candidates, cohorts)
    if (!await prepareRecallScope(db, config) || !await drain(db, config, quietReadCheck(db, config, quietProof, true))) {
      return { records: [], complete: false }
    }
    const quiet = agreement.candidates.filter((copy) => !hasNewerRoot(db, config, copy.record) && knownCurrent(db, copy))
    const checkCurrent = quietReadCheck(db, config, quietProof)
    const origins = await verifyQuietOrigins(db, config, quiet, checkCurrent)
    const proof = selectQuietProof(quietProof, origins.verified, cohorts) ??
      captureQuietProof(db, config, origins.verified, copies, missingIds)
    const publishers = await verifyQuietPublishers(db, config, origins.verified, quietReadCheck(db, config, proof))
    const missing = new Set(agreement.missing)
    const retained = []
    const replacements = new Map()
    let complete = ready.length === copies.length && origins.complete && publishers.complete
    let replacementInterrupted = false
    await agreement.finish?.(origins.complete && publishers.complete && publishers.verified.size === agreement.candidates.length &&
      agreement.allDecided())
    for (const copy of ready) {
      if (candidateDeferred(config, copy)) {
        complete = false
        continue
      }
      try {
        if (hasNewerRoot(db, config, copy.record)) {
          const replacement = await pullCopy(db, config, copy, agreement.replacementCohort)
          if (replacement) {
            retained.push(replacement.candidate)
            if (replacement.cohort) cohorts.set(replacement.candidate, replacement.cohort)
            if (replacement.proof) replacements.set(copy.record.id, replacement.proof)
          } else complete = false
        } else if (publishers.verified.has(copy)) retained.push(copy)
        else if (missing.has(copy)) complete = false
      } catch (error) {
        if (error instanceof ResetScope || error instanceof SnapshotChanged) throw error
        if (error instanceof StoreChanged) replacementInterrupted = true
        complete = false
      }
    }
    const current = retained.filter((candidate) => stillAdmitted(db, config, candidate, cohorts.get(candidate)))
    const result = { records: current.map(({ record }) => record), complete: complete && current.length === retained.length }
    if (config.history && result.complete && current.length === config.ids.length) {
      result.history = await collectMarkdownHistory(config, current)
      if (result.history.length) {
        const latest = await verifyQuietOrigins(db, config, current)
        requireValue(latest.complete && latest.verified.length === current.length)
        const final = await verifyQuietPublishers(db, { ...config, publisherHeads: new Map() }, current)
        requireValue(final.complete && final.verified.size === current.length && !config.signal.aborted)
      }
    }
    if (replacements.size) {
      const remainingCopies = copies.filter(({ record }) => !replacements.has(record.id))
      const remainingCurrent = current.filter(({ record }) => !replacements.has(record.id))
      const hasRemaining = remainingCopies.length > 0 || missingIds.length > 0
      const remainder = hasRemaining ? selectQuietProof(proof ?? initialProof, remainingCurrent, cohorts, remainingCopies) : undefined
      const returned = remainingCurrent.length ? selectQuietProof(remainder, remainingCurrent, cohorts, remainingCurrent) : undefined
      const requiresVersion = replacementInterrupted || (hasRemaining && !remainder)
      result[replacementRecallProof] = { replacements: [...replacements.values()], remainder, returned, requiresVersion }
    } else if (!result.complete || current.length === copies.length) {
      const finalProof = selectQuietProof(proof, current, cohorts)
      if (finalProof) result[quietRecallProof] = finalProof
    }
    return result
  } finally {
    await agreement.finish?.(true)
  }
}

async function scopedOperation(db, config) {
  const { issuer, ids, importing, input, secrets, witness, quorum, pacing } = config
  const empty = { records: [], complete: false }
  let candidate
  if (importing) {
    try {
      candidate = signedRecord(input.bundle, issuer, secrets)
      requireValue(ids.includes(candidate.record.id))
    } catch {
      return { records: [], complete: true }
    }
  }
  try {
    if (pacing.paused(issuer.scope)) return empty
    if (!importing && issuer.pull) return await recallAndPull(db, config)
    const saved = importing ? [candidate] : [...savedCopies(db, config)]
    const ready = saved.filter((copy) => !candidateDeferred(config, copy))
    let complete = ready.length === saved.length
    if (saved.length && !ready.length) return empty
    let witnessed = ready
    if (witness || quorum) {
      const agreement = await availableCandidates(db, config, ready)
      witnessed = agreement.candidates
      if (!quorum) requireValue(agreement.missing.length === 0)
      complete = complete && agreement.missing.length === 0
      if (!witnessed.length) return { records: [], complete }
    }
    if (!await (importing ? enrollPending(db, config) : prepareRecallScope(db, config))) return empty
    if (importing) return await admitCopy(db, config, candidate)
    if (!await drain(db, config)) return empty
    const admitted = []
    for (const copy of witnessed) {
      try {
        if (candidateDeferred(config, copy)) throw new RecallDeferred()
        if (await verifyLive(db, config, copy)) admitted.push(copy)
      } catch (error) {
        if (!(error instanceof RecallDeferred)) throw error
        complete = false
      }
    }
    const current = admitted.filter((copy) => stillAdmitted(db, config, copy))
    return { records: current.map(({ record }) => record), complete: complete && current.length === admitted.length }
  } catch (error) {
    if (error instanceof ResetScope) await repairScope(db, config)
    return empty
  }
}

async function storeFile(value, storeRoot) {
  requireValue(typeof value === 'string' && isAbsolute(value))
  const root = storeRoot ?? await realpath(new URL('../.generated/', import.meta.url))
  const directory = await realpath(dirname(value))
  const segment = relative(root, directory)
  requireValue(!isAbsolute(segment) && segment !== '..' && !segment.startsWith('..' + sep))
  const file = join(directory, basename(value))
  try {
    const entry = await lstat(file)
    requireValue(entry.isFile() && entry.nlink === 1)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  return file
}

function stageHandoff(db, pinned, handoff, issuer, pending) {
  requireValue(pinned === undefined || pinned === handoff.previousBinding)
  requireValue(pending === undefined || pending === handoff.payload)
  requireValue(Array.isArray(handoff.checkpoints))
  const { count, bytes } = db.prepare('SELECT count(*) AS count, coalesce(sum(encoded_bytes), 0) AS bytes FROM witness_handoff_checkpoints').get()
  let checkpointCount = count
  let totalBytes = bytes
  let batchBytes = 0
  const seen = db.prepare('SELECT 1 FROM witness_handoff_checkpoints WHERE digest = ?')
  const rememberCheckpoint = db.prepare('INSERT INTO witness_handoff_checkpoints VALUES (?, ?)')
  const mergeRows = db.prepare(mergeWitnessRows('witness_handoff_rows', ['id']))
  db.prepare('INSERT OR IGNORE INTO witness_handoff_pending VALUES (1, ?)').run(handoff.payload)
  for (const envelope of handoff.checkpoints) {
    const { payload } = fields(envelope, ['payload', 'signature'])
    requireValue(typeof payload === 'string')
    batchBytes += payload.length
    requireValue(batchBytes <= maxStageBatchBytes)
    const records = checkpointRows(envelope, issuer)
    const digest = createHash('sha256').update(payload, 'ascii').digest('hex')
    if (seen.get(digest)) continue
    checkpointCount++
    totalBytes += payload.length
    requireValue(checkpointCount <= maxHandoffCheckpoints && totalBytes <= maxStagedBytes)
    rememberCheckpoint.run(digest, payload.length)
    for (const { record_id, revision, commitment = null } of records) mergeRows.run(record_id, revision, commitment, 0)
  }
}

function transferStagedHandoff(db, handoff, issuer, pending) {
  requireValue(pending === handoff.payload)
  const rows = db.prepare('SELECT id AS record_id, revision, commitment, conflict FROM witness_handoff_rows ORDER BY id COLLATE BINARY')
  requireValue(snapshotDigest(rows.iterate(), issuer) === handoff.digest)
  db.exec(mergeWitnessRows('witness_observed', ['id'], 'SELECT id, revision, commitment, conflict FROM witness_handoff_rows WHERE true'))
  db.exec(`INSERT INTO observed (id, revision) SELECT id, revision FROM witness_handoff_rows WHERE true
    ON CONFLICT(id) DO UPDATE SET revision = max(revision, excluded.revision)`)
}

function adoptHandoff(db, binding, pinned, handoff, issuer, pending) {
  requireValue(pinned === undefined || pinned === handoff.previousBinding || pinned === binding)
  const snapshot = handoff.staged ? undefined : checkpointSnapshot(handoff.checkpoints, issuer)
  requireValue(!snapshot || snapshot.digest === handoff.digest)
  if (pinned === binding) {
    const receipt = db.prepare('SELECT payload FROM witness_handoff_activation WHERE slot = 1').get()
    requireValue(!receipt || receipt.payload === handoff.payload)
    return
  }
  if (handoff.staged) {
    transferStagedHandoff(db, handoff, issuer, pending)
  } else {
    const write = db.prepare(mergeWitnessRows('witness_observed', ['id']))
    for (const row of snapshot.records) write.run(row.record_id, row.revision, row.commitment, Number(row.conflict))
    remember(db, snapshot.records)
  }
  db.prepare('INSERT INTO witness_authority VALUES (1, ?) ON CONFLICT(slot) DO UPDATE SET binding = excluded.binding').run(binding)
  db.prepare('INSERT INTO witness_handoff_activation VALUES (1, ?) ON CONFLICT(slot) DO UPDATE SET payload = excluded.payload').run(handoff.payload)
  if (db.prepare('DELETE FROM watch_intent').run().changes) {
    db.prepare('UPDATE scope SET subscription = ?, membership = NULL, cursor = NULL, through = NULL, pending = 0 WHERE slot = 1').run(randomUUID())
  }
  db.exec(clearHandoff)
}

function runHandoff(db, operation, binding, handoff, issuer) {
  const pinned = db.prepare('SELECT binding FROM witness_authority WHERE slot = 1').get()?.binding
  const pending = db.prepare('SELECT payload FROM witness_handoff_pending WHERE slot = 1').get()?.payload
  if (operation === 'stage_witness_handoff') stageHandoff(db, pinned, handoff, issuer, pending)
  else if (operation === 'adopt_witness_handoff') adoptHandoff(db, binding, pinned, handoff, issuer, pending)
  else if (pending !== undefined) {
    requireValue(pending === handoff.payload)
    db.exec(clearHandoff)
  }
  return { records: [], complete: true }
}

function pinWitnessPolicy(db, binding, epoch) {
  const pinned = db.prepare('SELECT binding FROM witness_authority WHERE slot = 1').get()?.binding
  if (pinned === undefined && binding !== undefined) {
    requireValue(epoch === undefined || epoch === 0)
    db.prepare('INSERT INTO witness_authority VALUES (1, ?)').run(binding)
  } else {
    requireValue(pinned === binding)
  }
}

async function execute(input, ids, secrets, storeRoot, { onStoredDigests, portableText, history }) {
  const handoffOperation = handoffInputs.has(input.operation)
  requireValue(input.api_version === 1 && (handoffOperation || ['import', 'recall'].includes(input.operation)))
  requireValue(process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0')
  requireValue(process.env.NODE_USE_ENV_PROXY !== '1' && !process.execArgv.includes('--use-env-proxy') &&
    !/(?:^|[\s"])--use-env-proxy(?:[\s"=]|$)/u.test(process.env.NODE_OPTIONS ?? ''))
  const issuer = { ...configuredIssuer(input.issuer), secrets }
  requireValue(input.revision_witness === undefined || input.revision_witnesses === undefined)
  const witness = input.revision_witness === undefined ? undefined : configuredWitness(input.revision_witness)
  const quorum = input.revision_witnesses === undefined ? undefined : configuredQuorum(input.revision_witnesses, issuer, secrets)
  const witnessBinding = quorum?.binding ?? witness?.binding
  requireValue(!witness || witness.fingerprint !== issuer.fingerprint)
  requireValue(avoidsSecrets(issuer.binding, secrets) && avoidsSecrets(witnessBinding, secrets))
  requireValue(handoffOperation ? input.record_ids.length === 0 : input.witness_handoff === undefined)
  const handoff = handoffOperation ? configuredHandoff(input.witness_handoff, quorum, issuer, input.operation) : undefined
  const publishers = configuredPublishers(input.publishers)
  const file = await storeFile(input.file, storeRoot)
  const config = { input, issuer, witness, quorum, publishers, ids, secrets, onStoredDigests, portableText, history, publisherHeads: new Map(),
    importing: input.operation === 'import', signal: AbortSignal.timeout(20_000) }
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    const local = writeTransaction(db, () => {
      db.exec(schema)
      db.prepare('INSERT OR IGNORE INTO authority VALUES (1, ?)').run(issuer.binding)
      requireValue(db.prepare('SELECT binding FROM authority WHERE slot = 1').get().binding === issuer.binding)
      if (handoff) return runHandoff(db, input.operation, witnessBinding, handoff, issuer)
      pinWitnessPolicy(db, witnessBinding, quorum?.epoch)
      if (witness && !db.prepare("SELECT 1 FROM pragma_table_info('witness_observed') WHERE name = 'commitment'").get()) {
        db.exec(`ALTER TABLE witness_observed ADD COLUMN commitment TEXT;
          ALTER TABLE witness_observed ADD COLUMN conflict INTEGER NOT NULL DEFAULT 0 CHECK(conflict IN (0, 1))`)
      }
      db.prepare('INSERT OR IGNORE INTO scope VALUES (1, ?, NULL, NULL, NULL, 0)').run(randomUUID())
      return recallPacing(db)
    })
    if (handoff) return local
    const pacing = local
    config.pacing = pacing
    Object.assign(issuer, { pacing, scope: retryScope('issuer', issuer.binding) })
    for (const [key, target] of publishers) Object.assign(target, { pacing, scope: retryScope('publisher', key) })
    const witnesses = quorum?.members ?? (witness ? [witness] : [])
    for (const target of witnesses) {
      Object.assign(target, { pacing, scope: retryScope('witness', target.url.href, target.fingerprint) })
    }
    for (let attempt = 0; attempt < 2 && !config.signal.aborted; attempt++) {
      const store = writeTransaction(db, () => {
        requireValue(db.prepare('SELECT binding FROM authority WHERE slot = 1').get()?.binding === issuer.binding)
        requireValue(db.prepare('SELECT binding FROM witness_authority WHERE slot = 1').get()?.binding === witnessBinding)
        return recallStore(db, issuer.binding, witnessBinding)
      })
      config.store = store
      config.publisherHeads.clear()
      try {
        const result = await scopedOperation(db, config)
        const replacement = result[replacementRecallProof]
        if (replacement) {
          const { replacements, remainder, returned, requiresVersion } = replacement
          const validate = (other, options) => {
            if (!replacements.every((proof) => stillCurrentQuietResult(db, config, proof, options)) ||
              (other && !stillCurrentQuietResult(db, config, other, options))) throw new StoreChanged()
            return result
          }
          try {
            return store.write(() => validate(returned, { allowLocalMembershipChange: true }))
          } catch (error) {
            if (!(error instanceof StoreChanged) || requiresVersion) throw error
            return store.observe(() => validate(remainder))
          }
        }
        const proof = result[quietRecallProof]
        try {
          return store.write(() => {
            if (proof && !sameQuietCopies(db, config, proof)) throw new StoreChanged()
            return result
          })
        } catch (error) {
          if (!(error instanceof StoreChanged) || !proof || !store.observe(() => stillCurrentQuietResult(db, config, proof))) throw error
          return result
        }
      } catch (error) {
        if (!(error instanceof StoreChanged)) throw error
      }
    }
    return { records: [], complete: false }
  } finally {
    db.close()
  }
}

export async function readReceiverRequest(stream = process.stdin) {
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    requireValue(size <= maxInput)
    chunks.push(chunk)
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
}

async function configuredStoreRoot() {
  const { values, tokens } = parseArgs({ options: { 'store-root': { type: 'string' } }, tokens: true })
  requireValue(tokens.filter(({ name }) => name === 'store-root').length <= 1)
  const value = values['store-root']
  if (value === undefined) return undefined
  requireValue(isAbsolute(value))
  const root = await realpath(value)
  requireValue((await lstat(root)).isDirectory())
  return root
}

export async function receiveSignedCopies(input, storeRoot, { onStoredDigests, portableText = false, history } = {}) {
  let ids = []
  let outcome = { records: [], complete: false }
  try {
    requireValue(object(input))
    const configs = Array.isArray(input.publishers) ? input.publishers : []
    const members = Array.isArray(input.revision_witnesses?.members) ? input.revision_witnesses.members : []
    const secrets = [input.issuer, input.revision_witness, ...members, ...configs].map((entry) => entry?.bearer)
      .filter((value) => typeof value === 'string' && value.length)
    requireValue(Array.isArray(input.record_ids) && input.record_ids.length <= 100 && input.record_ids.every((id) => text(id, 128)))
    ids = [...new Set(input.record_ids)].filter((id) => !secrets.some((secret) => id.includes(secret)))
    outcome = await execute(input, ids, secrets, storeRoot, { onStoredDigests, portableText, history })
  } catch {}
  if (history && ids.length) {
    if (!outcome.complete || outcome.records.length !== ids.length || !outcome.history) {
      return { records: [], unavailable: ids, complete: false }
    }
    history.save(outcome.history)
    history.pendingPages?.clear()
  }
  const returned = new Set(outcome.records.map(({ id }) => id))
  return { records: outcome.records, unavailable: ids.filter((id) => !returned.has(id)), complete: outcome.complete }
}

async function main() {
  let storeRoot
  try {
    storeRoot = await configuredStoreRoot()
  } catch {
    console.error('Usage: node portable-signed-interop-receiver.mjs [--store-root <existing absolute directory>]')
    process.exitCode = 2
    return
  }

  const input = await readReceiverRequest().catch(() => undefined)
  console.log(JSON.stringify(await receiveSignedCopies(input, storeRoot)))
}

if (import.meta.main) await main()
