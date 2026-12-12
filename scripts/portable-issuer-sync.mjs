import { randomUUID } from 'node:crypto'
import { verifyDerived } from './portable-attestations.mjs'
import { initializeWitnessedRevisions, mergeWitnessedRevisions, readWitnessedRevisions } from './portable-witness-state.mjs'
import { certifiedWitnessRows } from './portable-witness-agreement.mjs'
import { configuredWitnessEpoch, scopedWitnessHandoff, verifiedHandoff } from './portable-witness-epochs.mjs'
import { clearStagedWitnessSnapshot, discardStagedWitnessSnapshot, mergeStagedWitnessSnapshot,
  stageWitnessCheckpointPage } from './portable-witness-staging.mjs'

const pageSize = 250
const pagesPerSearch = 8
const schema = `
  CREATE TABLE IF NOT EXISTS receiver_issuer_checkpoints (
    issuer TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    cursor TEXT,
    through TEXT,
    has_more INTEGER NOT NULL CHECK(has_more IN (0, 1)),
    version TEXT NOT NULL,
    PRIMARY KEY (issuer, fingerprint)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_issuer_observed_revisions (
    issuer TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    record_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    PRIMARY KEY (issuer, fingerprint, record_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_required_revision_witnesses (
    issuer TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    PRIMARY KEY (issuer, fingerprint)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_witness_agreements (
    issuer TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    binding TEXT NOT NULL,
    PRIMARY KEY (issuer, fingerprint)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_witness_handoff_receipts (
    issuer TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    transition TEXT NOT NULL,
    PRIMARY KEY (issuer, fingerprint)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_issuer_follow_streams (
    issuer TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    subscription TEXT NOT NULL UNIQUE,
    membership TEXT,
    PRIMARY KEY (issuer, fingerprint)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_issuer_following (
    subscription TEXT NOT NULL REFERENCES receiver_issuer_follow_streams(subscription) ON DELETE CASCADE,
    record_id TEXT NOT NULL,
    PRIMARY KEY (subscription, record_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_issuer_ignored_imports (
    subscription TEXT NOT NULL REFERENCES receiver_issuer_follow_streams(subscription) ON DELETE CASCADE,
    derived_id TEXT NOT NULL,
    signature TEXT NOT NULL,
    PRIMARY KEY (subscription, derived_id)
  ) STRICT;
`

const storeObserved = `INSERT INTO receiver_issuer_observed_revisions(issuer, fingerprint, record_id, revision)
  SELECT ?, ?, json_extract(value, '$.record_id'), json_extract(value, '$.revision') FROM json_each(?) WHERE true
  ON CONFLICT(issuer, fingerprint, record_id) DO UPDATE SET revision = max(revision, excluded.revision)`

const storeStagedObserved = `INSERT INTO receiver_issuer_observed_revisions(issuer, fingerprint, record_id, revision)
  SELECT issuer, ?, record_id, revision FROM witnessed_revisions WHERE issuer = ? AND issuer_key = ?
  ON CONFLICT(issuer, fingerprint, record_id) DO UPDATE SET revision = max(revision, excluded.revision)`

const unenrolledImports = `SELECT i.derived_id, i.origin_id, i.origin_revision, i.payload, i.signature
  FROM receiver_derived_imports i WHERE i.issuer = ? AND NOT EXISTS (
    SELECT 1 FROM receiver_issuer_ignored_imports invalid
      WHERE invalid.subscription = ? AND invalid.derived_id = i.derived_id AND invalid.signature = i.signature
  ) AND (NOT EXISTS (SELECT 1 FROM receiver_issuer_following f WHERE f.subscription = ? AND f.record_id = i.origin_id)
    OR EXISTS (SELECT 1 FROM receiver_derived_import_ancestors a WHERE a.derived_id = i.derived_id AND NOT EXISTS (
      SELECT 1 FROM receiver_issuer_following f WHERE f.subscription = ? AND f.record_id = a.record_id
    ))) ORDER BY i.origin_id LIMIT ?`

