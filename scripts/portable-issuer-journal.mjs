import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

const maxPageSize = 250
const tokenBytes = 16
const tokenLength = tokenBytes * 2
const tagLength = 43
const membershipPrefix = 'issuer-membership-v1.'
const nativeSequenceIndex = 'receiver_issuer_native_revisions_by_sequence'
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
    scoped_only INTEGER NOT NULL DEFAULT 0 CHECK(scoped_only IN (0, 1)),
    UNIQUE (record_id, revision)
  ) STRICT;
`

const subscriptionSchema = `
  CREATE TABLE IF NOT EXISTS receiver_issuer_subscriptions (
    id TEXT PRIMARY KEY,
    principal TEXT NOT NULL,
    binding TEXT NOT NULL UNIQUE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_issuer_membership_versions (
    subscription TEXT NOT NULL REFERENCES receiver_issuer_subscriptions(id),
    version INTEGER NOT NULL CHECK(version > 0),
    token TEXT NOT NULL,
    PRIMARY KEY (subscription, version),
    UNIQUE (subscription, token)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receiver_issuer_subscription_members (
    subscription TEXT NOT NULL,
    record_id TEXT NOT NULL,
    joined_after INTEGER NOT NULL CHECK(joined_after >= 0),
    join_version INTEGER NOT NULL CHECK(join_version > 0),
    PRIMARY KEY (subscription, record_id),
    FOREIGN KEY (subscription, join_version) REFERENCES receiver_issuer_membership_versions(subscription, version)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS receiver_issuer_revisions_by_record_sequence
    ON receiver_issuer_revisions(record_id, sequence);
`

const scopedPage = `SELECT e.token, e.record_id, e.revision
  FROM receiver_issuer_subscription_members m
  CROSS JOIN json_each((
    SELECT json_group_array(sequence) FROM (
      SELECT sequence FROM receiver_issuer_revisions INDEXED BY receiver_issuer_revisions_by_record_sequence
      WHERE record_id = m.record_id AND sequence > max(?, m.joined_after) AND sequence <= ?
      ORDER BY sequence LIMIT ?
    )
  )) candidate
  CROSS JOIN receiver_issuer_revisions e
  WHERE m.subscription = ? AND m.join_version <= ? AND e.sequence = candidate.value
  ORDER BY e.sequence LIMIT ?`

const insertAdvancingRevision = `INSERT INTO receiver_issuer_revisions (token, record_id, revision, scoped_only)
  SELECT ?, ?, ?, ? WHERE COALESCE((SELECT revision FROM receiver_issuer_revisions
    WHERE record_id = ? ORDER BY revision DESC LIMIT 1), ?) < ?`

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
  return randomBytes(tokenBytes).toString('hex')
}

function initializeJournalVisibility(db) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = ?").get(nativeSequenceIndex)) return
  if (!db.prepare("SELECT 1 FROM pragma_table_info('receiver_issuer_revisions') WHERE name = 'scoped_only'").get()) {
    db.exec('ALTER TABLE receiver_issuer_revisions ADD COLUMN scoped_only INTEGER NOT NULL DEFAULT 0 CHECK(scoped_only IN (0, 1))')
    if (tableExists(db, 'receiver_derived_imports')) {
      db.exec(`UPDATE receiver_issuer_revisions SET scoped_only = 1
        WHERE record_id IN (SELECT derived_id FROM receiver_derived_imports)`)
    }
  }
  db.exec(`CREATE INDEX IF NOT EXISTS ${nativeSequenceIndex}
    ON receiver_issuer_revisions(sequence) WHERE scoped_only = 0`)
}

function journalAnchor(db) {
  if (!tableExists(db, 'receiver_issuer_journal')) db.exec(schema)
  initializeJournalVisibility(db)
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

function validText(value) {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0') && value.isWellFormed()
}

function requireRevision(id, revision) {
  if (!validText(id) || !Number.isSafeInteger(revision) || revision < 1) throw new TypeError('Provide an issuer record ID and a positive safe revision.')
}

function advanceRevision(insert, id, revision, { scopedOnly = 0, missingRevision = 0 } = {}) {
  return insert.run(randomToken(), id, revision, scopedOnly, id, missingRevision, revision).changes === 1
}

function observeRequestedRevisions(db, requested) {
  if (!tableExists(db, 'receiver_derived')) return
  const imported = tableExists(db, 'receiver_derived_imports')
    ? 'EXISTS (SELECT 1 FROM receiver_derived_imports i WHERE i.derived_id = d.id)'
    : '0'
  const rows = db.prepare(`SELECT d.id, d.revision, ${imported} AS scoped_only
    FROM json_each(?) requested CROSS JOIN receiver_derived d
    WHERE d.id = requested.value ORDER BY requested.key`)
  const insert = db.prepare(insertAdvancingRevision)
  for (const { id, revision, scoped_only } of rows.iterate(requested)) {
    advanceRevision(insert, id, revision, { scopedOnly: scoped_only })
  }
}

function validSubscription(value) {
  return typeof value === 'string' && value.length === 36 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)
}

function subscriptionRecord(db, subscription) {
  return db.prepare('SELECT principal, binding FROM receiver_issuer_subscriptions WHERE id = ?').get(subscription)
}

function membershipVersion(db, subscription, membership) {
  if (typeof membership !== 'string' || membership.length !== membershipPrefix.length + tokenLength ||
    !membership.startsWith(membershipPrefix)) return undefined
  return db.prepare('SELECT version FROM receiver_issuer_membership_versions WHERE subscription = ? AND token = ?')
    .get(subscription, membership)?.version
}

function head(db, scoped) {
  const visibility = scoped ? '' : `INDEXED BY ${nativeSequenceIndex} WHERE scoped_only = 0`
  return db.prepare(`SELECT sequence, token FROM receiver_issuer_revisions ${visibility}
    ORDER BY sequence DESC LIMIT 1`).get() ?? start
}

function cursorPrefix(anchor, binding) {
  return `${binding ? 'issuer-scope-v1' : 'issuer-v1'}.${anchor}.`
}

function makeCursor(prefix, token, binding) {
  const value = prefix + token
  if (!binding) return value
  const tag = createHmac('sha256', Buffer.from(binding, 'hex')).update(value, 'ascii').digest('base64url')
  return `${value}.${tag}`
}

function position(db, prefix, cursor, binding) {
  if (typeof cursor !== 'string' || !cursor.startsWith(prefix)) return undefined
  if (cursor.length > prefix.length + tokenLength + (binding ? 1 + tagLength : 0)) return undefined
  const suffix = cursor.slice(prefix.length)
  const token = binding ? suffix.split('.', 1)[0] : suffix
  if (token !== start.token && (token.length !== tokenLength || !/^[0-9a-f]+$/u.test(token))) return undefined
  if (binding) {
    const expected = Buffer.from(makeCursor(prefix, token, binding), 'utf8')
    const submitted = Buffer.from(cursor, 'utf8')
    if (expected.length !== submitted.length || !timingSafeEqual(expected, submitted)) return undefined
  }
  if (token === start.token) return start
  const visibility = binding ? '' : 'AND scoped_only = 0'
  return db.prepare(`SELECT sequence, token FROM receiver_issuer_revisions WHERE token = ? ${visibility}`).get(token)
}

export function appendIssuerRevision(db, id, revision) {
  requireRevision(id, revision)
  savepoint(db, () => {
    journalAnchor(db)
    if (!advanceRevision(db.prepare(insertAdvancingRevision), id, revision)) {
      throw new RangeError('The issuer revision must advance the last recorded revision.')
    }
  })
}

export function appendObservedIssuerRevision(db, id, revision) {
  requireRevision(id, revision)
  savepoint(db, () => {
    if (!tableExists(db, 'receiver_issuer_revisions')) return
    initializeJournalVisibility(db)
    advanceRevision(db.prepare(insertAdvancingRevision), id, revision, { scopedOnly: 1, missingRevision: null })
  })
}

export function issuerRevisionFloors(db, ids) {
  return savepoint(db, () => {
    journalAnchor(db)
    observeRequestedRevisions(db, JSON.stringify(ids))
    return db.prepare(`SELECT requested.value AS record_id,
      (SELECT revision FROM receiver_issuer_revisions WHERE record_id = requested.value ORDER BY revision DESC LIMIT 1) AS revision
      FROM json_each(?) requested ORDER BY requested.key`).all(JSON.stringify(ids)).filter(({ revision }) => revision !== null)
  })
}

export function watchIssuerChanges(db, { subscription, record_ids, membership } = {}, { principal } = {}) {
  if (!validSubscription(subscription) || !validText(principal) || !Array.isArray(record_ids) ||
    record_ids.length < 1 || record_ids.length > maxPageSize) throw new TypeError('Provide an issuer subscription, principal, and 1 to 250 record IDs.')
  const ids = Array.from(record_ids)
  if (new Set(ids).size !== ids.length || ids.some((id) => !validText(id) || id.length > 128)) {
    throw new TypeError('Provide distinct issuer record IDs of at most 128 characters.')
  }
  const key = subscription.toLowerCase()
  return savepoint(db, () => {
    journalAnchor(db)
    if (!tableExists(db, 'receiver_issuer_subscriptions')) db.exec(subscriptionSchema)
    const existing = subscriptionRecord(db, key)
    if (existing && existing.principal !== principal) return { error: 'subscription_not_found' }
    if (!existing && membership !== undefined) return { error: 'subscription_not_found' }
    if (membership !== undefined && membershipVersion(db, key, membership) === undefined) return { error: 'cursor_reset_required' }
    if (!existing) db.prepare('INSERT INTO receiver_issuer_subscriptions VALUES (?, ?, ?)').run(key, principal, randomToken())

    const requested = JSON.stringify(ids)
    observeRequestedRevisions(db, requested)
    const end = head(db, true)
    const current = db.prepare(`SELECT version, token FROM receiver_issuer_membership_versions
      WHERE subscription = ? ORDER BY version DESC LIMIT 1`).get(key)
    const addition = db.prepare(`SELECT 1 FROM json_each(?) requested WHERE NOT EXISTS (
      SELECT 1 FROM receiver_issuer_subscription_members m WHERE m.subscription = ? AND m.record_id = requested.value
    ) LIMIT 1`).get(requested, key)
    let token = current?.token
    if (addition) {
      const version = (current?.version ?? 0) + 1
      token = membershipPrefix + randomToken()
      db.prepare('INSERT INTO receiver_issuer_membership_versions VALUES (?, ?, ?)').run(key, version, token)
      db.prepare(`INSERT INTO receiver_issuer_subscription_members (subscription, record_id, joined_after, join_version)
        SELECT ?, value, ?, ? FROM json_each(?) WHERE true
        ON CONFLICT(subscription, record_id) DO NOTHING`).run(key, end.sequence, version, requested)
    }
    const revisions = db.prepare(`SELECT requested.value AS record_id, (
      SELECT revision FROM receiver_issuer_revisions INDEXED BY receiver_issuer_revisions_by_record_sequence
      WHERE record_id = requested.value AND sequence <= ? ORDER BY sequence DESC LIMIT 1
    ) AS revision FROM json_each(?) requested ORDER BY requested.key`).all(end.sequence, requested)
    return { subscription, membership: token, revisions: revisions.map(({ record_id, revision }) => ({ record_id, revision })) }
  })
}

export function readIssuerChanges(db, { after, through, limit = maxPageSize, subscription, membership } = {}, context) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Provide a positive safe issuer change limit.')
  const scoped = subscription !== undefined || membership !== undefined || context !== undefined
  if (scoped && (!validSubscription(subscription) || !validText(context?.principal))) return { error: 'subscription_not_found' }
  if (!scoped && after === undefined && through !== undefined) return { error: 'cursor_reset_required' }
  const pageSize = Math.min(limit, maxPageSize)
  return savepoint(db, () => {
    let binding
    let version
    const key = scoped ? subscription.toLowerCase() : undefined
    if (scoped) {
      const owner = tableExists(db, 'receiver_issuer_subscriptions') ? subscriptionRecord(db, key) : undefined
      if (!owner || owner.principal !== context.principal) return { error: 'subscription_not_found' }
      binding = owner.binding
      version = membershipVersion(db, key, membership)
      if (version === undefined || (after === undefined && through !== undefined)) return { error: 'cursor_reset_required' }
    }
    const prefix = cursorPrefix(journalAnchor(db), binding)
    const end = through === undefined
      ? head(db, scoped)
      : position(db, prefix, through, binding)
    if (!end) return { error: 'cursor_reset_required' }
    const throughCursor = makeCursor(prefix, end.token, binding)
    const emptyPage = { changes: [], cursor: throughCursor, through: throughCursor, has_more: false }
    if (after === undefined) return emptyPage

    const previous = after === null ? start : position(db, prefix, after, binding)
    if (!previous || previous.sequence > end.sequence) return { error: 'cursor_reset_required' }
    if (previous.sequence === end.sequence) return emptyPage
    const rows = scoped ? db.prepare(scopedPage).all(previous.sequence, end.sequence, pageSize + 1, key, version, pageSize + 1)
      : db.prepare(`SELECT token, record_id, revision FROM receiver_issuer_revisions INDEXED BY ${nativeSequenceIndex}
      WHERE scoped_only = 0 AND sequence > ? AND sequence <= ? ORDER BY sequence LIMIT ?`)
        .all(previous.sequence, end.sequence, pageSize + 1)
    const hasMore = rows.length > pageSize
    const page = rows.slice(0, pageSize)
    return {
      changes: page.map(({ record_id, revision }) => ({ record_id, revision })),
      cursor: hasMore ? makeCursor(prefix, page.at(-1).token, binding) : throughCursor,
      through: throughCursor,
      has_more: hasMore,
    }
  })
}
