import { randomUUID } from 'node:crypto'

const maxDependencies = 100
const maxResults = 20
const candidateLimit = 128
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

const loadSql = `
  SELECT d.id, d.path, d.title, d.markdown, d.revision, d.witness,
    (SELECT json_group_array(json_object('id', record_id, 'revision', revision))
       FROM receiver_derived_sources WHERE derived_id = d.id) AS sources,
    (SELECT json_group_array(json_object('id', ancestor_id, 'revision', revision))
       FROM receiver_derived_ancestors WHERE derived_id = d.id) AS ancestors,
    NOT EXISTS (SELECT 1 FROM receiver_derived_ancestors a
      LEFT JOIN receiver_derived current ON current.id = a.ancestor_id
      WHERE a.derived_id = d.id AND current.revision IS NOT a.revision)
    AND NOT EXISTS (SELECT 1 FROM receiver_derived_sources s
      LEFT JOIN receiver_records r ON r.id = s.record_id
      LEFT JOIN receiver_hidden h ON h.id = r.id
      WHERE s.derived_id = d.id AND (r.id IS NULL OR r.revision > s.revision OR h.id IS NOT NULL)) AS locally_current
  FROM receiver_derived d
`

function exists(db) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'receiver_derived'").get()
}

function derivedEntries(rows, spaceId) {
  return rows.map(({ id, path, title, markdown, revision, witness, sources, ancestors, locally_current }) => ({
    record: { id, space_id: spaceId, path, title, markdown, revision, status: 'active', derived: true },
    witness, sources: JSON.parse(sources), ancestors: JSON.parse(ancestors), locallyCurrent: Boolean(locally_current),
  }))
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

function artifactText(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw new TypeError(`Provide ${field} containing 1 to ${max} characters.`)
  }
  return value
}

export class PortableDerivations {
  constructor({ database, write, spaceId, captureCopies, check }) {
    this.database = database
    this.write = write
    this.spaceId = spaceId
    this.captureCopies = captureCopies
    this.check = check
  }