export const excludeObservedIssuerRevisions = `AND NOT EXISTS (
  SELECT 1 FROM json_each(?) pinned
  WHERE i.issuer = json_extract(pinned.value, '$.issuer') AND (
    EXISTS (SELECT 1 FROM receiver_issuer_observed_revisions r WHERE r.issuer = i.issuer
      AND r.fingerprint = json_extract(pinned.value, '$.fingerprint') AND r.record_id = i.origin_id AND r.revision > i.origin_revision)
    OR EXISTS (SELECT 1 FROM receiver_derived_import_ancestors a JOIN receiver_issuer_observed_revisions r
      ON r.issuer = i.issuer AND r.fingerprint = json_extract(pinned.value, '$.fingerprint') AND r.record_id = a.record_id
      WHERE a.derived_id = d.id AND a.revision < r.revision)
  ))`

function validText(value, length) {
  return typeof value === 'string' && value.length > 0 && value.length <= length && !value.includes('\0') && value.isWellFormed()
}

function checkedPage(raw, { after, through, subscription }) {
  if (!raw || !Array.isArray(raw.changes) || raw.changes.length > pageSize ||
    !validText(raw.cursor, 256) || !validText(raw.through, 256) || typeof raw.has_more !== 'boolean' ||
    (through !== undefined && raw.through !== through) || raw.has_more === (raw.cursor === raw.through) ||
    (raw.has_more && raw.changes.length === 0) ||
    (after !== null && raw.changes.length > 0 && raw.cursor === after) ||
    (after !== null && !subscription && !raw.changes.length && raw.cursor !== after)) return undefined
  const changes = []
  for (const change of raw.changes) {
    if (!change || !validText(change.record_id, 128) || !Number.isSafeInteger(change.revision) || change.revision < 1) return undefined
    changes.push({ record_id: change.record_id, revision: change.revision })
  }
  return { changes, cursor: raw.cursor, through: raw.through, has_more: Number(raw.has_more) }
}

function checkedEnrollment(raw, subscription, ids) {
  if (raw?.subscription !== subscription || !validText(raw.membership, 256) ||
    !Array.isArray(raw.revisions) || raw.revisions.length !== ids.length) return undefined
  const remaining = new Set(ids)
  const revisions = []
  for (const row of raw.revisions) {
    if (!row || !remaining.delete(row.record_id)) return undefined
    if (row.revision === null) continue
    if (!Number.isSafeInteger(row.revision) || row.revision < 1) return undefined
    revisions.push({ record_id: row.record_id, revision: row.revision })
  }
  return { membership: raw.membership, revisions }
}

export async function requestIssuer(read, request) {
  const abort = new AbortController()
  let timer
  try {
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => {
        abort.abort()
        resolve(undefined)
      }, 5000)
    })
    return await Promise.race([read(request, { signal: abort.signal }), deadline])
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

function currentCheckpoint(db, issuer, fingerprint) {
  return db.prepare(`SELECT cursor, through, has_more, version FROM receiver_issuer_checkpoints
    WHERE issuer = ? AND fingerprint = ?`).get(issuer, fingerprint)
}

function currentSubscription(db, issuer, fingerprint) {
  return db.prepare(`SELECT subscription, membership FROM receiver_issuer_follow_streams
    WHERE issuer = ? AND fingerprint = ?`).get(issuer, fingerprint)
}

function witnessRequired(db, issuer, fingerprint) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'receiver_required_revision_witnesses'").get() &&
    db.prepare('SELECT 1 FROM receiver_required_revision_witnesses WHERE issuer = ? AND fingerprint = ?').get(issuer, fingerprint))
}

function pinnedWitnessBinding(db, issuer, fingerprint) {
  return db.prepare('SELECT binding FROM receiver_witness_agreements WHERE issuer = ? AND fingerprint = ?')
    .get(issuer, fingerprint)?.binding
}

function storeWitnessRows(db, issuer, fingerprint, rows) {
  db.prepare(storeObserved).run(issuer, fingerprint, JSON.stringify(rows.filter(({ revision }) => revision !== null)))
  mergeWitnessedRevisions(db, issuer, fingerprint, rows)
}

function sameSubscription(current, expected) {
  return current?.subscription === expected.subscription && current.membership === expected.membership
}

function followScope(scope) {
  return `subscription:${scope.subscription}`
}

function followed(db, subscription, ids) {
  return new Set(db.prepare(`SELECT record_id FROM receiver_issuer_following WHERE subscription = ?
    AND record_id IN (SELECT value FROM json_each(?))`).all(subscription, JSON.stringify(ids)).map(({ record_id }) => record_id))
}

