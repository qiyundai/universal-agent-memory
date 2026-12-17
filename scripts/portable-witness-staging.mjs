import { createHash } from 'node:crypto'
import { issuerFingerprint } from './portable-attestations.mjs'
import { verifyRevisionCheckpoint } from './portable-revision-proof.mjs'
import { canonicalWitnessHandoff } from './portable-witness-handoff.mjs'
import { witnessSnapshotDigest } from './portable-witness-snapshot.mjs'
import { initializeWitnessedRevisions, mergeWitnessedRevisions, mergeWitnessedRevisionScope } from './portable-witness-state.mjs'

const maxPageBytes = 1024 * 1024
const maxSnapshotBytes = 32 * 1024 * 1024
const maxCheckpoints = 1024
const schema = `
  CREATE TABLE IF NOT EXISTS witness_snapshot_stages (
    issuer TEXT NOT NULL,
    issuer_key TEXT NOT NULL,
    identity TEXT NOT NULL,
    staged_key TEXT NOT NULL UNIQUE,
    checkpoint_count INTEGER NOT NULL CHECK(checkpoint_count BETWEEN 0 AND ${maxCheckpoints}),
    encoded_bytes INTEGER NOT NULL CHECK(encoded_bytes BETWEEN 0 AND ${maxSnapshotBytes}),
    PRIMARY KEY (issuer, issuer_key)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS witness_snapshot_receipts (
    staged_key TEXT NOT NULL,
    payload_digest TEXT NOT NULL,
    PRIMARY KEY (staged_key, payload_digest)
  ) STRICT, WITHOUT ROWID;
`

const snapshotRows = `SELECT record_id, revision, commitment, conflict FROM witnessed_revisions
  WHERE issuer = ? AND issuer_key = ? ORDER BY record_id COLLATE BINARY`

const uncoveredRow = `SELECT 1 FROM witnessed_revisions retained
  LEFT JOIN witnessed_revisions staged ON staged.issuer = retained.issuer
    AND staged.issuer_key = ? AND staged.record_id = retained.record_id
  WHERE retained.issuer = ? AND retained.issuer_key = ? AND (
    staged.revision IS NULL OR staged.revision < retained.revision OR (
      staged.revision = retained.revision AND staged.conflict = 0 AND (
        retained.conflict = 1 OR (retained.commitment IS NOT NULL AND staged.commitment IS NOT retained.commitment)
      )
    )
  ) LIMIT 1`

function checkTransaction(db) {
  if (!db.isTransaction) throw new Error('Use a SQLite transaction for witness snapshot staging.')
}

function stagedKeyFor(identity) {
  return `witness-snapshot-stage-v1.${createHash('sha256').update(identity).digest('hex')}`
}

function identityFor(value) {
  const transition = canonicalWitnessHandoff(value)
  if (!transition) throw new TypeError('Provide a canonical witness handoff transition.')
  const identity = JSON.stringify(transition)
  return { transition, identity, stagedKey: stagedKeyFor(identity) }
}

function pendingStage(db, { issuer, issuer_key }) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'witness_snapshot_stages'").get()) return undefined
  return db.prepare(`SELECT identity, staged_key, checkpoint_count, encoded_bytes FROM witness_snapshot_stages
    WHERE issuer = ? AND issuer_key = ?`).get(issuer, issuer_key)
}

function checkpointPage(checkpoints, transition, publicKey) {
  const { issuer, issuer_key } = transition
  if (issuerFingerprint(publicKey) !== issuer_key) throw new TypeError('Use the pinned issuer key for checkpoint staging.')
  if (!Array.isArray(checkpoints)) throw new TypeError('Provide a page of signed revision checkpoint envelopes.')
  const candidates = new Map()
  let bytes = 0
  for (let index = 0; index < checkpoints.length; index++) {
    const envelope = Object.getOwnPropertyDescriptor(checkpoints, String(index))?.value
    const payload = envelope && Object.getOwnPropertyDescriptor(envelope, 'payload')?.value
    if (typeof payload !== 'string' || !payload) throw new TypeError('Provide valid signed revision checkpoint envelopes.')
    bytes += payload.length
    if (bytes > maxPageBytes) throw new RangeError('The signed checkpoint page exceeds its encoded byte limit.')
    const checkpoint = verifyRevisionCheckpoint(envelope, publicKey)
    if (!checkpoint || checkpoint.issuer !== issuer || checkpoint.issuer_key !== issuer_key) {
      throw new TypeError('The revision checkpoint does not match the pinned issuer.')
    }
    const digest = createHash('sha256').update(payload).digest('hex')
    candidates.set(digest, { bytes: payload.length, records: checkpoint.records })
  }
  return candidates
}

