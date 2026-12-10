import { budgetLimit, managedFree, reserveHostedUsage, type HostedUsageEnvironment } from './hosted-usage'
import { hashToken } from './vault'

export type EvidenceEnvironment = HostedUsageEnvironment & {
  UAM_PILOT_VAULTS?: string
  UAM_INDEX_JOBS_PER_TICK?: string
  UAM_EMBEDDINGS?: { run(model: string, input: { text: string[] }): Promise<unknown> }
  UAM_VECTORS?: {
    query(vector: number[], options: { namespace: string; topK: number }): Promise<{ matches: { id: string; score: number }[] }>
    upsert(vectors: { id: string; namespace: string; values: number[] }[]): Promise<unknown>
    getByIds(ids: string[]): Promise<{ id: string; namespace?: string }[]>
    deleteByIds(ids: string[]): Promise<unknown>
  }
}

type Job = { space_id: string; record_id: string; revision: number; attempts: number; lease: string; submitted_at: number | null }
type IndexPassage = Offsets & { id: string; text: string }
type VectorIndex = NonNullable<EvidenceEnvironment['UAM_VECTORS']>
export type Offsets = { start: number; end: number }
export const encoder = new TextEncoder()
const embeddingBatchSize = 16
const visibilityPollMs = 30_000
const resubmitAfterMs = 15 * 60_000

export function pilotVaults(env: EvidenceEnvironment): string[] {
  return (env.UAM_PILOT_VAULTS ?? '').split(',').map((id) => id.trim().toLowerCase())
    .filter((id) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))
}

export async function evidenceVaultsFor(db: D1Database, env: EvidenceEnvironment, vaultId: string | null = null) {
  const staff = pilotVaults(env)
  if (!managedFree(env) || (vaultId !== null && staff.includes(vaultId))) return staff
  const { results } = await db.prepare(`SELECT e.vault_id FROM vault_entitlements e
    WHERE (? IS NULL OR e.vault_id = ?) AND e.plan IN ('free', 'personal')
      AND NOT EXISTS (SELECT 1 FROM teams t WHERE t.id = e.vault_id)`)
    .bind(vaultId, vaultId).all<{ vault_id: string }>()
  return [...new Set([...staff, ...results.map(({ vault_id }) => vault_id)])]
}

export function passageOffsets(markdown: string): Offsets[] {
  const offsets: Offsets[] = []
  const passageSize = 540
  const overlap = 72
  let offset = 0
  while (offset < markdown.length) {
    let end = Math.min(markdown.length, offset + passageSize)
    if (end < markdown.length) {
      const boundary = Math.max(markdown.lastIndexOf('\n', end), markdown.lastIndexOf(' ', end))
      if (boundary > offset + passageSize * 0.7) end = boundary
      if (/[\uDC00-\uDFFF]/.test(markdown[end] ?? '')) end--
    }
    const raw = markdown.slice(offset, end)
    const excerpt = raw.trim()
    if (excerpt) {
      const start = offset + raw.length - raw.trimStart().length
      offsets.push({ start, end: start + excerpt.length })
    }
    if (end === markdown.length) break
    offset = end - overlap
    if (/[\uDC00-\uDFFF]/.test(markdown[offset] ?? '')) offset--
  }
  return offsets
}

export async function embedEvidence(env: EvidenceEnvironment, text: string[]): Promise<number[][]> {
  if (!env.UAM_EMBEDDINGS) throw new Error('Embeddings unavailable')
  const result = await env.UAM_EMBEDDINGS.run('@cf/baai/bge-m3', { text }) as {
    data?: unknown[]
    response?: { data?: unknown[] }
  }
  const data = result.data ?? result.response?.data
  if (!Array.isArray(data) || data.length !== text.length || data.some((vector) =>
    !Array.isArray(vector) || vector.length !== 1024 || !vector.every(Number.isFinite))) {
    throw new Error('Invalid embeddings')
  }
  return data as number[][]
}

export async function reserveEmbeddingInput(db: D1Database, env: EvidenceEnvironment, text: string[], today: string) {
  if (!managedFree(env)) return true
  const bytes = text.reduce((total, passage) => total + encoder.encode(passage).length, 0)
  return reserveHostedUsage(db, 'embedding_input_bytes', today, bytes, budgetLimit(env.UAM_EMBEDDING_BYTES_PER_DAY))
}

