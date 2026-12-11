import { randomUUID } from 'node:crypto'

const maxDependencies = 100
const maxResults = 20
const candidateLimit = 128
const maxSearchPasses = 4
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

const loadSql = `
  SELECT d.id, d.path, d.title, d.markdown, d.revision, d.witness,
    (SELECT json_group_array(json_object('id', record_id, 'revision', revision))
       FROM receiver_derived_sources WHERE derived_id = d.id) AS sources,
    (SELECT json_group_array(json_object('id', record_id, 'revision', revision, 'authority', authority, 'witness', witness))
       FROM receiver_derived_scoped_sources WHERE derived_id = d.id) AS scoped_sources,
    (SELECT json_group_array(json_object('id', ancestor_id, 'revision', revision))
       FROM receiver_derived_ancestors WHERE derived_id = d.id) AS ancestors,
    NOT EXISTS (SELECT 1 FROM receiver_derived_ancestors a
      LEFT JOIN receiver_derived current ON current.id = a.ancestor_id
      WHERE a.derived_id = d.id AND current.revision IS NOT a.revision)
    AND NOT EXISTS (SELECT 1 FROM receiver_derived_sources s
      LEFT JOIN receiver_records r ON r.id = s.record_id
      LEFT JOIN receiver_hidden h ON h.id = r.id
      WHERE s.derived_id = d.id AND (r.id IS NULL OR r.revision > s.revision OR h.id IS NOT NULL))
    AND NOT EXISTS (SELECT 1 FROM receiver_derived_scoped_sources s
      LEFT JOIN receiver_records r ON r.id = s.record_id
      LEFT JOIN receiver_hidden h ON h.id = r.id
      WHERE s.derived_id = d.id AND s.authority = (SELECT json_array(endpoint, space_id) FROM receiver_source)
      AND (r.id IS NULL OR r.revision > s.revision OR h.id IS NOT NULL)) AS locally_current
  FROM receiver_derived d
`

