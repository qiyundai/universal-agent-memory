import { createPrivateKey, createPublicKey, KeyObject } from 'node:crypto'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { issuerFingerprint } from './portable-attestations.mjs'
import { inspectRevisionCheckpoint, signRevisionWitness, verifyRevisionCheckpoint } from './portable-revision-proof.mjs'
import { configuredWitnessEpoch, handoffSnapshot, verifiedHandoff } from './portable-witness-epochs.mjs'
import { signWitnessHandoff } from './portable-witness-handoff.mjs'
import { snapshotCovers } from './portable-witness-snapshot.mjs'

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

const epochSchema = `CREATE TABLE IF NOT EXISTS witness_epochs (
  issuer TEXT NOT NULL,
  issuer_key TEXT NOT NULL,
  witness_key TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK(epoch >= 0),
  policy TEXT NOT NULL,
  installed TEXT,
  retired TEXT,
  PRIMARY KEY (issuer, issuer_key)
) STRICT, WITHOUT ROWID;`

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

function witnessEpochRow(db, issuer, fingerprint) {
  return db.prepare('SELECT witness_key, epoch, policy, installed, retired FROM witness_epochs WHERE issuer = ? AND issuer_key = ?')
    .get(issuer, fingerprint)
}

function sameEpoch(row, policy, witnessKey) {
  return row?.witness_key === witnessKey && row.epoch === policy.epoch && row.policy === policy.digest
}

export class PortableRevisionWitness {
  #file
  #issuers
  #privateKey
  #witnessKey
  #policies

  constructor({ file, issuers, privateKey, policies = {} }) {
    if (typeof file !== 'string' || !file.trim()) throw new TypeError('Provide a durable revision witness database path.')
    this.#file = resolve(file)
    this.#issuers = pinnedIssuers(issuers)
    this.#privateKey = privateKey instanceof KeyObject ? privateKey : createPrivateKey(privateKey)
    if (this.#privateKey.type !== 'private' || this.#privateKey.asymmetricKeyType !== 'ed25519') {
      throw new TypeError('Provide an Ed25519 witness private key.')
    }
    this.#witnessKey = issuerFingerprint(createPublicKey(this.#privateKey))
    if ([...this.#issuers.values()].some(({ fingerprint }) => fingerprint === this.#witnessKey)) {
      throw new TypeError('Use a separate Ed25519 key for the revision witness.')
    }
    if (!policies || typeof policies !== 'object' || Array.isArray(policies)) throw new TypeError('Provide named witness policies.')
    this.#policies = new Map(Object.entries(policies).map(([issuer, configuration]) => {
      const policy = configuredWitnessEpoch(configuration, this.#issuers.get(issuer)?.fingerprint)
      if (!policy.members.some(({ fingerprint }) => fingerprint === this.#witnessKey)) {
        throw new TypeError('The local witness needs a key in the pinned policy.')
      }
      return [issuer, policy]
    }))
    mkdirSync(dirname(this.#file), { recursive: true })
    try {
      closeSync(openSync(this.#file, 'wx', 0o600))
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    this.#database((db) => writeTransaction(db, () => {
      initializeWitnessedRevisions(db)
      db.exec(epochSchema)
      const bootstrap = db.prepare('INSERT OR IGNORE INTO witness_epochs VALUES (?, ?, ?, 0, ?, NULL, NULL)')
      const known = db.prepare('SELECT 1 FROM witnessed_revisions WHERE issuer = ? AND issuer_key = ? LIMIT 1')
      for (const [issuer, policy] of this.#policies) {
        if (policy.epoch !== 0) continue
        const { fingerprint } = this.#issuers.get(issuer)
        if (!witnessEpochRow(db, issuer, fingerprint) && known.get(issuer, fingerprint)) {
          throw new Error('An existing epochless witness history cannot bootstrap an epoch.')
        }
        bootstrap.run(issuer, fingerprint, this.#witnessKey, policy.digest)
      }
    }))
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
    return this.#database((db) => writeTransaction(db, () => {
      this.#activeEpoch(db, issuer, issuer_key)
      return mergeWitnessedRevisions(db, issuer, issuer_key, records)
    }))
  }

