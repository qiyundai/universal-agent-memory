import { z } from 'zod'
import { sourceReference, sources, VaultError } from './contracts'
import { requireSpace, type Vault } from './vault'

export const profileFieldKey = z.string().trim().regex(/^[a-z][a-z0-9_]{0,63}$/, 'Use a lowercase key with letters, digits, or underscores.')

export const profileDraft = z.object({
  key: profileFieldKey,
  label: z.string().trim().min(1, 'Enter a label.').max(80),
  value: z.string().trim().min(1, 'Enter the field value.').max(2000),
  sourceLabel: z.string().trim().max(160),
  sourceUrl: z.string().trim().refine((url) => !url || sourceReference.shape.url.safeParse(url).success, 'Enter a valid HTTP or HTTPS source URL.'),
}).refine(({ sourceLabel, sourceUrl }) => !sourceUrl || Boolean(sourceLabel), { path: ['sourceLabel'], message: 'Enter a label for the source.' })
  .refine(({ sourceLabel, sourceUrl }) => !sourceLabel || Boolean(sourceUrl), { path: ['sourceUrl'], message: 'Enter the source URL.' })

export type ProfileFieldRow = {
  space_id: string
  field_key: string
  revision: number
  label: string
  value_text: string
  sources: string
  verified_at: string | null
  committed_at: string
}

type ProfileFieldSummary = Pick<ProfileFieldRow, 'field_key' | 'label' | 'revision' | 'verified_at'>

export function profileField({ value_text, sources: serialized, ...field }: ProfileFieldRow) {
  return { ...field, value: value_text, sources: sources.parse(JSON.parse(serialized)) }
}

export class PersonalProfile {
  constructor(readonly vault: Vault) {}

  space() {
    const { db, principal } = this.vault
    const access = principal.role === 'owner' ? 'write' : 'read'
    return db.prepare(`
      SELECT s.id, s.title FROM spaces s
      JOIN connection_spaces cs ON cs.space_id = s.id AND cs.vault_id = s.vault_id
      WHERE s.vault_id = ? AND s.kind = 'personal' AND cs.connection_id = ? AND cs.access = ?
    `).bind(principal.vault_id, principal.id, access).first<{ id: string; title: string }>()
  }

  private requireOwner() {
    if (this.vault.principal.role !== 'owner') throw new VaultError('owner_required', 'Sign in as the owner to edit your profile.')
  }

  async requireOwnerSpace(spaceId: string) {
    this.requireOwner()
    requireSpace(this.vault.principal, spaceId, true)
    if ((await this.space())?.id !== spaceId) throw new VaultError('not_found', 'Personal space unavailable.')
  }

  async createSpace() {
    this.requireOwner()
    const { db, principal } = this.vault
    await db.batch([
      db.prepare(`
        INSERT INTO spaces (id, vault_id, title, kind) VALUES (?, ?, 'Personal', 'personal')
        ON CONFLICT DO NOTHING
      `).bind(crypto.randomUUID(), principal.vault_id),
      db.prepare(`
        INSERT INTO connection_spaces (vault_id, connection_id, space_id, access)
        SELECT s.vault_id, ?, s.id, 'write' FROM spaces s WHERE s.vault_id = ? AND s.kind = 'personal'
        ON CONFLICT (connection_id, space_id) DO NOTHING
      `).bind(principal.id, principal.vault_id),
    ])
    const space = await this.space()
    if (!space) throw new VaultError('not_found', 'Personal space unavailable.')
    return space.id
  }

  async list(spaceId: string) {
    await this.requireOwnerSpace(spaceId)
    const { results } = await this.vault.db.prepare(`
      SELECT field_key, label, revision, verified_at FROM current_profile_fields
      WHERE space_id = ? ORDER BY label COLLATE NOCASE, field_key
    `).bind(spaceId).all<ProfileFieldSummary>()
    return results
  }

  async history(spaceId: string, key: string) {
    await this.requireOwnerSpace(spaceId)
    const { results } = await this.vault.db.prepare(`
      SELECT space_id, field_key, label, value_text, sources, revision, verified_at, committed_at
      FROM profile_revisions WHERE space_id = ? AND field_key = ? ORDER BY revision DESC LIMIT 20
    `).bind(spaceId, key).all<ProfileFieldRow>()
    if (!results.length) throw new VaultError('not_found', 'Profile field unavailable.')
    return results.map(profileField)
  }

  async save(spaceId: string, draft: z.infer<typeof profileDraft>, expected: number) {
    await this.requireOwnerSpace(spaceId)
    const { db, principal } = this.vault
    const references = draft.sourceUrl ? [{ label: draft.sourceLabel, url: draft.sourceUrl }] : []
    const result = await db.prepare(`
      INSERT INTO profile_revisions (space_id, field_key, revision, label, value_text, sources, committed_at, writer_id)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?
      WHERE COALESCE((SELECT revision FROM current_profile_fields WHERE space_id = ? AND field_key = ?), 0) = ?
      ON CONFLICT (space_id, field_key, revision) DO NOTHING
    `).bind(spaceId, draft.key, expected + 1, draft.label, draft.value, JSON.stringify(references),
      new Date().toISOString(), principal.id, spaceId, draft.key, expected).run()
    if (!result.meta.changes) throw new VaultError('revision_conflict', 'Open the latest profile field before saving.')
  }

  async verify(spaceId: string, key: string, expected: number, verified: boolean) {
    await this.requireOwnerSpace(spaceId)
    const { db, principal } = this.vault
    const now = new Date().toISOString()
    const result = await db.prepare(`
      INSERT INTO profile_revisions (space_id, field_key, revision, label, value_text, sources, verified_at, committed_at, writer_id)
      SELECT space_id, field_key, revision + 1, label, value_text, sources, ?, ?, ?
      FROM current_profile_fields WHERE space_id = ? AND field_key = ? AND revision = ?
      ON CONFLICT (space_id, field_key, revision) DO NOTHING
    `).bind(verified ? now : null, now, principal.id, spaceId, key, expected).run()
    if (!result.meta.changes) throw new VaultError('revision_conflict', 'Open the latest profile field before changing its verification.')
  }

  private async readSpace() {
    const { principal } = this.vault
    if (principal.role === 'agent' && principal.scope === 'profile') {
      const space = await this.space()
      if (space) return space.id
    }
    throw new VaultError('not_found', 'Personal profile unavailable.')
  }

  async find(query: string) {
    const spaceId = await this.readSpace()
    const term = query.toLowerCase()
    const { results } = await this.vault.db.prepare(`
      SELECT field_key AS key, label FROM current_profile_fields
      WHERE space_id = ? AND verified_at IS NOT NULL
        AND (instr(lower(label), ?) > 0 OR instr(field_key, ?) > 0 OR instr(replace(field_key, '_', ' '), ?) > 0)
      ORDER BY field_key LIMIT 8
    `).bind(spaceId, term, term, term).all<{ key: string; label: string }>()
    return { fields: results }
  }

  async retrieve(keys: string[]) {
    const spaceId = await this.readSpace()
    const { results } = await this.vault.db.prepare(`
      SELECT space_id, field_key, label, value_text, sources, revision, verified_at, committed_at
      FROM current_profile_fields WHERE space_id = ? AND verified_at IS NOT NULL
        AND field_key IN (SELECT value FROM json_each(?)) ORDER BY field_key
    `).bind(spaceId, JSON.stringify(keys)).all<ProfileFieldRow>()
    return { fields: results.map((row) => {
      const { field_key: key, label, value, sources: references, revision, verified_at } = profileField(row)
      return { key, label, value, sources: references, revision, verified_at }
    }) }
  }
}
