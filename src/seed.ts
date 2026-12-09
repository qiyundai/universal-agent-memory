import { z } from 'zod'
import { markdown, recordId, recordType, revisionNumber, shortText, sources, title, VaultError } from './contracts'
import { linkedPaths } from './markdown'
import { comparableMarkdown, hashToken, normalizedRecordMarkdown, requireSpace, spaceActor, type Vault } from './vault'

const seedKey = z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/)
const seedAssociation = z.object({ record_id: recordId, expected_revision: revisionNumber, evidence: shortText })
const seedEntry = z.object({
  entry_id: seedKey,
  title,
  type: recordType.default('note'),
  markdown: markdown.refine((body) => Boolean(body.trim()), 'Enter a durable claim.'),
  sources: sources.default([]),
  duplicate: seedAssociation.optional(),
  conflict: seedAssociation.optional(),
}).refine(({ duplicate, conflict }) => !(duplicate && conflict), 'Choose one existing-record association.')

export const seedReceiptInput = z.object({ space_id: recordId, run_id: seedKey, batch_id: seedKey })
export const seedMemoryInput = seedReceiptInput.extend({
  source: title,
  entries: z.array(seedEntry).min(1).max(12)
    .refine((entries) => new Set(entries.map(({ entry_id }) => entry_id)).size === entries.length,
      'Use each entry ID once per batch.')
    .refine((entries) => new TextEncoder().encode(JSON.stringify(entries)).byteLength <= 120_000,
      'Send a smaller seed batch.'),
})

type SeedBatchKey = z.infer<typeof seedReceiptInput>
type SeedInput = z.infer<typeof seedMemoryInput>
type SeedAssociation = z.infer<typeof seedAssociation>

export type SeedOrigin = {
  source: string
  run_id: string
  batch_id: string
  entry_id: string
  seeded_at: string
  conflict?: { record_id: string; revision: number }
}

type SeedResultRow = {
  entry_id: string
  title: string
  source: string
  original_batch_id: string
  submitted_at: string
  writer: string
  sources: string
  association: string | null
  record_id: string
  revision: number
  status: 'created' | 'duplicate' | 'conflict'
  created: number
  issue_id: string | null
  available: number
  redacted: number
}

const eligibility = `
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM seed_batches WHERE space_id = ?1 AND run_id = ?2 AND source_hash <> ?3)
      THEN 'seed_source_conflict'
    WHEN EXISTS (
      SELECT 1 FROM json_each(?4) e JOIN seed_entries prior ON prior.space_id = ?1 AND prior.run_id = ?2
        AND prior.entry_id = json_extract(e.value, '$.id')
      WHERE prior.request_hash <> json_extract(e.value, '$.hash')
    ) THEN 'seed_entry_conflict'
    WHEN EXISTS (
      SELECT 1 FROM json_each(?4) e
      LEFT JOIN seed_entries prior ON prior.space_id = ?1 AND prior.run_id = ?2
        AND prior.entry_id = json_extract(e.value, '$.id')
      LEFT JOIN records r ON r.space_id = ?1 AND r.id = json_extract(e.value, '$.target')
        AND r.status NOT IN ('archived', 'superseded')
      WHERE prior.entry_id IS NULL AND json_extract(e.value, '$.target') IS NOT NULL AND r.id IS NULL
    ) THEN 'not_found'
    WHEN EXISTS (
      SELECT 1 FROM json_each(?4) e
      LEFT JOIN seed_entries prior ON prior.space_id = ?1 AND prior.run_id = ?2
        AND prior.entry_id = json_extract(e.value, '$.id')
      JOIN records r ON r.space_id = ?1 AND r.id = json_extract(e.value, '$.target')
      WHERE prior.entry_id IS NULL AND r.revision <> json_extract(e.value, '$.expected_revision')
    ) THEN 'revision_conflict'
    ELSE NULL END AS code
`

const seedMatch = `
  WITH entry AS MATERIALIZED (
    SELECT b.space_id, b.run_id, b.batch_id, b.writer_id, b.created_at,
      json_extract(?2, '$.entry_id') AS entry_id,
      json_extract(?2, '$.hash') AS hash,
      json_extract(?2, '$.record_id') AS record_id,
      json_extract(?2, '$.path') AS path,
      json_extract(?2, '$.title') AS title,
      json_extract(?2, '$.origin.source') AS source,
      json_extract(?2, '$.type') AS type,
      json_extract(?2, '$.markdown') AS markdown,
      json_extract(?2, '$.sources') AS sources,
      json_extract(?2, '$.links') AS links,
      json_extract(?2, '$.origin') AS origin,
      json_extract(?2, '$.association') AS association,
      json_extract(?2, '$.association.kind') AS relation,
      json_extract(?2, '$.association.record_id') AS target_id,
      json_extract(?2, '$.association.expected_revision') AS target_revision,
      json_extract(?2, '$.association.evidence') AS evidence,
      json_extract(?2, '$.issue_id') AS issue_id
    FROM seed_batches b WHERE b.id = ?1 AND NOT EXISTS (
      SELECT 1 FROM seed_entries prior WHERE prior.space_id = b.space_id AND prior.run_id = b.run_id
        AND prior.entry_id = json_extract(?2, '$.entry_id')
    )
  ),
  matching AS MATERIALIZED (
    SELECT r.id, r.revision FROM entry e JOIN records r ON r.space_id = e.space_id
    WHERE (e.relation = 'duplicate' AND r.id = e.target_id)
       OR (e.relation IS NOT 'duplicate' AND ${normalizedRecordMarkdown} = e.markdown)
    ORDER BY r.id IS e.target_id DESC, r.status NOT IN ('archived', 'superseded') DESC, r.id
    LIMIT 1
  )
`