  #activeEpoch(db, issuer, issuerKey) {
    const policy = this.#policies.get(issuer)
    const row = witnessEpochRow(db, issuer, issuerKey)
    if (policy && sameEpoch(row, policy, this.#witnessKey) && row.retired === null) {
      return { epoch: policy.epoch, policy: policy.digest }
    }
    if (row || policy) throw new Error('The requested revision witness epoch is inactive.')
    return {}
  }

  retire(issuer, successor, handoff) {
    const pinned = this.#issuers.get(issuer)
    const from = this.#policies.get(issuer)
    if (!from) throw new TypeError('Retire a pinned witness epoch.')
    const to = configuredWitnessEpoch(successor, pinned.fingerprint)
    const { transition, records } = handoffSnapshot(issuer, pinned, from, to, handoff)
    const proof = signWitnessHandoff(transition, 'retired', this.#privateKey)
    return this.#database((db) => writeTransaction(db, () => {
      const row = witnessEpochRow(db, issuer, pinned.fingerprint)
      if (!sameEpoch(row, from, this.#witnessKey) || (row.retired !== null && row.retired !== proof.payload)) {
        throw new Error('The pinned witness epoch cannot retire for this handoff.')
      }
      const retained = db.prepare('SELECT record_id, revision, commitment, conflict FROM witnessed_revisions WHERE issuer = ? AND issuer_key = ?')
        .all(issuer, pinned.fingerprint).map((record) => ({ ...record, conflict: record.conflict === 1 }))
      if (!snapshotCovers(records, retained)) throw new Error('The handoff would lose witnessed revision history.')
      db.prepare('UPDATE witness_epochs SET retired = ? WHERE issuer = ? AND issuer_key = ?').run(proof.payload, issuer, pinned.fingerprint)
      return { fingerprint: this.#witnessKey, envelope: proof }
    }))
  }

  install(issuer, predecessor, handoff) {
    const pinned = this.#issuers.get(issuer)
    const to = this.#policies.get(issuer)
    if (!to || to.epoch === 0) throw new TypeError('Install a pinned successor witness epoch.')
    const from = configuredWitnessEpoch(predecessor, pinned.fingerprint)
    const { transition, records } = verifiedHandoff(issuer, pinned, from, to, handoff, false)
    const proof = signWitnessHandoff(transition, 'installed', this.#privateKey)
    return this.#database((db) => writeTransaction(db, () => {
      const row = witnessEpochRow(db, issuer, pinned.fingerprint)
      if (sameEpoch(row, to, this.#witnessKey) && row.installed === proof.payload) return { fingerprint: this.#witnessKey, envelope: proof }
      if (row && (!sameEpoch(row, from, this.#witnessKey) || (row.retired !== null && row.retired !== proof.payload))) {
        throw new Error('The local witness history does not match the handoff predecessor.')
      }
      mergeWitnessedRevisions(db, issuer, pinned.fingerprint, records)
      db.prepare(`INSERT INTO witness_epochs VALUES (?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT (issuer, issuer_key) DO UPDATE SET epoch = excluded.epoch, policy = excluded.policy,
          installed = excluded.installed, retired = NULL`).run(issuer, pinned.fingerprint, this.#witnessKey, to.epoch, to.digest, proof.payload)
      return { fingerprint: this.#witnessKey, envelope: proof }
    }))
  }

  check({ issuer, issuer_key, nonce, record_ids, epoch, policy } = {}) {
    const pinned = this.#issuers.get(issuer)
    if (!pinned || pinned.fingerprint !== issuer_key) throw new TypeError('Use a pinned issuer and its exact fingerprint.')
    const count = Array.isArray(record_ids) ? record_ids.length : 0
    const ids = count >= 1 && count <= 100 ? Array.from({ length: count }, (_, index) => record_ids[index]) : []
    if (typeof nonce !== 'string' || !/^[0-9a-f]{32}$/u.test(nonce) || !ids.length ||
      new Set(ids).size !== ids.length || ids.some((id) => !validText(id, 128))) {
      throw new TypeError('Provide a 32-hex nonce and 1 to 100 distinct record IDs.')
    }
    return this.#database((db) => writeTransaction(db, () => {
      const active = this.#activeEpoch(db, issuer, issuer_key)
      if (epoch !== active.epoch || policy !== active.policy) throw new Error('Provide the active witness epoch and policy.')
      const records = readWitnessedRevisions(db, issuer, issuer_key, ids)
      return signRevisionWitness({ issuer, issuer_key, ...active, nonce, records }, this.#privateKey)
    }))
  }
}
