import { recordId, VaultError } from './contracts'
import { json, readBody } from './http'
import { linkedPaths, localNotePath, notionLinkPath } from './markdown'
import {
  maxSourceNotes, maxSourceUpload, notionPageId, sourceRefresh,
  type SourceKind, type SourceRefresh, type StoredOrigin,
} from './source-contracts'
import { admitVaultRequest } from './usage'
import { hashToken, newConnectionKey, requireSpace, type Vault } from './vault'

type SourceRow = {
  id: string
  space_id: string
  kind: SourceKind
  label: string
  selected_pages: string
  writer_id: string
  token_hash: string
  expires_at: string
  revision: number
  status: 'pending' | 'ready' | 'partial' | 'error' | 'revoked' | 'disconnected'
  error_code: string | null
  last_attempt_at: string | null
  last_refreshed_at: string | null
  folder_identity: string | null
}

type MirrorRow = { id: string; externalId: string; path: string; origin: StoredOrigin }
type MirrorNote = { path: string; title: string; markdown: string; origin: StoredOrigin }

export type ListedSource = Pick<SourceRow,
  'id' | 'kind' | 'label' | 'status' | 'error_code' | 'expires_at' | 'last_attempt_at' | 'last_refreshed_at'> & {
  note_count: number
  selected_count: number
}

export class NoteSources {
  constructor(readonly vault: Vault) {
    if (vault.principal.role !== 'owner') throw new VaultError('owner_required', 'The owner manages note sources.')
  }

  async isProject(spaceId: string) {
    requireSpace(this.vault.principal, spaceId)
    return Boolean(await this.vault.db.prepare(`
      SELECT id FROM spaces WHERE id = ? AND vault_id = ? AND kind = 'project'
    `).bind(spaceId, this.vault.principal.vault_id).first())
  }

  async list(spaceId: string) {
    requireSpace(this.vault.principal, spaceId)
    const { results } = await this.vault.db.prepare(`
      SELECT s.id, s.kind, s.label, s.status, s.error_code, s.expires_at, s.last_attempt_at, s.last_refreshed_at,
             json_array_length(s.selected_pages) AS selected_count,
             (SELECT COUNT(*) FROM records r WHERE r.connected_source_id = s.id) AS note_count
      FROM note_sources s WHERE s.space_id = ?
      ORDER BY s.status = 'disconnected', s.label, s.id
    `).bind(spaceId).all<ListedSource>()
    return results
  }