const seedIssue = `${seedMatch}, flagged AS (
  SELECT e.space_id, e.writer_id, e.created_at, e.issue_id,
    e.evidence || ' (existing revision ' || e.target_revision || ', candidate revision ' || m.revision || ')' AS evidence,
    CASE WHEN m.id < e.target_id THEN json_array(m.id, e.target_id) ELSE json_array(e.target_id, m.id) END AS record_ids
  FROM entry e CROSS JOIN matching m WHERE e.relation = 'conflict' AND m.id <> e.target_id
)`

function entryStatements(db: D1Database, attempt: string, entry: Awaited<ReturnType<typeof prepareEntry>>) {
  const value = JSON.stringify(entry)
  return [
    db.prepare(`${seedMatch}
      INSERT INTO records (id, space_id, path, title, type, status, markdown, sources, revision, created_at,
        updated_at, writer_id, linked_paths, seed_origin)
      SELECT record_id, space_id, path, title, type,
        CASE WHEN type = 'decision' THEN 'proposed' WHEN relation = 'conflict' THEN 'archived' ELSE 'active' END,
        markdown, sources, 1, created_at, created_at, writer_id, links, origin
      FROM entry WHERE NOT EXISTS (SELECT 1 FROM matching)
    `).bind(attempt, value),
    db.prepare(`${seedIssue}
      INSERT INTO issues (id, space_id, kind, record_ids, reason, status, reported_at, reporter_id)
      SELECT issue_id, space_id, 'ambiguous', record_ids, evidence, 'open', created_at, writer_id FROM flagged WHERE true
      ON CONFLICT (space_id, kind, record_ids, reason) WHERE status IN ('open', 'deferred') DO NOTHING
    `).bind(attempt, value),
    db.prepare(`${seedIssue}
      INSERT INTO seed_entries (space_id, run_id, entry_id, batch_id, request_hash, title, source, sources, association,
        record_id, revision, status, created, issue_id)
      SELECT e.space_id, e.run_id, e.entry_id, e.batch_id, e.hash, e.title, e.source, e.sources, e.association, m.id, m.revision,
        CASE WHEN f.issue_id IS NOT NULL THEN 'conflict' WHEN m.id = e.record_id THEN 'created' ELSE 'duplicate' END,
        m.id = e.record_id, i.id
      FROM entry e CROSS JOIN matching m LEFT JOIN flagged f ON true
      LEFT JOIN issues i ON i.space_id = f.space_id AND i.kind = 'ambiguous' AND i.record_ids = f.record_ids
        AND i.reason = f.evidence AND i.status IN ('open', 'deferred')
    `).bind(attempt, value),
  ]
}

async function prepareEntry(input: SeedInput, entry: SeedInput['entries'][number], timestamp: string) {
  const { entry_id, title: name, type, sources: references, duplicate, conflict } = entry
  const body = comparableMarkdown(entry.markdown)
  const association = duplicate ? { kind: 'duplicate' as const, ...duplicate }
    : conflict ? { kind: 'conflict' as const, ...conflict } : null
  const hash = await hashToken(JSON.stringify([name, type, body, references, association]))
  const candidate = crypto.randomUUID()
  const path = `seeds/${candidate}.md`
  const origin: SeedOrigin = {
    source: input.source, run_id: input.run_id, batch_id: input.batch_id, entry_id, seeded_at: timestamp,
    ...(conflict ? { conflict: { record_id: conflict.record_id, revision: conflict.expected_revision } } : {}),
  }
  return { entry_id, title: name, type, sources: references, markdown: body, hash, association, origin,
    record_id: candidate, path, links: linkedPaths(body, path), issue_id: crypto.randomUUID() }
}