async function queueBackfill(db: D1Database, scopes: string[]) {
  await db.prepare(`
    INSERT OR IGNORE INTO evidence_index_spaces (space_id)
    SELECT id FROM spaces WHERE vault_id IN (SELECT value FROM json_each(?))
  `).bind(JSON.stringify(scopes)).run()
  const { results } = await db.prepare(`
    SELECT e.space_id, e.cursor FROM evidence_index_spaces e JOIN spaces s ON s.id = e.space_id
    WHERE e.backfill_done = 0 AND s.vault_id IN (SELECT value FROM json_each(?))
    ORDER BY e.space_id LIMIT 5
  `).bind(JSON.stringify(scopes)).all<{ space_id: string; cursor: string | null }>()
  for (const { space_id, cursor } of results) {
    const batch = await db.prepare(`
      SELECT id FROM records WHERE space_id = ? AND id > ? ORDER BY id LIMIT 300
    `).bind(space_id, cursor ?? '').all<{ id: string }>()
    const lastId = batch.results.at(-1)?.id
    await db.batch([
      db.prepare(`
        INSERT OR IGNORE INTO evidence_index_jobs (space_id, record_id, revision, available_at)
        SELECT space_id, id, revision, ? FROM records WHERE space_id = ? AND id > ? AND id <= ?
      `).bind(Date.now(), space_id, cursor ?? '', lastId ?? ''),
      db.prepare(`
        UPDATE evidence_index_spaces SET cursor = ?, backfill_done = ?
        WHERE space_id = ? AND cursor IS ?
      `).bind(lastId ?? cursor, Number(batch.results.length < 300), space_id, cursor),
    ])
  }
}

async function queueUnconfirmedPassages(db: D1Database, scopes: string[]) {
  const now = Date.now()
  await db.prepare(`
    INSERT OR IGNORE INTO evidence_index_jobs (space_id, record_id, revision, available_at, submitted_at)
    SELECT DISTINCT p.space_id, p.record_id, p.revision, ?1, ?1
    FROM evidence_passages p
    JOIN records r ON r.id = p.record_id AND r.space_id = p.space_id AND r.revision = p.revision
    JOIN spaces s ON s.id = p.space_id
    WHERE p.materialized_at IS NULL AND r.status NOT IN ('archived', 'superseded')
      AND s.vault_id IN (SELECT value FROM json_each(?2))
      AND NOT EXISTS (SELECT 1 FROM evidence_index_jobs j WHERE j.space_id = p.space_id AND j.record_id = p.record_id)
    LIMIT 300
  `).bind(now, JSON.stringify(scopes)).run()
}

const currentJob = `EXISTS (SELECT 1 FROM evidence_index_jobs
  WHERE space_id = ?1 AND record_id = ?2 AND revision = ?3 AND lease = ?4)`

async function missingPassages(vectors: VectorIndex, space: string, passages: IndexPassage[]) {
  const missing: IndexPassage[] = []
  for (let offset = 0; offset < passages.length; offset += embeddingBatchSize) {
    const batch = passages.slice(offset, offset + embeddingBatchSize)
    const visible = new Set((await vectors.getByIds(batch.map(({ id }) => id)))
      .filter(({ namespace }) => !namespace || namespace === space).map(({ id }) => id))
    missing.push(...batch.filter(({ id }) => !visible.has(id)))
  }
  return missing
}

async function publishPassages(db: D1Database, vectors: VectorIndex, key: readonly [string, string, number, string], passages: IndexPassage[]) {
  const previous = await db.prepare(`
    SELECT id FROM evidence_passages
    WHERE space_id = ?1 AND record_id = ?2 AND revision <= abs(?3) - ?5 AND ${currentJob}
  `).bind(...key, Number(passages.length > 0)).all<{ id: string }>()
  if (previous.results.length) await vectors.deleteByIds(previous.results.map(({ id }) => id))
  await db.batch([
    db.prepare(`
      DELETE FROM evidence_passages WHERE space_id = ?1 AND record_id = ?2 AND revision <= abs(?3) AND ${currentJob}
    `).bind(...key),
    db.prepare(`
      INSERT INTO evidence_passages (id, space_id, record_id, revision, start_offset, end_offset, materialized_at)
      SELECT json_extract(value, '$.id'), ?1, ?2, ?3, json_extract(value, '$.start'), json_extract(value, '$.end'), ?6
      FROM json_each(?5) WHERE ${currentJob}
    `).bind(...key, JSON.stringify(passages.map(({ id, start, end }) => ({ id, start, end }))), Date.now()),
    db.prepare(`
      INSERT INTO evidence_fts (rowid, space_id, title, body)
      SELECT p.rowid, ?1, r.title, json_extract(j.value, '$.text')
      FROM json_each(?5) j JOIN evidence_passages p ON p.id = json_extract(j.value, '$.id')
      JOIN records r ON r.id = ?2 AND r.space_id = ?1 AND r.revision = ?3
      WHERE ${currentJob}
    `).bind(...key, JSON.stringify(passages)),
    db.prepare(`
      DELETE FROM evidence_index_jobs WHERE space_id = ?1 AND record_id = ?2 AND revision = ?3 AND lease = ?4
    `).bind(...key),
  ])
}

