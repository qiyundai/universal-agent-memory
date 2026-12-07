import { zipSync, strToU8 } from 'fflate'
import { affectedRevisionsSql, type AffectedRevision } from './checkups'
import { VaultError } from './contracts'
import { encodeReviewMetadata, reviewCounts, type ReviewCounts } from './findings'
import { newConnectionKey, requireSpace, type ConnectionScope, type Vault } from './vault'
import { linkedPaths } from './markdown'
import type { ImportOrigin } from './imports'
import { PersonalProfile, profileField, type ProfileFieldRow } from './profile'
import { publicOrigin } from './source-contracts'
import { visibleReminder, type ReviewReminder } from './reminders'

export type Listing = {
  id: string
  path: string
  title: string
  type: string
  status: string
  revision: number
  updated_at: string
  writer: string
  pending_review: number
}

export type TreeFile = Pick<Listing, 'id' | 'path' | 'title' | 'type'> & {
  source_id: string | null
  source_label: string | null
}

type OwnerEntry = Omit<Listing, 'pending_review'> & { markdown: string; sources: string; tags: string; review_metadata: string }
type Revision = { revision: number; title: string; status: string; committed_at: string; writer: string }

export type ReviewIssue = {
  id: string; kind: string; origin: string; reason: string; status: string; expected_revision: number | null
  affected_revisions: AffectedRevision[]
}

export type LibraryFilters = { query: string; status: string; tag: string; days: number; pending: boolean }

const recordTagsSql = "COALESCE(json_extract(r.connected_origin, '$.tags'), r.tags)"
const pendingReviewSql = `EXISTS (
  SELECT 1 FROM issue_record_revisions affected JOIN issues e ON e.id = affected.issue_id
  WHERE affected.record_id = r.id AND e.space_id = r.space_id AND e.status IN ('open', 'deferred')
)`

export class OwnerVault {
  constructor(readonly vault: Vault) {
    if (vault.principal.role !== 'owner') throw new VaultError('owner_required', 'The vault owner must sign in.')
  }

  async fileTree(spaceId: string) {
    requireSpace(this.vault.principal, spaceId)
    const { results } = await this.vault.db.prepare(`
      SELECT r.id, r.path, r.title, r.type, s.id AS source_id, s.label AS source_label
      FROM records r LEFT JOIN note_sources s ON s.id = r.connected_source_id AND s.space_id = r.space_id
      WHERE r.space_id = ?
      ORDER BY r.path COLLATE NOCASE, r.id LIMIT 500
    `).bind(spaceId).all<TreeFile>()
    return results
  }

  async listing(spaceId: string, folder: string, filters: LibraryFilters, page: number) {
    requireSpace(this.vault.principal, spaceId)
    const { query, status, tag, days, pending } = filters
    const cutoff = days ? new Date(Date.now() - days * 86_400_000).toISOString() : ''
    const prefix = folder ? `${folder}/` : ''
    const terms = (query.match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 12)
    const match = terms.length
      ? `space_id:"${spaceId}" AND {title path markdown}:(${terms.map((term) => `"${term}"`).join(' AND ')})`
      : ''
    const from = match ? 'records r JOIN memory_fts ON memory_fts.rowid = r.rowid' : 'records r'
    const [list, folders, tags] = await this.vault.db.batch<Listing & { folder?: string; tag?: string }>([
      this.vault.db.prepare(`
        SELECT r.id, r.path, r.title, r.type, r.status, r.revision, r.updated_at,
               COALESCE(s.label, json_extract(r.import_origin, '$.name'), c.label) AS writer,
               ${pendingReviewSql} AS pending_review
        FROM ${from} JOIN connections c ON c.id = r.writer_id
        LEFT JOIN note_sources s ON s.id = r.connected_source_id AND s.space_id = r.space_id
        WHERE r.space_id = ? AND substr(r.path, 1, length(?)) = ? AND (? = 'all' OR r.status = ?)
          AND (? = '' OR EXISTS (SELECT 1 FROM json_each(${recordTagsSql}) WHERE value = ? COLLATE NOCASE))
          AND r.updated_at >= ? AND (? = 0 OR ${pendingReviewSql})
        ${match ? 'AND memory_fts MATCH ?' : ''}
        ORDER BY r.path COLLATE NOCASE, r.id LIMIT 26 OFFSET ?
      `).bind(spaceId, prefix, prefix, status, status, tag, tag, cutoff, pending ? 1 : 0,
        ...(match ? [match] : []), page * 25),
      this.vault.db.prepare(`
        SELECT DISTINCT substr(substr(path, length(?1) + 1), 1, instr(substr(path, length(?1) + 1), '/') - 1) AS folder
        FROM records WHERE space_id = ?2 AND substr(path, 1, length(?1)) = ?1
          AND instr(substr(path, length(?1) + 1), '/') > 0
        ORDER BY folder COLLATE NOCASE LIMIT 100
      `).bind(prefix, spaceId),
      this.vault.db.prepare(`
        SELECT MIN(t.value) AS tag FROM records r JOIN json_each(${recordTagsSql}) t
        WHERE r.space_id = ? GROUP BY t.value COLLATE NOCASE ORDER BY tag COLLATE NOCASE LIMIT 100
      `).bind(spaceId),
    ])
    return {
      records: list?.results.slice(0, 25) ?? [],
      folders: folders?.results.flatMap((row) => row.folder ? [`${prefix}${row.folder}`] : []) ?? [],
      tags: tags?.results.flatMap((row) => row.tag ? [row.tag] : []) ?? [],
      next: (list?.results.length ?? 0) > 25,
    }
  }

