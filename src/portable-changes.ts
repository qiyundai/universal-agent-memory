import { z } from 'zod'
import { recordId, revisionNumber, VaultError } from './contracts'
import type { Vault } from './vault'

const pipelineLimit = 160
const pipelineBodyBytes = 512 * 1024
const changePageSize = 40
const changeRecordIds = z.array(recordId).min(1).max(256)

function canonicalRecordIds(ids: string[]) {
  return [...new Set(ids)].sort()
}

export const memoryChangeInput = z.object({
  space_id: recordId,
  after: z.string().nullable().optional(),
  through: z.string().optional(),
  witness: z.string().optional(),
  limit: z.int().min(1).max(100).default(changePageSize),
  record_ids: changeRecordIds.optional(),
  pipeline: z.object({
    record_ids: z.array(recordId).max(pipelineLimit),
    known_revisions: z.array(z.object({ record_id: recordId, revision: revisionNumber })).max(pipelineLimit),
    limit: z.int().min(1).max(pipelineLimit).default(pipelineLimit),
  }).optional(),
}).refine(({ record_ids, pipeline }) => record_ids === undefined || pipeline === undefined,
  'Use either record_ids to filter change notices or pipeline to check preceding copies.')

export const memoryChangeGroupsInput = z.object({
  space_id: recordId,
  latest_per_record: z.literal(true).optional(),
  groups: z.array(z.object({
    record_ids: changeRecordIds,
    after: z.string().nullable().optional(),
    through: z.string().optional(),
  })).min(1).max(8),
}).refine(({ groups }) => new Set(groups.map(({ record_ids }) => JSON.stringify(canonicalRecordIds(record_ids)))).size === groups.length,
  'Use a different set of record IDs for each group.')

type ChangeRead = {
  after?: string | null
  through?: string
  witness?: string
  limit: number
  recordIds?: string[]
  latestPerRecord?: true
}

type ChangePageRow = {
  after_sequence: number | null
  through_sequence: number | null
  witness_valid: number
  through_cursor: string | null
  sequence: number | null
  record_id: string | null
  revision: number | null
  portable_cursor: string | null
}

export type MemoryChangePosition = {
  sequence: number | null
  cursor: string | null
  witness_valid: number
  verified_witnesses_json: string | null
}

export type MemoryRevisionCheckRow = { id: string; revision: number; changed: string | null; deferred?: number }
type MemoryRevisionCheck = { record_id: string; status: 'unavailable' } |
  { record_id: string; status: 'available'; revision: number; record?: unknown; body_digest?: string }

export type MemoryRevisionBodyRow = {
  id: string
  space_id: string
  path: string
  title: string
  markdown: string | null
  revision: number
  status: 'active' | 'approved'
  include_body: number
  generation: string | null
  body_digest: string | null
}

type MemoryRevisionDigestFill = { record_id: string; generation: string | null; body_digest: string }

const cursorPattern = /^[a-f0-9]{32}$/

export function cursorResetRequired() {
  return new VaultError('cursor_reset_required', 'This memory cursor is unavailable. Re-establish a checkpoint for this space.')
}

export async function assertCurrentChangeSpaceAccess(vault: Vault, spaceId: string) {
  const space = await vault.assertSpaceAccess(spaceId)
  if (space.teamId) return
  const { principal, db } = vault
  const grant = await db.prepare(`
    SELECT 1 FROM connections c
    JOIN connection_spaces g ON g.vault_id = c.vault_id AND g.connection_id = c.id
    WHERE c.id = ? AND c.vault_id = ? AND g.space_id = ?
      AND c.revoked_at IS NULL AND c.expires_at > ?
  `).bind(principal.id, principal.vault_id, spaceId, new Date().toISOString()).first()
  if (!grant) throw new VaultError('not_found', 'Space or record unavailable.')
}

export function prepareMemoryChangePosition(db: D1Database, spaceId: string, witness?: string, witnesses?: string[]) {
  const tokens = witnesses === undefined ? null : JSON.stringify([...new Set(witnesses)].filter((token) => cursorPattern.test(token)))
  return db.prepare(`
    SELECT head.sequence, head.portable_cursor AS cursor,
      (?2 IS NULL OR EXISTS (SELECT 1 FROM changes WHERE portable_cursor = ?2 AND space_id = ?1)) AS witness_valid,
      CASE WHEN ?3 IS NOT NULL THEN (
        SELECT json_group_array(portable_cursor) FROM (
          SELECT c.portable_cursor FROM json_each(?3) supplied
          JOIN changes c ON c.portable_cursor = supplied.value AND c.space_id = ?1
          ORDER BY supplied.key
        )
      ) END AS verified_witnesses_json
    FROM (SELECT 1)
    LEFT JOIN changes head ON head.sequence = (SELECT MAX(sequence) FROM changes WHERE space_id = ?1)
  `).bind(spaceId, witness ?? null, tokens)
}

