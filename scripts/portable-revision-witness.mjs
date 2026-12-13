import { createPrivateKey, createPublicKey, KeyObject } from 'node:crypto'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { issuerFingerprint } from './portable-attestations.mjs'
import { inspectRevisionCheckpoint, signRevisionWitness, verifyRevisionCheckpoint } from './portable-revision-proof.mjs'
import { configuredWitnessEpoch, handoffSnapshot, verifiedHandoff } from './portable-witness-epochs.mjs'
import { canonicalWitnessHandoff, signWitnessHandoff } from './portable-witness-handoff.mjs'
import { snapshotCovers } from './portable-witness-snapshot.mjs'
import { clearStagedWitnessSnapshot, discardStagedWitnessSnapshot, mergeStagedWitnessSnapshot, stageWitnessCheckpointPage,
  stagedWitnessSnapshotCovers } from './portable-witness-staging.mjs'
import { checkpointRows, evidenceSchema, readEvidence, retainEvidence } from './portable-witness-evidence.mjs'
import { initializeWitnessedRevisions, mergeWitnessedRevisions, readWitnessedRevisions, writeTransaction } from './portable-witness-state.mjs'

export { initializeWitnessedRevisions, mergeWitnessedRevisions, readWitnessedRevisions, witnessedRevisionsSchema } from './portable-witness-state.mjs'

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
  #exchange

  constructor({ file, issuers, privateKey, policies = {}, exchange = false }) {
    this.#exchange = exchange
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
      if (exchange) db.exec(evidenceSchema)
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
      const accepted = mergeWitnessedRevisions(db, issuer, issuer_key, records)
      if (this.#exchange) retainEvidence(db, issuer, issuer_key, records, envelope)
      return accepted
    }))
  }

  #exchangeEvidence(request, action) {
    const { issuer, issuer_key } = request
    const pinned = this.#issuers.get(issuer)
    if (!this.#exchange || !pinned || pinned.fingerprint !== issuer_key || this.#policies.has(issuer)) throw new TypeError('Invalid checkpoint exchange scope.')
    return this.#database((db) => writeTransaction(db, () => {
      this.#activeEpoch(db, issuer, issuer_key)
      return action(db, pinned.publicKey)
    }))
  }

  evidence(request) {
    return this.#exchangeEvidence(request, (db, key) => readEvidence(db, key, request))
  }

  reportConflict(request) {
    const { issuer, issuer_key, record_ids, claims, checkpoints } = request
    return this.#exchangeEvidence(request, (db, key) => {
      const allowed = new Set(record_ids)
      const batches = checkpoints.map((envelope) => checkpointRows(envelope, key, issuer, allowed))
      if (batches.length !== 2 || !claims.length || new Set(claims.map((claim) => claim.record_id)).size !== claims.length) {
        throw new TypeError('Provide two checkpoints and distinct records.')
      }
      const conflicts = claims.map(({ record_id, revision }) => {
        const [a, b] = batches.map((batch) => batch?.get(record_id))
        if (!a || !b || a.revision !== revision || b.revision !== revision || a.commitment === b.commitment) {
          throw new TypeError('Expected two incompatible issuer checkpoints.')
        }
        return { record_id, revision, commitment: null, conflict: true }
      })
      const accepted = mergeWitnessedRevisions(db, issuer, issuer_key, conflicts)
      batches.forEach((batch, index) => retainEvidence(db, issuer, issuer_key,
        claims.map(({ record_id }) => batch.get(record_id)), checkpoints[index]))
      return accepted
    })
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

  #withStagedHandoff(issuer, candidate, completed, action) {
    const pinned = this.#issuers.get(issuer)
    const policy = this.#policies.get(issuer)
    const transition = canonicalWitnessHandoff(candidate)
    const from = policy && transition && policy.epoch === transition.from_epoch && policy.digest === transition.from_policy
    const to = policy && transition && policy.epoch === transition.to_epoch && policy.digest === transition.to_policy
    if ((!from && !to) || transition.issuer !== issuer || transition.issuer_key !== pinned.fingerprint) {
      throw new TypeError('The handoff does not match the local witness policy.')
    }
    const payload = Buffer.from(JSON.stringify(transition), 'utf8').toString('base64url')
    const predecessor = { epoch: transition.from_epoch, digest: transition.from_policy }
    const successor = { epoch: transition.to_epoch, digest: transition.to_policy }
    return this.#database((db) => writeTransaction(db, () => {
      const row = witnessEpochRow(db, issuer, pinned.fingerprint)
      if (sameEpoch(row, successor, this.#witnessKey) && row.installed === payload) return completed
      const eligible = row ? sameEpoch(row, predecessor, this.#witnessKey) && (row.retired === null || row.retired === payload) : to
      if (!eligible) throw new Error('The local witness state does not match the handoff predecessor.')
      return action(db, transition, pinned.publicKey)
    }))
  }

  stageHandoff(issuer, transition, checkpoints) {
    return this.#withStagedHandoff(issuer, transition, 0, (db, scoped, publicKey) =>
      stageWitnessCheckpointPage(db, scoped, publicKey, checkpoints))
  }

  discardHandoff(issuer, transition) {
    return this.#withStagedHandoff(issuer, transition, false, (db, scoped) => discardStagedWitnessSnapshot(db, scoped))
  }

  retire(issuer, successor, handoff) {
    const pinned = this.#issuers.get(issuer)
    const from = this.#policies.get(issuer)
    if (!from) throw new TypeError('Retire a pinned witness epoch.')
    const to = configuredWitnessEpoch(successor, pinned.fingerprint)
    const { transition, records, staged } = handoffSnapshot(issuer, pinned, from, to, handoff)
    const proof = signWitnessHandoff(transition, 'retired', this.#privateKey)
    return this.#database((db) => writeTransaction(db, () => {
      const row = witnessEpochRow(db, issuer, pinned.fingerprint)
      if (!sameEpoch(row, from, this.#witnessKey) || (row.retired !== null && row.retired !== proof.payload)) {
        throw new Error('The pinned witness epoch cannot retire for this handoff.')
      }
      if (row.retired === proof.payload) return { fingerprint: this.#witnessKey, envelope: proof }
      if (staged) {
        if (!stagedWitnessSnapshotCovers(db, transition, pinned.fingerprint)) {
          throw new Error('The handoff would lose witnessed revision history.')
        }
      } else {
        const retained = db.prepare('SELECT record_id, revision, commitment, conflict FROM witnessed_revisions WHERE issuer = ? AND issuer_key = ?')
          .all(issuer, pinned.fingerprint).map((record) => ({ ...record, conflict: record.conflict === 1 }))
        if (!snapshotCovers(records, retained)) throw new Error('The handoff would lose witnessed revision history.')
      }
      db.prepare('UPDATE witness_epochs SET retired = ? WHERE issuer = ? AND issuer_key = ?').run(proof.payload, issuer, pinned.fingerprint)
      return { fingerprint: this.#witnessKey, envelope: proof }
    }))
  }

  install(issuer, predecessor, handoff) {
    const pinned = this.#issuers.get(issuer)
    const to = this.#policies.get(issuer)
    if (!to || to.epoch === 0) throw new TypeError('Install a pinned successor witness epoch.')
    const from = configuredWitnessEpoch(predecessor, pinned.fingerprint)
    const { transition, records, staged } = verifiedHandoff(issuer, pinned, from, to, handoff, false)
    const proof = signWitnessHandoff(transition, 'installed', this.#privateKey)
    return this.#database((db) => writeTransaction(db, () => {
      const row = witnessEpochRow(db, issuer, pinned.fingerprint)
      if (sameEpoch(row, to, this.#witnessKey) && row.installed === proof.payload) return { fingerprint: this.#witnessKey, envelope: proof }
      if (row && (!sameEpoch(row, from, this.#witnessKey) || (row.retired !== null && row.retired !== proof.payload))) {
        throw new Error('The local witness history does not match the handoff predecessor.')
      }
      if (staged) {
        mergeStagedWitnessSnapshot(db, transition, pinned.fingerprint)
      } else {
        mergeWitnessedRevisions(db, issuer, pinned.fingerprint, records)
      }
      db.prepare(`INSERT INTO witness_epochs VALUES (?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT (issuer, issuer_key) DO UPDATE SET epoch = excluded.epoch, policy = excluded.policy,
          installed = excluded.installed, retired = NULL`).run(issuer, pinned.fingerprint, this.#witnessKey, to.epoch, to.digest, proof.payload)
      clearStagedWitnessSnapshot(db, issuer, pinned.fingerprint)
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
