import type { z } from 'zod'
import { VaultError } from './contracts'
import type { createRecord, recordPatch, ReviewMetadata, sourceReference } from './contracts'
import { encodeReviewMetadata, recordRejectedRevision } from './findings'
import { currentRecordsSql, relatedRecords } from './graph'
import type { ImportOrigin, ImportPreview, ReviewedImport } from './imports'
import { linkedPaths } from './markdown'
import { publicOrigin, requireNativePath } from './source-contracts'

export type ConnectionScope = 'memory' | 'profile'

type Connection = {
  id: string
  vault_id: string
  label: string
  role: 'agent' | 'owner'
  scope: ConnectionScope
}

type SpaceGrant = {
  id: string
  title: string
  access: 'read' | 'write'
}

export type Principal = Connection & { spaces: SpaceGrant[] }

type RecordRow = {
  id: string
  space_id: string
  path: string
  title: string
  type: string
  status: string
  markdown: string
  sources: string
  tags: string
  review_metadata: string
  revision: number
  created_at: string
  updated_at: string
  writer_id: string
  writer?: string
  linked_paths?: string
  import_fingerprint?: string | null
  import_origin?: string | null
  connected_source_id?: string | null
  connected_note_id?: string | null
  connected_origin?: string | null
}

type SourceReference = z.infer<typeof sourceReference>

export async function hashToken(token: string): Promise<string> {
  const encoded = new TextEncoder().encode(token)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoded))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function newConnectionKey(prefix: 'uam' | 'uas' = 'uam') {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  const token = prefix + '_' + btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
  const tokenHash = await hashToken(token)
  const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString()
  return { token, tokenHash, expiresAt }
}

export async function authenticate(db: D1Database, authorization: string | null): Promise<Principal | null> {
  const token = authorization?.match(/^Bearer (uam_[a-zA-Z0-9_-]{43})$/i)?.[1]
  if (!token) return null
  const connection = await db.prepare(`
    SELECT id, vault_id, label, role, scope
    FROM connections
    WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?
  `).bind(await hashToken(token), new Date().toISOString()).first<Connection>()
  if (!connection) return null
  return grantSpaces(db, connection)
}

export async function authenticateOwner(db: D1Database, email: string): Promise<Principal | null> {
  const connection = await db.prepare(`
    SELECT c.id, c.vault_id, c.label, c.role, c.scope
    FROM vaults v JOIN connections c ON c.vault_id = v.id
    WHERE lower(v.owner_email) = ? AND c.role = 'owner' AND c.revoked_at IS NULL
    ORDER BY c.id LIMIT 1
  `).bind(email.trim().toLowerCase()).first<Connection>()
  if (!connection) return null
  return grantSpaces(db, connection)
}

async function grantSpaces(db: D1Database, connection: Connection): Promise<Principal> {
  const { results: spaces } = await db.prepare(`
    SELECT s.id, s.title, cs.access
    FROM connection_spaces cs
    JOIN spaces s ON s.id = cs.space_id AND s.vault_id = cs.vault_id
    WHERE cs.connection_id = ? AND cs.vault_id = ?
    ORDER BY s.title, s.id
  `).bind(connection.id, connection.vault_id).all<SpaceGrant>()
  return { ...connection, spaces }
}

export function requireSpace(principal: Principal, spaceId: string, write = false): void {
  const space = principal.spaces.find(({ id }) => id === spaceId)
  if (!space) throw new VaultError('not_found', 'Space or record unavailable.')
  if (write && space.access !== 'write') {
    throw new VaultError('read_only', 'This connection has read-only access to the space.')
  }
}

function toRecord(row: RecordRow) {
  const { sources, tags, review_metadata, linked_paths: _linkedPaths, import_fingerprint: _fingerprint, import_origin,
    connected_source_id: _source, connected_note_id: _note, connected_origin, ...rest } = row
  const origin = connected_origin ? publicOrigin(connected_origin) : undefined
  return { ...rest, sources: JSON.parse(sources) as SourceReference[],
    tags: origin?.tags ?? JSON.parse(tags) as string[],
    ...(review_metadata !== '{}' ? { review: JSON.parse(review_metadata) as ReviewMetadata } : {}),
    ...(origin ? { connected_from: origin } : {}),
    ...(import_origin ? { imported_from: JSON.parse(import_origin) as ImportOrigin } : {}) }
}

function revisionConflict(currentRevision: number): VaultError {
  return new VaultError('revision_conflict', 'Read the current revision before retrying.', {
    current_revision: currentRevision,
  })
}

export function comparableMarkdown(value: string) {
  return value.replace(/\r\n?/g, '\n').replace(/\n+$/g, '')
}

const importMatch = `(r.import_fingerprint = ? OR
  rtrim(replace(replace(r.markdown, char(13, 10), char(10)), char(13), char(10)), char(10)) = ?)`

export class Vault {
  constructor(readonly db: D1Database, readonly principal: Principal) {}

