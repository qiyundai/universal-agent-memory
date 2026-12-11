import { randomUUID } from 'node:crypto'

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
`

const storeObserved = `INSERT INTO receiver_issuer_observed_revisions(issuer, fingerprint, record_id, revision)
  SELECT ?, ?, json_extract(value, '$.record_id'), json_extract(value, '$.revision') FROM json_each(?) WHERE true
  ON CONFLICT(issuer, fingerprint, record_id) DO UPDATE SET revision = max(revision, excluded.revision)`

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

function checkedPage(raw, { after, through }) {
  if (!raw || !Array.isArray(raw.changes) || raw.changes.length > pageSize ||
    !validText(raw.cursor, 256) || !validText(raw.through, 256) || typeof raw.has_more !== 'boolean' ||
    (through !== undefined && raw.through !== through) || raw.has_more === (raw.cursor === raw.through) ||
    (raw.has_more && raw.changes.length === 0) ||
    (after !== null && (raw.cursor === after) !== (raw.changes.length === 0))) return undefined
  const changes = []
  for (const change of raw.changes) {
    if (!change || !validText(change.record_id, 128) || !Number.isSafeInteger(change.revision) || change.revision < 1) return undefined
    changes.push({ record_id: change.record_id, revision: change.revision })
  }
  return { changes, cursor: raw.cursor, through: raw.through, has_more: Number(raw.has_more) }
}

async function requestChanges(issuer, request) {
  const abort = new AbortController()
  let timer
  try {
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => {
        abort.abort()
        resolve(undefined)
      }, 5000)
    })
    return await Promise.race([issuer.changes(request, { signal: abort.signal }), deadline])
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

export class PortableIssuerSync {
  constructor({ database, write, issuers }) {
    this.database = database
    this.write = write
    this.issuers = issuers
  }

  notSuperseded(db, inputs) {
    if (!inputs.length || !db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'receiver_issuer_observed_revisions'").get()) return true
    const refs = inputs.flatMap(({ issuer, originId, revision, ancestors }) =>
      [{ id: originId, revision }, ...ancestors].map((ref) => ({ ...ref, issuer, fingerprint: this.issuers.get(issuer).fingerprint })))
    return !db.prepare(`SELECT 1 FROM json_each(?) input JOIN receiver_issuer_observed_revisions r
      ON r.issuer = json_extract(input.value, '$.issuer') AND r.fingerprint = json_extract(input.value, '$.fingerprint')
      AND r.record_id = json_extract(input.value, '$.id') WHERE r.revision > json_extract(input.value, '$.revision') LIMIT 1`)
      .get(JSON.stringify(refs))
  }

  #save(issuer, fingerprint, previous, page) {
    return this.write((db) => {
      const current = currentCheckpoint(db, issuer, fingerprint)
      if (current?.version !== previous?.version) return undefined
      const next = { cursor: page?.cursor ?? null, through: page?.through ?? null, has_more: page?.has_more ?? 0, version: randomUUID() }
      if (page?.changes.length) db.prepare(storeObserved).run(issuer, fingerprint, JSON.stringify(page.changes))
      db.prepare(`INSERT INTO receiver_issuer_checkpoints VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(issuer, fingerprint) DO UPDATE SET cursor = excluded.cursor,
          through = excluded.through, has_more = excluded.has_more, version = excluded.version`)
        .run(issuer, fingerprint, next.cursor, next.through, next.has_more, next.version)
      return next
    })
  }

  async #sync(issuer, configuration) {
    const { fingerprint } = configuration
    let checkpoint = this.database((db) => currentCheckpoint(db, issuer, fingerprint))
    for (let count = 0; count < pagesPerSearch; count++) {
      const request = { after: checkpoint?.cursor ?? null, limit: pageSize }
      if (checkpoint?.has_more) request.through = checkpoint.through
      const response = await requestChanges(configuration, request)
      if (response?.error === 'cursor_reset_required') {
        this.#save(issuer, fingerprint, checkpoint)
        return { complete: false }
      }
      const page = checkedPage(response, request)
      if (!page) return { complete: false }
      checkpoint = this.#save(issuer, fingerprint, checkpoint, page)
      if (!checkpoint) return { complete: false }
      if (!page.has_more && request.through === undefined) return { complete: true, proof: { issuer, fingerprint } }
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
      if (rows.length) db.exec(schema)
      return rows.map(({ issuer }) => issuer)
    })
    const results = await Promise.all(active.map((issuer) => this.#sync(issuer, this.issuers.get(issuer))))
    return { complete: results.every(({ complete }) => complete), proofs: results.flatMap(({ proof }) => proof ? [proof] : []) }
  }
}