async function readReceipt(vault: Vault, key: SeedBatchKey) {
  const { space_id, run_id, batch_id } = key
  type BatchRow = { request_hash: string; created_at: string; count: number }
  const [batch, receipt] = await vault.db.batch<BatchRow | SeedResultRow>([
    vault.db.prepare(`
      SELECT request_hash, created_at, json_array_length(entry_ids) AS count FROM seed_batches
      WHERE space_id = ? AND run_id = ? AND batch_id = ?
    `).bind(space_id, run_id, batch_id),
    vault.db.prepare(`
      SELECT e.entry_id, e.title, e.source, e.batch_id AS original_batch_id, original.created_at AS submitted_at, c.label AS writer,
        e.sources, e.association, e.record_id, e.revision, e.status,
        e.created, e.issue_id, e.redacted, EXISTS (
          SELECT 1 FROM revisions v JOIN records r ON r.id = v.record_id
          WHERE r.space_id = e.space_id AND v.record_id = e.record_id AND v.revision = e.revision
        ) AS available
      FROM seed_batches b JOIN json_each(b.entry_ids) item
      JOIN seed_entries e ON e.space_id = b.space_id AND e.run_id = b.run_id AND e.entry_id = item.value
      JOIN seed_batches original ON original.space_id = e.space_id AND original.run_id = e.run_id
        AND original.batch_id = e.batch_id
      JOIN connections c ON c.id = original.writer_id
      WHERE b.space_id = ? AND b.run_id = ? AND b.batch_id = ? ORDER BY item.key
    `).bind(space_id, run_id, batch_id),
  ])
  const head = batch?.results[0] as BatchRow | undefined
  if (!head) return null
  const entries = receipt?.results as SeedResultRow[] | undefined
  if (entries?.length !== head.count) throw new Error('Seed receipt is incomplete.')
  const results = entries.map(({ sources: refs, association, created, available, redacted, issue_id, ...result }) => {
    const reused = result.original_batch_id !== batch_id
    return { ...result, status: reused && result.status === 'created' ? 'duplicate' : result.status, reused,
      sources: JSON.parse(refs) as z.infer<typeof sources>, created: Boolean(created) && !reused,
      available: Boolean(available), redacted: Boolean(redacted),
      ...(association ? { association: JSON.parse(association) as SeedAssociation & { kind: 'duplicate' | 'conflict' } } : {}),
      ...(issue_id ? { issue_id } : {}),
    }
  })
  return { hash: head.request_hash, receipt: { space_id, run_id, batch_id,
    source: entries.find((entry) => !entry.redacted)?.source ?? null, created_at: head.created_at, results } }
}

export async function readSeedReceipt(vault: Vault, key: SeedBatchKey) {
  requireSpace(vault.principal, key.space_id)
  const result = await readReceipt(vault, key)
  if (!result) throw new VaultError('not_found', 'Seed batch unavailable.')
  await vault.assertSpaceAccess(key.space_id)
  return result.receipt
}

const eligibilityErrors: Record<string, string> = {
  seed_source_conflict: 'This seed run already uses a different source. Keep the original source or choose a new run ID.',
  seed_entry_conflict: 'An entry in this run already uses this ID for different content. Retry with the original entry or choose a new entry ID.',
  not_found: 'An associated record is unavailable in this memory space.',
  revision_conflict: 'Read the current associated record revision before retrying this seed batch.',
}

export async function seedMemory(vault: Vault, input: SeedInput) {
  await vault.assertSpaceAccess(input.space_id, 'write')
  const { db, principal } = vault
  const { space_id, run_id, batch_id, source } = input
  const now = new Date().toISOString()
  const entries = await Promise.all(input.entries.map((entry) => prepareEntry(input, entry, now)))
  const details = JSON.stringify(entries.map(({ entry_id, hash, association }) => ({
    id: entry_id, hash, target: association?.record_id, expected_revision: association?.expected_revision,
  })))
  const [sourceHash, hash] = await Promise.all([
    hashToken(source), hashToken(JSON.stringify([source, entries.map((entry) => [entry.entry_id, entry.hash])])),
  ])
  const attempt = crypto.randomUUID()
  const [eligibilityResult] = await db.batch<{ code: string | null }>([
    db.prepare(eligibility).bind(space_id, run_id, sourceHash, details),
    db.prepare(`
      INSERT INTO seed_batches (id, space_id, run_id, batch_id, source_hash, request_hash, entry_ids, created_at, writer_id)
      SELECT ?5, ?1, ?2, ?6, ?3, ?7, ?8, ?9, ?10 FROM (${eligibility}) WHERE code IS NULL
      ON CONFLICT (space_id, run_id, batch_id) DO NOTHING
    `).bind(space_id, run_id, sourceHash, details, attempt, batch_id, hash,
      JSON.stringify(entries.map(({ entry_id }) => entry_id)), now, spaceActor(principal, input.space_id)),
    ...entries.flatMap((entry) => entryStatements(db, attempt, entry)),
  ])
  const existing = await readReceipt(vault, input)
  if (!existing) {
    const code = eligibilityResult?.results[0]?.code
    if (!code) throw new Error('Seed batch did not produce a receipt.')
    throw new VaultError(code, eligibilityErrors[code] ?? 'The seed batch could not be accepted.')
  }
  if (existing.hash !== hash) throw new VaultError('seed_batch_conflict', 'This batch ID already contains a different submission.')
  return existing.receipt
}
