import { randomBytes, randomUUID } from 'node:crypto'
import { derivedCommitment, inspectDerived, markdownDigest, signDerived, verifyDerived } from './portable-attestations.mjs'
import { appendIssuerRevision, appendObservedIssuerRevision, issuerRevisionFloors, readIssuerChanges, watchIssuerChanges } from './portable-issuer-journal.mjs'
import { excludeObservedIssuerRevisions, PortableIssuerSync, requestIssuer } from './portable-issuer-sync.mjs'
import { rotateMarkdownHistory } from './portable-markdown-history.mjs'
import { reportedRetryDuration } from './portable-retry-after.mjs'
import { signRevisionCheckpoint, verifyRevisionWitness } from './portable-revision-proof.mjs'
import { witnessAgreement } from './portable-witness-agreement.mjs'

const maxDependencies = 100
const maxResults = 20
const candidateLimit = 128
const maxSearchPasses = 4

async function requestWitnessRows(witness, issuer, issuerKey, recordIds, epochPolicy) {
  const nonce = randomBytes(16).toString('hex')
  const scope = epochPolicy?.epoch === undefined ? {} : { epoch: epochPolicy.epoch, policy: epochPolicy.digest }
  const response = await requestIssuer(witness.check, { issuer, issuer_key: issuerKey, ...scope, nonce, record_ids: recordIds })
  const proof = verifyRevisionWitness(response, witness.publicKey)
  const requested = new Set(recordIds)
  if (!proof || proof.issuer !== issuer || proof.issuer_key !== issuerKey || proof.nonce !== nonce ||
    proof.epoch !== scope.epoch || proof.policy !== scope.policy ||
    proof.records.length !== requested.size || proof.records.some(({ record_id }) => !requested.has(record_id))) return undefined
  return proof.records
}

const schema = `
  CREATE TABLE IF NOT EXISTS receiver_derived (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    title TEXT NOT NULL,
    markdown TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    witness TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_derived_sources (
    derived_id TEXT NOT NULL REFERENCES receiver_derived(id),
    record_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    PRIMARY KEY (derived_id, record_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_derived_ancestors (
    derived_id TEXT NOT NULL REFERENCES receiver_derived(id),
    ancestor_id TEXT NOT NULL REFERENCES receiver_derived(id),
    revision INTEGER NOT NULL CHECK(revision > 0),
    PRIMARY KEY (derived_id, ancestor_id),
    CHECK (derived_id <> ancestor_id)
  ) STRICT;
  CREATE VIRTUAL TABLE IF NOT EXISTS receiver_derived_search USING fts5(path, title, markdown, tokenize = 'unicode61');
`

const scopedSchema = `
  CREATE TABLE IF NOT EXISTS receiver_derived_scoped_sources (
    derived_id TEXT NOT NULL REFERENCES receiver_derived(id),
    authority TEXT NOT NULL,
    record_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    witness TEXT NOT NULL,
    PRIMARY KEY (derived_id, authority, record_id)
  ) STRICT;
  CREATE VIRTUAL TABLE IF NOT EXISTS receiver_derived_scoped_search USING fts5(path, title, markdown, tokenize = 'unicode61');
  CREATE TRIGGER IF NOT EXISTS receiver_derived_scoped_update BEFORE UPDATE ON receiver_derived
    WHEN EXISTS (SELECT 1 FROM receiver_derived_scoped_sources WHERE derived_id = old.id) BEGIN
      SELECT RAISE(ABORT, 'Use a receiver that supports scoped derived sources.');
    END;
`

const importSchema = `
  CREATE TABLE IF NOT EXISTS receiver_derived_imports (
    derived_id TEXT PRIMARY KEY REFERENCES receiver_derived(id),
    issuer TEXT NOT NULL,
    origin_id TEXT NOT NULL,
    origin_revision INTEGER NOT NULL CHECK(origin_revision > 0),
    authorities_json TEXT NOT NULL,
    payload TEXT NOT NULL,
    signature TEXT NOT NULL,
    UNIQUE (issuer, origin_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_derived_import_sources (
    derived_id TEXT NOT NULL REFERENCES receiver_derived_imports(derived_id) ON DELETE CASCADE,
    authority TEXT NOT NULL,
    record_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    witness TEXT NOT NULL,
    PRIMARY KEY (derived_id, authority, record_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_derived_import_ancestors (
    derived_id TEXT NOT NULL REFERENCES receiver_derived_imports(derived_id) ON DELETE CASCADE,
    record_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    PRIMARY KEY (derived_id, record_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_derived_ancestor_commitments (
    derived_id TEXT NOT NULL,
    ancestor_id TEXT NOT NULL,
    commitment TEXT NOT NULL,
    PRIMARY KEY (derived_id, ancestor_id),
    FOREIGN KEY (derived_id, ancestor_id) REFERENCES receiver_derived_ancestors(derived_id, ancestor_id) ON DELETE CASCADE
  ) STRICT;
  CREATE VIRTUAL TABLE IF NOT EXISTS receiver_derived_import_search USING fts5(path, title, markdown, tokenize = 'unicode61');
  CREATE TRIGGER IF NOT EXISTS receiver_derived_import_update BEFORE UPDATE ON receiver_derived
    WHEN EXISTS (SELECT 1 FROM receiver_derived_imports WHERE derived_id = old.id) BEGIN
      SELECT RAISE(ABORT, 'Import a verified replacement for this derived copy.');
    END;
`

const publishedSchema = `
  CREATE TABLE IF NOT EXISTS receiver_published_bundles (
    issuer TEXT NOT NULL,
    record_id TEXT NOT NULL REFERENCES receiver_derived(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
    commitment TEXT NOT NULL,
    payload TEXT NOT NULL,
    signature TEXT NOT NULL,
    PRIMARY KEY (issuer, record_id)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS receiver_markdown_history (
    issuer TEXT NOT NULL,
    record_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    commitment TEXT NOT NULL,
    payload TEXT NOT NULL,
    signature TEXT NOT NULL,
    PRIMARY KEY (issuer, record_id),
    FOREIGN KEY (issuer, record_id) REFERENCES receiver_published_bundles(issuer, record_id) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS receiver_markdown_pages (
    issuer TEXT NOT NULL,
    record_id TEXT NOT NULL,
    digest TEXT NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (issuer, record_id, digest),
    FOREIGN KEY (issuer, record_id) REFERENCES receiver_published_bundles(issuer, record_id) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID;
`

const publishedBundle = `SELECT revision, commitment, payload, signature FROM receiver_published_bundles
  WHERE issuer = ? AND record_id = ? AND revision > ?`

const loadSql = `
  SELECT d.id, d.path, d.title, d.markdown, d.revision, d.witness,
    i.issuer, i.origin_id, i.origin_revision, i.payload, i.signature,
    (SELECT json_group_array(json_object('id', record_id, 'revision', revision))
       FROM receiver_derived_sources WHERE derived_id = d.id) AS sources,
    (SELECT json_group_array(json_object('id', record_id, 'revision', revision, 'authority', authority, 'witness', witness))
       FROM receiver_derived_scoped_sources WHERE derived_id = d.id) AS scoped_sources,
    (SELECT json_group_array(json_object('id', a.ancestor_id, 'revision', a.revision, 'commitment', c.commitment))
       FROM receiver_derived_ancestors a LEFT JOIN receiver_derived_ancestor_commitments c USING (derived_id, ancestor_id)
       WHERE a.derived_id = d.id) AS ancestors,
    NOT EXISTS (SELECT 1 FROM receiver_derived_ancestors a
      LEFT JOIN receiver_derived current ON current.id = a.ancestor_id
      WHERE a.derived_id = d.id AND current.revision IS NOT a.revision)
    AND NOT EXISTS (SELECT 1 FROM receiver_derived_sources s
      LEFT JOIN receiver_records r ON r.id = s.record_id
      LEFT JOIN receiver_hidden h ON h.id = r.id
      WHERE s.derived_id = d.id AND (r.revision > s.revision OR h.id IS NOT NULL))
    AND NOT EXISTS (SELECT 1 FROM receiver_derived_scoped_sources s
      LEFT JOIN receiver_records r ON r.id = s.record_id
      LEFT JOIN receiver_hidden h ON h.id = r.id
      WHERE s.derived_id = d.id AND s.authority = (SELECT json_array(endpoint, space_id) FROM receiver_source)
      AND (r.revision > s.revision OR h.id IS NOT NULL)) AS locally_current
  FROM receiver_derived d
  LEFT JOIN receiver_derived_imports i ON i.derived_id = d.id
`