  async search(spaceId: string, query: string, limit: number, includeRelated = true) {
    requireSpace(this.principal, spaceId)
    const terms = (query.match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 12)
    const match = `space_id:"${spaceId}" AND {title path markdown}:(${terms.map((term) => `"${term}"`).join(' AND ')})`
    const matched = terms.length ? `
      SELECT r.id, r.updated_at, lower(r.title) = lower(?2) AS exact_title,
             snippet(memory_fts, 3, '', '', ' … ', 24) AS excerpt
      FROM memory_fts JOIN records r ON r.rowid = memory_fts.rowid
      WHERE memory_fts MATCH ?3 AND r.space_id = ?1 AND r.status NOT IN ('archived', 'superseded')
    ` : `
      SELECT id, updated_at, 0 AS exact_title, substr(markdown, 1, 240) AS excerpt
      FROM records WHERE space_id = ?1 AND status NOT IN ('archived', 'superseded')
    `
    const { results } = await this.db.prepare(`
      WITH RECURSIVE matches AS MATERIALIZED (${matched} ORDER BY exact_title DESC, updated_at DESC, id LIMIT ?4),
      tracked AS (SELECT id FROM matches),
      ${currentRecordsSql},
      ranked AS (
        SELECT r.id, r.path, r.title, r.type, r.status, r.revision, r.updated_at, m.exact_title,
               m.updated_at AS matched_at, m.id AS matched_record_id,
               CASE WHEN r.id = m.id THEN m.excerpt ELSE substr(r.markdown, 1, 240) END AS excerpt,
               ROW_NUMBER() OVER (PARTITION BY r.id ORDER BY m.exact_title DESC, m.updated_at DESC, m.id) AS choice
        FROM matches m JOIN resolved latest ON latest.original_id = m.id
        JOIN records r ON r.id = latest.current_id AND r.space_id = ?1
        WHERE r.status NOT IN ('archived', 'superseded')
      )
      SELECT id, path, title, type, status, revision, updated_at, excerpt, matched_record_id
      FROM ranked WHERE choice = 1
      ORDER BY exact_title DESC, matched_at DESC, matched_record_id
      LIMIT ?5
    `).bind(spaceId, query, match, limit * 4, limit).all<{ id: string; matched_record_id: string }>()
    const records = results.map(({ matched_record_id, ...record }) =>
      matched_record_id === record.id ? record : { ...record, matched_record_id })
    const related = includeRelated && terms.length
      ? await relatedRecords(this.db, spaceId, records.slice(0, 5).map((record) => record.id))
      : []
    return { records, related }
  }

  async read(id: string, revision?: number) {
    const spaces = JSON.stringify(this.principal.spaces.map((space) => space.id))
    const current = await this.db.prepare(`
      SELECT r.*, c.label AS writer
      FROM records r JOIN connections c ON c.id = r.writer_id
      WHERE r.id = ? AND r.space_id IN (SELECT value FROM json_each(?))
    `).bind(id, spaces).first<RecordRow>()
    if (!current) throw new VaultError('not_found', 'Space or record unavailable.')
    if (revision === undefined || revision === current.revision) return toRecord(current)
    const historical = await this.db.prepare(`
      SELECT r.id, r.space_id, v.path, v.title, v.type, v.status, v.markdown, v.sources,
             v.revision, r.created_at, v.committed_at AS updated_at, v.writer_id, c.label AS writer, r.import_origin,
             v.connected_origin, v.tags, v.review_metadata
      FROM revisions v
      JOIN records r ON r.id = v.record_id
      JOIN connections c ON c.id = v.writer_id
      WHERE v.record_id = ? AND v.revision = ? AND r.space_id IN (SELECT value FROM json_each(?))
    `).bind(id, revision, spaces).first<RecordRow>()
    if (!historical) throw new VaultError('not_found', 'Revision unavailable.')
    return toRecord(historical)
  }

  private insertRecord(input: z.infer<typeof createRecord>, now: string, imported?: ReviewedImport) {
    const statement = this.db.prepare(`
      INSERT INTO records (id, space_id, path, title, type, status, markdown, sources,
                           revision, created_at, updated_at, writer_id, linked_paths, import_fingerprint, import_origin,
                           tags, review_metadata)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?
      ${imported ? `WHERE NOT EXISTS (SELECT 1 FROM records r WHERE r.space_id = ? AND ${importMatch})` : ''}
      ON CONFLICT DO NOTHING
      RETURNING *
    `)
    return statement.bind(crypto.randomUUID(), input.space_id, input.path, input.title, input.type,
      input.type === 'decision' ? 'proposed' : 'active', input.markdown, JSON.stringify(input.sources),
      now, now, this.principal.id, JSON.stringify(linkedPaths(input.markdown, input.path)),
      imported?.fingerprint ?? null, imported ? JSON.stringify({ ...imported.origin, imported_at: now }) : null, JSON.stringify(input.tags),
      encodeReviewMetadata(input.review),
      ...(imported ? [input.space_id, imported.fingerprint, comparableMarkdown(input.markdown)] : []))
  }

