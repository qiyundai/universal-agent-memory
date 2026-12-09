import { z } from 'zod'
import { recordId, recordPath, VaultError } from './contracts'
import type { createRecord, recordPatch, sourceReference } from './contracts'
import { relatedRecords } from './graph'
import type { ImportOrigin, ImportPreview, ReviewedImport } from './imports'
import { linkedPaths } from './markdown'

type Connection = {
  id: string
  vault_id: string
  label: string
  role: 'agent' | 'owner'
}

type SpaceGrant = {
  id: string
  title: string
  access: 'read' | 'write'
}

export type Principal = Connection & { spaces: SpaceGrant[]; personalSpaceId: string | null }

export const oauthScopes = ['mcp:read', 'mcp:write', 'offline_access'] as const
export const personalSpaceTitle = 'Personal'
const [oauthRead, oauthWrite] = oauthScopes
const oauthOwnerEmail = z.email().max(254)

const oauthGrant = z.object({
  connectionId: recordId,
  ownerId: recordId,
  ownerEmail: oauthOwnerEmail,
  vaultId: recordId,
  spaceId: recordId,
})

export type OAuthGrant = z.infer<typeof oauthGrant>

type RecordRow = {
  id: string
  space_id: string
  path: string
  title: string
  type: string
  status: string
  markdown: string
  sources: string
  revision: number
  created_at: string
  updated_at: string
  writer_id: string
  writer?: string
  linked_paths?: string
  import_fingerprint?: string | null
  import_origin?: string | null
}

type SourceReference = z.infer<typeof sourceReference>

export async function hashToken(token: string): Promise<string> {
  const encoded = new TextEncoder().encode(token)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoded))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function authenticate(db: D1Database, authorization: string | null): Promise<Principal | null> {
  const token = authorization?.match(/^Bearer (uam_[a-zA-Z0-9_-]{43})$/i)?.[1]
  if (!token) return null
  const connection = await db.prepare(`
    SELECT id, vault_id, label, role
    FROM connections
    WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?
  `).bind(await hashToken(token), new Date().toISOString()).first<Connection>()
  if (!connection) return null
  return grantSpaces(db, connection)
}

export async function authenticateOwner(db: D1Database, email: string): Promise<Principal | null> {
  const connection = await db.prepare(`
    SELECT c.id, c.vault_id, c.label, c.role
    FROM vaults v JOIN connections c ON c.vault_id = v.id
    WHERE lower(v.owner_email) = ? AND c.role = 'owner' AND c.revoked_at IS NULL
    ORDER BY c.id LIMIT 1
  `).bind(email.trim().toLowerCase()).first<Connection>()
  if (!connection) return null
  return grantSpaces(db, connection)
}

export function signupLimit(value: string | undefined): number | null {
  if (value === undefined) return null
  return /^\d{1,4}$/.test(value) ? Number(value) : 0
}

export async function canSignInWithEmail(db: D1Database, address: string): Promise<boolean> {
  const email = oauthOwnerEmail.safeParse(address.trim().toLowerCase())
  if (!email.success) return false
  const available = await db.prepare(`
    SELECT 1 WHERE EXISTS (
      SELECT 1 FROM vaults v JOIN connections c ON c.vault_id = v.id
      WHERE lower(v.owner_email) = ? AND c.role = 'owner' AND c.revoked_at IS NULL
    ) OR (
      NOT EXISTS (SELECT 1 FROM vaults WHERE lower(trim(owner_email)) = ?)
      AND EXISTS (
        SELECT 1 FROM signup_invites WHERE email = ? AND redeemed_at IS NULL AND julianday(expires_at) > julianday(?)
      )
    )
  `).bind(email.data, email.data, email.data, new Date().toISOString()).first()
  return available !== null
}