export function checkedMemoryChangeCursor(position: MemoryChangePosition | undefined) {
  if (!position || !position.witness_valid || (position.sequence !== null && position.cursor === null)) {
    throw cursorResetRequired()
  }
  return position.cursor
}

const requestedActiveRevisions = `FROM json_each(?1) requested JOIN records r ON r.id = requested.value
  WHERE r.space_id = ?2 AND r.status IN ('active', 'approved')`
const includeRevisionBody = `?3 AND r.revision > COALESCE(json_extract(?4, '$."' || r.id || '"'), 0)`

function revisionCheckBindings(spaceId: string, ids: string[], knownRevisions?: { record_id: string; revision: number }[]) {
  const known = Object.fromEntries((knownRevisions ?? []).map(({ record_id, revision }) => [record_id, revision]))
  return [JSON.stringify(ids), spaceId, Number(knownRevisions !== undefined), JSON.stringify(known)]
}

export function prepareMemoryRevisionChecks(db: D1Database, spaceId: string, ids: string[],
  knownRevisions?: { record_id: string; revision: number }[], limitBodies = false) {
  const revisions = `
    SELECT r.id, r.revision, requested.key AS ordinal,
      CASE WHEN ${includeRevisionBody} THEN
        json_object('id', r.id, 'space_id', r.space_id, 'path', r.path, 'title', r.title,
                    'markdown', r.markdown, 'revision', r.revision, 'status', r.status)
      END AS changed
    ${requestedActiveRevisions}
  `
  const args = revisionCheckBindings(spaceId, ids, knownRevisions)
  if (!limitBodies) return db.prepare(revisions).bind(...args)

  return db.prepare(`
    WITH revisions AS MATERIALIZED (${revisions}), sized AS (
      SELECT id, revision, changed,
        SUM(COALESCE(length(CAST(changed AS BLOB)), 0)) OVER (ORDER BY ordinal ROWS UNBOUNDED PRECEDING) AS body_bytes
      FROM revisions
    )
    SELECT id, revision, CASE WHEN body_bytes <= ?5 THEN changed END AS changed,
      (changed IS NOT NULL AND body_bytes > ?5) AS deferred
    FROM sized
  `).bind(...args, pipelineBodyBytes)
}

export function prepareMemoryRevisionBodyChecks(db: D1Database, spaceId: string, ids: string[],
  knownRevisions?: { record_id: string; revision: number }[]) {
  return db.prepare(`
    SELECT r.id, r.space_id, r.path, r.title, r.revision, r.status,
      cache.generation, cache.body_digest, (${includeRevisionBody}) AS include_body,
      CASE WHEN cache.body_digest IS NULL OR (${includeRevisionBody}) THEN r.markdown END AS markdown
    FROM json_each(?1) requested JOIN records r ON r.id = requested.value
    LEFT JOIN portable_body_digest_cache cache ON cache.record_id = r.id
    WHERE r.space_id = ?2 AND r.status IN ('active', 'approved')
  `).bind(...revisionCheckBindings(spaceId, ids, knownRevisions))
}

export async function saveMemoryRevisionBodyDigests(db: D1Database, spaceId: string, entries: MemoryRevisionDigestFill[]) {
  await db.prepare(`
    WITH supplied AS (
      SELECT json_extract(value, '$.record_id') AS record_id, json_extract(value, '$.generation') AS generation,
        json_extract(value, '$.body_digest') AS body_digest FROM json_each(?1)
    )
    INSERT INTO portable_body_digest_cache (record_id, generation, body_digest)
    SELECT supplied.record_id, coalesce(supplied.generation, lower(hex(randomblob(16)))), supplied.body_digest
    FROM supplied JOIN records r ON r.id = supplied.record_id
    LEFT JOIN portable_body_digest_cache cache ON cache.record_id = r.id
    WHERE r.space_id = ?2 AND r.status IN ('active', 'approved') AND cache.body_digest IS NULL
      AND cache.generation IS supplied.generation
    ON CONFLICT(record_id) DO UPDATE SET body_digest = excluded.body_digest
    WHERE portable_body_digest_cache.generation = excluded.generation AND portable_body_digest_cache.body_digest IS NULL
  `).bind(JSON.stringify(entries), spaceId).run()
}

