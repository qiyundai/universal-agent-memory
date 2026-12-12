import { createPrivateKey, createPublicKey, KeyObject } from 'node:crypto'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { issuerFingerprint } from './portable-attestations.mjs'
import { inspectRevisionCheckpoint, signRevisionWitness, verifyRevisionCheckpoint } from './portable-revision-proof.mjs'

const commitmentColumn = `commitment TEXT CHECK(commitment IS NULL OR (length(commitment) = 64 AND commitment NOT GLOB '*[^0-9a-f]*'))`
const conflictColumn = 'conflict INTEGER NOT NULL DEFAULT 0 CHECK(conflict IN (0, 1) AND (conflict = 0 OR commitment IS NULL))'
export const witnessedRevisionsSchema = `
  CREATE TABLE IF NOT EXISTS witnessed_revisions (
    issuer TEXT NOT NULL,
    issuer_key TEXT NOT NULL,
    record_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
    ${commitmentColumn},
    ${conflictColumn},
    PRIMARY KEY (issuer, issuer_key, record_id)
  ) STRICT, WITHOUT ROWID;
`

const mergeRevisions = `INSERT INTO witnessed_revisions(issuer, issuer_key, record_id, revision, commitment, conflict)
  SELECT ?, ?, json_extract(value, '$.record_id'), json_extract(value, '$.revision'),
    json_extract(value, '$.commitment'), coalesce(json_extract(value, '$.conflict'), 0)
  FROM json_each(?) WHERE json_extract(value, '$.revision') IS NOT NULL
  ON CONFLICT(issuer, issuer_key, record_id) DO UPDATE SET
    revision = excluded.revision,
    commitment = CASE
      WHEN excluded.revision > witnessed_revisions.revision THEN excluded.commitment
      WHEN excluded.conflict = 0 AND witnessed_revisions.commitment IS NULL THEN excluded.commitment
      ELSE NULL
    END,
    conflict = CASE
      WHEN excluded.revision > witnessed_revisions.revision THEN excluded.conflict
      WHEN excluded.conflict = 1 OR witnessed_revisions.commitment IS NOT NULL THEN 1
      ELSE 0
    END
  WHERE excluded.revision > witnessed_revisions.revision OR (
    excluded.revision = witnessed_revisions.revision AND witnessed_revisions.conflict = 0
    AND (excluded.conflict = 1 OR (
      excluded.commitment IS NOT NULL AND excluded.commitment IS NOT witnessed_revisions.commitment
    ))
  )`

const readRevisions = `SELECT requested.value AS record_id, known.revision, known.commitment, known.conflict
  FROM json_each(?) requested LEFT JOIN witnessed_revisions known
  ON known.issuer = ? AND known.issuer_key = ? AND known.record_id = requested.value
  ORDER BY requested.key`

function writeTransaction(db, action) {
  const [begin, commit, rollback] = db.isTransaction
    ? ['SAVEPOINT witness_revision', 'RELEASE witness_revision', 'ROLLBACK TO witness_revision; RELEASE witness_revision']
    : ['BEGIN IMMEDIATE', 'COMMIT', 'ROLLBACK']
  db.exec(begin)
  try {
    const result = action()
    db.exec(commit)
    return result
  } catch (error) {
    db.exec(rollback)
    throw error
  }
}

export function initializeWitnessedRevisions(db) {
  writeTransaction(db, () => {
    db.exec(witnessedRevisionsSchema)
    const columns = new Set(db.prepare('PRAGMA table_info(witnessed_revisions)').all().map(({ name }) => name))
    if (!columns.has('commitment')) db.exec(`ALTER TABLE witnessed_revisions ADD COLUMN ${commitmentColumn}`)
    if (!columns.has('conflict')) db.exec(`ALTER TABLE witnessed_revisions ADD COLUMN ${conflictColumn}`)
  })
}

export function mergeWitnessedRevisions(db, issuer, issuerKey, records) {
  return db.prepare(mergeRevisions).run(issuer, issuerKey, JSON.stringify(records)).changes
}

