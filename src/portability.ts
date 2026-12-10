import { Zip, ZipPassThrough } from 'fflate'
import { z } from 'zod'
import { recordId, VaultError } from './contracts'
import { budgetLimit, managedFree, reserveHostedUsage, type HostedUsageEnvironment } from './hosted-usage'
import { readBody, readBytes } from './http'
import { linkedPaths } from './markdown'
import { archiveLimit, portableDigest, portableFormat, preparePortableFiles, unpackPortableImport } from './portable-files'
import type { PortableAsset, PortableFormat, PortableNote } from './portable-files'
import { needsPortableTar, streamPortableTar, type ArchiveEntry } from './portable-tar'
import { requireSpace, requireSpaceManager, spaceActor, type Vault } from './vault'

type AttachmentPool = Pick<HostedUsageEnvironment, 'UAM_FREE_VAULT_LIMIT'> & {
  UAM_FREE_ATTACHMENT_POOL_BYTES?: string
  UAM_FREE_ATTACHMENT_POOL_OBJECTS?: string
  UAM_FREE_R2_PUTS_PER_MONTH?: string
  UAM_FREE_R2_READS_PER_MONTH?: string
}

export type PortabilityEnv = AttachmentPool & { PORTABILITY_BUCKET?: R2Bucket }
type ImportJob = { id: string; space_id: string; actor_id: string; format: PortableFormat;
  status: 'staging' | 'ready' | 'complete' | 'expired'; diagnostics: string }
type ImportEntry = { id: string; path: string; title: string; markdown: string; source_path: string; conflict: number }
type AssetEntry = { path: string; object_key: string; display_name: string; content_hash: string; byte_size: number }
type ExportNote = { id: string; path: string; title: string; type: string; status: string; markdown: string;
  revision: number; created_at: string; updated_at: string; writer: string; sources: string; import_origin: string | null }

const encoder = new TextEncoder()
const stagingLifetime = 24 * 60 * 60 * 1000
const maxPendingImports = 5
const defaultPoolObjects = 10_000
const pageSize = 50
const activeWriter = `(NOT EXISTS (SELECT 1 FROM spaces s JOIN teams t ON t.id = s.vault_id WHERE s.id = ?1)
  OR EXISTS (SELECT 1 FROM effective_team_writers w WHERE w.space_id = ?1 AND w.actor_id = ?2))`

function invalid(message: string) {
  return new VaultError('invalid_import', message)
}

function expiry() {
  return new Date(Date.now() + stagingLifetime).toISOString()
}

export function portabilityAvailable(env: PortabilityEnv): env is { PORTABILITY_BUCKET: R2Bucket } {
  return Boolean(env.PORTABILITY_BUCKET)
}

async function fileInputs(request: Request) {
  const contentType = request.headers.get('Content-Type') ?? ''
  if (!/^multipart\/form-data(?:\s*;|$)/i.test(contentType)) throw invalid('Submit the archive from the import page.')
  const bytes = await readBytes(request, archiveLimit + 384 * 1024)
  try {
    return await new Response(bytes, { headers: { 'Content-Type': contentType } }).formData()
  } catch {
    throw invalid('The upload could not be read. Choose the files again.')
  }
}

export async function readPortableUpload(request: Request) {
  const form = await fileInputs(request)
  const space = recordId.parse(form.get('space'))
  const format = portableFormat.parse(form.get('format'))
  const archive = form.get('archive')
  const folder = form.getAll('folder').filter((file): file is File => file instanceof File && Boolean(file.name))
  if (archive instanceof File && archive.size && !folder.length) {
    return { space, format, files: unpackPortableImport(new Uint8Array(await archive.arrayBuffer()), format) }
  }
  if (folder.length && !(archive instanceof File && archive.size)) {
    const paths = z.array(z.string().min(1).max(1024)).max(2000).safeParse(
      form.getAll('folder_path'))
    const prefix = paths.success ? (paths.data[0] ?? '').split('/')[0] : ''
    if (paths.success && paths.data.length === folder.length && prefix && paths.data.every((path) => path.startsWith(`${prefix}/`))) {
      const files = await Promise.all(folder.map(async (file, index) => ({
        path: (paths.data[index] ?? '').slice(prefix.length + 1), bytes: new Uint8Array(await file.arrayBuffer()),
      })))
      return { space, format, files }
    }
    throw invalid('Choose a ZIP archive if your browser cannot upload folders with their paths.')
  }
  throw invalid('Choose one ZIP archive or one folder to import.')
}

