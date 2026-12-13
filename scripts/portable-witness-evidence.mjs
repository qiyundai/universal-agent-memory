import { verifyRevisionCheckpoint } from './portable-revision-proof.mjs'

export const evidenceSchema = `
  CREATE TABLE IF NOT EXISTS witness_envelopes (
    signature TEXT PRIMARY KEY,
    payload TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS witness_evidence (
    issuer TEXT NOT NULL,
    issuer_key TEXT NOT NULL,
    record_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    commitment TEXT NOT NULL,
    signature TEXT NOT NULL,
    PRIMARY KEY (issuer, issuer_key, record_id, commitment)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS witness_evidence_signature ON witness_evidence(signature);
  CREATE TRIGGER IF NOT EXISTS release_witness_envelope AFTER DELETE ON witness_evidence BEGIN
    DELETE FROM witness_envelopes WHERE signature = OLD.signature
      AND NOT EXISTS (SELECT 1 FROM witness_evidence WHERE signature = OLD.signature);
  END;
  CREATE TRIGGER IF NOT EXISTS expire_witness_evidence AFTER UPDATE OF revision ON witnessed_revisions
    WHEN NEW.revision > OLD.revision BEGIN
    DELETE FROM witness_evidence WHERE issuer = NEW.issuer AND issuer_key = NEW.issuer_key
      AND record_id = NEW.record_id AND revision < NEW.revision;
  END;
`

export function retainEvidence(db, issuer, key, records, envelope) {
  const save = db.prepare(`INSERT OR IGNORE INTO witness_evidence
    SELECT issuer, issuer_key, record_id, revision, ?, ? FROM witnessed_revisions w
    WHERE issuer = ? AND issuer_key = ? AND record_id = ? AND revision = ?
      AND (SELECT count(*) FROM witness_evidence e WHERE e.issuer = w.issuer AND e.issuer_key = w.issuer_key
        AND e.record_id = w.record_id) < 2`)
  let added = 0
  for (const { record_id, revision, commitment } of records) {
    if (commitment) added += save.run(commitment, envelope.signature, issuer, key, record_id, revision).changes
  }
  if (added) db.prepare('INSERT OR IGNORE INTO witness_envelopes VALUES (?, ?)').run(envelope.signature, envelope.payload)
}

export function checkpointRows(envelope, publicKey, issuer, allowed) {
  const proof = verifyRevisionCheckpoint(envelope, publicKey)
  if (proof?.version !== 2 || proof.issuer !== issuer || proof.records.some(({ record_id }) => !allowed.has(record_id))) return
  return new Map(proof.records.filter((row) => row.commitment).map((row) => [row.record_id, row]))
}

export function readEvidence(db, publicKey, { issuer, issuer_key, record_id, record_ids, revision }) {
  const allowed = new Set(record_ids)
  const rows = db.prepare(`SELECT payload, signature FROM witness_evidence JOIN witness_envelopes USING(signature)
    WHERE issuer = ? AND issuer_key = ? AND record_id = ? AND revision = ?`)
    .all(issuer, issuer_key, record_id, revision)
  return rows.map(({ payload, signature }) => ({ payload, signature }))
    .filter((envelope) => checkpointRows(envelope, publicKey, issuer, allowed)?.get(record_id)?.revision === revision)
}