export class PortableIssuerSync {
  constructor({ database, write, issuers, initializeImports }) {
    this.database = database
    this.write = write
    this.issuers = issuers
    this.initializeImports = initializeImports
  }

  notSuperseded(db, inputs) {
    if (!inputs.length || !db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'receiver_issuer_observed_revisions'").get()) return true
    if ([...new Set(inputs.map(({ issuer }) => issuer))].some((issuer) => {
      const { fingerprint, revisionWitness, revisionWitnesses } = this.issuers.get(issuer)
      if (revisionWitnesses) return pinnedWitnessBinding(db, issuer, fingerprint) !== revisionWitnesses.storageBinding
      return !revisionWitness && witnessRequired(db, issuer, fingerprint)
    })) return false
    const refs = inputs.flatMap(({ issuer, originId, revision, commitment, ancestors }) =>
      [{ id: originId, revision, commitment }, ...ancestors].map((ref) => ({ ...ref, issuer, fingerprint: this.issuers.get(issuer).fingerprint })))
    const input = JSON.stringify(refs)
    const superseded = db.prepare(`SELECT 1 FROM json_each(?) input JOIN receiver_issuer_observed_revisions r
      ON r.issuer = json_extract(input.value, '$.issuer') AND r.fingerprint = json_extract(input.value, '$.fingerprint')
      AND r.record_id = json_extract(input.value, '$.id') WHERE r.revision > json_extract(input.value, '$.revision') LIMIT 1`)
      .get(input)
    if (superseded) return false
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'witnessed_revisions'").get()) return true
    return !db.prepare(`SELECT 1 FROM json_each(?) input JOIN witnessed_revisions r
      ON r.issuer = json_extract(input.value, '$.issuer') AND r.issuer_key = json_extract(input.value, '$.fingerprint')
      AND r.record_id = json_extract(input.value, '$.id') AND r.revision = json_extract(input.value, '$.revision')
      WHERE r.conflict = 1 OR (r.commitment IS NOT NULL AND r.commitment <> json_extract(input.value, '$.commitment')) LIMIT 1`).get(input)
  }

  witnessRequired(issuer, fingerprint) {
    return this.database((db) => witnessRequired(db, issuer, fingerprint))
  }

  requireWitness(issuer, fingerprint, binding, allowInitial = true) {
    return this.write((db) => {
      db.exec(schema)
      initializeWitnessedRevisions(db)
      const pinned = pinnedWitnessBinding(db, issuer, fingerprint)
      if ((pinned && pinned !== binding) || (!pinned && !allowInitial)) return false
      if (!pinned && binding !== undefined) {
        const legacy = db.prepare('SELECT 1 FROM receiver_required_revision_witnesses WHERE issuer = ? AND fingerprint = ?')
          .get(issuer, fingerprint)
        if (legacy) return false
        db.prepare('INSERT INTO receiver_witness_agreements VALUES (?, ?, ?)').run(issuer, fingerprint, binding)
      }
      db.prepare('INSERT OR IGNORE INTO receiver_required_revision_witnesses VALUES (?, ?)').run(issuer, fingerprint)
      return true
    })
  }

  rememberWitness(issuer, fingerprint, rows) {
    return this.write((db) => {
      storeWitnessRows(db, issuer, fingerprint, rows)
      return readWitnessedRevisions(db, issuer, fingerprint, rows.map(({ record_id }) => record_id))
    })
  }

  rememberMemberWitnesses(issuer, fingerprint, policy, ids, members) {
    return this.write((db) => {
      if (pinnedWitnessBinding(db, issuer, fingerprint) !== policy.storageBinding) return undefined
      const observations = members.map(({ fingerprint: member, live }) => {
        const scope = policy.epoch === undefined ? JSON.stringify([fingerprint, member]) : JSON.stringify([fingerprint, policy.epoch, member])
        if (live.size) mergeWitnessedRevisions(db, issuer, scope, [...live.values()])
        const retained = new Map(readWitnessedRevisions(db, issuer, scope, ids).map((row) => [row.record_id, row]))
        return { live, retained }
      })
      const certified = certifiedWitnessRows(observations, policy.required)
      if (certified.length) storeWitnessRows(db, issuer, fingerprint, certified)
      return observations
    })
  }

  #handoffPolicies(issuer, predecessor) {
    const pinned = this.issuers.get(issuer)
    const to = pinned?.revisionWitnesses
    if (!to?.epoch) throw new TypeError('Configure the successor witness epoch before receiving a handoff.')
    const from = configuredWitnessEpoch(predecessor, pinned.fingerprint)
    return { pinned, from, to }
  }

