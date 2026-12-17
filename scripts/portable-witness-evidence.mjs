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

export const maxExchangeBytes = 512 * 1024

export function readEvidencePage(db, publicKey, { issuer, issuer_key, record_ids, claims }) {
  const allowed = new Set(record_ids)
  const references = db.prepare(`SELECT signature FROM witness_evidence
    WHERE issuer = ? AND issuer_key = ? AND record_id = ? AND revision = ?`)
  const load = db.prepare('SELECT payload FROM witness_envelopes WHERE signature = ?')
  const verified = new Map()
  const sent = new Set()
  const checkpoints = []
  let bytes = Buffer.byteLength(JSON.stringify({ processed: claims.length, checkpoints }))
  let processed = 0
  for (const { record_id, revision } of claims) {
    const additions = []
    for (const { signature } of references.all(issuer, issuer_key, record_id, revision)) {
      if (sent.has(signature)) continue
      if (!verified.has(signature)) {
        const envelope = { payload: load.get(signature)?.payload, signature }
        verified.set(signature, { envelope, rows: checkpointRows(envelope, publicKey, issuer, allowed) })
      }
      const { envelope, rows } = verified.get(signature)
      if (rows?.get(record_id)?.revision !== revision) continue
      bytes += Buffer.byteLength(JSON.stringify(envelope)) + 1
      additions.push(envelope)
    }
    if (bytes > maxExchangeBytes) break
    for (const envelope of additions) {
      sent.add(envelope.signature)
      checkpoints.push(envelope)
    }
    processed++
  }
  return { processed, checkpoints }
}

export function verifiedConflict({ claims, checkpoints }, publicKey, issuer, allowed) {
  if (checkpoints.length !== 2 || !claims.length || new Set(claims.map((claim) => claim.record_id)).size !== claims.length) return
  const batches = checkpoints.map((envelope) => checkpointRows(envelope, publicKey, issuer, allowed))
  const conflicts = []
  for (const { record_id, revision } of claims) {
    const [a, b] = batches.map((batch) => batch?.get(record_id))
    if (!a || !b || a.revision !== revision || b.revision !== revision || a.commitment === b.commitment) return
    conflicts.push({ record_id, revision, commitment: null, conflict: true })
  }
  return { conflicts, proofs: batches.map((batch, index) => ({
    records: claims.map(({ record_id }) => batch.get(record_id)), envelope: checkpoints[index],
  })) }
}
