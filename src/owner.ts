import { zipSync, strToU8 } from 'fflate'
import { issueColumns, recentOutcomes, reviewIssue, reviewOutcome, type StoredIssue, type StoredOutcome } from './checkup-findings'
import { projectTitle, recordId, VaultError } from './contracts'
import { createTeamAgent } from './team-access'
import { hashToken, spaceActor, spaceVault, type Vault } from './vault'
import { linkedPaths } from './markdown'

export type Listing = {
  id: string
  path: string
  title: string
  type: string
  status: string
  revision: number
  updated_at: string
  writer: string
}

export type TreeFile = Pick<Listing, 'id' | 'path' | 'title' | 'type'>

type OwnerEntry = Listing & { markdown: string; sources: string }
type Revision = { revision: number; title: string; status: string; committed_at: string; writer: string }
type ExportedRevision = Revision & { record_id: string; space_id: string; path: string; type: string;
  markdown: string; sources: string }

async function spaceIdForRequest(vaultId: string, nonce: string): Promise<string> {
  const digest = await hashToken(JSON.stringify(['space', vaultId, nonce]))
  const variant = ((Number.parseInt(digest.charAt(16), 16) & 3) | 8).toString(16)
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`
}

export class OwnerVault {
  constructor(readonly vault: Vault) {
    if (vault.principal.role !== 'owner') throw new VaultError('owner_required', 'The vault owner must sign in.')
  }

  async createSpace(requestId: string, title: string): Promise<string> {
    const { db, principal } = this.vault
    const nonce = recordId.parse(requestId).toLowerCase()
    const name = projectTitle.parse(title)
    const id = await spaceIdForRequest(principal.vault_id, nonce)
    try {
      const [created] = await db.batch([
        db.prepare(`
          INSERT INTO spaces (id, vault_id, title)
          SELECT ?, vault_id, ? FROM connections
          WHERE id = ? AND vault_id = ? AND role = 'owner' AND revoked_at IS NULL
        `).bind(id, name, principal.id, principal.vault_id),
        db.prepare(`
          INSERT INTO connection_spaces (vault_id, connection_id, space_id, access)
          SELECT c.vault_id, c.id, s.id, 'write'
          FROM connections c JOIN spaces s ON s.vault_id = c.vault_id
          WHERE c.id = ? AND c.vault_id = ? AND c.role = 'owner' AND c.revoked_at IS NULL AND s.id = ?
        `).bind(principal.id, principal.vault_id, id),
      ])
      if (created?.meta.changes === 1) return id
    } catch (error) {
      if (!(error instanceof Error) || !/UNIQUE constraint failed: spaces\.(id|vault_id, spaces\.id)\b/.test(error.message)) throw error
      const existing = await db.prepare(`
        SELECT cs.space_id
        FROM connection_spaces cs JOIN connections c ON c.id = cs.connection_id AND c.vault_id = cs.vault_id
        WHERE c.id = ? AND c.vault_id = ? AND c.role = 'owner' AND c.revoked_at IS NULL
          AND cs.space_id = ? AND cs.access = 'write'
      `).bind(principal.id, principal.vault_id, id).first()
      if (existing) return id
    }
    throw new VaultError('not_found', 'This memory space is unavailable.')
  }

  async renameProject(spaceId: string, title: string) {
    const { db, principal } = this.vault
    await this.vault.assertSpaceAccess(spaceId, 'manage')
    const result = await db.prepare('UPDATE spaces SET title = ? WHERE id = ? AND vault_id = ?')
      .bind(projectTitle.parse(title), spaceId, spaceVault(principal, spaceId)).run()
    if (!result.meta.changes) throw new VaultError('not_found', 'This memory space is unavailable.')
  }

  async fileTree(spaceId: string) {
    await this.vault.assertSpaceAccess(spaceId)
    const { results } = await this.vault.db.prepare(`
      SELECT id, path, title, type FROM records WHERE space_id = ?
      ORDER BY path COLLATE NOCASE, id LIMIT 500
    `).bind(spaceId).all<TreeFile>()
    return results
  }

  async listing(spaceId: string, folder: string, query: string, status: string, page: number) {
    await this.vault.assertSpaceAccess(spaceId)
    const prefix = folder ? `${folder}/` : ''
    const terms = (query.match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 12)
    const match = terms.length
      ? `space_id:"${spaceId}" AND {title path markdown}:(${terms.map((term) => `"${term}"`).join(' AND ')})`
      : ''
    const from = match ? 'records r JOIN memory_fts ON memory_fts.rowid = r.rowid' : 'records r'
    const [list, folders] = await this.vault.db.batch<Listing & { folder?: string }>([
      this.vault.db.prepare(`
        SELECT r.id, r.path, r.title, r.type, r.status, r.revision, r.updated_at, c.label AS writer
        FROM ${from} JOIN connections c ON c.id = r.writer_id
        WHERE r.space_id = ? AND substr(r.path, 1, length(?)) = ? AND (? = 'all' OR r.status = ?)
        ${match ? 'AND memory_fts MATCH ?' : ''}
        ORDER BY r.path COLLATE NOCASE, r.id LIMIT 26 OFFSET ?
      `).bind(spaceId, prefix, prefix, status, status, ...(match ? [match] : []), page * 25),
      this.vault.db.prepare(`
        SELECT DISTINCT substr(substr(path, length(?1) + 1), 1, instr(substr(path, length(?1) + 1), '/') - 1) AS folder
        FROM records WHERE space_id = ?2 AND substr(path, 1, length(?1)) = ?1
          AND instr(substr(path, length(?1) + 1), '/') > 0
        ORDER BY folder COLLATE NOCASE LIMIT 100
      `).bind(prefix, spaceId),
    ])
    return {
      records: list?.results.slice(0, 25) ?? [],
      folders: folders?.results.flatMap((row) => row.folder ? [`${prefix}${row.folder}`] : []) ?? [],
      next: (list?.results.length ?? 0) > 25,
    }
  }

  async history(id: string, after = 0) {
    await this.vault.read(id)
    return (await this.vault.db.prepare(`
      SELECT v.revision, v.title, v.status, v.committed_at, c.label AS writer
      FROM revisions v JOIN connections c ON c.id = v.writer_id
      JOIN records r ON r.id = v.record_id JOIN spaces s ON s.id = r.space_id
      LEFT JOIN vault_entitlements e ON e.vault_id = s.vault_id
      WHERE v.record_id = ? AND (? = 0 OR v.revision < ?)
      AND (v.revision = r.revision OR e.history_days IS NULL
        OR julianday(v.committed_at) >= julianday('now') - e.history_days)
      ORDER BY v.revision DESC LIMIT 30
    `).bind(id, after, after).all<Revision>()).results
  }

  async restore(id: string, expected: number, previous: number) {
    const record = await this.vault.read(id, previous)
    await this.vault.assertSpaceAccess(record.space_id, 'manage')
    await this.applyRevision(record, expected)
  }

  async archive(id: string, expected: number) {
    const record = await this.vault.read(id)
    await this.vault.assertSpaceAccess(record.space_id, 'manage')
    await this.applyRevision({ ...record, status: 'archived' }, expected)
  }

  private async applyRevision(record: Awaited<ReturnType<Vault['read']>>, expected: number) {
    const result = await this.vault.db.prepare(`
      UPDATE records
      SET path = ?, title = ?, markdown = ?, sources = ?, status = ?, revision = revision + 1,
          updated_at = ?, writer_id = ?, linked_paths = ?
      WHERE id = ? AND space_id = ? AND revision = ?
        AND NOT EXISTS (SELECT 1 FROM records WHERE space_id = ? AND path = ? AND id <> ?)
    `).bind(record.path, record.title, record.markdown, JSON.stringify(record.sources), record.status,
      new Date().toISOString(), spaceActor(this.vault.principal, record.space_id), JSON.stringify(linkedPaths(record.markdown, record.path)),
      record.id, record.space_id, expected, record.space_id, record.path, record.id).run()
    if (!result.meta.changes) throw new VaultError('revision_conflict', 'Reload the file. Its revision or path changed.')
  }

  async delete(id: string, expected: number) {
    const record = await this.vault.read(id)
    await this.vault.assertSpaceAccess(record.space_id, 'manage')
    const { db, principal } = this.vault
    const [entry, , , removed] = await db.batch([
      db.prepare(`
        INSERT INTO changes (space_id, record_id, revision, kind, committed_at, writer_id)
        SELECT space_id, id, revision + 1, 'deleted', ?, ?
        FROM records WHERE id = ? AND space_id = ? AND revision = ?
      `).bind(new Date().toISOString(), spaceActor(principal, record.space_id), id, record.space_id, expected),
      db.prepare(`
        DELETE FROM checkup_outcomes
        WHERE checkup_id IN (SELECT id FROM checkups WHERE space_id = ?1)
          AND EXISTS (SELECT 1 FROM records WHERE id = ?2 AND space_id = ?1 AND revision = ?3)
          AND (EXISTS (
            SELECT 1 FROM changes WHERE record_id = ?2 AND space_id = ?1
              AND sequence IN (SELECT value FROM json_each(checkup_outcomes.examined_sequences))
          ) OR EXISTS (
            SELECT 1 FROM json_each(checkup_outcomes.issue_outcomes) outcome
            JOIN issues i ON i.id = json_extract(outcome.value, '$.issue_id') AND i.space_id = ?1
            JOIN json_each(i.record_ids) affected ON affected.value = ?2
          ))
      `).bind(record.space_id, id, expected),
      db.prepare(`
        DELETE FROM issues WHERE space_id = ? AND EXISTS (
          SELECT 1 FROM json_each(issues.record_ids) WHERE value = ?
        ) AND EXISTS (SELECT 1 FROM records WHERE id = ? AND space_id = ? AND revision = ?)
      `).bind(record.space_id, id, id, record.space_id, expected),
      db.prepare('DELETE FROM records WHERE id = ? AND space_id = ? AND revision = ?')
        .bind(id, record.space_id, expected),
    ])
    if (!entry?.meta.changes || !removed?.meta.changes) {
      throw new VaultError('revision_conflict', 'Reload the file before deleting this revision.')
    }
  }

  async issues(spaceId: string) {
    const space = await this.vault.assertSpaceAccess(spaceId)
    if (space.teamId) await this.vault.assertSpaceAccess(spaceId, 'manage')
    return (await this.vault.db.prepare(`
      SELECT ${issueColumns} FROM issues i WHERE i.space_id = ? AND i.status IN ('open', 'deferred')
      ORDER BY i.reported_at DESC, i.id LIMIT 50
    `).bind(spaceId).all<StoredIssue>()).results.map(reviewIssue)
  }

  async reviewOverview(spaceId: string) {
    const space = await this.vault.assertSpaceAccess(spaceId)
    if (space.teamId) await this.vault.assertSpaceAccess(spaceId, 'manage')
    const { db } = this.vault
    const [counts, settings, history] = await db.batch<Record<string, unknown>>([
      db.prepare(`
        SELECT
          (SELECT COUNT(*) FROM changes j LEFT JOIN reviewed_changes r ON r.sequence = j.sequence
           WHERE j.space_id = ?1 AND r.sequence IS NULL) AS pending,
          (SELECT MAX(completed_at) FROM checkups WHERE space_id = ?1) AS last_review
      `).bind(spaceId),
      db.prepare('SELECT weekly, change_threshold, configured_at FROM review_preferences WHERE space_id = ?').bind(spaceId),
      recentOutcomes(db, spaceId),
    ])
    const pending = Number(counts?.results[0]?.pending ?? 0)
    const lastReview = counts?.results[0]?.last_review
    const preference = settings?.results[0]
    const weekly = preference?.weekly === 1
    const threshold = Number(preference?.change_threshold ?? 0)
    const since = String(lastReview ?? preference?.configured_at ?? '')
    const due = (weekly && Date.now() - Date.parse(since) >= 7 * 86_400_000) ||
      (threshold > 0 && pending >= threshold)
    return { weekly, threshold, pending, due, history: ((history?.results ?? []) as StoredOutcome[]).map(reviewOutcome) }
  }

  async reviewDate(spaceId: string, recordId: string) {
    await this.vault.assertSpaceAccess(spaceId)
    const row = await this.vault.db.prepare(`
      SELECT due.review_on FROM record_review_dates due JOIN records r ON r.id = due.record_id
      WHERE r.space_id = ? AND r.id = ?
    `).bind(spaceId, recordId).first<{ review_on: string }>()
    return row?.review_on ?? ''
  }

  async setReviewDate(spaceId: string, recordId: string, revision: number, date: string) {
    const { db } = this.vault
    await this.vault.assertSpaceAccess(spaceId, 'manage')
    const current = 'SELECT id FROM records WHERE space_id = ?1 AND id = ?2 AND revision = ?3'
    const update = date ? db.prepare(`
      INSERT INTO record_review_dates (record_id, review_on)
      SELECT id, ?4 FROM (${current}) WHERE true
      ON CONFLICT(record_id) DO UPDATE SET review_on = excluded.review_on
    `).bind(spaceId, recordId, revision, date) : db.prepare(`
      DELETE FROM record_review_dates WHERE record_id IN (${current})
    `).bind(spaceId, recordId, revision)
    const [matched] = await db.batch([db.prepare(current).bind(spaceId, recordId, revision), update])
    if (!matched?.results.length) throw new VaultError('revision_conflict', 'Reload the note before changing its review date.')
  }

  async setReviewPreferences(spaceId: string, weekly: boolean, threshold: number) {
    await this.vault.assertSpaceAccess(spaceId, 'manage')
    await this.vault.db.prepare(`
      INSERT INTO review_preferences (space_id, weekly, change_threshold, configured_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (space_id) DO UPDATE SET weekly = excluded.weekly, change_threshold = excluded.change_threshold,
        configured_at = CASE WHEN weekly <> excluded.weekly THEN excluded.configured_at ELSE configured_at END
    `).bind(spaceId, weekly ? 1 : 0, threshold, new Date().toISOString()).run()
  }

  async resolveIssue(spaceId: string, id: string, status: 'resolved' | 'dismissed' | 'deferred') {
    await this.vault.assertSpaceAccess(spaceId, 'manage')
    const result = await this.vault.db.prepare(`
      UPDATE issues SET status = ?, closed_at = ?, closed_by = ?
      WHERE id = ? AND space_id = ? AND status IN ('open', 'deferred')
    `).bind(status, new Date().toISOString(), spaceActor(this.vault.principal, spaceId), id, spaceId).run()
    if (!result.meta.changes) throw new VaultError('not_found', 'This issue is unavailable.')
  }

  async connections(spaceId: string) {
    const space = await this.vault.assertSpaceAccess(spaceId)
    return (await this.vault.db.prepare(`
      SELECT c.id, c.label, c.expires_at, c.revoked_at, cs.access
      FROM connections c JOIN connection_spaces cs ON cs.connection_id = c.id AND cs.vault_id = c.vault_id
      LEFT JOIN team_agent_bindings a ON a.connection_id = c.id
      WHERE cs.space_id = ? AND cs.vault_id = ? AND c.role = 'agent'
        AND (? IS NULL OR a.membership_id = ?)
      ORDER BY c.revoked_at IS NOT NULL, c.label, c.id LIMIT 50
    `).bind(spaceId, spaceVault(this.vault.principal, spaceId),
      space.teamId && space.role !== 'manager' ? space.membershipId : null, space.membershipId ?? null).all<{
      id: string; label: string; expires_at: string; revoked_at: string | null; access: 'read' | 'write'
    }>()).results
  }

  async createConnection(spaceId: string, label: string, access: 'read' | 'write') {
    const space = await this.vault.assertSpaceAccess(spaceId, access)
    const { db, principal } = this.vault
    const id = crypto.randomUUID()
    const bytes = crypto.getRandomValues(new Uint8Array(32))
    const token = `uam_${btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')}`
    const expires = new Date(Date.now() + 30 * 86_400_000).toISOString()
    const tokenHash = await hashToken(token)
    if (space.teamId) {
      const created = await createTeamAgent(db, { id, member: space.membershipId, human: principal.id, team: space.teamId,
        space: spaceId, label, tokenHash, expires, access })
      if (!created) throw new VaultError('not_found', 'This memory space is unavailable.')
      return token
    }
    await db.batch([
      db.prepare(`
        INSERT INTO connections (id, vault_id, label, role, token_hash, expires_at)
        VALUES (?, ?, ?, 'agent', ?, ?)
      `).bind(id, principal.vault_id, label, tokenHash, expires),
      db.prepare('INSERT INTO connection_spaces (vault_id, connection_id, space_id, access) VALUES (?, ?, ?, ?)')
        .bind(principal.vault_id, id, spaceId, access),
    ])
    return token
  }

  async revokeConnection(spaceId: string, id: string) {
    const { db, principal } = this.vault
    const space = await this.vault.assertSpaceAccess(spaceId)
    if (space.teamId) {
      const result = await db.prepare(`
        UPDATE connections SET revoked_at = ?1 WHERE id = ?2 AND vault_id = ?3 AND revoked_at IS NULL
          AND EXISTS (
            SELECT 1 FROM team_agent_bindings a JOIN effective_team_spaces g ON g.space_id = a.space_id AND g.team_id = a.team_id
            WHERE a.connection_id = ?2 AND a.space_id = ?4 AND g.membership_id = ?5
              AND (g.role = 'manager' OR a.membership_id = g.membership_id)
          )
      `).bind(new Date().toISOString(), id, space.teamId, spaceId, space.membershipId).run()
      if (!result.meta.changes) throw new VaultError('not_found', 'The connection has already been revoked or is unavailable.')
      return
    }
    const canWrite = space.access === 'write'
    const result = await db.prepare(`
      UPDATE connections SET revoked_at = ?
      WHERE id = ? AND vault_id = ? AND role = 'agent' AND revoked_at IS NULL
        AND (? OR token_hash = 'oauth:' || connections.id)
        AND EXISTS (SELECT 1 FROM connection_spaces WHERE connection_id = ? AND space_id = ?)
    `).bind(new Date().toISOString(), id, principal.vault_id, canWrite, id, spaceId).run()
    if (!result.meta.changes) {
      await this.vault.assertSpaceAccess(spaceId, 'write')
      throw new VaultError('not_found', 'The connection has already been revoked or is unavailable.')
    }
  }

  async export(spaceIds: string[], includeHistory = false) {
    await Promise.all(spaceIds.map((spaceId) => this.vault.assertExportSpace(spaceId)))
    const scopes = JSON.stringify(spaceIds)
    const [records, noteLinks, typed, revisions] = await this.vault.db.batch<Record<string, unknown>>([
      this.vault.db.prepare(`
        SELECT r.id, r.space_id, r.path, r.title, r.type, r.status, r.markdown, r.sources, r.revision,
               r.created_at, r.updated_at, s.title AS space, c.label AS writer, r.import_origin, r.seed_origin
        FROM records r JOIN spaces s ON s.id = r.space_id JOIN connections c ON c.id = r.writer_id
        WHERE r.space_id IN (SELECT value FROM json_each(?))
        ORDER BY r.space_id, r.path
      `).bind(scopes),
      this.vault.db.prepare(`
        SELECT space_id, source_id, target_id, target_path, 'links_to' AS kind
        FROM note_links WHERE space_id IN (SELECT value FROM json_each(?))
      `).bind(scopes),
      this.vault.db.prepare(`
        SELECT id, space_id, source_id, target_id, kind, status, source_revision, target_revision, evidence
        FROM relationships WHERE space_id IN (SELECT value FROM json_each(?))
      `).bind(scopes),
      ...(includeHistory ? [this.vault.db.prepare(`
        SELECT v.record_id, r.space_id, v.revision, v.path, v.title, v.type, v.status, v.markdown, v.sources,
               v.committed_at, c.label AS writer
        FROM revisions v JOIN records r ON r.id = v.record_id JOIN connections c ON c.id = v.writer_id
        WHERE r.space_id IN (SELECT value FROM json_each(?)) AND v.revision < r.revision
        ORDER BY r.space_id, v.record_id, v.revision
      `).bind(scopes)] : []),
    ])
    const entries: Record<string, Uint8Array> = {}
    const catalog = ((records?.results ?? []) as (OwnerEntry & { space_id: string; space: string;
      import_origin: string | null; seed_origin: string | null })[])
      .map(({ markdown, sources, import_origin, seed_origin, ...item }) => {
        const filename = `spaces/${item.space_id}/${item.path}`
        entries[filename] = strToU8(markdown)
        return { ...item, filename, sources: JSON.parse(sources) as unknown,
          ...(import_origin ? { imported_from: JSON.parse(import_origin) as unknown } : {}),
          ...(seed_origin ? { seeded_from: JSON.parse(seed_origin) as unknown } : {}) }
      })
    const history = ((revisions?.results ?? []) as ExportedRevision[]).map(({ markdown, sources, ...item }) => {
      const filename = `history/spaces/${item.space_id}/${item.record_id}/revision-${item.revision}.md`
      entries[filename] = strToU8(markdown)
      return { ...item, filename, sources: JSON.parse(sources) as unknown }
    })
    entries['manifest.json'] = strToU8(JSON.stringify({
      format_version: 1,
      records: catalog,
      relationships: [...(noteLinks?.results ?? []), ...(typed?.results ?? [])],
      ...(includeHistory ? { history: { records: history } } : {}),
    }, null, 2) + '\n')
    await Promise.all(spaceIds.map((spaceId) => this.vault.assertExportSpace(spaceId)))
    return Uint8Array.from(zipSync(entries, { level: 0 })).buffer
  }
}
