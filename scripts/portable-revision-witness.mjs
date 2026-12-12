import { createPrivateKey, createPublicKey, KeyObject } from 'node:crypto'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { issuerFingerprint } from './portable-attestations.mjs'
import { inspectRevisionCheckpoint, signRevisionWitness, verifyRevisionCheckpoint } from './portable-revision-proof.mjs'

const schema = `
  CREATE TABLE IF NOT EXISTS witnessed_revisions (
    issuer TEXT NOT NULL,
    issuer_key TEXT NOT NULL,
    record_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY (issuer, issuer_key, record_id)
  ) STRICT, WITHOUT ROWID;
`

const mergeRevisions = `INSERT INTO witnessed_revisions(issuer, issuer_key, record_id, revision)
  SELECT ?, ?, json_extract(value, '$.record_id'), json_extract(value, '$.revision') FROM json_each(?) WHERE true
  ON CONFLICT(issuer, issuer_key, record_id) DO UPDATE SET revision = excluded.revision
    WHERE excluded.revision > witnessed_revisions.revision`

const readRevisions = `SELECT requested.value AS record_id, known.revision
  FROM json_each(?) requested LEFT JOIN witnessed_revisions known
  ON known.issuer = ? AND known.issuer_key = ? AND known.record_id = requested.value
  ORDER BY requested.key`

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
    this.#database((db) => db.exec(schema))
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
    return this.#database((db) => {
      db.exec('BEGIN IMMEDIATE')
      try {
        const result = db.prepare(mergeRevisions).run(issuer, issuer_key, JSON.stringify(records))
        db.exec('COMMIT')
        return result.changes
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    })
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
    const records = this.#database((db) => db.prepare(readRevisions).all(JSON.stringify(ids), issuer, issuer_key))
    return signRevisionWitness({ issuer, issuer_key, nonce, records }, this.#privateKey)
  }
}