export function stageWitnessCheckpointPage(db, value, publicKey, checkpoints) {
  checkTransaction(db)
  const { transition, identity, stagedKey } = identityFor(value)
  const { issuer, issuer_key } = transition
  const existing = pendingStage(db, transition)
  if (existing && (existing.identity !== identity || existing.staged_key !== stagedKey)) {
    throw new Error('A different witness snapshot is already staged for this issuer.')
  }
  const candidates = checkpointPage(checkpoints, transition, publicKey)
  if (!existing) {
    initializeWitnessedRevisions(db)
    db.exec(schema)
  }
  const seen = db.prepare('SELECT 1 FROM witness_snapshot_receipts WHERE staged_key = ? AND payload_digest = ?')
  const additions = [...candidates].filter(([digest]) => !seen.get(stagedKey, digest))
  const count = (existing?.checkpoint_count ?? 0) + additions.length
  const bytes = (existing?.encoded_bytes ?? 0) + additions.reduce((sum, [, candidate]) => sum + candidate.bytes, 0)
  if (count > maxCheckpoints || bytes > maxSnapshotBytes) {
    throw new RangeError('The staged witness snapshot exceeds its checkpoint or encoded byte limit.')
  }
  if (!existing || additions.length) {
    db.prepare(`INSERT INTO witness_snapshot_stages VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (issuer, issuer_key) DO UPDATE SET checkpoint_count = excluded.checkpoint_count, encoded_bytes = excluded.encoded_bytes`)
      .run(issuer, issuer_key, identity, stagedKey, count, bytes)
  }
  const receipt = db.prepare('INSERT INTO witness_snapshot_receipts VALUES (?, ?)')
  for (const [digest, { records }] of additions) {
    mergeWitnessedRevisions(db, issuer, stagedKey, records)
    receipt.run(stagedKey, digest)
  }
  return additions.length
}

function* stagedRecords(db, issuer, stagedKey) {
  for (const { record_id, revision, commitment, conflict } of db.prepare(snapshotRows).iterate(issuer, stagedKey)) {
    yield { record_id, revision, commitment, conflict: conflict === 1 }
  }
}

function verifiedStage(db, value) {
  checkTransaction(db)
  const { transition, identity, stagedKey } = identityFor(value)
  const stage = pendingStage(db, transition)
  if (stage?.identity !== identity || stage.staged_key !== stagedKey) {
    throw new Error('The witness snapshot is not staged for this handoff.')
  }
  const { issuer, issuer_key } = transition
  if (witnessSnapshotDigest(issuer, issuer_key, stagedRecords(db, issuer, stagedKey)) !== transition.snapshot) {
    throw new Error('The staged checkpoints do not match the handoff snapshot.')
  }
  return { transition, stagedKey }
}

function activeScope(transition, scope = transition.issuer_key) {
  if (scope !== transition.issuer_key) throw new TypeError('Use the handoff issuer key as the active witness scope.')
  return scope
}

export function stagedWitnessSnapshotCovers(db, value, scope) {
  const { transition, stagedKey } = verifiedStage(db, value)
  return !db.prepare(uncoveredRow).get(stagedKey, transition.issuer, activeScope(transition, scope))
}

export function mergeStagedWitnessSnapshot(db, value, scope) {
  const { transition, stagedKey } = verifiedStage(db, value)
  mergeWitnessedRevisionScope(db, transition.issuer, activeScope(transition, scope), stagedKey)
  return stagedKey
}

function deleteStage(db, issuer, issuerKey, { identity, staged_key }) {
  if (staged_key !== stagedKeyFor(identity)) throw new Error('The stored witness snapshot identity is invalid.')
  db.prepare('DELETE FROM witness_snapshot_receipts WHERE staged_key = ?').run(staged_key)
  db.prepare('DELETE FROM witnessed_revisions WHERE issuer = ? AND issuer_key = ?').run(issuer, staged_key)
  db.prepare('DELETE FROM witness_snapshot_stages WHERE issuer = ? AND issuer_key = ? AND identity = ?')
    .run(issuer, issuerKey, identity)
  return true
}

export function discardStagedWitnessSnapshot(db, value) {
  checkTransaction(db)
  const { transition, identity, stagedKey } = identityFor(value)
  const { issuer, issuer_key } = transition
  const stage = pendingStage(db, transition)
  if (stage?.identity !== identity || stage.staged_key !== stagedKey) return false
  return deleteStage(db, issuer, issuer_key, stage)
}

export function clearStagedWitnessSnapshot(db, issuer, issuerKey) {
  checkTransaction(db)
  const stage = pendingStage(db, { issuer, issuer_key: issuerKey })
  return stage ? deleteStage(db, issuer, issuerKey, stage) : false
}
