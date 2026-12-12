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

const insertRevision = 'INSERT INTO witnessed_revisions(issuer, issuer_key, record_id, revision, commitment, conflict)'
const mergeOnConflict = `ON CONFLICT(issuer, issuer_key, record_id) DO UPDATE SET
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

const mergeRevisions = `${insertRevision}
  SELECT ?, ?, json_extract(value, '$.record_id'), json_extract(value, '$.revision'),
    json_extract(value, '$.commitment'), coalesce(json_extract(value, '$.conflict'), 0)
  FROM json_each(?) WHERE json_extract(value, '$.revision') IS NOT NULL
  ${mergeOnConflict}`

const mergeScope = `${insertRevision}
  SELECT issuer, ?, record_id, revision, commitment, conflict FROM witnessed_revisions
  WHERE issuer = ? AND issuer_key = ?
  ${mergeOnConflict}`

const readRevisions = `SELECT requested.value AS record_id, known.revision, known.commitment, known.conflict
  FROM json_each(?) requested LEFT JOIN witnessed_revisions known
  ON known.issuer = ? AND known.issuer_key = ? AND known.record_id = requested.value
  ORDER BY requested.key`

export function writeTransaction(db, action) {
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

export function mergeWitnessedRevisionScope(db, issuer, targetScope, sourceScope) {
  return db.prepare(mergeScope).run(targetScope, issuer, sourceScope).changes
}

export function readWitnessedRevisions(db, issuer, issuerKey, ids) {
  const rows = db.prepare(readRevisions).all(JSON.stringify(ids), issuer, issuerKey)
  return rows.map(({ record_id, revision, commitment, conflict }) => ({ record_id, revision, commitment, conflict: conflict === 1 }))
}