function initializeScopedSchema(db) {
  const names = db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table'
    AND name IN ('receiver_derived', 'receiver_derived_scoped_sources')`).all()
  if (!names.length) return false
  if (names.length === 1) {
    db.exec('SAVEPOINT initialize_scoped_receipts')
    try {
      db.exec(scopedSchema)
      db.exec('RELEASE initialize_scoped_receipts')
    } catch (error) {
      db.exec('ROLLBACK TO initialize_scoped_receipts; RELEASE initialize_scoped_receipts')
      throw error
    }
  }
  return true
}

function derivedEntries(rows, spaceId, primary) {
  return rows.map(({ id, path, title, markdown, revision, witness, sources, scoped_sources, ancestors, locally_current }) => {
    const scoped = JSON.parse(scoped_sources)
    const receipts = scoped.length ? scoped : JSON.parse(sources).map((source) => ({ ...source, authority: primary, witness }))
    return { record: { id, space_id: spaceId, path, title, markdown, revision, status: 'active', derived: true },
      receipts, ancestors: JSON.parse(ancestors), locallyCurrent: Boolean(locally_current) }
  })
}

function derivedRevisionsEqual(db, refs) {
  const revision = db.prepare('SELECT revision FROM receiver_derived WHERE id = ?')
  return refs.every(({ id, revision: expected }) => revision.get(id)?.revision === expected)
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

function copiesNotNewer(copies, refs) {
  return refs.every(({ id, revision }) => copies.has(id) && copies.get(id) <= revision)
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

export class PortableDerivations {
  constructor({ database, write, spaceId, publishers, localRevisions }) {
    this.database = database
    this.write = write
    this.spaceId = spaceId
    this.publishers = publishers
    this.primary = publishers.get('default').authority
    this.byAuthority = new Map([...publishers.values()].map((publisher) => [publisher.authority, publisher]))
    this.localRevisions = localRevisions
  }

  #load(ids) {
    if (!ids.length) return []
    return this.database((db) => initializeScopedSchema(db) ? derivedEntries(db.prepare(`${loadSql}
      WHERE d.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)), this.spaceId, this.primary) : [])
  }

  async #verifyTogether(publisher, ids, witnesses, expectedHead) {
    const revisions = new Map()
    const verified = new Set()
    let head = expectedHead
    for (let offset = 0; offset < Math.max(ids.length, witnesses.length); offset += maxDependencies) {
      const checkIds = ids.slice(offset, offset + maxDependencies)
      const proof = await publisher.check(checkIds.length ? checkIds : [ids[0]], witnesses.slice(offset, offset + maxDependencies))
      if (!offset && proof?.unsupported) return proof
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

  async #verifyByWitness(publisher, groups, expectedHead) {
    const verified = []
    const superseded = []
    let head = expectedHead
    for (const [witness, group] of groups) {
      const ids = [...new Set(group.flatMap(({ sources }) => sources.map(({ id }) => id)))]
      const revisions = new Map()
      for (let offset = 0; offset < ids.length; offset += maxDependencies) {
        const proof = await publisher.check(ids.slice(offset, offset + maxDependencies), offset ? head : witness)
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

  async #verifyAuthority(authority, candidates, expectedHead) {
    const publisher = this.byAuthority.get(authority)
    const groups = Map.groupBy(candidates, ({ witness }) => witness)
    const ids = [...new Set(candidates.flatMap(({ sources }) => sources.map(({ id }) => id)))]
    const joint = groups.size > 1 ? await this.#verifyTogether(publisher, ids, [...groups.keys()], expectedHead) : { unsupported: true }
    if (!joint) return undefined
    let result
    if (joint.unsupported) result = await this.#verifyByWitness(publisher, groups, expectedHead)
    else {
      const witnessed = candidates.filter(({ witness }) => joint.verified.has(witness))
      result = { verified: witnessed.filter(({ sources }) => sources.every(({ id, revision }) => joint.revisions.get(id) === revision))
        .map((entry) => ({ ...entry, head: joint.witness })), superseded: [
        ...supersededReceipts(witnessed, joint.revisions),
        ...candidates.filter(({ witness }) => !joint.verified.has(witness)).flatMap(({ sources }) => sources),
      ] }
    }
    return result ? { heads: new Map(result.verified.map(({ id, head }) => [id, head])), superseded: result.superseded } : undefined
  }

  async #admit(entries, expectedHead, excludePrimary = false) {
    const candidates = entries.filter(({ locallyCurrent, receipts }) => locallyCurrent && receipts.length &&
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
        return [authority, await this.#verifyAuthority(authority, scoped, authority === this.primary ? expectedHead : undefined)]
      } catch {
        return [authority, undefined]
      }
    })))
    for (const [authority, scoped] of checks) {
      const proof = proofs.get(authority)?.heads
      if (authority === this.primary || !proof?.size) continue
      try {
        const ids = [...new Set(scoped.flatMap(({ sources }) => sources.map(({ id }) => id)))]
        const copies = this.byAuthority.get(authority).localRevisions(ids)
        for (const { id, sources } of scoped) if (!copiesNotNewer(copies, sources)) proof.delete(id)
      } catch {
        proofs.set(authority, undefined)
      }
    }
    const verified = candidates.flatMap((entry) => {
      const heads = new Map()
      for (const { authority } of entry.receipts) {
        const head = proofs.get(authority)?.heads.get(entry.record.id)
        if (!head) return []
        heads.set(authority, head)
      }
      return [{ ...entry, heads }]
    })
    const current = verified.length ? this.write((db) => {
      const refs = verified.flatMap(({ receipts }) => receipts.filter(({ authority }) => authority === this.primary))
      const copies = this.localRevisions(db, [...new Set(refs.map(({ id }) => id))])
      return verified.filter(({ record, ancestors, receipts }) => derivedRevisionsEqual(db, [record, ...ancestors]) &&
        copiesNotNewer(copies, receipts.filter(({ authority }) => authority === this.primary)))
    }) : []
    return { records: current, complete: [...proofs.values()].every(Boolean),
      primaryComplete: !excludePrimary && (!proofs.has(this.primary) || Boolean(proofs.get(this.primary))),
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

  #searchCandidates(match, excludePrimary, excluded) {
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
      return { entries: derivedEntries([...legacy, ...scoped], this.spaceId, this.primary), atLimit: scoped.length === candidateLimit }
    })
  }

  async search(match, expectedHead, excludePrimary) {
    if (!match) return { records: [], complete: true, primaryComplete: !excludePrimary }
    const excluded = new Map()
    let records = []
    let complete = true
    let primaryComplete = !excludePrimary
    for (let pass = 0; pass < maxSearchPasses; pass++) {
      const { entries, atLimit } = this.#searchCandidates(match, excludePrimary, excluded)
      const admitted = await this.#admit(entries, expectedHead, excludePrimary)
      complete &&= admitted.complete
      primaryComplete &&= admitted.primaryComplete
      records = admitted.records.slice(0, maxResults).map(({ record }) => record)
      if (!atLimit || records.length === maxResults) return { records, complete, primaryComplete }
      const before = excluded.size
      for (const receipt of admitted.superseded) {
        const { authority, id, revision, witness } = receipt
        excluded.set(JSON.stringify([authority, id, revision, witness]), receipt)
      }
      if (before === excluded.size) break
    }
    return { records, complete: false, primaryComplete }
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

  async derive({ id: existingId, path, title } = {}, render) {
    const id = existingId ?? `derived:${randomUUID()}`
    artifactText(id, 'a derived record ID', 128)
    artifactText(path, 'a path', 512)
    artifactText(title, 'a title', 256)
    if (typeof render !== 'function') throw new TypeError('Provide a managed Markdown renderer.')
    const existing = this.#load([id])[0]
    const previous = existing?.record.revision
    if (existingId !== undefined && (!existing || existing.receipts.some(({ authority }) => !this.byAuthority.has(authority)))) {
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
      pin(ancestors, input.record, id)
      for (const ancestor of input.ancestors) pin(ancestors, ancestor, id)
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
    const parents = refList(ancestors)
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
    const local = verified.find(({ authority }) => authority === this.primary)
    const hasExternalSources = verified.some(({ authority }) => authority !== this.primary)
    return this.write((db) => {
      db.exec(schema)
      initializeScopedSchema(db)
      const current = db.prepare('SELECT revision FROM receiver_derived WHERE id = ?').get(id)?.revision
      if (current !== previous || !derivedRevisionsEqual(db, parents) ||
        (local && !copiesNotNewer(this.localRevisions(db, local.refs.map(({ id }) => id)), local.refs)) ||
        db.prepare('SELECT 1 FROM receiver_records WHERE id = ?').get(id)) throw new Error('An input or output changed during derivation.')
      const revision = (current ?? 0) + 1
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
      for (const parent of parents) addParent.run(id, parent.id, parent.revision)
      return { id, space_id: this.spaceId, path, title, markdown, revision, status: 'active', derived: true }
    })
  }
}