  #withHandoffDatabase(transition, { pinned, from, to }, completed, action) {
    const { issuer } = transition
    return this.write((db) => {
      db.exec(schema)
      initializeWitnessedRevisions(db)
      const { fingerprint } = pinned
      const binding = pinnedWitnessBinding(db, issuer, fingerprint)
      const encoded = JSON.stringify(transition)
      if (binding === to.storageBinding) {
        const receipt = db.prepare('SELECT transition FROM receiver_witness_handoff_receipts WHERE issuer = ? AND fingerprint = ?')
          .get(issuer, fingerprint)
        if (receipt && receipt.transition !== encoded) throw new Error('A different handoff installed this receiver policy.')
        return completed
      }
      if (binding !== from.storageBinding && (binding || witnessRequired(db, issuer, fingerprint))) {
        throw new Error('The handoff predecessor does not match the pinned receiver policy.')
      }
      return action(db, encoded)
    })
  }

  stageWitnessHandoff(issuer, predecessor, { transition: candidate, checkpoints } = {}) {
    const policies = this.#handoffPolicies(issuer, predecessor)
    const { pinned, from, to } = policies
    const transition = scopedWitnessHandoff(issuer, pinned, from, to, candidate)
    return this.#withHandoffDatabase(transition, policies, 0, (db) =>
      stageWitnessCheckpointPage(db, transition, pinned.publicKey, checkpoints))
  }

  discardWitnessHandoff(issuer, predecessor, { transition: candidate } = {}) {
    const policies = this.#handoffPolicies(issuer, predecessor)
    const { pinned, from, to } = policies
    const transition = scopedWitnessHandoff(issuer, pinned, from, to, candidate)
    return this.#withHandoffDatabase(transition, policies, false, (db) => discardStagedWitnessSnapshot(db, transition))
  }

  adoptWitnessHandoff(issuer, predecessor, handoff) {
    const policies = this.#handoffPolicies(issuer, predecessor)
    const { pinned, from, to } = policies
    const { fingerprint } = pinned
    const { transition, records, staged } = verifiedHandoff(issuer, pinned, from, to, handoff, true)
    return this.#withHandoffDatabase(transition, policies, false, (db, encoded) => {
      if (staged) {
        const scope = mergeStagedWitnessSnapshot(db, transition, fingerprint)
        db.prepare(storeStagedObserved).run(fingerprint, issuer, scope)
      } else {
        storeWitnessRows(db, issuer, fingerprint, records)
      }
      db.prepare(`INSERT INTO receiver_witness_agreements VALUES (?, ?, ?)
        ON CONFLICT(issuer, fingerprint) DO UPDATE SET binding = excluded.binding`).run(issuer, fingerprint, to.storageBinding)
      db.prepare(`INSERT INTO receiver_witness_handoff_receipts VALUES (?, ?, ?)
        ON CONFLICT(issuer, fingerprint) DO UPDATE SET transition = excluded.transition`).run(issuer, fingerprint, encoded)
      db.prepare('INSERT OR IGNORE INTO receiver_required_revision_witnesses VALUES (?, ?)').run(issuer, fingerprint)
      clearStagedWitnessSnapshot(db, issuer, fingerprint)
      return true
    })
  }

  witnessedScopes() {
    return this.database((db) => db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'receiver_required_revision_witnesses'").get() ?
      db.prepare('SELECT issuer, fingerprint FROM receiver_required_revision_witnesses').all()
        .filter(({ issuer, fingerprint }) => this.issuers.get(issuer)?.fingerprint === fingerprint) : [])
  }

  #scope(issuer, fingerprint) {
    return this.write((db) => {
      db.exec(schema)
      db.prepare(`INSERT INTO receiver_issuer_follow_streams VALUES (?, ?, ?, NULL)
        ON CONFLICT(issuer, fingerprint) DO NOTHING`).run(issuer, fingerprint, randomUUID())
      return currentSubscription(db, issuer, fingerprint)
    })
  }

  #resetScope(issuer, fingerprint, scope, checkpoint) {
    this.write((db) => {
      if (!sameSubscription(currentSubscription(db, issuer, fingerprint), scope)) return
      const current = currentCheckpoint(db, issuer, followScope(scope))
      if (checkpoint && current?.version !== checkpoint.version) return
      db.prepare('DELETE FROM receiver_issuer_checkpoints WHERE issuer = ? AND fingerprint = ?').run(issuer, followScope(scope))
      db.prepare('DELETE FROM receiver_issuer_follow_streams WHERE issuer = ? AND fingerprint = ?').run(issuer, fingerprint)
    })
  }

  async #watch(issuer, configuration, scope, ids) {
    const { fingerprint } = configuration
    for (let attempt = 0; attempt < 2; attempt++) {
      const { current, checkpoint } = this.database((db) => ({ current: currentSubscription(db, issuer, fingerprint),
        checkpoint: currentCheckpoint(db, issuer, followScope(scope)) }))
      if (current?.subscription !== scope.subscription) return undefined
      const request = { subscription: scope.subscription, record_ids: ids }
      if (current.membership !== null) request.membership = current.membership
      const raw = await requestIssuer(configuration.watch, request)
      if (raw?.error === 'cursor_reset_required' || raw?.error === 'subscription_not_found') {
        this.#resetScope(issuer, fingerprint, current, { version: checkpoint?.version })
        return undefined
      }
      const enrollment = checkedEnrollment(raw, scope.subscription, ids)
      if (!enrollment) return undefined
      const committed = this.write((db) => {
        if (!sameSubscription(currentSubscription(db, issuer, fingerprint), current) ||
          currentCheckpoint(db, issuer, followScope(scope))?.cursor !== checkpoint?.cursor) return undefined
        db.prepare(`UPDATE receiver_issuer_follow_streams SET membership = ? WHERE issuer = ? AND fingerprint = ?`)
          .run(enrollment.membership, issuer, fingerprint)
        db.prepare(`INSERT OR IGNORE INTO receiver_issuer_following SELECT ?, value FROM json_each(?)`)
          .run(scope.subscription, JSON.stringify(ids))
        db.prepare(storeObserved).run(issuer, fingerprint, JSON.stringify(enrollment.revisions))
        return { scope: { subscription: scope.subscription, membership: enrollment.membership }, known: enrollment.revisions.length === ids.length }
      })
      if (committed) return committed
    }
    return undefined
  }

  async enrollImport(issuer, originId, ancestors) {
    const configuration = this.issuers.get(issuer)
    if (!configuration.watch) return { ready: true }
    const ids = [...new Set([originId, ...ancestors.map(({ id }) => id)])]
    const scope = this.#scope(issuer, configuration.fingerprint)
    const enrollment = await this.#watch(issuer, configuration, scope, ids)
    return { ready: enrollment?.known === true, subscription: enrollment?.scope.subscription, ids }
  }

  importEnrolled(db, issuer, enrollment) {
    if (!enrollment.subscription) return enrollment.ready
    const scope = currentSubscription(db, issuer, this.issuers.get(issuer).fingerprint)
    return scope?.subscription === enrollment.subscription && followed(db, scope.subscription, enrollment.ids).size === enrollment.ids.length
  }

  #enrollmentBatch(issuer, configuration, scope) {
    return this.write((db) => {
      if (!sameSubscription(currentSubscription(db, issuer, configuration.fingerprint), scope)) return undefined
      const rows = db.prepare(unenrolledImports).all(issuer, scope.subscription, scope.subscription, scope.subscription, pageSize)
      const ids = new Set()
      for (const { derived_id, origin_id, origin_revision, payload, signature } of rows) {
        const signed = verifyDerived({ payload, signature }, configuration.publicKey)
        if (!signed || signed.issuer !== issuer || signed.record.id !== origin_id || signed.record.revision !== origin_revision) {
          db.prepare(`INSERT INTO receiver_issuer_ignored_imports VALUES (?, ?, ?)
            ON CONFLICT(subscription, derived_id) DO UPDATE SET signature = excluded.signature`).run(scope.subscription, derived_id, signature)
          continue
        }
        const refs = [origin_id, ...signed.ancestors.map(({ id }) => id)]
        const existing = followed(db, scope.subscription, refs)
        for (const id of refs) if (!existing.has(id)) ids.add(id)
        if (ids.size >= pageSize) break
      }
      return { ids: [...ids].slice(0, pageSize), remaining: rows.length > 0 }
    })
  }

  async #enrollImports(issuer, configuration) {
    let scope = this.#scope(issuer, configuration.fingerprint)
    for (let count = 0; count < pagesPerSearch; count++) {
      const batch = this.#enrollmentBatch(issuer, configuration, scope)
      if (!batch) return { ready: false }
      if (!batch.remaining) return { ready: true, scope }
      if (!batch.ids.length) continue
      const enrollment = await this.#watch(issuer, configuration, scope, batch.ids)
      if (!enrollment) return { ready: false }
      scope = enrollment.scope
    }
    return { ready: false, scope }
  }

  #save(issuer, fingerprint, previous, page, scope) {
    return this.write((db) => {
      if (scope && !sameSubscription(currentSubscription(db, issuer, fingerprint), scope)) return undefined
      const stream = scope ? followScope(scope) : fingerprint
      const current = currentCheckpoint(db, issuer, stream)
      if (current?.version !== previous?.version) return undefined
      const next = { cursor: page?.cursor ?? null, through: page?.through ?? null, has_more: page?.has_more ?? 0, version: randomUUID() }
      if (page?.changes.length) {
        const enrolled = scope && followed(db, scope.subscription, page.changes.map(({ record_id }) => record_id))
        const changes = enrolled ? page.changes.filter(({ record_id }) => enrolled.has(record_id)) : page.changes
        db.prepare(storeObserved).run(issuer, fingerprint, JSON.stringify(changes))
      }
      db.prepare(`INSERT INTO receiver_issuer_checkpoints VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(issuer, fingerprint) DO UPDATE SET cursor = excluded.cursor,
          through = excluded.through, has_more = excluded.has_more, version = excluded.version`)
        .run(issuer, stream, next.cursor, next.through, next.has_more, next.version)
      return next
    })
  }

  async #sync(issuer, configuration) {
    const { fingerprint } = configuration
    const enrollment = configuration.watch ? await this.#enrollImports(issuer, configuration) : { ready: true }
    const { scope } = enrollment
    if (configuration.watch && !scope?.membership) return { complete: enrollment.ready }
    let checkpoint = this.database((db) => currentCheckpoint(db, issuer, scope ? followScope(scope) : fingerprint))
    for (let count = 0; count < pagesPerSearch; count++) {
      const request = { after: checkpoint?.cursor ?? null, limit: pageSize }
      if (checkpoint?.has_more) request.through = checkpoint.through
      if (scope) Object.assign(request, scope)
      const response = await requestIssuer(configuration.changes, request)
      if (response?.error === 'cursor_reset_required' || response?.error === 'subscription_not_found') {
        if (scope) this.#resetScope(issuer, fingerprint, scope, { version: checkpoint?.version })
        else this.#save(issuer, fingerprint, checkpoint)
        return { complete: false }
      }
      const page = checkedPage(response, request)
      if (!page) return { complete: false }
      checkpoint = this.#save(issuer, fingerprint, checkpoint, page, scope)
      if (!checkpoint) return { complete: false }
      if (!page.has_more && request.through === undefined) return { complete: enrollment.ready, proof: { issuer, fingerprint } }
    }
    return { complete: false, proof: { issuer, fingerprint } }
  }

  async refresh() {
    const candidates = [...this.issuers.keys()].filter((name) => this.issuers.get(name).changes)
    if (!candidates.length) return { complete: true, proofs: [] }
    const active = this.write((db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'receiver_derived_imports'").get()) return []
      const rows = db.prepare(`SELECT DISTINCT issuer FROM receiver_derived_imports
        WHERE issuer IN (SELECT value FROM json_each(?))`).all(JSON.stringify(candidates))
      if (rows.length) {
        db.exec(schema)
        if (rows.some(({ issuer }) => this.issuers.get(issuer).watch)) this.initializeImports(db)
      }
      return rows.map(({ issuer }) => issuer)
    })
    const results = await Promise.all(active.map((issuer) => this.#sync(issuer, this.issuers.get(issuer))))
    return { complete: results.every(({ complete }) => complete), proofs: results.flatMap(({ proof }) => proof ? [proof] : []) }
  }
}