  #load(ids) {
    if (!ids.length) return []
    return this.database((db) => exists(db) ? derivedEntries(db.prepare(`${loadSql}
      WHERE d.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)), this.spaceId) : [])
  }

  async #verifyTogether(ids, witnesses, expectedHead) {
    const revisions = new Map()
    const verified = new Set()
    let head = expectedHead
    for (let offset = 0; offset < Math.max(ids.length, witnesses.length); offset += maxDependencies) {
      const checkIds = ids.slice(offset, offset + maxDependencies)
      const proof = await this.check(checkIds.length ? checkIds : [ids[0]], witnesses.slice(offset, offset + maxDependencies))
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

  async #verifyByWitness(groups, expectedHead) {
    const verified = []
    let head = expectedHead
    for (const [witness, group] of groups) {
      const ids = [...new Set(group.flatMap(({ sources }) => sources.map(({ id }) => id)))]
      const revisions = new Map()
      for (let offset = 0; offset < ids.length; offset += maxDependencies) {
        const proof = await this.check(ids.slice(offset, offset + maxDependencies), offset ? head : witness)
        if (!proof || (head && head !== proof.witness)) return undefined
        head = proof.witness
        for (const [id, revision] of proof.revisions) revisions.set(id, revision)
      }
      for (const entry of group) {
        if (entry.sources.every(({ id, revision }) => revisions.get(id) === revision)) verified.push({ ...entry, head })
      }
    }
    return verified
  }

  async #admit(entries, expectedHead) {
    const candidates = entries.filter(({ locallyCurrent, sources }) => locallyCurrent && sources.length)
    if (!candidates.length) return { records: [], complete: true }
    const groups = Map.groupBy(candidates, ({ witness }) => witness)
    const ids = [...new Set(candidates.flatMap(({ sources }) => sources.map(({ id }) => id)))]
    const joint = groups.size > 1 ? await this.#verifyTogether(ids, [...groups.keys()], expectedHead) : { unsupported: true }
    if (!joint) return { records: [], complete: false }
    const verified = joint.unsupported ? await this.#verifyByWitness(groups, expectedHead) :
      candidates.filter(({ witness, sources }) => joint.verified.has(witness) &&
        sources.every(({ id, revision }) => joint.revisions.get(id) === revision))
        .map((entry) => ({ ...entry, head: joint.witness }))
    if (!verified) return { records: [], complete: false }
    const current = verified.length ? this.write((db) => verified.filter(({ record, ancestors, sources }) =>
      derivedRevisionsEqual(db, [record, ...ancestors]) && this.#noNewerCopies(db, sources))) : []
    return { records: current, complete: true }
  }

  #noNewerCopies(db, sources) {
    const current = db.prepare(`SELECT r.revision, h.id AS hidden FROM receiver_records r
      LEFT JOIN receiver_hidden h ON h.id = r.id WHERE r.id = ?`)
    return sources.every(({ id, revision }) => {
      const copy = current.get(id)
      return copy && !copy.hidden && copy.revision <= revision
    })
  }

  async recall(ids, expectedHead) {
    const entries = this.#load(ids)
    const admitted = await this.#admit(entries, expectedHead)
    const accepted = new Map(admitted.records.map(({ record }) => [record.id, record]))
    return { complete: admitted.complete, records: [...accepted.values()], unavailable: ids.filter((id) => !accepted.has(id))
      .map((id) => ({ record_id: id, reason: 'derived_unavailable' })) }
  }

  async search(match, expectedHead) {
    if (!match) return { records: [], complete: true }
    const candidates = this.database((db) => exists(db) ? derivedEntries(db.prepare(`${loadSql}
      JOIN receiver_derived_search ON receiver_derived_search.rowid = d.rowid
      WHERE receiver_derived_search MATCH ? AND locally_current ORDER BY rank, d.id LIMIT ?`)
      .all(match, candidateLimit), this.spaceId) : [])
    const { records, complete } = await this.#admit(candidates, expectedHead)
    const accepted = new Map(records.map(({ record }) => [record.id, record]))
    return { records: candidates.flatMap(({ record }) => accepted.has(record.id) ? [accepted.get(record.id)] : []).slice(0, maxResults),
      complete }
  }

  async #verifyBeforeSave(refs, anchors) {
    const ids = refs.map(({ id }) => id)
    if (anchors.length > 1) {
      const joint = await this.#verifyTogether(ids, anchors)
      if (!joint) return undefined
      if (!joint.unsupported) return joint.verified.size === anchors.length &&
        refs.every(({ id, revision }) => joint.revisions.get(id) === revision) ? joint.witness : undefined
    }
    let head
    for (const [index, anchor] of anchors.entries()) {
      const final = index === anchors.length - 1
      const proof = await this.check(final ? ids : [ids[0]], anchor)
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
    const previous = this.#load([id])[0]?.record.revision
    if (existingId !== undefined && !previous) throw new Error('The derived record is unavailable.')
    const sources = new Map()
    const ancestors = new Map()
    const witnesses = new Set()
    let chain = Promise.resolve()
    let open = true
    let failed = false
    let pendingReads = 0
    const rememberWitness = (witness) => {
      witnesses.add(witness)
      if (witnesses.size > maxDependencies) throw new Error('Too many source snapshots in one derivation.')
    }
    const read = (operation) => (...args) => {
      if (!open) throw new Error('This derivation has finished reading inputs.')
      pendingReads++
      const promise = chain.then(() => operation(...args)).finally(() => { pendingReads-- })
      chain = promise.then(() => undefined, () => { failed = true })
      return promise
    }
    const readCopiedNotes = read(async (ids) => {
      const { records, unavailable, witness } = await this.captureCopies(ids)
      if (unavailable.length || !records.length || !witness) throw new Error('A copied input is unavailable.')
      for (const record of records) pin(sources, record)
      rememberWitness(witness)
      return records
    })
    const readDerivedNote = read(async (inputId) => {
      const { records: [input] } = await this.#admit(this.#load([inputId]))
      if (!input) throw new Error('A derived input is unavailable.')
      pin(ancestors, input.record, id)
      for (const ancestor of input.ancestors) pin(ancestors, ancestor, id)
      for (const source of input.sources) pin(sources, source)
      rememberWitness(input.head)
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
    if (failed || !sources.size) throw new Error('A derivation needs available managed inputs.')
    const refs = refList(sources)
    const parents = refList(ancestors)
    const head = await this.#verifyBeforeSave(refs, [...witnesses])
    if (!head) throw new Error('A source changed during derivation.')
    return this.write((db) => {
      db.exec(schema)
      const current = db.prepare('SELECT revision FROM receiver_derived WHERE id = ?').get(id)?.revision
      if (current !== previous || !derivedRevisionsEqual(db, parents) || !this.#noNewerCopies(db, refs) ||
        db.prepare('SELECT 1 FROM receiver_records WHERE id = ?').get(id)) throw new Error('An input or output changed during derivation.')
      const revision = (current ?? 0) + 1
      const { rowid } = db.prepare(`INSERT INTO receiver_derived VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET path = excluded.path, title = excluded.title, markdown = excluded.markdown,
          revision = excluded.revision, witness = excluded.witness RETURNING rowid`).get(id, path, title, markdown, revision, head)
      db.prepare('DELETE FROM receiver_derived_search WHERE rowid = ?').run(rowid)
      db.prepare('INSERT INTO receiver_derived_search(rowid, path, title, markdown) VALUES (?, ?, ?, ?)').run(rowid, path, title, markdown)
      db.prepare('DELETE FROM receiver_derived_sources WHERE derived_id = ?').run(id)
      db.prepare('DELETE FROM receiver_derived_ancestors WHERE derived_id = ?').run(id)
      const addSource = db.prepare('INSERT INTO receiver_derived_sources VALUES (?, ?, ?)')
      const addParent = db.prepare('INSERT INTO receiver_derived_ancestors VALUES (?, ?, ?)')
      for (const source of refs) addSource.run(id, source.id, source.revision)
      for (const parent of parents) addParent.run(id, parent.id, parent.revision)
      return { id, space_id: this.spaceId, path, title, markdown, revision, status: 'active', derived: true }
    })
  }
}