export async function provisionOAuthOwner(db: D1Database, ownerEmail: string, limit: number | null = null,
  requireInvite = false): Promise<{ owner: Principal; projectId: string } | null> {
  const email = oauthOwnerEmail.safeParse(ownerEmail.trim().toLowerCase())
  if (!email.success || limit === 0) return null
  const vaultId = crypto.randomUUID()
  const spaceId = crypto.randomUUID()
  const ownerId = crypto.randomUUID()
  const now = new Date().toISOString()
  const inviteFilter = requireInvite ? `AND EXISTS (
    SELECT 1 FROM signup_invites WHERE email = ? AND redeemed_at IS NULL AND julianday(expires_at) > julianday(?)
  )` : ''
  const inviteBindings = requireInvite ? [email.data, now] : []
  const statements = [
    db.prepare(`
      INSERT INTO vaults (id, owner_email)
      SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM vaults WHERE lower(trim(owner_email)) = ?)
        AND (? IS NULL OR (SELECT COUNT(*) FROM vaults) < ?)
        ${inviteFilter}
      ON CONFLICT (owner_email) DO NOTHING
    `).bind(vaultId, email.data, email.data, limit, limit, ...inviteBindings),
    db.prepare(`
      INSERT INTO spaces (id, vault_id, title, is_personal)
      SELECT ?, id, ?, 1 FROM vaults WHERE id = ?
    `).bind(spaceId, personalSpaceTitle, vaultId),
    db.prepare(`
      INSERT INTO connections (id, vault_id, label, role, token_hash, expires_at)
      SELECT ?, id, 'Vault owner', 'owner', ?, ? FROM vaults WHERE id = ?
    `).bind(ownerId, `oauth-owner:${ownerId}`, now, vaultId),
    db.prepare(`
      INSERT INTO connection_spaces (vault_id, connection_id, space_id, access)
      SELECT vault_id, id, ?, 'write' FROM connections WHERE id = ? AND vault_id = ?
    `).bind(spaceId, ownerId, vaultId),
  ]
  if (requireInvite) {
    statements.push(db.prepare(`
      UPDATE signup_invites SET redeemed_at = ? WHERE email = ?
        AND EXISTS (SELECT 1 FROM vaults WHERE id = ? AND owner_email = ?)
    `).bind(now, email.data, vaultId, email.data))
  }
  const [created] = await db.batch(statements)
  if (created?.meta.changes !== 1) return null
  const owner = await authenticateOwner(db, email.data)
  return owner?.id === ownerId ? { owner, projectId: spaceId } : null
}

export async function createOAuthConnection(db: D1Database, owner: Principal, ownerEmail: string,
  spaceId: string, label: string, access: 'read' | 'write'): Promise<OAuthGrant> {
  if (owner.role !== 'owner') throw new VaultError('owner_required', 'The vault owner must approve the connection.')
  requireSpace(owner, spaceId, access === 'write')
  const grant = oauthGrant.parse({
    connectionId: crypto.randomUUID(), ownerId: owner.id, ownerEmail: ownerEmail.trim().toLowerCase(),
    vaultId: owner.vault_id, spaceId,
  })
  const clientLabel = label.trim().replace(/\s+/g, ' ').slice(0, 72) || 'MCP client'
  const expires = new Date(Date.now() + 30 * 86_400_000).toISOString()
  const [connection, space] = await db.batch([
    db.prepare(`
      INSERT INTO connections (id, vault_id, label, role, token_hash, expires_at)
      SELECT ?, c.vault_id, ?, 'agent', ?, ?
      FROM connections c
      JOIN vaults v ON v.id = c.vault_id
      JOIN connection_spaces cs ON cs.connection_id = c.id AND cs.vault_id = c.vault_id
      WHERE c.id = ? AND c.vault_id = ? AND c.role = 'owner' AND c.revoked_at IS NULL
        AND lower(v.owner_email) = ? AND cs.space_id = ? AND (? = 'read' OR cs.access = 'write')
    `).bind(grant.connectionId, `OAuth · ${clientLabel}`, `oauth:${grant.connectionId}`, expires,
      grant.ownerId, grant.vaultId, grant.ownerEmail, grant.spaceId, access),
    db.prepare(`
      INSERT INTO connection_spaces (vault_id, connection_id, space_id, access)
      SELECT vault_id, id, ?, ? FROM connections WHERE id = ? AND token_hash = 'oauth:' || id
    `).bind(grant.spaceId, access, grant.connectionId),
  ])
  if (connection?.meta.changes !== 1 || space?.meta.changes !== 1) {
    throw new VaultError('not_found', 'The selected memory space is unavailable for connection.')
  }
  return grant
}