export function readWitnessedRevisions(db, issuer, issuerKey, ids) {
  const rows = db.prepare(readRevisions).all(JSON.stringify(ids), issuer, issuerKey)
  return rows.map(({ record_id, revision, commitment, conflict }) => ({ record_id, revision, commitment, conflict: conflict === 1 }))
}

function validText(value, maximum) {
  return typeof value === 'string' && value.length <= maximum && value.trim().length > 0 &&
    !value.includes('\0') && value.isWellFormed()
}

function pinnedIssuers(issuers) {
  if (!issuers || typeof issuers !== 'object' || Array.isArray(issuers)) {
    throw new TypeError('Provide named issuer public keys.')
  }
  return new Map(Object.entries(issuers).map(([issuer, input]) => {
    const fingerprint = issuerFingerprint(input)
    if (!validText(issuer, 256) || !fingerprint) throw new TypeError('Provide a valid issuer name and Ed25519 public key.')
    const publicKey = input instanceof KeyObject ? input : createPublicKey(input)
    return [issuer, { fingerprint, publicKey }]
  }))
}

export class PortableRevisionWitness {
  #file
  #issuers
  #privateKey

  constructor({ file, issuers, privateKey }) {
    if (typeof file !== 'string' || !file.trim()) throw new TypeError('Provide a durable revision witness database path.')
    this.#file = resolve(file)
    this.#issuers = pinnedIssuers(issuers)
    this.#privateKey = privateKey instanceof KeyObject ? privateKey : createPrivateKey(privateKey)
    if (this.#privateKey.type !== 'private' || this.#privateKey.asymmetricKeyType !== 'ed25519') {
      throw new TypeError('Provide an Ed25519 witness private key.')
    }
    const ownFingerprint = issuerFingerprint(createPublicKey(this.#privateKey))
    if ([...this.#issuers.values()].some(({ fingerprint }) => fingerprint === ownFingerprint)) {
      throw new TypeError('Use a separate Ed25519 key for the revision witness.')
    }
    mkdirSync(dirname(this.#file), { recursive: true })
    try {
      closeSync(openSync(this.#file, 'wx', 0o600))
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    this.#database(initializeWitnessedRevisions)
  }

  #database(action) {
    const db = new DatabaseSync(this.#file)
    try {
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL')
      return action(db)
    } finally {
      db.close()
    }
  }

  #verifiedCheckpoint(envelope) {
    const requested = inspectRevisionCheckpoint(envelope)
    const pinned = this.#issuers.get(requested?.issuer)
    const verified = pinned && pinned.fingerprint === requested.issuer_key ? verifyRevisionCheckpoint(envelope, pinned.publicKey) : undefined
    if (verified && verified.issuer === requested.issuer) return verified
    throw new TypeError('The revision checkpoint does not match a pinned issuer.')
  }

  accept(envelope) {
    const { issuer, issuer_key, records } = this.#verifiedCheckpoint(envelope)
    return this.#database((db) => writeTransaction(db, () => mergeWitnessedRevisions(db, issuer, issuer_key, records)))
  }

  check({ issuer, issuer_key, nonce, record_ids } = {}) {
    const pinned = this.#issuers.get(issuer)
    if (!pinned || pinned.fingerprint !== issuer_key) throw new TypeError('Use a pinned issuer and its exact fingerprint.')
    const count = Array.isArray(record_ids) ? record_ids.length : 0
    const ids = count >= 1 && count <= 100 ? Array.from({ length: count }, (_, index) => record_ids[index]) : []
    if (typeof nonce !== 'string' || !/^[0-9a-f]{32}$/u.test(nonce) || !ids.length ||
      new Set(ids).size !== ids.length || ids.some((id) => !validText(id, 128))) {
      throw new TypeError('Provide a 32-hex nonce and 1 to 100 distinct record IDs.')
    }
    const records = this.#database((db) => readWitnessedRevisions(db, issuer, issuer_key, ids))
    return signRevisionWitness({ issuer, issuer_key, nonce, records }, this.#privateKey)
  }
}