async function retireManagedPassages(db: D1Database, vectors: VectorIndex, key: readonly [string, string, number, string], keepCurrent: boolean) {
  const { results } = await db.prepare(`SELECT id, reserved_at, materialized_at FROM evidence_passages
    WHERE space_id = ?1 AND record_id = ?2 AND revision <= abs(?3) - ?5 AND ${currentJob}`)
    .bind(...key, Number(keepCurrent)).all<{ id: string; reserved_at: number | null; materialized_at: number | null }>()
  if (!results.length) return true
  if (results.some(({ reserved_at, materialized_at }) => reserved_at !== null && materialized_at === null
      && Date.now() - reserved_at < resubmitAfterMs)) return false
  for (let offset = 0; offset < results.length; offset += embeddingBatchSize) {
    const ids = results.slice(offset, offset + embeddingBatchSize).map(({ id }) => id)
    await vectors.deleteByIds(ids)
    if ((await vectors.getByIds(ids)).length) return false
  }
  await db.prepare(`DELETE FROM evidence_passages WHERE space_id = ?1 AND record_id = ?2
    AND revision <= abs(?3) - ?5 AND ${currentJob}`).bind(...key, Number(keepCurrent)).run()
  return true
}

async function reservePassages(db: D1Database, key: readonly [string, string, number, string], passages: IndexPassage[], limit: number | null) {
  const encoded = JSON.stringify(passages.map(({ id, start, end }) => ({ id, start, end })))
  await db.prepare(`
    WITH needed AS (SELECT value FROM json_each(?5) WHERE NOT EXISTS (
      SELECT 1 FROM evidence_passages WHERE id = json_extract(value, '$.id')
    ))
    INSERT INTO evidence_passages (id, space_id, record_id, revision, start_offset, end_offset, reserved_at)
    SELECT json_extract(value, '$.id'), ?1, ?2, ?3, json_extract(value, '$.start'), json_extract(value, '$.end'), ?7
    FROM needed WHERE ${currentJob}
      AND (?6 IS NULL OR (SELECT count(*) FROM evidence_passages) + (SELECT count(*) FROM needed) <= ?6)
  `).bind(...key, encoded, limit, limit === null ? null : Date.now()).run()
  const reserved = await db.prepare(`SELECT count(*) AS reserved FROM json_each(?5)
    JOIN evidence_passages p ON p.id = json_extract(value, '$.id') AND p.space_id = ?1
    WHERE p.record_id = ?2 AND p.revision = ?3 AND ${currentJob}`)
    .bind(...key, encoded).first<number>('reserved')
  return reserved === passages.length
}

async function deferJob(db: D1Database, key: readonly [string, string, number, string], delay: number) {
  await db.prepare(`
    UPDATE evidence_index_jobs SET available_at = ?5, lease = NULL, attempts = 0
    WHERE space_id = ?1 AND record_id = ?2 AND revision = ?3 AND lease = ?4
  `).bind(...key, Date.now() + delay).run()
}

