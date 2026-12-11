import { randomBytes } from 'node:crypto'

const maxPageSize = 250
const start = { sequence: 0, token: 'start' }
const schema = `
  CREATE TABLE IF NOT EXISTS receiver_issuer_journal (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    anchor TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_issuer_revisions (
    sequence INTEGER PRIMARY KEY,
    token TEXT NOT NULL UNIQUE,
    record_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
    UNIQUE (record_id, revision)
  ) STRICT;
`

function savepoint(db, action) {
  db.exec('SAVEPOINT portable_issuer_journal')
  try {
    const value = action()
    db.exec('RELEASE portable_issuer_journal')
    return value
  } catch (error) {
    db.exec('ROLLBACK TO portable_issuer_journal; RELEASE portable_issuer_journal')
    throw error
  }
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name))
}

function randomToken() {
  return randomBytes(16).toString('hex')
}

function journalAnchor(db) {
  if (!tableExists(db, 'receiver_issuer_journal')) db.exec(schema)
  const existing = db.prepare('SELECT anchor FROM receiver_issuer_journal WHERE singleton = 1').get()
  if (existing) return existing.anchor

  const anchor = randomToken()
  db.prepare('INSERT INTO receiver_issuer_journal VALUES (1, ?)').run(anchor)
  if (tableExists(db, 'receiver_derived')) {
    const nativeRows = tableExists(db, 'receiver_derived_imports')
      ? `SELECT d.id, d.revision FROM receiver_derived d
         WHERE NOT EXISTS (SELECT 1 FROM receiver_derived_imports i WHERE i.derived_id = d.id) ORDER BY d.id`
      : 'SELECT id, revision FROM receiver_derived ORDER BY id'
    const insert = db.prepare('INSERT INTO receiver_issuer_revisions (token, record_id, revision) VALUES (?, ?, ?)')
    for (const { id, revision } of db.prepare(nativeRows).iterate()) insert.run(randomToken(), id, revision)
  }
  return anchor
}

function cursorPrefix(anchor) {
  return `issuer-v1.${anchor}.`
}

function position(db, prefix, cursor) {
  if (typeof cursor !== 'string' || !cursor.startsWith(prefix)) return undefined
  const token = cursor.slice(prefix.length)
  if (token === start.token) return start
  if (token.length !== 32) return undefined
  return db.prepare('SELECT sequence, token FROM receiver_issuer_revisions WHERE token = ?').get(token)
}

export function appendIssuerRevision(db, id, revision) {
  if (typeof id !== 'string' || !id.length || id.includes('\0') || !id.isWellFormed() ||
    !Number.isSafeInteger(revision) || revision < 1) throw new TypeError('Provide an issuer record ID and a positive safe revision.')
  savepoint(db, () => {
    journalAnchor(db)
    const inserted = db.prepare(`INSERT INTO receiver_issuer_revisions (token, record_id, revision)
      SELECT ?, ?, ? WHERE NOT EXISTS (
        SELECT 1 FROM receiver_issuer_revisions WHERE record_id = ? AND revision >= ?
      )`).run(randomToken(), id, revision, id, revision)
    if (inserted.changes !== 1) throw new RangeError('The issuer revision must advance the last recorded revision.')
  })
}

export function readIssuerChanges(db, { after, through, limit = maxPageSize } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Provide a positive safe issuer change limit.')
  if (after === undefined && through !== undefined) return { error: 'cursor_reset_required' }
  const pageSize = Math.min(limit, maxPageSize)
  return savepoint(db, () => {
    const prefix = cursorPrefix(journalAnchor(db))
    const end = through === undefined
      ? db.prepare('SELECT sequence, token FROM receiver_issuer_revisions ORDER BY sequence DESC LIMIT 1').get() ?? start
      : position(db, prefix, through)
    if (!end) return { error: 'cursor_reset_required' }
    const throughCursor = prefix + end.token
    if (after === undefined) return { changes: [], cursor: throughCursor, through: throughCursor, has_more: false }

    const previous = after === null ? start : position(db, prefix, after)
    if (!previous || previous.sequence > end.sequence) return { error: 'cursor_reset_required' }
    const rows = db.prepare(`SELECT token, record_id, revision FROM receiver_issuer_revisions
      WHERE sequence > ? AND sequence <= ? ORDER BY sequence LIMIT ?`).all(previous.sequence, end.sequence, pageSize + 1)
    const hasMore = rows.length > pageSize
    const page = rows.slice(0, pageSize)
    return {
      changes: page.map(({ record_id, revision }) => ({ record_id, revision })),
      cursor: hasMore ? prefix + page.at(-1).token : throughCursor,
      through: throughCursor,
      has_more: hasMore,
    }
  })
}