  async history(id: string, after = 0) {
    await this.vault.read(id)
    return (await this.vault.db.prepare(`
      SELECT v.revision, v.title, v.status, v.committed_at, c.label AS writer
      FROM revisions v JOIN connections c ON c.id = v.writer_id
      WHERE v.record_id = ? AND (? = 0 OR v.revision < ?)
      ORDER BY v.revision DESC LIMIT 30
    `).bind(id, after, after).all<Revision>()).results
  }

  async restore(id: string, expected: number, previous: number) {
    const record = await this.vault.read(id, previous)
    requireSpace(this.vault.principal, record.space_id, true)
    await this.applyRevision(record, expected)
  }

  async archive(id: string, expected: number) {
    const record = await this.vault.read(id)
    requireSpace(this.vault.principal, record.space_id, true)
    await this.applyRevision({ ...record, status: 'archived' }, expected)
  }

  private async applyRevision(record: Awaited<ReturnType<Vault['read']>>, expected: number) {
    if (record.connected_from) throw new VaultError('read_only', 'Edit this note in its connected source.')
    const result = await this.vault.db.prepare(`
      UPDATE records
      SET path = ?, title = ?, markdown = ?, sources = ?, tags = ?, review_metadata = ?, status = ?, revision = revision + 1,
          updated_at = ?, writer_id = ?, linked_paths = ?
      WHERE id = ? AND space_id = ? AND revision = ?
        AND NOT EXISTS (SELECT 1 FROM records WHERE space_id = ? AND path = ? AND id <> ?)
    `).bind(record.path, record.title, record.markdown, JSON.stringify(record.sources), JSON.stringify(record.tags),
      encodeReviewMetadata(record.review), record.status,
      new Date().toISOString(), this.vault.principal.id, JSON.stringify(linkedPaths(record.markdown, record.path)),
      record.id, record.space_id, expected, record.space_id, record.path, record.id).run()
    if (!result.meta.changes) throw new VaultError('revision_conflict', 'Reload the file. Its revision or path changed.')
  }

  async delete(id: string, expected: number) {
    const record = await this.vault.read(id)
    requireSpace(this.vault.principal, record.space_id, true)
    if (record.connected_from) throw new VaultError('read_only', 'Remove the note at its source or disconnect the source.')
    const { db, principal } = this.vault
    const [entry, , , removed] = await db.batch([
      db.prepare(`
        INSERT INTO changes (space_id, record_id, revision, kind, committed_at, writer_id)
        SELECT space_id, id, revision + 1, 'deleted', ?, ?
        FROM records WHERE id = ? AND space_id = ? AND revision = ?
      `).bind(new Date().toISOString(), principal.id, id, record.space_id, expected),
      db.prepare(`
        DELETE FROM issues WHERE space_id = ? AND EXISTS (
          SELECT 1 FROM json_each(issues.record_ids) WHERE value = ?
        ) AND EXISTS (SELECT 1 FROM records WHERE id = ? AND space_id = ? AND revision = ?)
      `).bind(record.space_id, id, id, record.space_id, expected),
      db.prepare(`
        DELETE FROM checkup_outcomes
        WHERE checkup_id IN (SELECT id FROM checkups WHERE space_id = ?)
          AND EXISTS (SELECT 1 FROM records WHERE id = ? AND space_id = ? AND revision = ?)
          AND EXISTS (
            SELECT 1 FROM changes WHERE record_id = ? AND space_id = ?
              AND sequence IN (SELECT value FROM json_each(checkup_outcomes.examined_sequences))
          )
      `).bind(record.space_id, id, record.space_id, expected, id, record.space_id),
      db.prepare('DELETE FROM records WHERE id = ? AND space_id = ? AND revision = ?')
        .bind(id, record.space_id, expected),
    ])
    if (!entry?.meta.changes || !removed?.meta.changes) {
      throw new VaultError('revision_conflict', 'Reload the file before deleting this revision.')
    }
  }