export async function authenticateOAuthConnection(db: D1Database, props: unknown,
  scopes: readonly string[]): Promise<Principal | null> {
  const parsed = oauthGrant.safeParse(props)
  const canWrite = scopes.includes(oauthWrite)
  if (!parsed.success || (!canWrite && !scopes.includes(oauthRead))) return null
  const grant = parsed.data
  const row = await db.prepare(`
    SELECT c.id, c.vault_id, c.label, c.role, s.id AS space_id, s.title,
      CASE WHEN cs.access = 'write' AND os.access = 'write' THEN 'write' ELSE 'read' END AS access
    FROM connections c
    JOIN vaults v ON v.id = c.vault_id
    JOIN connections o ON o.vault_id = c.vault_id AND o.id = ? AND o.role = 'owner' AND o.revoked_at IS NULL
    JOIN connection_spaces cs ON cs.connection_id = c.id AND cs.vault_id = c.vault_id
    JOIN connection_spaces os ON os.connection_id = o.id AND os.vault_id = o.vault_id AND os.space_id = cs.space_id
    JOIN spaces s ON s.id = cs.space_id AND s.vault_id = cs.vault_id
    WHERE c.id = ? AND c.vault_id = ? AND c.role = 'agent' AND c.token_hash = 'oauth:' || c.id
      AND c.revoked_at IS NULL AND c.expires_at > ? AND lower(v.owner_email) = ? AND s.id = ?
  `).bind(grant.ownerId, grant.connectionId, grant.vaultId, new Date().toISOString(), grant.ownerEmail, grant.spaceId)
    .first<Connection & { space_id: string; title: string; access: SpaceGrant['access'] }>()
  if (!row) return null
  const { space_id: id, title, access, ...connection } = row
  return { ...connection, spaces: [{ id, title, access: canWrite ? access : 'read' }], personalSpaceId: null }
}

export async function revokeOAuthConnection(db: D1Database, grant: OAuthGrant): Promise<void> {
  await db.prepare(`
    UPDATE connections SET revoked_at = ?
    WHERE id = ? AND vault_id = ? AND role = 'agent' AND token_hash = 'oauth:' || id AND revoked_at IS NULL
  `).bind(new Date().toISOString(), grant.connectionId, grant.vaultId).run()
}

async function grantSpaces(db: D1Database, connection: Connection): Promise<Principal> {
  const { results: grants } = await db.prepare(`
    SELECT s.id, s.title, cs.access, s.is_personal
    FROM connection_spaces cs
    JOIN spaces s ON s.id = cs.space_id AND s.vault_id = cs.vault_id
    WHERE cs.connection_id = ? AND cs.vault_id = ?
    ORDER BY s.title, s.id
  `).bind(connection.id, connection.vault_id).all<SpaceGrant & { is_personal: number }>()
  const spaces = grants.map(({ id, title, access }) => ({ id, title, access }))
  const personalSpaceId = connection.role === 'owner' ? grants.find((space) => space.is_personal === 1)?.id ?? null : null
  return { ...connection, spaces, personalSpaceId }
}