export async function readPortableSelection(request: Request) {
  const fields = new URLSearchParams(await readBody(request, 96 * 1024))
  return {
    space: recordId.parse(fields.get('space')),
    id: recordId.parse(fields.get('import_id')),
    selected: [...new Set(z.array(recordId).max(2000).parse(fields.getAll('entry')))],
  }
}

export async function cleanupPortableImports(db: D1Database, bucket: R2Bucket) {
  const now = new Date().toISOString()
  await db.prepare(`UPDATE portability_imports SET status = 'expired' WHERE id IN (
    SELECT i.id FROM portability_imports i WHERE i.expires_at <= ? AND (
      i.status = 'ready' OR (i.status = 'staging' AND NOT EXISTS (
        SELECT 1 FROM portability_assets a WHERE a.import_id = i.id
      ))
    ) LIMIT 20
  )`).bind(now).run()
  const { results } = await db.prepare(`SELECT a.object_key FROM portability_assets a
    JOIN portability_imports i ON i.id = a.import_id
    WHERE a.published = 0 AND i.status IN ('expired', 'complete') LIMIT 100`).all<{ object_key: string }>()
  if (results.length) {
    await bucket.delete(results.map((row) => row.object_key))
    await db.prepare('DELETE FROM portability_assets WHERE published = 0 AND object_key IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(results.map((row) => row.object_key))).run()
  }
  await db.prepare(`DELETE FROM portability_import_entries WHERE import_id IN (
    SELECT i.id FROM portability_imports i WHERE i.status IN ('expired', 'complete') AND i.expires_at <= ?
    AND EXISTS (SELECT 1 FROM portability_import_entries e WHERE e.import_id = i.id) LIMIT 20
  )`).bind(now).run()
  await db.prepare(`UPDATE portability_imports SET diagnostics = '[]' WHERE id IN (
    SELECT id FROM portability_imports WHERE status = 'complete' AND expires_at <= ? AND diagnostics <> '[]' LIMIT 20
  )`).bind(now).run()
  await db.prepare(`DELETE FROM portability_imports WHERE id IN (
    SELECT i.id FROM portability_imports i WHERE i.status IN ('expired', 'complete') AND i.expires_at <= ?
    AND NOT EXISTS (SELECT 1 FROM portability_assets a WHERE a.import_id = i.id) LIMIT 20
  )`).bind(now).run()
}

export class PortableVault {
  constructor(readonly vault: Vault, readonly bucket: R2Bucket, readonly pool: AttachmentPool = {}) {}

  private async job(space: string, id: string) {
    requireSpace(this.vault.principal, space, true)
    const actor = spaceActor(this.vault.principal, space)
    const job = await this.vault.db.prepare(`SELECT id, space_id, actor_id, format, status, diagnostics FROM portability_imports
      WHERE space_id = ? AND id = ? AND actor_id = ? AND expires_at > ? AND status IN ('ready', 'complete')`)
      .bind(space, id, actor, new Date().toISOString()).first<ImportJob>()
    if (!job) throw new VaultError('not_found', 'This import preview is unavailable. Upload the files again.')
    return job
  }

  private insertEntry(id: string, note: PortableNote, fingerprint: string) {
    return this.vault.db.prepare(`INSERT INTO portability_import_entries
      (import_id,id,source_path,path,title,markdown,fingerprint,linked_paths) VALUES (?,?,?,?,?,?,?,?)`)
      .bind(id, crypto.randomUUID(), note.sourcePath, note.path, note.title, note.markdown, fingerprint,
        JSON.stringify(linkedPaths(note.markdown, note.path)))
  }

  private async reserveOperations(resource: 'r2_puts' | 'r2_reads', units: number) {
    if (!units || !managedFree(this.pool)) return
    const limit = budgetLimit(resource === 'r2_puts' ? this.pool.UAM_FREE_R2_PUTS_PER_MONTH : this.pool.UAM_FREE_R2_READS_PER_MONTH)
    const month = new Date().toISOString().slice(0, 7)
    if (!await reserveHostedUsage(this.vault.db, resource, month, units, limit)) {
      throw new VaultError('quota_reached', resource === 'r2_puts'
        ? 'The shared monthly attachment upload limit has been reached.'
        : 'The shared monthly attachment download limit has been reached.')
    }
  }

  private async reserveAssets(space: string, id: string, assets: PortableAsset[]) {
    if (!assets.length) return []
    const { UAM_FREE_ATTACHMENT_POOL_BYTES: configuredBytes, UAM_FREE_ATTACHMENT_POOL_OBJECTS: configuredObjects } = this.pool
    const limited = managedFree(this.pool) || configuredBytes !== undefined || configuredObjects !== undefined
    const bytes = limited ? budgetLimit(configuredBytes) : null
    const objects = bytes === 0 ? 0 : configuredObjects === undefined ? defaultPoolObjects : budgetLimit(configuredObjects)
    const candidate = assets.map(({ path, name, hash, bytes }) => ({ path, name, hash, size: bytes.length,
      key: `portable/${space}/${id}/${crypto.randomUUID()}` }))
    const { results } = await this.vault.db.prepare(`
      WITH candidates AS (
        SELECT value FROM json_each(?2) files WHERE NOT EXISTS (
          SELECT 1 FROM portability_assets WHERE space_id = ?1 AND published = 1
          AND path = json_extract(files.value, '$.path') COLLATE NOCASE
        )
      )
      INSERT INTO portability_assets (import_id,space_id,path,object_key,display_name,content_hash,byte_size)
      SELECT ?3,?1,json_extract(value,'$.path'),json_extract(value,'$.key'),json_extract(value,'$.name'),
        json_extract(value,'$.hash'),json_extract(value,'$.size') FROM candidates
      WHERE EXISTS (SELECT 1 FROM portability_imports WHERE id = ?3 AND status = 'staging' AND expires_at > ?4)
      AND (SELECT COALESCE(SUM(a.byte_size), 0) FROM portability_assets a JOIN spaces owned ON owned.id = a.space_id
        WHERE owned.vault_id = (SELECT vault_id FROM spaces WHERE id = ?1))
      + (SELECT COALESCE(SUM(json_extract(value,'$.size')),0) FROM candidates)
      <= COALESCE((SELECT attachment_bytes FROM vault_entitlements WHERE vault_id = (SELECT vault_id FROM spaces WHERE id = ?1)), 9007199254740991)
      AND CASE WHEN ?5 IS NULL THEN 1 ELSE (
        SELECT COALESCE(SUM(byte_size), 0) + (SELECT COALESCE(SUM(json_extract(value,'$.size')),0) FROM candidates) <= ?5
          AND count(*) + (SELECT count(*) FROM candidates) <= ?6
        FROM portability_assets
      ) END
      RETURNING path, object_key
    `).bind(space, JSON.stringify(candidate), id, new Date().toISOString(), bytes, objects)
      .all<{ path: string; object_key: string }>()
    if (results.length === candidate.length) return results
    const { count } = await this.vault.db.prepare(`SELECT count(*) AS count FROM portability_assets a
      WHERE a.space_id = ? AND a.published = 1 AND a.path IN (SELECT value FROM json_each(?))`)
      .bind(space, JSON.stringify(candidate.map((item) => item.path))).first<{ count: number }>() ?? { count: 0 }
    if (results.length + count < candidate.length) throw invalid('This import would exceed the attachment storage limit.')
    return results
  }

  async stage(space: string, format: PortableFormat, files: Awaited<ReturnType<typeof readPortableUpload>>['files']) {
    await this.vault.assertSpaceAccess(space, 'write')
    await cleanupPortableImports(this.vault.db, this.bucket)
    const { notes, assets, diagnostics } = await preparePortableFiles(files, format)
    if (!notes.length) throw invalid(diagnostics[0] ?? 'The import contains no readable notes.')
    const { db, principal } = this.vault
    const actor = spaceActor(principal, space)
    const id = crypto.randomUUID()
    const now = new Date().toISOString()
    const staged = await db.prepare(`INSERT INTO portability_imports (id,space_id,actor_id,format,status,diagnostics,created_at,expires_at)
      SELECT ?3,?1,?2,?4,'staging',?5,?6,?7 WHERE ${activeWriter} AND (SELECT count(*) FROM portability_imports
        WHERE space_id = ?1 AND actor_id = ?2 AND status IN ('ready','staging') AND expires_at > ?6) < ?8`)
      .bind(space, actor, id, format, JSON.stringify(diagnostics), now, expiry(), maxPendingImports).run()
    if (!staged.meta.changes) throw invalid('Review or discard a pending import before starting another.')
    try {
      const reserved = await this.reserveAssets(space, id, assets)
      await this.reserveOperations('r2_puts', reserved.length)
      const byPath = new Map(assets.map((asset) => [asset.path, asset]))
      for (const asset of reserved) {
        const content = byPath.get(asset.path)
        if (!content) throw new Error('Asset reservation has no uploaded content')
        await this.bucket.put(asset.object_key, Uint8Array.from(content.bytes), { sha256: content.hash })
      }
      for (let start = 0; start < notes.length; start += pageSize) {
        const statements = await Promise.all(notes.slice(start, start + pageSize).map(async (note) =>
          this.insertEntry(id, note, await portableDigest(encoder.encode(`${format}\0${note.sourcePath}\0${note.markdown}`)))))
        await db.batch(statements)
      }
      await this.vault.assertSpaceAccess(space, 'write')
      const ready = await db.prepare(`UPDATE portability_imports SET status = 'ready' WHERE id = ?3 AND status = 'staging'
        AND expires_at > ?4 AND space_id = ?1 AND actor_id = ?2 AND ${activeWriter}`)
        .bind(space, actor, id, new Date().toISOString()).run()
      if (!ready.meta.changes) throw new VaultError('not_found', 'The destination space is unavailable.')
    } catch (error) {
      await db.prepare("UPDATE portability_imports SET status = 'expired', expires_at = ? WHERE id = ? AND status = 'staging'")
        .bind(now, id).run()
      throw error
    }
    return this.review(space, id)
  }

  async review(space: string, id: string) {
    const job = await this.job(space, id)
    const { db } = this.vault
    const { results: entries } = await db.prepare(`SELECT e.id, e.path, e.title, e.source_path, substr(e.markdown,1,640) AS markdown,
      EXISTS (SELECT 1 FROM records r WHERE r.space_id = ? AND (r.path = e.path OR r.import_fingerprint = e.fingerprint)) AS conflict
      FROM portability_import_entries e WHERE e.import_id = ? ORDER BY e.path COLLATE NOCASE`).bind(space, id).all<ImportEntry>()
    const { count, bytes } = await db.prepare(`SELECT count(*) AS count, COALESCE(sum(byte_size),0) AS bytes
      FROM portability_assets WHERE import_id = ?`).bind(id).first<{ count: number; bytes: number }>() ?? { count: 0, bytes: 0 }
    return { job, entries, count, bytes, diagnostics: JSON.parse(job.diagnostics) as string[] }
  }

  async drafts(space: string) {
    const grant = requireSpace(this.vault.principal, space)
    if (grant.access !== 'write') return []
    const actor = spaceActor(this.vault.principal, space)
    const { results } = await this.vault.db.prepare(`SELECT id, format, created_at FROM portability_imports
      WHERE space_id = ? AND actor_id = ? AND status = 'ready' AND expires_at > ? ORDER BY created_at DESC`)
      .bind(space, actor, new Date().toISOString()).all<{ id: string; format: PortableFormat; created_at: string }>()
    return results
  }

  async discard(space: string, id: string) {
    const job = await this.job(space, id)
    if (job.status === 'ready') {
      await this.vault.db.prepare("UPDATE portability_imports SET status = 'expired', expires_at = ? WHERE id = ? AND status = 'ready'")
        .bind(new Date().toISOString(), id).run()
      await cleanupPortableImports(this.vault.db, this.bucket)
    }
  }

  async commit(space: string, id: string, selected: string[]) {
    const job = await this.job(space, id)
    const { db } = this.vault
    if (job.status === 'ready') {
      if (!selected.length) throw invalid('Select the notes you want to import.')
      await this.vault.assertSpaceAccess(space, 'write')
      const now = new Date().toISOString()
      const entries = JSON.stringify(selected)
      const result = await db.batch([
        db.prepare(`WITH candidates AS (SELECT e.* FROM portability_import_entries e
          JOIN portability_imports i ON i.id = e.import_id
          WHERE i.id = ?1 AND i.space_id = ?2 AND i.actor_id = ?3 AND i.status = 'ready' AND i.expires_at > ?4
          AND e.id IN (SELECT value FROM json_each(?5))
          AND NOT EXISTS (SELECT 1 FROM records r WHERE r.space_id = ?2 AND (r.path = e.path OR r.import_fingerprint = e.fingerprint)))
          INSERT INTO records (id,space_id,path,title,type,status,markdown,sources,revision,created_at,updated_at,writer_id,
            linked_paths,import_fingerprint,import_origin)
          SELECT id,?2,path,title,'note','active',markdown,'[]',1,?4,?4,?3,linked_paths,fingerprint,
            json_object('name',source_path,'format',?6,'entry',1,'imported_at',?4) FROM candidates
          WHERE (SELECT count(*) FROM candidates) + (SELECT c.active_records FROM free_vault_storage c
            JOIN spaces s ON s.vault_id = c.vault_id WHERE s.id = ?2)
          <= COALESCE((SELECT indexed_notes FROM vault_entitlements WHERE vault_id = (SELECT vault_id FROM spaces WHERE id = ?2)),9007199254740991)
          AND (NOT EXISTS (SELECT 1 FROM portability_assets pending WHERE pending.import_id = ?1 AND NOT EXISTS (
            SELECT 1 FROM portability_assets a WHERE a.space_id = ?2 AND a.path = pending.path AND a.published = 1
          )) OR (SELECT COALESCE(sum(a.byte_size),0) FROM portability_assets a JOIN spaces s ON s.id = a.space_id
            WHERE s.vault_id = (SELECT vault_id FROM spaces WHERE id = ?2) AND a.published = 1)
            + (SELECT COALESCE(sum(pending.byte_size),0) FROM portability_assets pending WHERE pending.import_id = ?1
              AND NOT EXISTS (SELECT 1 FROM portability_assets a WHERE a.space_id = ?2 AND a.path = pending.path AND a.published = 1))
          <= COALESCE((SELECT attachment_bytes FROM vault_entitlements WHERE vault_id = (SELECT vault_id FROM spaces WHERE id = ?2)),9007199254740991))
          ON CONFLICT DO NOTHING`).bind(id, space, job.actor_id, now, entries, job.format),
        db.prepare(`UPDATE OR IGNORE portability_assets SET published = 1 WHERE import_id = ? AND published = 0
          AND (SELECT status FROM portability_imports WHERE id = ?) = 'ready' AND EXISTS (
            SELECT 1 FROM records r JOIN portability_import_entries e ON r.id = e.id
            WHERE e.import_id = ? AND r.space_id = ? AND r.created_at = ?
          )`).bind(id, id, id, space, now),
        db.prepare(`UPDATE portability_imports SET status = 'complete', expires_at = ? WHERE id = ? AND status = 'ready'
          AND EXISTS (SELECT 1 FROM records r JOIN portability_import_entries e ON r.id = e.id WHERE e.import_id = ? AND r.space_id = ?)`)
          .bind(expiry(), id, id, space),
      ])
      if (!result[0]?.meta.changes && result[2]?.meta.changes === 0) {
        const latest = await this.job(space, id)
        if (latest.status !== 'complete') throw invalid('No notes were imported. The selected paths already exist, or the import would exceed a storage or note limit.')
      }
    }
    const { results } = await db.prepare(`SELECT r.id, r.title FROM records r JOIN portability_import_entries e ON r.id = e.id
      WHERE e.import_id = ? AND r.space_id = ? ORDER BY r.path COLLATE NOCASE`).bind(id, space).all<{ id: string; title: string }>()
    return { records: results, skipped: Math.max(0, selected.length - results.length) }
  }

  async attachment(space: string, path: string) {
    await this.vault.assertSpaceAccess(space, 'read')
    const asset = await this.vault.db.prepare(`SELECT object_key, display_name FROM portability_assets
      WHERE space_id = ? AND path = ? AND published = 1`).bind(space, path).first<Pick<AssetEntry, 'object_key' | 'display_name'>>()
    if (!asset) throw new VaultError('not_found', 'Attachment unavailable.')
    await this.reserveOperations('r2_reads', 1)
    const object = await this.bucket.get(asset.object_key)
    if (!object) throw new VaultError('not_found', 'Attachment unavailable.')
    await this.vault.assertSpaceAccess(space, 'read')
    const filename = encodeURIComponent(asset.display_name).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16)}`)
    return new Response(object.body, { headers: {
      'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename*=UTF-8''${filename}`,
      'Content-Length': String(object.size), 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    } })
  }

  async listAttachments(space: string, after: string) {
    await this.vault.assertSpaceAccess(space, 'manage')
    const { results } = await this.vault.db.prepare(`SELECT path, display_name, byte_size FROM portability_assets
      WHERE space_id = ? AND published = 1 AND path > ? COLLATE NOCASE ORDER BY path COLLATE NOCASE LIMIT ?`)
      .bind(space, after, pageSize + 1).all<Pick<AssetEntry, 'path' | 'display_name' | 'byte_size'>>()
    return { assets: results.slice(0, pageSize), next: results.length > pageSize ? results[pageSize - 1]?.path : undefined }
  }

  async removeAttachment(space: string, path: string) {
    await this.vault.assertSpaceAccess(space, 'manage')
    const actor = spaceActor(this.vault.principal, space)
    const result = await this.vault.db.prepare(`UPDATE portability_assets SET published = 0
      WHERE space_id = ?1 AND path = ?2 AND published = 1 AND (
        NOT EXISTS (SELECT 1 FROM spaces s JOIN teams t ON t.id = s.vault_id WHERE s.id = ?1)
        OR EXISTS (SELECT 1 FROM effective_team_spaces g WHERE g.space_id = ?1 AND g.actor_id = ?3 AND g.role = 'manager')
      )`).bind(space, path, actor).run()
    if (!result.meta.changes) throw new VaultError('not_found', 'Attachment unavailable.')
    await cleanupPortableImports(this.vault.db, this.bucket)
  }

  async export(space: string, history: boolean) {
    requireSpaceManager(this.vault.principal, space)
    await this.vault.assertSpaceAccess(space, 'manage')
    const estimate = await this.vault.db.prepare(`SELECT
      (SELECT count(*) FROM records WHERE space_id = ?1) AS notes,
      (SELECT count(*) FROM portability_assets WHERE space_id = ?1 AND published = 1) AS assets,
      (SELECT COALESCE(sum(byte_size),0) FROM portability_assets WHERE space_id = ?1 AND published = 1) AS bytes,
      ((SELECT count(*) FROM relationships WHERE space_id = ?1) + (SELECT count(*) FROM entity_claims WHERE space_id = ?1)
        + (SELECT count(*) FROM knowledge_entities WHERE space_id = ?1)) AS links,
      CASE WHEN ?2 THEN (SELECT count(*) FROM revisions v JOIN records r ON r.id = v.record_id
        WHERE r.space_id = ?1 AND v.revision < r.revision) ELSE 0 END AS history`).bind(space, history ? 1 : 0)
      .first<{ notes: number; assets: number; bytes: number; links: number; history: number }>()
    if (!estimate) throw new Error('Export size estimate unavailable')
    await this.reserveOperations('r2_reads', estimate.assets)
    const textEntries = estimate.notes + estimate.history
    const splitManifest = textEntries > 250 || estimate.assets > 2000 || estimate.links > 1000
    const parts = splitManifest ? Math.ceil((textEntries + estimate.assets + estimate.notes * 40 + estimate.links) / pageSize) + 5 : 0
    const totalFiles = textEntries + estimate.assets + parts + 2
    const estimatedBytes = estimate.bytes + textEntries * 128 * 1024 + estimate.links * 2048 + totalFiles * 1024
    const tar = needsPortableTar(estimatedBytes, totalFiles)
    const attachmentLimit = managedFree(this.pool) ? estimate.assets : Infinity
    const entries = this.exportEntries(space, history, splitManifest, attachmentLimit)
    return new Response(tar ? streamPortableTar(entries) : streamZip(entries), { headers: {
      'Content-Type': tar ? 'application/x-tar' : 'application/zip',
      'Content-Disposition': `attachment; filename="uam-markdown-vault.${tar ? 'tar' : 'zip'}"`,
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    } })
  }

  private async *exportEntries(space: string, history: boolean, splitManifest: boolean, attachmentLimit: number): AsyncGenerator<ArchiveEntry> {
    const { db } = this.vault
    const records = []
    const assets = []
    const revisions = []
    const parts: Record<string, string[]> = {
      records: [], assets: [], revisions: [], links: [], relationships: [], knowledge_entities: [], entity_claims: [],
    }
    function metadataPart(kind: keyof typeof parts, rows: unknown[]): ArchiveEntry {
      const filenames = parts[kind] ?? []
      const path = `.uam/${kind}/${filenames.length + 1}.json`
      filenames.push(path)
      return { path, bytes: encoder.encode(JSON.stringify(rows) + '\n') }
    }
    let after = ''
    while (true) {
      const { results } = await db.prepare(`SELECT r.id,r.path,r.title,r.type,r.status,r.markdown,r.revision,r.created_at,r.updated_at,
        r.sources,r.import_origin,c.label AS writer FROM records r JOIN connections c ON c.id = r.writer_id
        WHERE r.space_id = ? AND r.path > ? COLLATE NOCASE ORDER BY r.path COLLATE NOCASE LIMIT ?`)
        .bind(space, after, pageSize).all<ExportNote>()
      if (!results.length) break
      await this.vault.assertSpaceAccess(space, 'manage')
      for (const { markdown, import_origin, sources, ...note } of results) {
        records.push({ ...note, sources: JSON.parse(sources) as unknown,
          ...(import_origin ? { imported_from: JSON.parse(import_origin) as unknown } : {}) })
        yield { path: note.path, bytes: encoder.encode(markdown) }
        after = note.path
      }
      if (splitManifest) yield metadataPart('records', records.splice(0))
    }
    after = ''
    let attachmentsRead = 0
    while (attachmentsRead < attachmentLimit) {
      const { results } = await db.prepare(`SELECT path, object_key, display_name, content_hash, byte_size FROM portability_assets
        WHERE space_id = ? AND published = 1 AND path > ? COLLATE NOCASE ORDER BY path COLLATE NOCASE LIMIT ?`)
        .bind(space, after, Math.min(pageSize, attachmentLimit - attachmentsRead)).all<AssetEntry>()
      if (!results.length) break
      await this.vault.assertSpaceAccess(space, 'manage')
      attachmentsRead += results.length
      for (const { object_key, ...asset } of results) {
        const object = await this.bucket.get(object_key)
        if (!object) throw new Error('A vault attachment is unavailable')
        assets.push(asset)
        yield { path: asset.path, bytes: object.body, size: object.size }
        after = asset.path
      }
      if (splitManifest) yield metadataPart('assets', assets.splice(0))
    }
    if (history) {
      const days = await db.prepare(`SELECT e.history_days FROM vault_entitlements e
        JOIN spaces s ON s.vault_id = e.vault_id WHERE s.id = ?`).bind(space).first<number>('history_days')
      const since = days === null ? '' : new Date(Date.now() - days * 86_400_000).toISOString()
      let lastRecord = ''
      let lastRevision = 0
      while (true) {
        const { results } = await db.prepare(`SELECT v.record_id,v.revision,v.path,v.title,v.type,v.status,v.markdown,v.sources,v.committed_at,
          c.label AS writer FROM revisions v JOIN records r ON r.id = v.record_id JOIN connections c ON c.id = v.writer_id
          WHERE r.space_id = ? AND v.revision < r.revision AND v.committed_at >= ?
          AND (v.record_id > ? OR (v.record_id = ? AND v.revision > ?))
          ORDER BY v.record_id, v.revision LIMIT ?`).bind(space, since, lastRecord, lastRecord, lastRevision, pageSize)
          .all<{ record_id: string; revision: number; markdown: string; sources: string } & Record<string, unknown>>()
        if (!results.length) break
        await this.vault.assertSpaceAccess(space, 'manage')
        for (const { markdown, sources, ...revision } of results) {
          const filename = `.uam/history/${revision.record_id}/${revision.revision}.md`
          revisions.push({ ...revision, filename, sources: JSON.parse(sources) as unknown })
          yield { path: filename, bytes: encoder.encode(markdown) }
          lastRecord = revision.record_id
          lastRevision = revision.revision
        }
        if (splitManifest) yield metadataPart('revisions', revisions.splice(0))
      }
    }
    const links: Record<string, unknown>[] = []
    const relationships: Record<string, unknown>[] = []
    const entities: Record<string, unknown>[] = []
    const claims: Record<string, unknown>[] = []
    for (const [kind, query, destination] of [
      ['links', 'SELECT rowid AS cursor,source_id,target_id,target_path FROM note_links', links],
      ['relationships', 'SELECT rowid AS cursor,source_id,target_id,kind,status,source_revision,target_revision,evidence FROM relationships', relationships],
      ['knowledge_entities', 'SELECT rowid AS cursor,entity_key,label,kind FROM knowledge_entities', entities],
      ['entity_claims', `SELECT rowid AS cursor,id,entity_key,entity_label,entity_kind,predicate,object_key,object_label,
        object_kind,record_id,revision,CASE WHEN EXISTS (
          SELECT 1 FROM records r WHERE r.id = entity_claims.record_id AND r.space_id = entity_claims.space_id
          AND r.revision = entity_claims.revision AND r.status NOT IN ('archived', 'superseded')
        ) THEN quote END AS quote,valid_from,valid_until,status,proposed_at,reviewed_at FROM entity_claims`, claims],
    ] as const) {
      let cursor = 0
      while (true) {
        const { results } = await db.prepare(`${query} WHERE space_id = ? AND rowid > ? ORDER BY rowid LIMIT ?`)
          .bind(space, cursor, pageSize).all<{ cursor: number } & Record<string, unknown>>()
        if (!results.length) break
        await this.vault.assertSpaceAccess(space, 'manage')
        cursor = results.at(-1)?.cursor ?? cursor
        const rows = results.map(({ cursor: _, ...row }) => row)
        if (splitManifest) yield metadataPart(kind, rows)
        else destination.push(...rows)
      }
    }
    await this.vault.assertSpaceAccess(space, 'manage')
    const manifest = splitManifest ? { format_version: 2, parts } :
      { format_version: 1, records, assets, links, relationships, knowledge_entities: entities, entity_claims: claims,
        ...(history ? { revisions } : {}) }
    yield { path: '.uam/manifest.json', bytes: encoder.encode(JSON.stringify(manifest, null, 2) + '\n') }
  }
}

function streamZip(entries: AsyncIterable<ArchiveEntry>) {
  const queue: Uint8Array[] = []
  const zip = new Zip((error, chunk) => {
    if (error) throw error
    if (chunk.length) queue.push(chunk)
  })
  async function* write() {
    for await (const { path, bytes } of entries) {
      const file = new ZipPassThrough(path)
      zip.add(file)
      if (bytes instanceof Uint8Array) file.push(bytes, true)
      else {
        const reader = bytes.getReader()
        try {
          for (let read = await reader.read(); !read.done; read = await reader.read()) {
            file.push(read.value)
            yield
          }
          file.push(new Uint8Array(0), true)
        } finally {
          await reader.cancel().catch(() => undefined)
          reader.releaseLock()
        }
      }
      yield
    }
    zip.end()
  }
  const nextChunk = write()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (!queue.length) {
          if ((await nextChunk.next()).done) {
            for (const chunk of queue.splice(0)) controller.enqueue(chunk)
            controller.close()
            return
          }
        }
        const chunk = queue.shift()
        if (chunk) controller.enqueue(chunk)
      } catch (error) {
        controller.error(error)
      }
    },
    async cancel() {
      await nextChunk.return()
      zip.terminate()
    },
  })
}