function initializeScopedSchema(db) {
  const names = db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table'
    AND name IN ('receiver_derived', 'receiver_derived_scoped_sources', 'receiver_derived_imports',
      'receiver_derived_import_sources', 'receiver_derived_import_ancestors', 'receiver_derived_ancestor_commitments')`).all()
  if (!names.length) return false
  if (names.length < 6) {
    db.exec('SAVEPOINT initialize_scoped_receipts')
    try {
      db.exec(scopedSchema + importSchema)
      if (names.some(({ name }) => name === 'receiver_derived_imports') &&
        !names.some(({ name }) => name === 'receiver_derived_import_ancestors')) backfillImportedAncestors(db)
      db.exec('RELEASE initialize_scoped_receipts')
    } catch (error) {
      db.exec('ROLLBACK TO initialize_scoped_receipts; RELEASE initialize_scoped_receipts')
      throw error
    }
  }
  return true
}

function derivedEntries(rows, spaceId, primary) {
  return rows.map(({ id, path, title, markdown, revision, witness, sources, scoped_sources, ancestors, locally_current,
    issuer, origin_id, origin_revision, payload, signature }) => {
    const scoped = JSON.parse(scoped_sources)
    const receipts = scoped.length ? scoped : JSON.parse(sources).map((source) => ({ ...source, authority: primary, witness }))
    const references = JSON.parse(ancestors).map(({ id, revision, commitment }) => commitment === null ? { id, revision } : { id, revision, commitment })
    return { record: { id, space_id: spaceId, path, title, markdown, revision, status: 'active', derived: true },
      receipts, ancestors: references, locallyCurrent: Boolean(locally_current),
      imported: issuer === null ? undefined : { issuer, id: origin_id, revision: origin_revision, bundle: { payload, signature } } }
  })
}

function readEntries(db, ids, spaceId, primary, onlyImported = false) {
  if (!ids.length || !initializeScopedSchema(db)) return []
  return derivedEntries(db.prepare(`${loadSql}
    WHERE d.id IN (SELECT value FROM json_each(?)) AND (? = 0 OR i.derived_id IS NOT NULL)`)
    .all(JSON.stringify(ids), Number(onlyImported)), spaceId, primary)
}

function pin(dependencies, { id, revision }, target) {
  if (id === target || (dependencies.has(id) && dependencies.get(id) !== revision)) {
    throw new Error('A derivation cannot use itself or two revisions of one input.')
  }
  dependencies.set(id, revision)
  if (dependencies.size > maxDependencies) throw new RangeError(`Use at most ${maxDependencies} dependencies per derivation.`)
}

function refList(dependencies) {
  return [...dependencies].map(([id, revision]) => ({ id, revision }))
}

function pinAncestor(ancestors, reference, target) {
  const { id, revision, commitment } = reference
  const existing = ancestors.get(id)
  if (id === target || (existing && (existing.revision !== revision ||
    (existing.commitment && commitment && existing.commitment !== commitment)))) {
    throw new Error('A derivation cannot use itself or conflicting versions of one input.')
  }
  ancestors.set(id, existing && !existing.commitment ? { id, revision } : { id, revision, ...(commitment ? { commitment } : {}) })
  if (ancestors.size > maxDependencies) throw new RangeError(`Use at most ${maxDependencies} dependencies per derivation.`)
}

function copiesNotNewer(copies, refs) {
  return refs.every(({ id, revision }) => !copies.has(id) || copies.get(id) <= revision)
}

function statusRows(ids, rows) {
  if (!Array.isArray(rows) || rows.length !== ids.length) return undefined
  const requested = new Set(ids)
  const statuses = new Map()
  for (const row of rows) {
    if (!row || !requested.has(row.record_id) || statuses.has(row.record_id)) return undefined
    if (row.status === 'available') {
      if (!Number.isSafeInteger(row.revision) || row.revision < 1 || typeof row.digest !== 'string' || !/^[a-f0-9]{64}$/u.test(row.digest)) return undefined
      if (row.commitment !== undefined && (typeof row.commitment !== 'string' || !/^[a-f0-9]{64}$/u.test(row.commitment))) return undefined
    } else if (row.status !== 'unavailable') return undefined
    statuses.set(row.record_id, row)
  }
  return statuses
}

function originIds(entries) {
  return [...new Set(entries.flatMap(({ originId, ancestors }) => [originId, ...ancestors.map(({ id }) => id)]))]
}

function qualifiedReceipts(payload) {
  return payload.receipts.map(({ endpoint, space_id, record_id, revision, witness }) => ({
    authority: JSON.stringify([endpoint, space_id]), id: record_id, revision, witness,
  }))
}

function rememberImportedSources(db, id, receipts) {
  const insert = db.prepare('INSERT INTO receiver_derived_import_sources VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
  for (const source of receipts) insert.run(id, source.authority, source.id, source.revision, source.witness)
}

function importedAncestorInsert(db) {
  return db.prepare(`INSERT OR IGNORE INTO receiver_derived_import_ancestors
    SELECT ?, json_extract(value, '$.id'), json_extract(value, '$.revision') FROM json_each(?)`)
}

function backfillImportedAncestors(db) {
  const insert = importedAncestorInsert(db)
  const imports = db.prepare('SELECT derived_id, issuer, origin_id, origin_revision, payload, signature FROM receiver_derived_imports')
  for (const { derived_id, issuer, origin_id, origin_revision, payload, signature } of imports.iterate()) {
    const inspected = inspectDerived({ payload, signature })
    if (inspected?.issuer === issuer && inspected.record.id === origin_id && inspected.record.revision === origin_revision) {
      insert.run(derived_id, JSON.stringify(inspected.ancestors))
    }
  }
}

function ordered(items, key) {
  return [...items].sort((left, right) => {
    const a = key(left)
    const b = key(right)
    return a < b ? -1 : a > b ? 1 : 0
  })
}

function attestationPayload(entry, issuer) {
  const receipts = ordered(entry.receipts, ({ authority, id }) => JSON.stringify([authority, id]))
    .map(({ authority, id: record_id, revision, witness }) => {
      const [endpoint, space_id] = JSON.parse(authority)
      return { endpoint, space_id, record_id, revision, witness }
    })
  const ancestors = ordered(entry.ancestors, ({ id }) => id)
  const version = ancestors.length && ancestors.every(({ commitment }) => commitment) ? 2 : 1
  return { version, issuer, record: entry.record, receipts,
    ancestors: version === 2 ? ancestors : ancestors.map(({ id, revision }) => ({ id, revision })) }
}

function entryCommitment(entry) {
  if (!entry) return undefined
  const payload = entry.imported ? inspectDerived(entry.imported.bundle) : attestationPayload(entry, 'local')
  return payload && derivedCommitment(payload)
}

function isPublishedRevision(entry, { revision, commitment }) {
  return entry?.locallyCurrent && !entry.imported && entry.record.revision === revision && entryCommitment(entry) === commitment
}

function localVersionsEqual(db, refs, spaceId, primary) {
  if (!refs.some(({ commitment }) => commitment)) {
    const revision = db.prepare('SELECT revision FROM receiver_derived WHERE id = ?')
    return refs.every(({ id, revision: expected }) => revision.get(id)?.revision === expected)
  }
  const entries = new Map(readEntries(db, refs.map(({ id }) => id), spaceId, primary).map((entry) => [entry.record.id, entry]))
  return refs.every(({ id, revision, commitment }) => entries.get(id)?.record.revision === revision &&
    (!commitment || entryCommitment(entries.get(id)) === commitment))
}

function supersededReceipts(entries, revisions) {
  return entries.flatMap(({ sources }) => sources.filter(({ id, revision }) => {
    const current = revisions.get(id)
    return current === null || current > revision
  }))
}

function artifactText(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw new TypeError(`Provide ${field} containing 1 to ${max} characters.`)
  }
  return value
}

function validateArtifact(id, { path, title }) {
  artifactText(id, 'a derived record ID', 128)
  artifactText(path, 'a path', 512)
  artifactText(title, 'a title', 256)
}

function publishedRecordId(authority, sourceId) {
  return `derived:${markdownDigest(JSON.stringify(['uam-published-note-v1', authority, sourceId]))}`
}

function samePublishedMarkdown(record, source) {
  return record.path === source.path && record.title === source.title && record.markdown === source.markdown
}

function receiptSnapshotKey({ receipts }) {
  const snapshots = receipts.map(({ authority, witness }) => JSON.stringify([authority, witness]))
  return JSON.stringify([...new Set(snapshots)].sort())
}

export class PortableDerivations {
  constructor({ database, write, spaceId, publishers, localRevisions, issuers }) {
    this.database = database
    this.write = write
    this.spaceId = spaceId
    this.publishers = publishers
    this.primary = publishers.get('default').authority
    this.byAuthority = new Map([...publishers.values()].map((publisher) => [publisher.authority, publisher]))
    this.localRevisions = localRevisions
    this.issuers = issuers
    this.issuerSync = new PortableIssuerSync({ database, write, issuers, initializeImports: initializeScopedSchema })
  }

  #load(ids, onlyImported = false) {
    if (!ids.length) return []
    return this.database((db) => readEntries(db, ids, this.spaceId, this.primary, onlyImported))
  }

  #importProof(entry) {
    const stored = entry.imported
    const issuer = this.issuers.get(stored.issuer)
    if (!issuer) return undefined
    const payload = verifyDerived(stored.bundle, issuer.publicKey)
    if (!payload || payload.issuer !== stored.issuer || payload.record.id !== stored.id ||
      payload.record.revision !== stored.revision || payload.record.markdown !== entry.record.markdown ||
      payload.record.title !== entry.record.title || payload.record.path !== entry.record.path) return undefined
    return { id: entry.record.id, issuer: payload.issuer, originId: payload.record.id, revision: payload.record.revision,
      digest: markdownDigest(payload.record.markdown), commitment: derivedCommitment(payload), contentBound: payload.version === 2,
      receipts: qualifiedReceipts(payload), ancestors: payload.ancestors }
  }

  async #witnessFloors(issuer, configuration, ids) {
    const { fingerprint, revisionWitness } = configuration
    if (!this.issuerSync.requireWitness(issuer, fingerprint)) return undefined
    const floors = new Map()
    for (let offset = 0; offset < ids.length; offset += maxDependencies) {
      const rows = await requestWitnessRows(revisionWitness, issuer, fingerprint, ids.slice(offset, offset + maxDependencies))
      if (!rows) return undefined
      const retained = new Map(this.issuerSync.rememberWitness(issuer, fingerprint, rows).map((row) => [row.record_id, row]))
      for (const row of rows) floors.set(row.record_id, { retained: retained.get(row.record_id), live: row })
    }
    return floors
  }

  async #witnessVotes(issuer, configuration, ids) {
    const { fingerprint, revisionWitnesses } = configuration
    if (!this.issuerSync.requireWitness(issuer, fingerprint, revisionWitnesses.storageBinding, !revisionWitnesses.epoch)) return undefined
    const responses = await Promise.all(revisionWitnesses.members.map(async (member) => {
      const live = new Map()
      for (let offset = 0; offset < ids.length; offset += maxDependencies) {
        const rows = await requestWitnessRows(member, issuer, fingerprint, ids.slice(offset, offset + maxDependencies), revisionWitnesses)
        if (!rows) break
        for (const row of rows) live.set(row.record_id, row)
      }
      return { fingerprint: member.fingerprint, live }
    }))
    return this.issuerSync.rememberMemberWitnesses(issuer, fingerprint, revisionWitnesses, ids, responses)
  }

  async #verifyOrigins(entries) {
    const ids = [...new Set(entries.flatMap(({ ancestors }) => ancestors.map(({ id }) => id)))]
    const hasCommitments = entries.some(({ ancestors }) => ancestors.some(({ commitment }) => commitment))
    const parents = new Map(this.#load(ids, !hasCommitments).map((entry) => [entry.record.id, entry]))
    const parentCommitments = hasCommitments ? new Map([...parents].map(([id, entry]) => [id, entryCommitment(entry)])) : new Map()
    const imports = new Map([...entries, ...parents.values()].filter(({ imported }) => imported)
      .map((entry) => [entry.record.id, this.#importProof(entry)]))
    const candidates = entries.filter(({ record, ancestors }) =>
      (!imports.has(record.id) || imports.get(record.id)) && ancestors.every(({ id, revision, commitment }) =>
        (!commitment || parentCommitments.get(id) === commitment) &&
        (!imports.has(id) || (parents.get(id)?.record.revision === revision && imports.get(id)))))
    const needed = new Set(candidates.flatMap(({ record, ancestors }) => [record.id, ...ancestors.map(({ id }) => id)]))
    const groups = Map.groupBy([...imports.values()].filter((item) => item && needed.has(item.id)), ({ issuer }) => issuer)
    const confirmed = new Set()
    const checked = new Set()
    const outdated = new Set()
    const supersededAncestors = []
    let complete = true
    let witnessedSupersession = false
    await Promise.all([...groups].map(async ([name, group]) => {
      const issuer = this.issuers.get(name)
      let eligible = group
      if (issuer.revisionWitnesses) {
        const observations = await this.#witnessVotes(name, issuer, originIds(group))
        if (!observations) {
          complete = false
          return
        }
        const { required } = issuer.revisionWitnesses
        eligible = group.filter(({ id, originId, revision, commitment, ancestors }) => {
          const refs = [{ id: originId, revision, commitment }, ...ancestors]
          const { matches, superseded } = witnessAgreement(refs, observations, required)
          if (superseded) {
            outdated.add(id)
            checked.add(id)
            witnessedSupersession = true
            for (const ancestor of ancestors) {
              if (witnessAgreement([ancestor], observations, required).superseded) supersededAncestors.push({ ...ancestor, issuer: name })
            }
            return false
          }
          complete &&= matches
          return matches
        })
      } else if (issuer.revisionWitness) {
        const floors = await this.#witnessFloors(name, issuer, originIds(group))
        if (!floors) {
          complete = false
          return
        }
        eligible = group.filter(({ id, originId, revision, commitment, ancestors }) => {
          const refs = [{ id: originId, revision, commitment }, ...ancestors]
          const newer = ({ id, revision }) => floors.get(id)?.retained?.revision > revision
          const conflicts = ({ id, revision, commitment }) => {
            const retained = floors.get(id)?.retained
            return retained?.revision === revision && (retained.conflict || (commitment && retained.commitment && retained.commitment !== commitment))
          }
          if (refs.some(newer) || refs.some(conflicts)) {
            outdated.add(id)
            checked.add(id)
            if (refs.some(newer)) witnessedSupersession = true
            for (const ancestor of ancestors.filter(newer)) supersededAncestors.push({ ...ancestor, issuer: name })
            return false
          }
          if (refs.every(({ id, revision, commitment }) => {
            const live = floors.get(id)?.live
            return commitment && live?.revision === revision && live.commitment === commitment && live.conflict === false
          })) return true
          complete = false
          return false
        })
      } else if (this.issuerSync.witnessRequired(name, issuer.fingerprint)) {
        complete = false
        return
      }
      const idsToCheck = originIds(eligible)
      const current = new Map()
      for (let offset = 0; offset < idsToCheck.length; offset += maxDependencies) {
        const batch = idsToCheck.slice(offset, offset + maxDependencies)
        const statuses = statusRows(batch, await requestIssuer(issuer.check, batch))
        if (!statuses) {
          complete = false
          return
        }
        for (const [id, status] of statuses) current.set(id, status)
      }
      for (const { id, originId, revision, digest, commitment, contentBound, ancestors } of eligible) {
        checked.add(id)
        const status = current.get(originId)
        for (const ancestor of ancestors) {
          const known = current.get(ancestor.id)
          if (known?.status === 'available' && known.revision > ancestor.revision) {
            outdated.add(id)
            supersededAncestors.push({ ...ancestor, issuer: name })
          }
        }
        const exactContent = issuer.revisionWitness || issuer.revisionWitnesses || contentBound
        if (status?.status === 'available' && status.revision === revision && status.digest === digest &&
          (!exactContent || status.commitment === commitment) && ancestors.every((ancestor) => {
          const currentAncestor = current.get(ancestor.id)
          return currentAncestor?.status === 'available' && currentAncestor.revision === ancestor.revision &&
            (!ancestor.commitment || currentAncestor.commitment === ancestor.commitment)
        })) confirmed.add(id)
      }
    }))
    const rejected = []
    const records = candidates.flatMap((entry) => {
      const inputs = [entry.record, ...entry.ancestors]
      const proof = imports.get(entry.record.id)
      const failures = inputs.filter(({ id }) => imports.has(id) && !confirmed.has(id))
      if (failures.length) {
        if (proof && !outdated.has(entry.record.id) && failures.every(({ id }) => checked.has(id))) {
          rejected.push({ ...entry, receipts: proof.receipts })
        }
        return []
      }
      const originInputs = inputs.flatMap(({ id }) => imports.get(id) ?? [])
      return [{ ...entry, receipts: proof?.receipts ?? entry.receipts, originInputs }]
    })
    return { records, rejected, complete, supersededAncestors, witnessedSupersession }
  }

  async #verifyTogether(publisher, ids, witnesses, expectedHead, reportDeferred) {
    const revisions = new Map()
    const verified = new Set()
    let head = expectedHead
    for (let offset = 0; offset < Math.max(ids.length, witnesses.length); offset += maxDependencies) {
      const checkIds = ids.slice(offset, offset + maxDependencies)
      const proof = await publisher.check(checkIds.length ? checkIds : [ids[0]], witnesses.slice(offset, offset + maxDependencies), reportDeferred)
      if (proof?.retryAt || (!offset && proof?.unsupported)) return proof
      if (!proof?.verified || (head && head !== proof.witness)) return undefined
      head = proof.witness
      for (const [id, revision] of proof.revisions) {
        if (revisions.has(id) && revisions.get(id) !== revision) return undefined
        revisions.set(id, revision)
      }
      for (const token of proof.verified) verified.add(token)
    }
    return { revisions, verified, witness: head }
  }

  async #verifyByWitness(publisher, groups, expectedHead, reportDeferred) {
    const verified = []
    const superseded = []
    let head = expectedHead
    for (const [witness, group] of groups) {
      const ids = [...new Set(group.flatMap(({ sources }) => sources.map(({ id }) => id)))]
      const revisions = new Map()
      for (let offset = 0; offset < ids.length; offset += maxDependencies) {
        const proof = await publisher.check(ids.slice(offset, offset + maxDependencies), offset ? head : witness, reportDeferred)
        if (proof?.retryAt) return proof
        if (!proof || (head && head !== proof.witness)) return undefined
        head = proof.witness
        for (const [id, revision] of proof.revisions) revisions.set(id, revision)
      }
      for (const entry of group) {
        if (entry.sources.every(({ id, revision }) => revisions.get(id) === revision)) verified.push({ ...entry, head })
      }
      superseded.push(...supersededReceipts(group, revisions))
    }
    return { verified, superseded }
  }

  async #verifyAuthority(authority, candidates, expectedHead, reportDeferred) {
    const publisher = this.byAuthority.get(authority)
    const groups = Map.groupBy(candidates, ({ witness }) => witness)
    const ids = [...new Set(candidates.flatMap(({ sources }) => sources.map(({ id }) => id)))]
    const joint = groups.size > 1 ? await this.#verifyTogether(publisher, ids, [...groups.keys()], expectedHead, reportDeferred)
      : { unsupported: true }
    if (!joint || joint.retryAt) return joint
    let result
    if (joint.unsupported) result = await this.#verifyByWitness(publisher, groups, expectedHead, reportDeferred)
    else {
      const witnessed = candidates.filter(({ witness }) => joint.verified.has(witness))
      result = { verified: witnessed.filter(({ sources }) => sources.every(({ id, revision }) => joint.revisions.get(id) === revision))
        .map((entry) => ({ ...entry, head: joint.witness })), superseded: [
        ...supersededReceipts(witnessed, joint.revisions),
        ...candidates.filter(({ witness }) => !joint.verified.has(witness)).flatMap(({ sources }) => sources),
      ] }
    }
    if (!result || result.retryAt) return result
    return { heads: new Map(result.verified.map(({ id, head }) => [id, head])), superseded: result.superseded }
  }

  async #admit(entries, expectedHead, excludePrimary = false, { pendingImport = false, rankOverflow = false, reportDeferred = false } = {}) {
    const origins = await this.#verifyOrigins(entries.filter(({ locallyCurrent }) => locallyCurrent))
    const proofOnly = rankOverflow && origins.records.length < maxResults ? origins.rejected : []
    const candidates = [...origins.records, ...proofOnly].filter(({ receipts }) => receipts.length &&
      receipts.every(({ authority }) => this.byAuthority.has(authority) && (!excludePrimary || authority !== this.primary)))
    const checks = new Map()
    for (const { record, receipts } of candidates) {
      for (const [authority, sources] of Map.groupBy(receipts, ({ authority }) => authority)) {
        if (!checks.has(authority)) checks.set(authority, [])
        checks.get(authority).push({ id: record.id, sources, witness: sources[0].witness })
      }
    }
    const proofs = new Map(await Promise.all([...checks].map(async ([authority, scoped]) => {
      try {
        return [authority, await this.#verifyAuthority(authority, scoped, authority === this.primary ? expectedHead : undefined, reportDeferred)]
      } catch {
        return [authority, undefined]
      }
    })))
    for (const [authority, scoped] of checks) {
      const proof = proofs.get(authority)
      if (authority === this.primary || (!proof?.heads?.size && !proof?.retryAt)) continue
      try {
        const ids = [...new Set(scoped.flatMap(({ sources }) => sources.map(({ id }) => id)))]
        const copies = this.byAuthority.get(authority).localRevisions(ids)
        const stale = scoped.filter(({ sources }) => !copiesNotNewer(copies, sources)).map(({ id }) => id)
        if (proof.retryAt) proof.locallyStale = new Set(stale)
        else for (const id of stale) proof.heads.delete(id)
      } catch {
        proofs.set(authority, undefined)
      }
    }
    const eligible = new Set(origins.records.map(({ record }) => record.id))
    const evaluated = candidates.flatMap((entry) => {
      if (!eligible.has(entry.record.id)) return []
      const heads = new Map()
      let retryAt = 0
      for (const { authority } of entry.receipts) {
        const proof = proofs.get(authority)
        if (proof?.retryAt) {
          if (proof.locallyStale?.has(entry.record.id)) return []
          retryAt = Math.max(retryAt, proof.retryAt)
          continue
        }
        const head = proof?.heads.get(entry.record.id)
        if (!head) return []
        heads.set(authority, head)
      }
      return [{ ...entry, heads, ...(retryAt ? { retryAt } : {}) }]
    })
    const current = evaluated.length ? this.write((db) => {
      const refs = evaluated.flatMap(({ receipts }) => receipts.filter(({ authority }) => authority === this.primary))
      const copies = this.localRevisions(db, [...new Set(refs.map(({ id }) => id))])
      return evaluated.filter((entry) => {
        const { record, ancestors, receipts, originInputs } = entry
        return (pendingImport || localVersionsEqual(db, [{ ...record, commitment: entryCommitment(entry) }, ...ancestors], this.spaceId, this.primary)) &&
          copiesNotNewer(copies, receipts.filter(({ authority }) => authority === this.primary)) &&
          this.issuerSync.notSuperseded(db, originInputs)
      })
    }) : []
    return { records: current.filter(({ retryAt }) => !retryAt),
      deferred: current.filter(({ retryAt }) => retryAt),
      complete: origins.complete && [...proofs.values()].every((proof) => proof?.heads),
      primaryComplete: !excludePrimary && (!proofs.has(this.primary) || Boolean(proofs.get(this.primary)?.heads)),
      supersededAncestors: origins.supersededAncestors,
      witnessedSupersession: origins.witnessedSupersession,
      superseded: [...proofs.values()].flatMap((proof) => proof?.superseded ?? []) }
  }

  async recall(ids, expectedHead) {
    const entries = this.#load(ids)
    const admitted = await this.#admit(entries, expectedHead)
    const accepted = new Map(admitted.records.map(({ record }) => [record.id, record]))
    return { complete: admitted.complete, primaryComplete: admitted.primaryComplete,
      records: [...accepted.values()], unavailable: ids.filter((id) => !accepted.has(id))
      .map((id) => ({ record_id: id, reason: 'derived_unavailable' })) }
  }

  #searchCandidates(match, excludePrimary, excluded, excludedAncestors, issuerProofs) {
    return this.database((db) => {
      if (!initializeScopedSchema(db)) return { entries: [], atLimit: false }
      const legacy = excludePrimary ? [] : db.prepare(`${loadSql}
        JOIN receiver_derived_search ON receiver_derived_search.rowid = d.rowid
        WHERE receiver_derived_search MATCH ? AND locally_current ORDER BY rank, d.id LIMIT ?`).all(match, candidateLimit)
      const authorities = [...this.byAuthority.keys()].filter((authority) => !excludePrimary || authority !== this.primary)
      const scoped = db.prepare(`${loadSql}
        JOIN receiver_derived_scoped_search ON receiver_derived_scoped_search.rowid = d.rowid
        WHERE receiver_derived_scoped_search MATCH ? AND locally_current AND NOT EXISTS (
          SELECT 1 FROM receiver_derived_scoped_sources s WHERE s.derived_id = d.id
          AND s.authority NOT IN (SELECT value FROM json_each(?))) AND NOT EXISTS (
          SELECT 1 FROM receiver_derived_scoped_sources s JOIN json_each(?) stale
            ON s.authority = json_extract(stale.value, '$.authority') AND s.record_id = json_extract(stale.value, '$.id')
            AND s.revision = json_extract(stale.value, '$.revision') AND s.witness = json_extract(stale.value, '$.witness')
          WHERE s.derived_id = d.id) ORDER BY rank, d.id LIMIT ?`)
        .all(match, JSON.stringify(authorities), JSON.stringify([...excluded.values()]), candidateLimit)
      const imported = this.issuers.size ? db.prepare(`${loadSql}
        JOIN receiver_derived_import_search ON receiver_derived_import_search.rowid = d.rowid
        WHERE receiver_derived_import_search MATCH ? AND i.issuer IN (SELECT value FROM json_each(?)) AND NOT EXISTS (
          SELECT 1 FROM json_each(i.authorities_json) WHERE value NOT IN (SELECT value FROM json_each(?)))
        AND NOT EXISTS (SELECT 1 FROM receiver_derived_import_sources s JOIN json_each(?) stale
          ON s.authority = json_extract(stale.value, '$.authority') AND s.record_id = json_extract(stale.value, '$.id')
          AND s.revision = json_extract(stale.value, '$.revision') AND s.witness = json_extract(stale.value, '$.witness')
          WHERE s.derived_id = d.id)
        AND NOT EXISTS (SELECT 1 FROM receiver_derived_import_ancestors a JOIN json_each(?) stale
          ON a.record_id = json_extract(stale.value, '$.id') AND a.revision = json_extract(stale.value, '$.revision')
          WHERE a.derived_id = d.id AND i.issuer = json_extract(stale.value, '$.issuer'))
        ${issuerProofs.length ? excludeObservedIssuerRevisions : ''}
        ORDER BY rank, d.id LIMIT ?`).all(match, JSON.stringify([...this.issuers.keys()]), JSON.stringify(authorities),
          JSON.stringify([...excluded.values()]), JSON.stringify([...excludedAncestors.values()]),
          ...(issuerProofs.length ? [JSON.stringify(issuerProofs)] : []), candidateLimit) : []
      return { entries: derivedEntries([...legacy, ...scoped, ...imported], this.spaceId, this.primary),
        atLimit: scoped.length === candidateLimit || imported.length === candidateLimit }
    })
  }

  async search(match, expectedHead, excludePrimary) {
    if (!match) return { records: [], complete: true, primaryComplete: !excludePrimary }
    const issuerChanges = await this.issuerSync.refresh()
    const excluded = new Map()
    const excludedAncestors = new Map()
    let records = []
    let complete = issuerChanges.complete
    let primaryComplete = !excludePrimary
    for (let pass = 0; pass < maxSearchPasses; pass++) {
      const issuerProofs = [...issuerChanges.proofs, ...this.issuerSync.witnessedScopes()]
      const { entries, atLimit } = this.#searchCandidates(match, excludePrimary, excluded, excludedAncestors, issuerProofs)
      const admitted = await this.#admit(entries, expectedHead, excludePrimary, { rankOverflow: atLimit })
      complete &&= admitted.complete
      primaryComplete &&= admitted.primaryComplete
      records = admitted.records.slice(0, maxResults).map(({ record }) => record)
      if (!atLimit || records.length === maxResults) return { records, complete, primaryComplete }
      const before = excluded.size + excludedAncestors.size
      for (const receipt of admitted.superseded) {
        const { authority, id, revision, witness } = receipt
        excluded.set(JSON.stringify([authority, id, revision, witness]), receipt)
      }
      for (const ancestor of admitted.supersededAncestors) {
        excludedAncestors.set(JSON.stringify([ancestor.issuer, ancestor.id, ancestor.revision]), ancestor)
      }
      if (before === excluded.size + excludedAncestors.size && !admitted.witnessedSupersession) break
    }
    return { records, complete: false, primaryComplete }
  }

  #exportableEntries(ids) {
    return this.#load(ids).filter(({ imported }) => !imported)
  }

  async exportDerived(id, { issuer, privateKey } = {}) {
    const { records: [entry] } = await this.#admit(this.#exportableEntries([id]))
    if (!entry) throw new Error('The derived record is unavailable for export.')
    return signDerived(attestationPayload(entry, issuer), privateKey)
  }

  async exportDerivedBatch(ids, { issuer, privateKey } = {}) {
    const groups = Map.groupBy(this.#exportableEntries(ids), receiptSnapshotKey)
    const bundles = new Map()
    for (const entries of groups.values()) {
      let admitted
      try {
        admitted = await this.#admit(entries)
      } catch {
        continue
      }
      for (const entry of admitted.records) {
        try {
          bundles.set(entry.record.id, signDerived(attestationPayload(entry, issuer), privateKey))
        } catch {}
      }
    }
    return bundles
  }

  savePublishedBundle(bundle, signing) {
    const { issuer, publicKey } = signing
    const envelope = { payload: bundle?.payload, signature: bundle?.signature }
    const signed = verifyDerived(envelope, publicKey)
    if (!signed || signed.issuer !== issuer) throw new Error('The published bundle does not match the issuer.')
    const { id, revision } = signed.record
    const commitment = derivedCommitment(signed)
    this.write((db) => {
      const [entry] = readEntries(db, [id], this.spaceId, this.primary)
      if (!isPublishedRevision(entry, { revision, commitment })) throw new Error('The published note changed before its bundle was saved.')
      db.exec(publishedSchema)
      const existing = db.prepare(publishedBundle).get(issuer, id, 0)
      if (existing?.revision > revision || (existing?.revision === revision &&
        (existing.commitment !== commitment || existing.payload !== envelope.payload || existing.signature !== envelope.signature))) {
        throw new Error('A different bundle is already published for this revision or a newer one.')
      }
      db.prepare(`INSERT INTO receiver_published_bundles VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (issuer, record_id) DO UPDATE SET revision = excluded.revision,
          commitment = excluded.commitment, payload = excluded.payload, signature = excluded.signature
        WHERE excluded.revision > receiver_published_bundles.revision`)
        .run(issuer, id, revision, commitment, envelope.payload, envelope.signature)
      if (signing.retainMarkdownHistory === true || signing.retainMarkdownHistory === 'paged') {
        const previous = db.prepare('SELECT payload, signature FROM receiver_markdown_history WHERE issuer = ? AND record_id = ?')
          .get(issuer, id)
        const { envelope: history, added, pages } = rotateMarkdownHistory(signing, { id, revision, commitment }, existing, previous,
          (digest) => JSON.parse(db.prepare('SELECT body FROM receiver_markdown_pages WHERE issuer = ? AND record_id = ? AND digest = ?')
            .get(issuer, id, digest).body))
        db.prepare(`DELETE FROM receiver_markdown_pages WHERE issuer = ? AND record_id = ?
          AND digest NOT IN (SELECT value FROM json_each(?))`).run(issuer, id, JSON.stringify(pages.map((ref) => ref[2])))
        for (const { digest, rows } of added) {
          db.prepare('INSERT INTO receiver_markdown_pages VALUES (?, ?, ?, ?)').run(issuer, id, digest, JSON.stringify(rows))
        }
        db.prepare('INSERT OR REPLACE INTO receiver_markdown_history VALUES (?, ?, ?, ?, ?, ?)')
          .run(issuer, id, revision, commitment, history.payload, history.signature)
      } else {
        db.prepare('DELETE FROM receiver_markdown_pages WHERE issuer = ? AND record_id = ?').run(issuer, id)
        db.prepare('DELETE FROM receiver_markdown_history WHERE issuer = ? AND record_id = ?').run(issuer, id)
      }
    })
  }

  async readPublishedBundle(issuer, id, afterRevision, { onDeferred } = {}) {
    const saved = this.database((db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'receiver_published_bundles'").get()) return undefined
      return db.prepare(publishedBundle).get(issuer, id, afterRevision)
    })
    if (!saved) return null
    const bundle = { payload: saved.payload, signature: saved.signature }
    const signed = inspectDerived(bundle)
    if (!signed || signed.issuer !== issuer || signed.record.id !== id || signed.record.revision !== saved.revision ||
      derivedCommitment(signed) !== saved.commitment) return null
    const entries = this.#load([id]).filter((entry) => isPublishedRevision(entry, saved))
    const { records, deferred } = await this.#admit(entries, undefined, false, { reportDeferred: typeof onDeferred === 'function' })
    if (deferred.length) onDeferred(reportedRetryDuration(deferred[0].retryAt, Date.now()))
    return records.length ? bundle : null
  }

  async readPublishedHistories(issuer, heads, pages = false) {
    const byId = new Map(heads.map((head) => [head.record_id, head]))
    const entries = this.#load([...byId.keys()]).filter((entry) => isPublishedRevision(entry, byId.get(entry.record.id)))
    if (entries.length !== heads.length) return null
    const { records } = await this.#admit(entries)
    if (records.length !== heads.length) return null
    return this.database((db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'receiver_markdown_history'").get()) return null
      const read = db.prepare(`SELECT payload, signature FROM receiver_markdown_history
        WHERE issuer = ? AND record_id = ? AND revision = ? AND commitment = ?`)
      const rows = heads.map(({ record_id, revision, commitment }) => read.get(issuer, record_id, revision, commitment))
      if (!rows.every(Boolean)) return null
      if (!pages) return rows
      const lookup = db.prepare('SELECT body FROM receiver_markdown_pages WHERE issuer = ? AND record_id = ? AND digest = ?')
      const result = []
      for (const [index, { record_id, digests }] of heads.entries()) {
        const manifest = JSON.parse(Buffer.from(rows[index].payload, 'base64url'))
        if (manifest.version !== 2) return null
        const allowed = new Set(manifest.pages.map((ref) => ref[2]))
        for (const digest of digests) {
          if (!allowed.has(digest)) return null
          const page = lookup.get(issuer, record_id, digest)
          if (!page) return null
          result.push(JSON.parse(page.body))
        }
      }
      return result
    })
  }

  async checkExports(ids, { reportDeferred = false } = {}) {
    const { records, deferred } = await this.#admit(this.#load(ids), undefined, false, { reportDeferred })
    const current = new Map(records.map((entry) => [entry.record.id, entry]))
    const retryById = new Map(deferred.map(({ record, retryAt }) => [record.id, retryAt]))
    const now = Date.now()
    return ids.map((record_id) => {
      const entry = current.get(record_id)
      const retryAt = retryById.get(record_id)
      return entry ? { record_id, status: 'available', revision: entry.record.revision, digest: markdownDigest(entry.record.markdown),
        commitment: entryCommitment(entry) } :
        { record_id, status: 'unavailable', ...(retryAt ? { retry_after_ms: reportedRetryDuration(retryAt, now) } : {}) }
    })
  }

  adoptWitnessHandoff(issuer, predecessor, handoff) {
    return this.issuerSync.adoptWitnessHandoff(issuer, predecessor, handoff)
  }

  stageWitnessHandoff(issuer, predecessor, page) {
    return this.issuerSync.stageWitnessHandoff(issuer, predecessor, page)
  }

  discardWitnessHandoff(issuer, predecessor, page) {
    return this.issuerSync.discardWitnessHandoff(issuer, predecessor, page)
  }

  readExportChanges(options, authorization) {
    return this.write((db) => readIssuerChanges(db, options, authorization))
  }

  watchExportChanges(options, authorization) {
    return this.write((db) => watchIssuerChanges(db, options, authorization))
  }

  exportRevisionCheckpoint(ids, { issuer, privateKey } = {}) {
    const records = this.write((db) => {
      const floors = issuerRevisionFloors(db, ids)
      const entries = new Map(readEntries(db, ids, this.spaceId, this.primary).map((entry) => [entry.record.id, entry]))
      return floors.map((row) => {
        const entry = entries.get(row.record_id)
        return { ...row, commitment: entry?.record.revision === row.revision ? entryCommitment(entry) ?? null : null }
      })
    })
    return signRevisionCheckpoint({ issuer, records }, privateKey)
  }

  async importDerived(input) {
    const inspected = inspectDerived(input)
    const issuer = this.issuers.get(inspected?.issuer)
    if (!issuer) throw new Error('The derived attestation issuer is unavailable or invalid.')
    const bundle = { payload: input.payload, signature: input.signature }
    const payload = verifyDerived(bundle, issuer.publicKey)
    if (!payload) throw new Error('The derived attestation signature is invalid.')
    const { record: original } = payload
    const id = `derived:${randomUUID()}`
    const record = { ...original, id, space_id: this.spaceId, revision: 1 }
    const imported = { issuer: payload.issuer, id: original.id, revision: original.revision, bundle }
    const pending = { record, imported, receipts: [], ancestors: [], locallyCurrent: true }
    const enrollment = await this.issuerSync.enrollImport(payload.issuer, original.id, payload.ancestors)
    if (!enrollment.ready) throw new Error('The issuer dependency enrollment is unavailable.')
    const { records: [admitted] } = await this.#admit([pending], undefined, false, { pendingImport: true })
    if (!admitted) throw new Error('The derived artifact or one of its sources is unavailable.')
    const sources = Map.groupBy(admitted.receipts, ({ authority }) => authority)
    for (const [authority, refs] of sources) {
      if (authority !== this.primary && !copiesNotNewer(this.byAuthority.get(authority).localRevisions(refs.map(({ id }) => id)), refs)) {
        throw new Error('A source changed during import.')
      }
    }
    return this.write((db) => {
      db.exec(schema)
      initializeScopedSchema(db)
      const primary = sources.get(this.primary) ?? []
      if (!copiesNotNewer(this.localRevisions(db, primary.map(({ id }) => id)), primary)) {
        throw new Error('A source changed during import.')
      }
      if (!this.issuerSync.importEnrolled(db, payload.issuer, enrollment)) throw new Error('The issuer subscription changed during import.')
      if (!this.issuerSync.notSuperseded(db, admitted.originInputs)) throw new Error('An origin changed during import.')
      const existing = db.prepare(`SELECT d.id, d.path, d.title, d.markdown, d.revision, i.origin_revision, i.payload, i.signature
        FROM receiver_derived_imports i JOIN receiver_derived d ON d.id = i.derived_id
        WHERE i.issuer = ? AND i.origin_id = ?`).get(payload.issuer, original.id)
      if (existing && existing.origin_revision > original.revision) throw new Error('A newer derived copy is already stored.')
      if (existing && existing.origin_revision === original.revision) {
        if (existing.payload !== bundle.payload || existing.signature !== bundle.signature || existing.markdown !== record.markdown ||
          existing.path !== record.path || existing.title !== record.title) throw new Error('Conflicting derived copies share an origin revision.')
        rememberImportedSources(db, existing.id, admitted.receipts)
        importedAncestorInsert(db).run(existing.id, JSON.stringify(payload.ancestors))
        return { ...record, id: existing.id, revision: existing.revision }
      }
      const result = { ...record, id: existing?.id ?? id, revision: (existing?.revision ?? 0) + 1 }
      if (existing) appendObservedIssuerRevision(db, result.id, result.revision)
      db.prepare('DELETE FROM receiver_derived_imports WHERE derived_id = ?').run(result.id)
      const { rowid } = db.prepare(`INSERT INTO receiver_derived VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET path = excluded.path, title = excluded.title, markdown = excluded.markdown,
          revision = excluded.revision, witness = excluded.witness RETURNING rowid`)
        .get(result.id, result.path, result.title, result.markdown, result.revision, admitted.receipts[0].witness)
      db.prepare('DELETE FROM receiver_derived_import_search WHERE rowid = ?').run(rowid)
      db.prepare('INSERT INTO receiver_derived_import_search(rowid, path, title, markdown) VALUES (?, ?, ?, ?)')
        .run(rowid, result.path, result.title, result.markdown)
      const authorities = [...new Set(admitted.receipts.map(({ authority }) => authority))]
      db.prepare('INSERT INTO receiver_derived_imports VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(result.id, payload.issuer, original.id, original.revision, JSON.stringify(authorities), bundle.payload, bundle.signature)
      rememberImportedSources(db, result.id, admitted.receipts)
      importedAncestorInsert(db).run(result.id, JSON.stringify(payload.ancestors))
      return result
    })
  }

  async #verifyBeforeSave(publisher, refs, anchors) {
    const ids = refs.map(({ id }) => id)
    if (anchors.length > 1) {
      const joint = await this.#verifyTogether(publisher, ids, anchors)
      if (!joint) return undefined
      if (!joint.unsupported) return joint.verified.size === anchors.length &&
        refs.every(({ id, revision }) => joint.revisions.get(id) === revision) ? joint.witness : undefined
    }
    let head
    for (const [index, anchor] of anchors.entries()) {
      const final = index === anchors.length - 1
      const proof = await publisher.check(final ? ids : [ids[0]], anchor)
      if (!proof || (head && head !== proof.witness) || (final && refs.some(({ id, revision }) => proof.revisions.get(id) !== revision))) {
        return undefined
      }
      head = proof.witness
    }
    return head
  }

  #publishedCopyIsCurrent(source, existing) {
    const [receipt] = existing?.receipts ?? []
    if (existing && (existing.imported || existing.ancestors.length || existing.receipts.length !== 1 ||
      receipt.authority !== this.primary || receipt.id !== source.id || receipt.revision > source.revision)) {
      throw new Error('The published record is not bound to this source revision.')
    }
    if (receipt?.revision !== source.revision) return false
    if (!samePublishedMarkdown(existing.record, source)) throw new Error('The copied source changed at the same revision.')
    return true
  }

  async copyPublishedMarkdown(source) {
    const id = publishedRecordId(this.primary, source.id)
    const existing = this.#load([id])[0]
    if (this.#publishedCopyIsCurrent(source, existing)) return id
    await this.#derive(id, source, async ({ readCopiedNotes }) => {
      const [current] = await readCopiedNotes([source.id])
      if (current.id !== source.id || current.revision !== source.revision || !samePublishedMarkdown(current, source)) {
        throw new Error('The source changed during publication.')
      }
      return current.markdown
    }, { pinnedCopy: existing ?? null })
    return id
  }

  async copyPublishedMarkdownBatch(imported, captured, verifyBodies) {
    const sourceByOutput = new Map(imported.map((source) => [publishedRecordId(this.primary, source.id), source]))
    const existing = new Map(this.#load([...sourceByOutput.keys()]).map((entry) => [entry.record.id, entry]))
    const capturedSources = new Map((captured?.records ?? []).map((source) => [source.id, source]))
    const copies = new Map()
    const pending = []
    for (const [id, source] of sourceByOutput) {
      try {
        const previous = existing.get(id)
        if (this.#publishedCopyIsCurrent(source, previous)) {
          copies.set(source.id, id)
          continue
        }
        const current = capturedSources.get(source.id)
        if (!captured?.witness || current?.revision !== source.revision || !samePublishedMarkdown(current, source)) continue
        validateArtifact(id, current)
        artifactText(current.markdown, 'Markdown', 24_000)
        pending.push({ id, source: current, previous: previous?.record.revision })
      } catch {}
    }
    if (!pending.length) return copies
    const sources = pending.map(({ source }) => source)
    let proof
    try {
      proof = verifyBodies ? await verifyBodies(sources, captured.witness)
        : await this.byAuthority.get(this.primary).check(sources.map(({ id }) => id), captured.witness)
    } catch {
      return copies
    }
    if (!proof?.witness) return copies
    for (const { id, source, previous } of pending) {
      if (proof.revisions.get(source.id) !== source.revision) continue
      try {
        const refs = [{ id: source.id, revision: source.revision }]
        this.#saveDerivation(id, source, { previous, parents: [], originRecords: [],
          verified: [{ authority: this.primary, refs, witness: proof.witness }] })
        copies.set(source.id, id)
      } catch {
        continue
      }
    }
    return copies
  }

  async derive({ id: existingId, path, title } = {}, render) {
    return this.#derive(existingId ?? `derived:${randomUUID()}`, { path, title }, render, { requireExisting: existingId !== undefined })
  }

  async #derive(id, { path, title }, render, { requireExisting, pinnedCopy }) {
    validateArtifact(id, { path, title })
    if (typeof render !== 'function') throw new TypeError('Provide a managed Markdown renderer.')
    const existing = pinnedCopy === undefined ? this.#load([id])[0] : pinnedCopy
    const previous = existing?.record.revision
    if ((!existing && requireExisting) || existing?.imported ||
      existing?.receipts.some(({ authority }) => !this.byAuthority.has(authority))) {
      throw new Error('The derived record is unavailable.')
    }
    const captured = new Map()
    const ancestors = new Map()
    let sourceCount = 0
    let chain = Promise.resolve()
    let open = true
    let failed = false
    let pendingReads = 0
    const capture = (authority, source, witness) => {
      if (!captured.has(authority)) captured.set(authority, { revisions: new Map(), witnesses: new Set() })
      const group = captured.get(authority)
      if (!group.revisions.has(source.id)) sourceCount++
      if (sourceCount > maxDependencies) throw new RangeError(`Use at most ${maxDependencies} copied inputs per derivation.`)
      pin(group.revisions, source)
      group.witnesses.add(witness)
      if (group.witnesses.size > maxDependencies) throw new Error('Too many source snapshots in one derivation.')
    }
    const read = (operation) => (...args) => {
      if (!open) throw new Error('This derivation has finished reading inputs.')
      pendingReads++
      const promise = chain.then(() => operation(...args)).finally(() => { pendingReads-- })
      chain = promise.then(() => undefined, () => { failed = true })
      return promise
    }
    const readCopiedNotes = read(async (ids, name = 'default') => {
      const publisher = this.publishers.get(name)
      if (!publisher) throw new Error('The named publisher is not configured.')
      const { records, unavailable, witness } = await publisher.captureCopies(ids)
      if (unavailable.length || !records.length || !witness) throw new Error('A copied input is unavailable.')
      for (const record of records) capture(publisher.authority, record, witness)
      return records
    })
    const readDerivedNote = read(async (inputId) => {
      const { records: [input] } = await this.#admit(this.#load([inputId]))
      if (!input) throw new Error('A derived input is unavailable.')
      pinAncestor(ancestors, { ...input.record, commitment: entryCommitment(input) }, id)
      for (const ancestor of input.ancestors) pinAncestor(ancestors, ancestor, id)
      for (const source of input.receipts) capture(source.authority, source, input.heads.get(source.authority))
      return input.record
    })
    let markdown
    try {
      markdown = await render({ readCopiedNotes, readDerivedNote })
    } finally {
      open = false
      if (pendingReads) failed = true
      await chain
    }
    artifactText(markdown, 'Markdown', 24_000)
    if (failed || !sourceCount) throw new Error('A derivation needs available managed inputs.')
    const parents = [...ancestors.values()]
    const importedParents = this.#load(parents.map(({ id }) => id), true)
    const origin = await this.#verifyOrigins(importedParents)
    if (origin.records.length !== importedParents.length) throw new Error('An imported input changed during derivation.')
    const verified = await Promise.all([...captured].map(async ([authority, { revisions, witnesses }]) => {
      const publisher = this.byAuthority.get(authority)
      const refs = refList(revisions)
      const witness = await this.#verifyBeforeSave(publisher, refs, [...witnesses])
      if (!witness) throw new Error('A source changed during derivation.')
      return { authority, refs, witness }
    }))
    for (const { authority, refs } of verified) {
      if (authority !== this.primary && !copiesNotNewer(this.byAuthority.get(authority).localRevisions(refs.map(({ id }) => id)), refs)) {
        throw new Error('A source changed during derivation.')
      }
    }
    return this.#saveDerivation(id, { path, title, markdown }, { previous, parents, originRecords: origin.records, verified })
  }

  #saveDerivation(id, { path, title, markdown }, { previous, parents, originRecords, verified }) {
    const local = verified.find(({ authority }) => authority === this.primary)
    const hasExternalSources = verified.some(({ authority }) => authority !== this.primary)
    return this.write((db) => {
      db.exec(schema)
      initializeScopedSchema(db)
      const current = db.prepare('SELECT revision FROM receiver_derived WHERE id = ?').get(id)?.revision
      if (current !== previous || !localVersionsEqual(db, parents, this.spaceId, this.primary) ||
        (local && !copiesNotNewer(this.localRevisions(db, local.refs.map(({ id }) => id)), local.refs)) ||
        originRecords.some(({ originInputs }) => !this.issuerSync.notSuperseded(db, originInputs)) ||
        db.prepare('SELECT 1 FROM receiver_records WHERE id = ?').get(id)) throw new Error('An input or output changed during derivation.')
      const revision = (current ?? 0) + 1
      appendIssuerRevision(db, id, revision)
      db.prepare('DELETE FROM receiver_derived_scoped_sources WHERE derived_id = ?').run(id)
      const { rowid } = db.prepare(`INSERT INTO receiver_derived VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET path = excluded.path, title = excluded.title, markdown = excluded.markdown,
          revision = excluded.revision, witness = excluded.witness RETURNING rowid`)
        .get(id, path, title, markdown, revision, verified[0].witness)
      db.prepare('DELETE FROM receiver_derived_search WHERE rowid = ?').run(rowid)
      db.prepare('DELETE FROM receiver_derived_scoped_search WHERE rowid = ?').run(rowid)
      db.prepare('DELETE FROM receiver_derived_sources WHERE derived_id = ?').run(id)
      db.prepare('DELETE FROM receiver_derived_ancestors WHERE derived_id = ?').run(id)
      if (hasExternalSources) {
        db.prepare('INSERT INTO receiver_derived_scoped_search(rowid, path, title, markdown) VALUES (?, ?, ?, ?)')
          .run(rowid, path, title, markdown)
        const addSource = db.prepare('INSERT INTO receiver_derived_scoped_sources VALUES (?, ?, ?, ?, ?)')
        for (const { authority, refs, witness } of verified) {
          for (const source of refs) addSource.run(id, authority, source.id, source.revision, witness)
        }
      } else {
        db.prepare('INSERT INTO receiver_derived_search(rowid, path, title, markdown) VALUES (?, ?, ?, ?)')
          .run(rowid, path, title, markdown)
        const addSource = db.prepare('INSERT INTO receiver_derived_sources VALUES (?, ?, ?)')
        for (const source of local.refs) addSource.run(id, source.id, source.revision)
      }
      const addParent = db.prepare('INSERT INTO receiver_derived_ancestors VALUES (?, ?, ?)')
      const commitParent = db.prepare('INSERT INTO receiver_derived_ancestor_commitments VALUES (?, ?, ?)')
      for (const parent of parents) addParent.run(id, parent.id, parent.revision)
      for (const parent of parents) if (parent.commitment) commitParent.run(id, parent.id, parent.commitment)
      return { id, space_id: this.spaceId, path, title, markdown, revision, status: 'active', derived: true }
    })
  }
}