export function requireSpace(principal: Principal, spaceId: string, write = false): void {
  const space = principal.spaces.find(({ id }) => id === spaceId)
  if (!space) throw new VaultError('not_found', 'Space or record unavailable.')
  if (write && space.access !== 'write') {
    throw new VaultError('read_only', 'This connection has read-only access to the space.')
  }
}

function toRecord(row: RecordRow) {
  const { sources, linked_paths: _linkedPaths, import_fingerprint: _importFingerprint, import_origin, ...rest } = row
  return { ...rest, sources: JSON.parse(sources) as SourceReference[],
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

  async listFiles(spaceId: string, after: string | null, limit: number) {
    requireSpace(this.principal, spaceId)
    const { results } = await this.db.prepare(`
      SELECT id, path, title, revision FROM records
      WHERE space_id = ? AND status NOT IN ('archived', 'superseded')
        AND (? IS NULL OR path COLLATE NOCASE > ?)
      ORDER BY path COLLATE NOCASE
      LIMIT ?
    `).bind(spaceId, after, after, limit + 1).all<Pick<RecordRow, 'id' | 'path' | 'title' | 'revision'>>()
    const files = results.slice(0, limit)
    return { files, next_after: results.length > limit ? files.at(-1)?.path ?? null : null }
  }

  async readFile(spaceId: string, path: string) {
    requireSpace(this.principal, spaceId)
    const file = await this.db.prepare(`
      SELECT id, revision FROM records
      WHERE space_id = ? AND path = ? COLLATE NOCASE AND status NOT IN ('archived', 'superseded')
    `).bind(spaceId, recordPath.parse(path)).first<Pick<RecordRow, 'id' | 'revision'>>()
    if (!file) throw new VaultError('not_found', 'Space or record unavailable.')
    return this.read(file.id, file.revision)
  }

  async search(spaceId: string, query: string, limit: number, includeRelated = true) {
    requireSpace(this.principal, spaceId)
    const terms = (query.match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 12)
    if (!terms.length) {
      const { results } = await this.db.prepare(`
        SELECT id, path, title, type, status, revision, updated_at, substr(markdown, 1, 240) AS excerpt
        FROM records
        WHERE space_id = ? AND status NOT IN ('archived', 'superseded')
        ORDER BY updated_at DESC, id
        LIMIT ?
      `).bind(spaceId, limit).all()
      return { records: results, related: [] }
    }
    const match = `space_id:"${spaceId}" AND {title path markdown}:(${terms.map((term) => `"${term}"`).join(' AND ')})`
    const { results } = await this.db.prepare(`
      SELECT r.id, r.path, r.title, r.type, r.status, r.revision, r.updated_at,
             snippet(memory_fts, 3, '', '', ' … ', 24) AS excerpt
      FROM memory_fts
      JOIN records r ON r.rowid = memory_fts.rowid
      WHERE memory_fts MATCH ? AND r.space_id = ? AND r.status NOT IN ('archived', 'superseded')
      ORDER BY (lower(r.title) = lower(?)) DESC, r.updated_at DESC, r.id
      LIMIT ?
    `).bind(match, spaceId, query, limit).all<{ id: string }>()
    const related = includeRelated
      ? await relatedRecords(this.db, spaceId, results.slice(0, 5).map((record) => record.id))
      : []
    return { records: results, related }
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
             v.revision, r.created_at, v.committed_at AS updated_at, v.writer_id, c.label AS writer, r.import_origin
      FROM revisions v
      JOIN records r ON r.id = v.record_id
      JOIN connections c ON c.id = v.writer_id
      WHERE v.record_id = ? AND v.revision = ? AND r.space_id IN (SELECT value FROM json_each(?))
    `).bind(id, revision, spaces).first<RecordRow>()
    if (!historical) throw new VaultError('not_found', 'Revision unavailable.')
    return toRecord(historical)
  }

  private insertRecord(input: z.infer<typeof createRecord>, now: string, imported?: ReviewedImport) {
    return this.db.prepare(`
      INSERT INTO records (id, space_id, path, title, type, status, markdown, sources,
                           revision, created_at, updated_at, writer_id, linked_paths, import_fingerprint, import_origin)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?
      ${imported ? `WHERE NOT EXISTS (SELECT 1 FROM records r WHERE r.space_id = ? AND ${importMatch})` : ''}
      ON CONFLICT DO NOTHING
      RETURNING *
    `).bind(crypto.randomUUID(), input.space_id, input.path, input.title, input.type,
      input.type === 'decision' ? 'proposed' : 'active', input.markdown, JSON.stringify(input.sources),
      now, now, this.principal.id, JSON.stringify(linkedPaths(input.markdown, input.path)),
      imported?.fingerprint ?? null, imported ? JSON.stringify({ ...imported.origin, imported_at: now }) : null,
      ...(imported ? [input.space_id, imported.fingerprint, comparableMarkdown(input.markdown)] : []))
  }

  async create(input: z.infer<typeof createRecord>) {
    requireSpace(this.principal, input.space_id, true)
    const row = await this.insertRecord(input, new Date().toISOString()).first<RecordRow>()
    if (!row) throw new VaultError('path_taken', 'A record already uses this path in the space.')
    return toRecord({ ...row, writer: this.principal.label })
  }

  private requireImportSpace(space: string) {
    if (this.principal.role !== 'owner') throw new VaultError('owner_required', 'The owner reviews each import.')
    requireSpace(this.principal, space, true)
  }

  async importMatches(space: string, entries: ImportPreview[]) {
    this.requireImportSpace(space)
    const rows = await this.db.batch<{ id: string; title: string }>(entries.map((entry) => this.db.prepare(`
      SELECT r.id, r.title FROM records r WHERE r.space_id = ? AND ${importMatch}
      ORDER BY r.created_at, r.id LIMIT 1
    `).bind(space, entry.fingerprint, comparableMarkdown(entry.markdown))))
    return rows.map(({ results }) => results[0])
  }

  async importRecords(space: string, entries: ReviewedImport[]) {
    this.requireImportSpace(space)
    const now = new Date().toISOString()
    const rows = await this.db.batch<RecordRow>(entries.map((entry) =>
      this.insertRecord({ ...entry.record, space_id: space }, now, entry)))
    const records = rows.flatMap(({ results }) => results.map(toRecord))
    return { records, skipped: entries.length - records.length }
  }

  async update(id: string, expectedRevision: number, patch: z.infer<typeof recordPatch>, ownerEdit = false) {
    const current = await this.read(id)
    requireSpace(this.principal, current.space_id, true)
    if (current.revision !== expectedRevision) throw revisionConflict(current.revision)
    const ownerApproval = ownerEdit && this.principal.role === 'owner' && current.status === 'approved'
    if (current.status !== 'active' && current.status !== 'proposed' && !ownerApproval) {
      throw new VaultError('protected_status', 'Create a proposal for the owner to review.')
    }
    const path = patch.path ?? current.path
    const markdown = patch.markdown ?? current.markdown
    const next = await this.db.prepare(`
      UPDATE records
      SET path = ?, title = ?, markdown = ?, sources = ?, revision = revision + 1,
          updated_at = ?, writer_id = ?, linked_paths = ?
      WHERE id = ? AND space_id = ? AND revision = ?
        AND NOT EXISTS (SELECT 1 FROM records WHERE space_id = ? AND path = ? AND id <> ?)
      RETURNING *
    `).bind(path, patch.title ?? current.title, markdown,
      JSON.stringify(patch.sources ?? current.sources), new Date().toISOString(), this.principal.id,
      JSON.stringify(linkedPaths(markdown, path)),
      id, current.space_id, expectedRevision, current.space_id, path, id).first<RecordRow>()
    if (!next) {
      const latest = await this.read(id)
      if (latest.revision !== expectedRevision) throw revisionConflict(latest.revision)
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