  async create(spaceId: string, kind: SourceKind, label: string, selectedPages: string[]) {
    const { db, principal } = this.vault
    requireSpace(principal, spaceId, true)
    if (!await this.isProject(spaceId)) throw new VaultError('invalid_source', 'Choose a project for the note source.')
    const id = crypto.randomUUID()
    const { token, tokenHash, expiresAt } = await newConnectionKey('uas')
    await db.prepare(`
      INSERT INTO note_sources (id, space_id, kind, label, selected_pages, writer_id, token_hash, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(id, spaceId, kind, label, JSON.stringify(selectedPages), principal.id, tokenHash, expiresAt).run()
    return { id, token }
  }

  async replaceKey(spaceId: string, id: string) {
    requireSpace(this.vault.principal, spaceId, true)
    const { token, tokenHash, expiresAt } = await newConnectionKey('uas')
    const result = await this.vault.db.prepare(`
      UPDATE note_sources SET token_hash = ?, expires_at = ?
      WHERE id = ? AND space_id = ? AND status <> 'disconnected'
    `).bind(tokenHash, expiresAt, id, spaceId).run()
    if (!result.meta.changes) throw new VaultError('not_found', 'This source is unavailable.')
    return { id, token }
  }

  async disconnect(spaceId: string, id: string) {
    requireSpace(this.vault.principal, spaceId, true)
    const { db } = this.vault
    const [source] = await db.batch([
      db.prepare(`
        UPDATE note_sources SET status = 'disconnected', revision = revision + 1, last_attempt_at = ?,
          selected_pages = '[]', folder_identity = NULL, error_code = NULL
        WHERE id = ? AND space_id = ? AND status <> 'disconnected'
      `).bind(new Date().toISOString(), id, spaceId),
      db.prepare(`
        DELETE FROM records WHERE connected_source_id = ?1 AND space_id = ?2
          AND EXISTS (SELECT 1 FROM note_sources WHERE id = ?1 AND space_id = ?2 AND status = 'disconnected')
      `).bind(id, spaceId),
    ])
    if (!source?.meta.changes) throw new VaultError('not_found', 'This source is unavailable.')
  }
}

async function mirrors(db: D1Database, source: SourceRow) {
  const { results } = await db.prepare(`
    SELECT id, path, connected_note_id, connected_origin
    FROM records WHERE connected_source_id = ? AND space_id = ?
  `).bind(source.id, source.space_id).all<{ id: string; path: string; connected_note_id: string; connected_origin: string }>()
  return results.map(({ id, path, connected_note_id, connected_origin }): MirrorRow =>
    ({ id, path, externalId: connected_note_id, origin: JSON.parse(connected_origin) as StoredOrigin }))
}

function mirrorNotes(source: SourceRow, refresh: Extract<SourceRefresh, { result: SourceKind }>, current: MirrorRow[]) {
  const previous = new Map(current.map((note) => [note.externalId, note.origin]))
  const selected = new Set(JSON.parse(source.selected_pages) as string[])
  const ids = new Set<string>()
  const paths = new Set<string>()
  const prefix = 'connected/' + source.id + '/'
  return refresh.notes.map((note): MirrorNote => {
    const id = note.id.toLowerCase()
    const origin: StoredOrigin = {
      source_id: source.id, kind: source.kind, label: source.label, upstream_id: id,
      upstream_updated_at: note.upstream_updated_at,
    }
    let path = id + '.md'
    if ('url' in note) {
      if (!selected.has(id) || notionPageId(note.url) !== id) {
        throw new VaultError('invalid_source', 'The Notion snapshot contains a page outside the selection.')
      }
      origin.url = note.url
    } else {
      const old = previous.get(id)
      const earlierPaths = [...old?.previous_paths ?? [], ...(old?.path && old.path !== note.path ? [old.path] : [])]
      path = note.path
      Object.assign(origin, {
        path, aliases: note.aliases, tags: note.tags, digest: note.digest, file_identity: note.file_identity,
        previous_paths: [...new Set(earlierPaths)].filter((earlier) => earlier !== path).slice(-20),
      })
    }
    if (ids.has(id) || paths.has(path.toLowerCase())) {
      throw new VaultError('invalid_source', 'The snapshot contains duplicate note identities or paths.')
    }
    ids.add(id)
    paths.add(path.toLowerCase())
    return { path: prefix + path, title: note.title, markdown: note.markdown, origin }
  })
}

function obsidianLinks(notes: MirrorNote[]) {
  const current = new Map<string, string>()
  const previous = new Map<string, Set<string>>()
  const names = new Map<string, Set<string>>()
  function add(index: Map<string, Set<string>>, key: string, path: string) {
    const lower = key.toLowerCase()
    const paths = index.get(lower) ?? new Set<string>()
    paths.add(path)
    index.set(lower, paths)
  }
  for (const { path, origin } of notes) {
    if (!origin.path) continue
    current.set(origin.path.toLowerCase(), path)
    for (const alias of origin.aliases ?? []) add(names, alias.replace(/\.md$/i, ''), path)
    for (const earlier of [origin.path, ...origin.previous_paths ?? []]) {
      const name = earlier.split('/').at(-1) ?? ''
      add(names, name.replace(/\.md$/i, ''), path)
      if (earlier !== origin.path) add(previous, earlier, path)
    }
  }
  return (href: string, wiki: boolean, from: string, prefix: string) => {
    const target = href.split(/[?#]/, 1)[0]?.trim() ?? ''
    if (!target || (!wiki && /\.[^/.]+$/.test(target) && !/\.md$/i.test(target))) return undefined
    const relative = localNotePath(href, from, false, true)
    const root = wiki ? localNotePath(href, from, true) : undefined
    const candidates = wiki && target.includes('/') ? [root, relative] : [relative, root]
    for (const candidate of candidates) {
      if (!candidate) continue
      const direct = current.get(candidate.toLowerCase())
      if (direct) return direct
    }
    for (const candidate of candidates) {
      if (!candidate) continue
      const earlier = previous.get(candidate.toLowerCase())
      if (earlier?.size === 1) return [...earlier][0]
    }
    if (wiki && !target.includes('/')) {
      const shorthand = names.get(target.toLowerCase().replace(/\.md$/i, ''))
      if (shorthand?.size === 1) return [...shorthand][0]
    }
    const unresolved = wiki ? root ?? relative : relative
    return unresolved ? prefix + unresolved : undefined
  }
}

async function updateSource(db: D1Database, source: SourceRow, input: SourceRefresh) {
  if (source.revision !== input.revision) throw new VaultError('revision_conflict', 'Refresh this source again.')
  if (input.result !== 'error' && input.result !== source.kind && !(source.kind === 'notion' && input.result === 'revoked')) {
    throw new VaultError('invalid_source', 'This snapshot belongs to another source type.')
  }
  const folder = input.result === 'obsidian' ? input.folder_identity : source.folder_identity
  if (source.folder_identity && source.folder_identity !== folder) {
    throw new VaultError('invalid_source', 'Use the original selected folder or connect a new source.')
  }
  const now = new Date().toISOString()
  const attempt = crypto.randomUUID()
  const snapshots = input.result === 'notion' || input.result === 'obsidian'
  const current = snapshots ? await mirrors(db, source) : []
  const notes = snapshots ? mirrorNotes(source, input, current) : []
  const notionIds = new Set(JSON.parse(source.selected_pages) as string[])
  const withdrawn = input.result === 'error' ? input.withdrawn_pages.map((id) => id.toLowerCase()) : []
  if (withdrawn.some((id) => !notionIds.has(id))) {
    throw new VaultError('invalid_source', 'The snapshot contains a withdrawal outside the Notion selection.')
  }
  const status = snapshots ? input.result === 'notion' && notes.length < notionIds.size ? 'partial' : 'ready' : input.result
  const guard = 'EXISTS (SELECT 1 FROM note_sources WHERE id = ? AND attempt_id = ?)'
  const statements = [db.prepare(`
    UPDATE note_sources SET revision = revision + 1, status = ?, error_code = ?, last_attempt_at = ?,
      last_refreshed_at = ?, folder_identity = ?, attempt_id = ?
    WHERE id = ? AND revision = ? AND token_hash = ? AND expires_at > ? AND status <> 'disconnected'
  `).bind(status, input.result === 'error' ? input.error_code : null, now,
    snapshots || input.result === 'revoked' ? now : source.last_refreshed_at, folder, attempt,
    source.id, input.revision, source.token_hash, now)]
  if (snapshots || input.result === 'revoked') {
    statements.push(db.prepare(`
      DELETE FROM records WHERE connected_source_id = ? AND space_id = ? AND ${guard}
        AND connected_note_id NOT IN (SELECT value FROM json_each(?))
    `).bind(source.id, source.space_id, source.id, attempt, JSON.stringify(notes.map(({ origin }) => origin.upstream_id))))
  }
  if (withdrawn.length) {
    statements.push(db.prepare(`
      DELETE FROM records WHERE connected_source_id = ? AND space_id = ? AND ${guard}
        AND connected_note_id IN (SELECT value FROM json_each(?))
    `).bind(source.id, source.space_id, source.id, attempt, JSON.stringify(withdrawn)))
  }
  const previous = new Map(current.map((note) => [note.externalId, note]))
  for (const note of notes) {
    const old = previous.get(note.origin.upstream_id)
    if (old && old.path !== note.path) {
      statements.push(db.prepare(`
        UPDATE records SET path = ? WHERE id = ? AND connected_source_id = ? AND ${guard}
      `).bind('connected/' + source.id + '/' + attempt + '/' + old.id + '.md', old.id, source.id, source.id, attempt))
    }
  }
  const resolveObsidian = obsidianLinks(notes)
  const prefix = 'connected/' + source.id + '/'
  for (const note of notes) {
    const { origin } = note
    const old = previous.get(origin.upstream_id)
    const paths = linkedPaths(note.markdown, note.path, (href, wiki) => {
      const notionPath = notionLinkPath(href)
      if (notionPath) return notionPageId(notionPath) === origin.upstream_id ? undefined : notionPath
      if (origin.path) return resolveObsidian(href, wiki, origin.path, prefix)
      return localNotePath(href, note.path, wiki)
    }, origin.kind === 'notion')
    const refs = origin.url ? [{ label: 'Notion', url: origin.url }] : []
    statements.push(db.prepare(`
      INSERT INTO records (id, space_id, path, title, type, status, markdown, sources, revision, created_at, updated_at,
                          writer_id, linked_paths, connected_source_id, connected_note_id, connected_origin)
      SELECT ?, ?, ?, ?, 'note', 'active', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?
      WHERE ${guard}
      ON CONFLICT (id) DO UPDATE SET path = excluded.path, title = excluded.title, markdown = excluded.markdown,
        sources = excluded.sources, revision = records.revision + 1, updated_at = excluded.updated_at,
        linked_paths = excluded.linked_paths, connected_origin = excluded.connected_origin
      WHERE records.connected_source_id = excluded.connected_source_id
        AND (records.path <> excluded.path COLLATE BINARY OR records.title <> excluded.title
          OR records.markdown <> excluded.markdown OR records.linked_paths <> excluded.linked_paths
          OR records.connected_origin <> excluded.connected_origin)
    `).bind(old?.id ?? crypto.randomUUID(), source.space_id, note.path, note.title, note.markdown, JSON.stringify(refs),
      now, now, source.writer_id, JSON.stringify(paths.filter((path) => path.toLowerCase() !== note.path.toLowerCase())),
      source.id, origin.upstream_id, JSON.stringify(origin), source.id, attempt))
  }
  const [claimed] = await db.batch(statements)
  if (!claimed?.meta.changes) throw new VaultError('revision_conflict', 'Refresh this source with the current key.')
  return { status, notes: input.result === 'error' ? undefined : notes.length }
}

export async function sourceRequest(request: Request, db: D1Database, path: string) {
  const result = recordId.safeParse(path.slice('/sources/'.length))
  if (!result.success) return json({ code: 'not_found' }, 404)
  if (request.method !== 'GET' && request.method !== 'POST') {
    return json({ code: 'method_not_allowed' }, 405, new Headers({ Allow: 'GET, POST' }))
  }
  const token = request.headers.get('Authorization')?.match(/^Bearer (uas_[A-Za-z0-9_-]{43})$/i)?.[1]
  const source = token && await db.prepare(`
    SELECT n.*, s.vault_id FROM note_sources n JOIN spaces s ON s.id = n.space_id
    WHERE n.id = ? AND n.token_hash = ? AND n.expires_at > ? AND n.status <> 'disconnected'
  `).bind(result.data, await hashToken(token), new Date().toISOString()).first<SourceRow & { vault_id: string }>()
  if (!source) return json({ code: 'unauthenticated' }, 401, new Headers({ 'WWW-Authenticate': 'Bearer' }))
  if (!(await admitVaultRequest(db, source.vault_id, request.method === 'POST' ? 'sync' : 'general'))) {
    return json({ code: 'request_limit' }, 429, new Headers({ 'Retry-After': '60' }))
  }
  if (request.method === 'GET') {
    const current = source.kind === 'obsidian' ? await mirrors(db, source) : []
    return json({
      kind: source.kind, revision: source.revision, pages: JSON.parse(source.selected_pages) as string[],
      limits: { notes: maxSourceNotes, markdown: 24_000, payload: maxSourceUpload },
      folder_identity: source.folder_identity,
      files: current.map(({ externalId, origin }) => ({
        id: externalId, path: origin.path, digest: origin.digest, file_identity: origin.file_identity,
      })),
    })
  }
  const input = sourceRefresh.parse(JSON.parse(await readBody(request, maxSourceUpload)) as unknown)
  return json(await updateSource(db, source, input))
}