export async function formatMemoryRevisionBodyChecks(ids: string[], rows: MemoryRevisionBodyRow[]) {
  const selected = new Map(rows.map((row) => [row.id, row]))
  const text = new TextEncoder()
  const records: MemoryRevisionCheck[] = []
  const entries: MemoryRevisionDigestFill[] = []
  for (const record_id of ids) {
    const current = selected.get(record_id)
    if (!current) {
      records.push({ record_id, status: 'unavailable' })
      continue
    }
    const { id, space_id, path, title, markdown, revision, status, include_body, generation } = current
    let body_digest = current.body_digest
    if (markdown === null && (include_body || body_digest === null)) throw new Error('Digest check is missing its required Markdown.')
    if (body_digest === null) {
      const bytes = text.encode(JSON.stringify([id, space_id, path, title, markdown, revision, status]))
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
      body_digest = btoa(String.fromCharCode(...digest)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
      entries.push({ record_id, generation, body_digest })
    }
    records.push({ record_id, status: 'available', revision, body_digest,
      ...(include_body ? { record: { id, space_id, path, title, markdown, revision, status } } : {}) })
  }
  return { records, entries }
}

export function formatMemoryRevisionChecks(ids: string[], rows: MemoryRevisionCheckRow[]) {
  const revisions = new Map(rows.map((row) => [row.id, row]))
  const deferred_record_ids: string[] = []
  const records = ids.flatMap<MemoryRevisionCheck>((record_id) => {
    const current = revisions.get(record_id)
    if (!current) return [{ record_id, status: 'unavailable' }]
    if (current.deferred) {
      deferred_record_ids.push(record_id)
      return []
    }
    return [{ record_id, status: 'available', revision: current.revision,
      ...(current.changed ? { record: JSON.parse(current.changed) } : {}) }]
  })
  return { records, deferred_record_ids }
}

function validChangeRange({ after, through, witness }: ChangeRead) {
  return (after !== undefined || through === undefined) &&
    [after, through, witness].every((token) => token == null || cursorPattern.test(token))
}

function prepareChangePage(db: D1Database, spaceId: string, { after, through, witness, limit, recordIds, latestPerRecord }: ChangeRead) {
  const index = recordIds ? 'INDEXED BY changes_space_record_sequence' : ''
  const filter = recordIds ? 'AND record_id IN (SELECT value FROM json_each(?7))' : ''
  const inWindow = `space_id = ?1 AND NOT ?5
    AND sequence > (SELECT CASE WHEN ?2 IS NULL THEN 0 ELSE after_sequence END FROM bounds WHERE witness_valid)
    AND sequence <= (SELECT through_sequence FROM bounds)`
  const entries = latestPerRecord && recordIds ? `
    SELECT entry.sequence, entry.record_id, entry.revision, entry.portable_cursor
    FROM json_each(?7) requested
    JOIN changes entry ON entry.sequence = (
      SELECT sequence FROM changes INDEXED BY changes_space_record_sequence
      WHERE ${inWindow} AND record_id = requested.value
      ORDER BY sequence DESC LIMIT 1
    )
    ORDER BY entry.sequence LIMIT ?6
  ` : `
    SELECT sequence, record_id, revision, portable_cursor
    FROM changes ${index}
    WHERE ${inWindow} ${filter}
    ORDER BY sequence LIMIT ?6
  `
  return db.prepare(`
    WITH bounds AS MATERIALIZED (
      SELECT
        (SELECT sequence FROM changes WHERE portable_cursor = ?2 AND space_id = ?1) AS after_sequence,
        CASE WHEN ?3 IS NULL THEN (SELECT MAX(sequence) FROM changes WHERE space_id = ?1)
          ELSE (SELECT sequence FROM changes WHERE portable_cursor = ?3 AND space_id = ?1)
        END AS through_sequence,
        (?4 IS NULL OR EXISTS (SELECT 1 FROM changes WHERE portable_cursor = ?4 AND space_id = ?1)) AS witness_valid
    ), page AS MATERIALIZED (${entries})
    SELECT bounds.*, head.portable_cursor AS through_cursor,
      page.sequence, page.record_id, page.revision, page.portable_cursor
    FROM bounds
    LEFT JOIN changes head ON head.sequence = bounds.through_sequence
    LEFT JOIN page ON TRUE
    ORDER BY page.sequence
  `).bind(spaceId, after ?? null, through ?? null, witness ?? null, Number(after === undefined),
    recordIds ? limit + 1 : limit, ...(recordIds ? [JSON.stringify(recordIds)] : []))
}

function changePage(results: ChangePageRow[], { after, through, limit, recordIds }: ChangeRead) {
  const bounds = results[0]
  if (!bounds || !bounds.witness_valid ||
    (after != null && (bounds.after_sequence === null || bounds.through_sequence === null || bounds.after_sequence > bounds.through_sequence)) ||
    ((through !== undefined || bounds.through_sequence !== null) && bounds.through_cursor === null)) return undefined

  const changedRows = results.filter((row) => row.record_id !== null)
  if (changedRows.some((row) => row.portable_cursor === null)) return undefined
  const visibleRows = recordIds ? changedRows.slice(0, limit) : changedRows
  const last = visibleRows.at(-1)
  const hasMore = recordIds ? changedRows.length > limit : last != null && last.sequence !== bounds.through_sequence
  return {
    changes: visibleRows.map(({ record_id, revision }) => ({ record_id, revision })),
    cursor: recordIds && !hasMore ? bounds.through_cursor : last?.portable_cursor ?? (after === undefined ? bounds.through_cursor : after),
    through: bounds.through_cursor,
    has_more: hasMore,
    ...(recordIds ? { record_ids: recordIds } : {}),
  }
}

export async function readMemoryChanges(vault: Vault, input: z.infer<typeof memoryChangeInput>) {
  const { space_id: spaceId, after, through, witness, limit, pipeline } = input
  const options = { after, through, witness, limit: pipeline?.limit ?? limit,
    recordIds: input.record_ids && canonicalRecordIds(input.record_ids) }
  await vault.assertSpaceAccess(spaceId)
  if (!validChangeRange(options)) {
    await assertCurrentChangeSpaceAccess(vault, spaceId)
    throw cursorResetRequired()
  }

  const readChanges = prepareChangePage(vault.db, spaceId, options)
  const ids = [...new Set(pipeline?.record_ids)]
  const [page, checked, position] = pipeline
    ? await vault.db.batch<ChangePageRow | MemoryRevisionCheckRow | MemoryChangePosition>([readChanges,
      prepareMemoryRevisionChecks(vault.db, spaceId, ids, pipeline.known_revisions, true),
      prepareMemoryChangePosition(vault.db, spaceId, witness)])
    : [await readChanges.all<ChangePageRow>()]

  await assertCurrentChangeSpaceAccess(vault, spaceId)
  const result = changePage(page?.results.filter((row): row is ChangePageRow => 'after_sequence' in row) ?? [], options)
  if (!result) throw cursorResetRequired()
  if (!pipeline) return result

  if (!checked) throw new VaultError('unavailable', 'The memory operation could not complete.')
  const cursor = checkedMemoryChangeCursor(position?.results.find((row): row is MemoryChangePosition => 'cursor' in row))
  const rows = checked.results.filter((row): row is MemoryRevisionCheckRow => 'id' in row)
  return { ...result, checked_revisions: { ...formatMemoryRevisionChecks(ids, rows), cursor } }
}

export async function readMemoryChangeGroups(vault: Vault, input: z.infer<typeof memoryChangeGroupsInput>) {
  const { space_id: spaceId, latest_per_record: latestPerRecord } = input
  const mode = latestPerRecord ? { latest_per_record: latestPerRecord } : {}
  const groups = input.groups.map(({ after, through, record_ids }) =>
    ({ after, through, limit: changePageSize, recordIds: canonicalRecordIds(record_ids), latestPerRecord }))
  await vault.assertSpaceAccess(spaceId)

  const commonAfter = groups[0]?.after
  if (commonAfter && cursorPattern.test(commonAfter) && groups.every(({ after, through }) => after === commonAfter && through === undefined)) {
    const position = await prepareMemoryChangePosition(vault.db, spaceId, commonAfter).first<MemoryChangePosition>()
    if (position?.witness_valid && position.cursor === commonAfter) {
      await assertCurrentChangeSpaceAccess(vault, spaceId)
      return { groups: groups.map(({ recordIds }) =>
        ({ record_ids: recordIds, changes: [], cursor: commonAfter, through: commonAfter, has_more: false })), ...mode }
    }
  }

  const valid = groups.map(validChangeRange)
  const queries = groups.filter((_, index) => valid[index]).map((group) => prepareChangePage(vault.db, spaceId, group))
  const pages = queries.length ? await vault.db.batch<ChangePageRow>(queries) : []
  await assertCurrentChangeSpaceAccess(vault, spaceId)
  if (pages.length !== queries.length) throw new VaultError('unavailable', 'The memory operation could not complete.')
  return { groups: groups.map((group, index) => {
    const page = valid[index] ? changePage(pages.shift()?.results ?? [], group) : undefined
    return page ?? { record_ids: group.recordIds, error: 'cursor_reset_required' }
  }), ...mode }
}
