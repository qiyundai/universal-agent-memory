import { hashToken } from './vault'

export type EvidenceEnvironment = {
  UAM_PILOT_VAULTS?: string
  UAM_INDEX_JOBS_PER_TICK?: string
  UAM_EMBEDDINGS?: { run(model: string, input: { text: string[] }): Promise<unknown> }
  UAM_VECTORS?: {
    query(vector: number[], options: { namespace: string; topK: number }): Promise<{ matches: { id: string; score: number }[] }>
    upsert(vectors: { id: string; namespace: string; values: number[] }[]): Promise<unknown>
    deleteByIds(ids: string[]): Promise<unknown>
  }
}

type Job = { space_id: string; record_id: string; revision: number; attempts: number; lease: string }
export type Offsets = { start: number; end: number }
export const encoder = new TextEncoder()

export function pilotVaults(env: EvidenceEnvironment): string[] {
  return (env.UAM_PILOT_VAULTS ?? '').split(',').map((id) => id.trim().toLowerCase())
    .filter((id) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))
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
        INSERT OR IGNORE INTO evidence_index_jobs (space_id, record_id, revision)
        SELECT space_id, id, revision FROM records WHERE space_id = ? AND id > ? AND id <= ?
      `).bind(space_id, cursor ?? '', lastId ?? ''),
      db.prepare(`
        UPDATE evidence_index_spaces SET cursor = ?, backfill_done = ?
        WHERE space_id = ? AND cursor IS ?
      `).bind(lastId ?? cursor, Number(batch.results.length < 300), space_id, cursor),
    ])
  }
}

const currentJob = `EXISTS (SELECT 1 FROM evidence_index_jobs
  WHERE space_id = ?1 AND record_id = ?2 AND revision = ?3 AND lease = ?4)`

async function processJob(db: D1Database, env: EvidenceEnvironment, job: Job) {
  const { space_id, record_id, revision, lease } = job
  const key = [space_id, record_id, revision, lease] as const
  const vectors = env.UAM_VECTORS
  if (!vectors) return
  const note = await db.prepare(`
    SELECT title, markdown FROM records WHERE id = ? AND space_id = ? AND revision = ?
    AND status NOT IN ('archived', 'superseded')
  `).bind(record_id, space_id, revision).first<{ title: string; markdown: string }>()
  const previous = await db.prepare(`
    SELECT id FROM evidence_passages WHERE space_id = ? AND record_id = ? AND revision <> ?
  `).bind(space_id, record_id, revision).all<{ id: string }>()
  const passages = await Promise.all((note ? passageOffsets(note.markdown) : []).map(async ({ start, end }) => ({
    id: await hashToken(JSON.stringify([space_id, record_id, revision, start, end])),
    text: note?.markdown.slice(start, end) ?? '', start, end,
  })))
  try {
    for (let offset = 0; offset < passages.length; offset += 16) {
      const batch = passages.slice(offset, offset + 16)
      const values = await embedEvidence(env, batch.map(({ text }) => `${note?.title}\n${text}`))
      await vectors.upsert(batch.map(({ id }, index) => ({ id, namespace: space_id, values: values[index]! })))
    }
    if (previous.results.length) await vectors.deleteByIds(previous.results.map(({ id }) => id))
    const [, ...rest] = await db.batch([
      db.prepare(`
        DELETE FROM evidence_passages WHERE space_id = ?1 AND record_id = ?2 AND ${currentJob}
      `).bind(...key),
      db.prepare(`
        INSERT INTO evidence_passages (id, space_id, record_id, revision, start_offset, end_offset)
        SELECT json_extract(value, '$.id'), ?1, ?2, ?3, json_extract(value, '$.start'), json_extract(value, '$.end')
        FROM json_each(?5) WHERE ${currentJob}
      `).bind(...key, JSON.stringify(passages.map(({ id, start, end }) => ({ id, start, end })))),
      db.prepare(`
        INSERT INTO evidence_fts (rowid, space_id, title, body)
        SELECT p.rowid, ?1, r.title, json_extract(j.value, '$.text')
        FROM json_each(?5) j JOIN evidence_passages p ON p.id = json_extract(j.value, '$.id')
        JOIN records r ON r.id = ?2 AND r.revision = ?3
        WHERE ${currentJob}
      `).bind(...key, JSON.stringify(passages)),
      db.prepare(`
        DELETE FROM evidence_index_jobs WHERE space_id = ?1 AND record_id = ?2 AND revision = ?3 AND lease = ?4
      `).bind(...key),
    ])
    if (!rest.at(-1)?.meta.changes && passages.length) {
      const current = await db.prepare('SELECT revision FROM records WHERE space_id = ? AND id = ?')
        .bind(space_id, record_id).first<number>('revision')
      if (current !== revision) await vectors.deleteByIds(passages.map(({ id }) => id))
    }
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
  const scopes = pilotVaults(env)
  if (!env.UAM_EMBEDDINGS || !env.UAM_VECTORS || !scopes.length) return
  await queueBackfill(db, scopes)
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
    RETURNING space_id, record_id, revision, attempts, lease
  `).bind(crypto.randomUUID(), now + 900_000, now, JSON.stringify(scopes), batchSize).all<Job>()
  for (let start = 0; start < results.length; start += 8) {
    await Promise.all(results.slice(start, start + 8).map((job) => processJob(db, env, job)))
  }
}