  async issues(spaceId: string, recordId?: string) {
    requireSpace(this.vault.principal, spaceId)
    const { results } = await this.vault.db.prepare(`
      SELECT e.id, e.kind, e.origin, e.reason, e.status, e.reported_at, e.expected_revision,
             ${affectedRevisionsSql} AS affected_revisions
      FROM issues e WHERE space_id = ?1 AND status IN ('open', 'deferred')
        AND (?2 IS NULL OR EXISTS (
          SELECT 1 FROM issue_record_revisions affected WHERE affected.issue_id = e.id AND affected.record_id = ?2
        ))
      ORDER BY reported_at DESC, id LIMIT 50
    `).bind(spaceId, recordId ?? null).all<{
      id: string; kind: string; origin: string; reason: string; status: string; reported_at: string;
      expected_revision: number | null; affected_revisions: string
    }>()
    return results.map(({ affected_revisions, ...item }) => ({
      ...item, affected_revisions: JSON.parse(affected_revisions) as AffectedRevision[],
    }))
  }

  async reviewOverview(spaceId: string) {
    requireSpace(this.vault.principal, spaceId)
    const { db } = this.vault
    const [counts, settings, history, broken, reminder] = await db.batch<Record<string, unknown>>([
      reviewCounts(db, spaceId),
      db.prepare('SELECT cadence_days, change_threshold FROM review_preferences WHERE space_id = ?').bind(spaceId),
      db.prepare(`
        SELECT o.summary, o.completed_at, json_array_length(o.examined_sequences) AS examined,
          (SELECT json_group_array(json_object(
             'id', e.id, 'kind', e.kind, 'origin', e.origin, 'reason', e.reason,
             'expected_revision', e.expected_revision, 'status', json_extract(ref.value, '$.status'),
             'affected_revisions', json(${affectedRevisionsSql})
           ))
           FROM json_each(o.issue_outcomes) ref JOIN issues e ON e.id = json_extract(ref.value, '$.issue_id')
           WHERE e.space_id = c.space_id) AS issue_outcomes
        FROM checkup_outcomes o JOIN checkups c ON c.id = o.checkup_id
        WHERE c.space_id = ? ORDER BY o.completed_at DESC LIMIT 10
      `).bind(spaceId),
      db.prepare(`
        SELECT r.id, r.title, l.target_path
        FROM note_links l JOIN records r ON r.id = l.source_id AND r.space_id = l.space_id
        WHERE l.space_id = ? AND l.target_id IS NULL AND r.status NOT IN ('archived', 'superseded')
        ORDER BY r.updated_at DESC, r.id, l.target_path LIMIT 20
      `).bind(spaceId),
      visibleReminder(db, spaceId),
    ])
    const count = counts?.results[0] as ReviewCounts | undefined
    const preference = settings?.results[0]
    const cadence = Number(preference?.cadence_days ?? 0)
    const threshold = Number(preference?.change_threshold ?? 0)
    return { cadence, threshold, counts: count, reminder: reminder?.results[0] as ReviewReminder | undefined,
      history: ((history?.results ?? []) as {
        summary: string; completed_at: string; examined: number; issue_outcomes: string
      }[]).map(({ issue_outcomes, ...item }) => ({
        ...item, issues: JSON.parse(issue_outcomes) as ReviewIssue[],
      })),
      broken: (broken?.results ?? []) as { id: string; title: string; target_path: string }[] }
  }

  async resolveIssue(spaceId: string, id: string, status: 'resolved' | 'dismissed' | 'deferred') {
    requireSpace(this.vault.principal, spaceId, true)
    const result = await this.vault.db.prepare(`
      UPDATE issues SET status = ?, closed_at = ?, closed_by = ?
      WHERE id = ? AND space_id = ? AND status IN ('open', 'deferred')
    `).bind(status, new Date().toISOString(), this.vault.principal.id, id, spaceId).run()
    if (!result.meta.changes) throw new VaultError('not_found', 'This issue is unavailable.')
  }