async function processJob(db: D1Database, env: EvidenceEnvironment, vectors: VectorIndex, job: Job) {
  const { space_id, record_id, revision, lease, submitted_at } = job
  const key = [space_id, record_id, revision, lease] as const
  try {
    const note = await db.prepare(`
      SELECT title, markdown FROM records WHERE id = ? AND space_id = ? AND revision = ?
      AND status NOT IN ('archived', 'superseded')
    `).bind(record_id, space_id, revision).first<{ title: string; markdown: string }>()
    const passages = note ? await Promise.all(passageOffsets(note.markdown).map(async ({ start, end }) => ({
      id: await hashToken(JSON.stringify([space_id, record_id, revision, start, end])),
      text: note.markdown.slice(start, end), start, end,
    }))) : []
    const limited = managedFree(env)
    if (limited && !await retireManagedPassages(db, vectors, key, passages.length > 0)) {
      return deferJob(db, key, visibilityPollMs)
    }
    let missing = submitted_at === null ? passages : await missingPassages(vectors, space_id, passages)
    if (note && missing.length && (submitted_at === null || Date.now() - submitted_at >= resubmitAfterMs)) {
      const text = missing.map((passage) => `${note.title}\n${passage.text}`)
      const today = new Date().toISOString().slice(0, 10)
      const limit = limited ? budgetLimit(env.UAM_VECTOR_PASSAGE_LIMIT) : null
      if (limit === 0 || !await reservePassages(db, key, missing, limit)
          || !await reserveEmbeddingInput(db, env, text, today)) {
        return deferJob(db, key, resubmitAfterMs)
      }
      const entries: Parameters<VectorIndex['upsert']>[0] = []
      for (let offset = 0; offset < missing.length; offset += embeddingBatchSize) {
        const batch = missing.slice(offset, offset + embeddingBatchSize)
        const values = await embedEvidence(env, text.slice(offset, offset + embeddingBatchSize))
        entries.push(...batch.map(({ id }, index) => ({ id, namespace: space_id, values: values[index]! })))
      }
      if (!(await db.prepare(`SELECT 1 WHERE ${currentJob}`).bind(...key).first())) return
      await vectors.upsert(entries)
      const acknowledged = await db.prepare(`
        UPDATE evidence_index_jobs SET submitted_at = ?5
        WHERE space_id = ?1 AND record_id = ?2 AND revision = ?3 AND lease = ?4
      `).bind(...key, Date.now()).run()
      if (!acknowledged.meta.changes) {
        const current = await db.prepare('SELECT revision FROM records WHERE space_id = ? AND id = ?')
          .bind(space_id, record_id).first<number>('revision')
        if (current !== revision) await vectors.deleteByIds(entries.map(({ id }) => id))
        return
      }
      missing = await missingPassages(vectors, space_id, missing)
    }
    if (missing.length) {
      return deferJob(db, key, visibilityPollMs)
    }
    await publishPassages(db, vectors, key, passages)
  } catch {
    const wait = Math.min(3600, 20 * 2 ** Math.min(job.attempts, 8))
    await db.prepare(`
      UPDATE evidence_index_jobs SET available_at = ?, lease = NULL
      WHERE space_id = ? AND record_id = ? AND revision = ? AND lease = ?
    `).bind(Date.now() + wait * 1000, ...key).run()
    console.warn({ event: 'uam_evidence_job_retry', attempt: job.attempts })
  }
}

export async function evidenceIndexTick(db: D1Database, env: EvidenceEnvironment) {
  const vectors = env.UAM_VECTORS
  if (!env.UAM_EMBEDDINGS || !vectors) return
  if (managedFree(env) && (!budgetLimit(env.UAM_EMBEDDING_BYTES_PER_DAY) || !budgetLimit(env.UAM_VECTOR_PASSAGE_LIMIT))) return
  const scopes = await evidenceVaultsFor(db, env)
  if (!scopes.length) return
  await queueBackfill(db, scopes)
  await queueUnconfirmedPassages(db, scopes)
  const configured = Number(env.UAM_INDEX_JOBS_PER_TICK ?? '8')
  const batchSize = Number.isSafeInteger(configured) ? Math.max(1, Math.min(configured, 64)) : 8
  const now = Date.now()
  const { results } = await db.prepare(`
    UPDATE evidence_index_jobs SET lease = ?, available_at = ?, attempts = attempts + 1
    WHERE (space_id, record_id) IN (
      SELECT j.space_id, j.record_id FROM evidence_index_jobs j
      JOIN spaces s ON s.id = j.space_id
      WHERE j.available_at <= ? AND s.vault_id IN (SELECT value FROM json_each(?))
      ORDER BY j.available_at, j.space_id, j.record_id LIMIT ?
    )
    RETURNING space_id, record_id, revision, attempts, lease, submitted_at
  `).bind(crypto.randomUUID(), now + 900_000, now, JSON.stringify(scopes), batchSize).all<Job>()
  for (let start = 0; start < results.length; start += 8) {
    await Promise.all(results.slice(start, start + 8).map((job) => processJob(db, env, vectors, job)))
  }
}