  async create(input: z.infer<typeof createRecord>) {
    requireSpace(this.principal, input.space_id, true)
    requireNativePath(input.path)
    const row = await this.insertRecord(input, new Date().toISOString()).first<RecordRow>()
    if (!row) throw new VaultError('path_taken', 'A record already uses this path in the space.')
    return toRecord({ ...row, writer: this.principal.label })
  }

  private requireImportSpace(spaceId: string) {
    if (this.principal.role !== 'owner') throw new VaultError('owner_required', 'The owner reviews each import.')
    requireSpace(this.principal, spaceId, true)
  }

  async importMatches(spaceId: string, entries: ImportPreview[]) {
    this.requireImportSpace(spaceId)
    const rows = await this.db.batch<{ id: string; title: string }>(entries.map((entry) => this.db.prepare(`
      SELECT r.id, r.title FROM records r WHERE r.space_id = ? AND ${importMatch}
      ORDER BY r.created_at, r.id LIMIT 1
    `).bind(spaceId, entry.fingerprint, comparableMarkdown(entry.markdown))))
    return rows.map(({ results }) => results[0])
  }

  async importRecords(spaceId: string, entries: ReviewedImport[]) {
    this.requireImportSpace(spaceId)
    for (const { record } of entries) requireNativePath(record.path)
    const now = new Date().toISOString()
    const rows = await this.db.batch<RecordRow>(entries.map((entry) =>
      this.insertRecord({ ...entry.record, space_id: spaceId }, now, entry)))
    const records = rows.flatMap(({ results }) => results.map(toRecord))
    return { records, skipped: entries.length - records.length }
  }

  async update(id: string, expectedRevision: number, patch: z.infer<typeof recordPatch>, ownerEdit = false) {
    const current = await this.read(id)
    requireSpace(this.principal, current.space_id, true)
    if (current.connected_from) throw new VaultError('read_only', 'Edit this note in its connected source.')
    if (patch.path && patch.path !== current.path) requireNativePath(patch.path)
    if (current.revision !== expectedRevision) {
      if (expectedRevision < current.revision) {
        await recordRejectedRevision(this.db, current.space_id, id, expectedRevision, this.principal.id)
      }
      throw revisionConflict(current.revision)
    }
    const ownerApproval = ownerEdit && this.principal.role === 'owner' && current.status === 'approved'
    if (current.status !== 'active' && current.status !== 'proposed' && !ownerApproval) {
      throw new VaultError('protected_status', 'Create a proposal for the owner to review.')
    }
    const path = patch.path ?? current.path
    const markdown = patch.markdown ?? current.markdown
    const next = await this.db.prepare(`
      UPDATE records
      SET path = ?, title = ?, markdown = ?, sources = ?, tags = ?, review_metadata = ?, revision = revision + 1,
          updated_at = ?, writer_id = ?, linked_paths = ?
      WHERE id = ? AND space_id = ? AND revision = ?
        AND NOT EXISTS (SELECT 1 FROM records WHERE space_id = ? AND path = ? AND id <> ?)
      RETURNING *
    `).bind(path, patch.title ?? current.title, markdown,
      JSON.stringify(patch.sources ?? current.sources), JSON.stringify(patch.tags ?? current.tags),
      encodeReviewMetadata(patch.review ?? current.review), new Date().toISOString(), this.principal.id,
      JSON.stringify(linkedPaths(markdown, path)),
      id, current.space_id, expectedRevision, current.space_id, path, id).first<RecordRow>()
    if (!next) {
      const latest = await this.read(id)
      if (latest.revision !== expectedRevision) {
        await recordRejectedRevision(this.db, latest.space_id, id, expectedRevision, this.principal.id)
        throw revisionConflict(latest.revision)
      }
      throw new VaultError('path_taken', 'A record already uses this path in the space.')
    }
    return toRecord({ ...next, writer: this.principal.label })
  }

  async approve(id: string, expectedRevision: number) {
    const current = await this.read(id)
    requireSpace(this.principal, current.space_id, true)
    if (this.principal.role !== 'owner') throw new VaultError('owner_required', 'The owner must approve decisions.')
    if (current.revision !== expectedRevision) throw revisionConflict(current.revision)
    if (current.status !== 'proposed' || current.type !== 'decision') {
      throw new VaultError('protected_status', 'Choose a proposed decision to approve.')
    }
    const next = await this.db.prepare(`
      UPDATE records
      SET status = 'approved', revision = revision + 1, updated_at = ?, writer_id = ?
      WHERE id = ? AND space_id = ? AND revision = ? AND status = 'proposed'
      RETURNING *
    `).bind(new Date().toISOString(), this.principal.id, id, current.space_id, expectedRevision).first<RecordRow>()
    if (!next) throw revisionConflict((await this.read(id)).revision)
    return toRecord({ ...next, writer: this.principal.label })
  }
}