  async connections(spaceId: string, scope: ConnectionScope = 'memory') {
    requireSpace(this.vault.principal, spaceId)
    return (await this.vault.db.prepare(`
      SELECT c.id, c.label, c.expires_at, c.revoked_at, cs.access
      FROM connections c JOIN connection_spaces cs ON cs.connection_id = c.id AND cs.vault_id = c.vault_id
      WHERE cs.space_id = ? AND cs.vault_id = ? AND c.role = 'agent' AND c.scope = ?
      ORDER BY c.revoked_at IS NOT NULL, c.label, c.id LIMIT 50
    `).bind(spaceId, this.vault.principal.vault_id, scope).all<{
      id: string; label: string; expires_at: string; revoked_at: string | null; access: 'read' | 'write'
    }>()).results
  }

  async createConnection(spaceId: string, label: string, access: 'read' | 'write', scope: ConnectionScope = 'memory') {
    if (scope === 'profile') {
      if (access !== 'read') throw new VaultError('read_only', 'Profile connections can only read verified fields.')
      await new PersonalProfile(this.vault).requireOwnerSpace(spaceId)
    } else requireSpace(this.vault.principal, spaceId, true)
    const { db, principal } = this.vault
    const id = crypto.randomUUID()
    const { token, tokenHash, expiresAt } = await newConnectionKey()
    await db.batch([
      db.prepare(`
        INSERT INTO connections (id, vault_id, label, role, token_hash, expires_at, scope)
        VALUES (?, ?, ?, 'agent', ?, ?, ?)
      `).bind(id, principal.vault_id, label, tokenHash, expiresAt, scope),
      db.prepare('INSERT INTO connection_spaces (vault_id, connection_id, space_id, access) VALUES (?, ?, ?, ?)')
        .bind(principal.vault_id, id, spaceId, access),
    ])
    return token
  }

  async replaceConnection(spaceId: string, id: string, scope: ConnectionScope = 'memory') {
    requireSpace(this.vault.principal, spaceId, true)
    const { db, principal } = this.vault
    const { token, tokenHash, expiresAt } = await newConnectionKey()
    const result = await db.prepare(`
      UPDATE connections SET token_hash = ?, expires_at = ?
      WHERE id = ? AND vault_id = ? AND role = 'agent' AND scope = ? AND revoked_at IS NULL
        AND EXISTS (SELECT 1 FROM connection_spaces WHERE connection_id = ? AND space_id = ?)
    `).bind(tokenHash, expiresAt, id, principal.vault_id, scope, id, spaceId).run()
    if (!result.meta.changes) throw new VaultError('not_found', 'The connection has already been revoked or is unavailable.')
    return token
  }

  async revokeConnection(spaceId: string, id: string, scope: ConnectionScope = 'memory') {
    requireSpace(this.vault.principal, spaceId, true)
    const result = await this.vault.db.prepare(`
      UPDATE connections SET revoked_at = ?
      WHERE id = ? AND vault_id = ? AND role = 'agent' AND scope = ? AND revoked_at IS NULL
        AND EXISTS (SELECT 1 FROM connection_spaces WHERE connection_id = ? AND space_id = ?)
    `).bind(new Date().toISOString(), id, this.vault.principal.vault_id, scope, id, spaceId).run()
    if (!result.meta.changes) throw new VaultError('not_found', 'The connection has already been revoked or is unavailable.')
  }

  async removeVault() {
    const { db, principal } = this.vault
    await db.prepare('DELETE FROM vaults WHERE id = ?').bind(principal.vault_id).run()
  }

  async export(spaceIds: string[], includeHistory = false) {
    for (const spaceId of spaceIds) requireSpace(this.vault.principal, spaceId)
    const scopes = JSON.stringify(spaceIds)
    const { db } = this.vault
    const [records, noteLinks, typed, fields, oldRecords, oldFields] = await db.batch<Record<string, unknown>>([
      db.prepare(`
        SELECT r.id, r.space_id, r.path, r.title, r.type, r.status, r.markdown, r.sources, r.revision, ${recordTagsSql} AS tags,
               r.review_metadata,
               r.created_at, r.updated_at, s.title AS space, c.label AS writer, r.import_origin, r.connected_origin
        FROM records r JOIN spaces s ON s.id = r.space_id JOIN connections c ON c.id = r.writer_id
        WHERE r.space_id IN (SELECT value FROM json_each(?))
        ORDER BY r.space_id, r.path
      `).bind(scopes),
      db.prepare(`
        SELECT space_id, source_id, target_id, target_path, 'links_to' AS kind
        FROM note_links WHERE space_id IN (SELECT value FROM json_each(?))
      `).bind(scopes),
      db.prepare(`
        SELECT id, space_id, source_id, target_id, kind, status, source_revision, target_revision, evidence
        FROM relationships WHERE space_id IN (SELECT value FROM json_each(?))
      `).bind(scopes),
      db.prepare(`
        SELECT f.space_id, f.field_key, f.revision, f.label, f.value_text, f.sources, f.verified_at, f.committed_at
        FROM current_profile_fields f JOIN spaces s ON s.id = f.space_id
        WHERE s.kind = 'personal' AND f.space_id IN (SELECT value FROM json_each(?)) ORDER BY f.field_key
      `).bind(scopes),
      ...(includeHistory ? [
        db.prepare(`
          SELECT v.record_id, r.space_id, v.revision, v.path, v.title, v.type, v.status,
                 v.markdown, v.sources, COALESCE(json_extract(v.connected_origin, '$.tags'), v.tags) AS tags,
                 v.review_metadata, v.committed_at, c.label AS writer, v.connected_origin, r.import_origin
          FROM records r JOIN revisions v ON v.record_id = r.id AND v.revision < r.revision
          JOIN connections c ON c.id = v.writer_id
          WHERE r.space_id IN (SELECT value FROM json_each(?))
          ORDER BY r.space_id, r.id, v.revision
        `).bind(scopes),
        db.prepare(`
          SELECT old.space_id, old.field_key, old.revision, old.label, old.value_text, old.sources,
                 old.verified_at, old.committed_at
          FROM current_profile_fields f JOIN spaces s ON s.id = f.space_id
          JOIN profile_revisions old ON (old.space_id, old.field_key) = (f.space_id, f.field_key)
            AND old.revision < f.revision
          WHERE s.kind = 'personal' AND f.space_id IN (SELECT value FROM json_each(?))
          ORDER BY old.space_id, old.field_key, old.revision
        `).bind(scopes),
      ] : []),
    ])
    const entries: Record<string, Uint8Array> = {}
    const catalog = ((records?.results ?? []) as (OwnerEntry & { space_id: string; space: string;
      import_origin: string | null; connected_origin: string | null })[])
      .map(({ markdown, sources, tags, review_metadata, import_origin, connected_origin, ...item }) => {
        const filename = `spaces/${item.space_id}/${item.path}`
        entries[filename] = strToU8(markdown)
        return { ...item, filename, sources: JSON.parse(sources) as unknown, tags: JSON.parse(tags) as string[],
          ...(review_metadata !== '{}' ? { review: JSON.parse(review_metadata) as unknown } : {}),
          ...(connected_origin ? { connected_from: publicOrigin(connected_origin) } : {}),
          ...(import_origin ? { imported_from: JSON.parse(import_origin) as ImportOrigin } : {}) }
      })
    const addField = (row: ProfileFieldRow, filename: string) => {
      const { value, ...field } = profileField(row)
      entries[filename] = strToU8(`# ${field.label}\n\n${value}\n`)
      return { ...field, filename }
    }
    const profile = ((fields?.results ?? []) as ProfileFieldRow[]).map((row) =>
      addField(row, `profile/${row.space_id}/field-${row.field_key}.md`))
    const revisions = ((oldRecords?.results ?? []) as (Omit<OwnerEntry, 'id' | 'updated_at'> & {
      record_id: string; space_id: string; committed_at: string; connected_origin: string | null; import_origin: string | null
    })[]).map(({ markdown, sources, tags, review_metadata, connected_origin, import_origin, ...item }) => {
      const filename = `history/spaces/${item.space_id}/${item.record_id}/revision-${item.revision}.md`
      entries[filename] = strToU8(markdown)
      return { ...item, filename, sources: JSON.parse(sources) as unknown, tags: JSON.parse(tags) as string[],
        ...(review_metadata !== '{}' ? { review: JSON.parse(review_metadata) as unknown } : {}),
        ...(connected_origin ? { connected_from: publicOrigin(connected_origin) } : {}),
        ...(import_origin ? { imported_from: JSON.parse(import_origin) as ImportOrigin } : {}) }
    })
    const profileRevisions = ((oldFields?.results ?? []) as ProfileFieldRow[]).map((row) =>
      addField(row, `history/profile/${row.space_id}/${row.field_key}/revision-${row.revision}.md`))
    entries['manifest.json'] = strToU8(JSON.stringify({
      format_version: 1,
      records: catalog,
      relationships: [...(noteLinks?.results ?? []), ...(typed?.results ?? [])],
      ...(profile.length ? { profile } : {}),
      ...(includeHistory ? { history: { records: revisions, profile: profileRevisions } } : {}),
    }, null, 2) + '\n')
    return Uint8Array.from(zipSync(entries, { level: 0 })).buffer
  }
}
