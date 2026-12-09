import { z } from 'zod'
import { projectTitle, recordId, VaultError } from './contracts'
import { type TeamRole, type TeamSpaceRole } from './team-access'
import { hashToken, type Principal } from './vault'

const invitationCode = z.string().regex(/^[\da-f]{64}$/)
const emailAddress = z.email().max(254).transform((email) => email.toLowerCase())
export const teamRole = z.enum(['owner', 'admin', 'member'])
export const teamSpaceRole = z.enum(['reader', 'editor', 'manager'])

type Team = { id: string; title: string; role: TeamRole }
type Member = { id: string; email: string; role: TeamRole }
type TeamSpace = { id: string; title: string }
type SpaceMember = { membership_id: string; space_id: string; role: TeamSpaceRole }
type Invitation = { id: string; team_id: string; title: string; space_id: string; space_title: string }

function unavailable() {
  return new VaultError('not_found', 'This team or invitation is unavailable.')
}

async function teamIdFor(ownerId: string, requestId: string, kind: string) {
  const hash = await hashToken(JSON.stringify([kind, ownerId, recordId.parse(requestId).toLowerCase()]))
  const variant = ((Number.parseInt(hash[16] ?? '0', 16) & 3) | 8).toString(16)
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-${variant}${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}

const activeMembership = `
  SELECT m.id, m.team_id, m.role FROM team_memberships m
  JOIN connections c ON c.id = m.owner_id AND c.role = 'owner' AND c.revoked_at IS NULL
  WHERE m.owner_id = ?1 AND m.team_id = ?2 AND m.revoked_at IS NULL
`
const canAdminister = `EXISTS (${activeMembership} AND m.role IN ('owner', 'admin'))`
const permittedTarget = `${canAdminister} AND (
  target.role = 'member' OR EXISTS (${activeMembership} AND m.role = 'owner')
)`

export class Teams {
  private readonly email: string

  constructor(private readonly db: D1Database, private readonly principal: Principal) {
    if (principal.role !== 'owner' || !principal.teamEnabled || !principal.email) throw unavailable()
    this.email = principal.email
  }

  async list() {
    const { results } = await this.db.prepare(`
      SELECT t.id, t.title, m.role FROM team_memberships m JOIN teams t ON t.id = m.team_id
      WHERE m.owner_id = ? AND m.revoked_at IS NULL ORDER BY t.title, t.id
    `).bind(this.principal.id).all<Team>()
    return results
  }

  async details(teamId: string) {
    const team = await this.db.prepare(`SELECT t.id, t.title, m.role FROM (${activeMembership}) m
      JOIN teams t ON t.id = m.team_id`).bind(this.principal.id, teamId).first<Team>()
    if (!team) throw unavailable()
    const authorizedSpaces = this.principal.spaces.filter((space) => space.teamId === teamId)
    if (team.role === 'member') return { team, authorizedSpaces, spaces: [], members: [], grants: [], invitations: [] }
    const [spaces, members, grants, invitations] = await this.db.batch<Record<string, unknown>>([
      this.db.prepare(`SELECT id, title FROM spaces WHERE vault_id = ? ORDER BY title, id`).bind(teamId),
      this.db.prepare(`
        SELECT m.id, u.owner_email AS email, m.role FROM team_memberships m
        JOIN connections c ON c.id = m.owner_id AND c.revoked_at IS NULL
        JOIN vaults u ON u.id = c.vault_id
        WHERE m.team_id = ? AND m.revoked_at IS NULL ORDER BY u.owner_email, m.id
      `).bind(teamId),
      this.db.prepare(`
        SELECT g.membership_id, g.space_id, g.role FROM team_space_grants g JOIN team_memberships m ON m.id = g.membership_id
        WHERE g.team_id = ? AND m.revoked_at IS NULL ORDER BY g.membership_id, g.space_id
      `).bind(teamId),
      this.db.prepare(`
        SELECT i.id, i.email, s.title AS space, i.expires_at FROM team_invites i JOIN spaces s ON s.id = i.space_id
        WHERE i.team_id = ? AND i.revoked_at IS NULL AND i.redeemed_at IS NULL AND i.expires_at > ?
        ORDER BY i.expires_at, i.id
      `).bind(teamId, new Date().toISOString()),
    ])
    return { team, authorizedSpaces, spaces: spaces?.results as TeamSpace[], members: members?.results as Member[],
      grants: grants?.results as SpaceMember[],
      invitations: invitations?.results as { id: string; email: string; space: string; expires_at: string }[] }
  }

  async create(name: string, requestId: string) {
    const title = projectTitle.parse(name)
    const team = await teamIdFor(this.principal.id, requestId, 'team')
    const membership = crypto.randomUUID()
    const actor = crypto.randomUUID()
    const space = crypto.randomUUID()
    const now = new Date().toISOString()
    try {
      await this.db.batch([
        this.db.prepare('INSERT INTO vaults (id) VALUES (?)').bind(team),
        this.db.prepare('INSERT INTO teams (id, title, created_at) VALUES (?, ?, ?)').bind(team, title, now),
        this.db.prepare(`
          INSERT INTO connections (id, vault_id, label, role, token_hash, expires_at)
          VALUES (?, ?, ?, 'owner', ?, ?)
        `).bind(actor, team, this.email, `team-actor:${actor}`, now),
        this.db.prepare(`
          INSERT INTO team_memberships (id, team_id, owner_id, actor_id, role, joined_at)
          VALUES (?, ?, ?, ?, 'owner', ?)
        `).bind(membership, team, this.principal.id, actor, now),
        this.db.prepare('INSERT INTO spaces (id, vault_id, title) VALUES (?, ?, ?)').bind(space, team, 'Shared memory'),
        this.db.prepare(`
          INSERT INTO team_space_grants (team_id, membership_id, space_id, role) VALUES (?, ?, ?, 'manager')
        `).bind(team, membership, space),
      ])
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('UNIQUE constraint failed: vaults.id')) throw error
      const existing = await this.db.prepare(`SELECT 1 FROM (${activeMembership})`).bind(this.principal.id, team).first()
      if (!existing) throw unavailable()
    }
    return team
  }

  async createSpace(teamId: string, name: string, requestId: string) {
    const title = projectTitle.parse(name)
    const space = await teamIdFor(teamId, requestId, 'team-space')
    const [result] = await this.db.batch([
      this.db.prepare(`
        INSERT INTO spaces (id, vault_id, title)
        SELECT ?3, ?2, ?4 WHERE ${canAdminister}
        ON CONFLICT (id) DO NOTHING
      `).bind(this.principal.id, teamId, space, title),
      this.db.prepare(`
        INSERT INTO team_space_grants (team_id, membership_id, space_id, role)
        SELECT m.team_id, m.id, s.id, 'manager' FROM (${activeMembership}) m
        JOIN spaces s ON s.vault_id = m.team_id AND s.id = ?3
        WHERE m.role IN ('owner', 'admin') ON CONFLICT (membership_id, space_id) DO NOTHING
      `).bind(this.principal.id, teamId, space),
    ])
    if (!result?.meta.changes) {
      const existing = await this.db.prepare(`SELECT 1 FROM spaces WHERE id = ?3 AND vault_id = ?2 AND ${canAdminister}`)
        .bind(this.principal.id, teamId, space).first()
      if (!existing) throw unavailable()
    }
    return space
  }

  async invite(teamId: string, spaceId: string, address: string) {
    const email = emailAddress.parse(address.trim())
    const code = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('')
    const expires = new Date(Date.now() + 7 * 86_400_000).toISOString()
    const [inserted] = await this.db.batch([
      this.db.prepare(`
        INSERT INTO team_invites (id, team_id, email, token_hash, space_id, expires_at)
        SELECT ?3, s.vault_id, ?4, ?5, s.id, ?6 FROM spaces s
        WHERE s.id = ?7 AND s.vault_id = ?2 AND s.is_personal = 0 AND ${canAdminister}
          AND NOT EXISTS (
            SELECT 1 FROM team_memberships m JOIN connections c ON c.id = m.owner_id
            JOIN vaults v ON v.id = c.vault_id
            WHERE m.team_id = ?2 AND m.revoked_at IS NULL AND v.owner_email = ?4
          )
      `).bind(this.principal.id, teamId, crypto.randomUUID(), email, await hashToken(code), expires, spaceId),
    ])
    if (!inserted?.meta.changes) throw unavailable()
    return code
  }

  async invitation(value: string) {
    const code = invitationCode.parse(value)
    const invitation = await this.db.prepare(`
      SELECT i.id, i.team_id, t.title, i.space_id, s.title AS space_title
      FROM team_invites i JOIN teams t ON t.id = i.team_id JOIN spaces s ON s.vault_id = i.team_id AND s.id = i.space_id
      WHERE i.token_hash = ? AND i.email = ? AND i.redeemed_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?
    `).bind(await hashToken(code), this.email, new Date().toISOString()).first<Invitation>()
    if (!invitation) throw unavailable()
    return invitation
  }

  async accept(value: string) {
    const invite = await this.invitation(value)
    const member = crypto.randomUUID()
    const actor = crypto.randomUUID()
    const now = new Date().toISOString()
    const [created] = await this.db.batch([
      this.db.prepare(`
        INSERT INTO connections (id, vault_id, label, role, token_hash, expires_at)
        SELECT ?1, i.team_id, i.email, 'owner', ?2, ?3 FROM team_invites i
        JOIN connections c ON c.id = ?6 AND c.role = 'owner' AND c.revoked_at IS NULL
        JOIN vaults v ON v.id = c.vault_id AND v.owner_email = i.email
        WHERE i.id = ?4 AND i.email = ?5 AND i.redeemed_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?3
          AND NOT EXISTS (
            SELECT 1 FROM team_memberships m WHERE m.team_id = i.team_id AND m.owner_id = c.id AND m.revoked_at IS NULL
          )
      `).bind(actor, `team-actor:${actor}`, now, invite.id, this.email, this.principal.id),
      this.db.prepare(`
        INSERT INTO team_memberships (id, team_id, owner_id, actor_id, role, joined_at)
        SELECT ?, vault_id, ?, id, 'member', ? FROM connections WHERE id = ?
      `).bind(member, this.principal.id, now, actor),
      this.db.prepare(`
        INSERT INTO team_space_grants (team_id, membership_id, space_id, role)
        SELECT team_id, id, ?, 'reader' FROM team_memberships WHERE id = ?
      `).bind(invite.space_id, member),
      this.db.prepare(`
        UPDATE team_invites SET redeemed_at = ?, redeemed_by = ?
        WHERE id = ? AND EXISTS (SELECT 1 FROM team_memberships WHERE id = ?)
      `).bind(now, member, invite.id, member),
    ])
    if (!created?.meta.changes) throw unavailable()
    return invite.space_id
  }

  async revokeInvite(teamId: string, inviteId: string) {
    const result = await this.db.prepare(`
      UPDATE team_invites SET revoked_at = ?4
      WHERE id = ?3 AND team_id = ?2 AND revoked_at IS NULL AND redeemed_at IS NULL AND ${canAdminister}
    `).bind(this.principal.id, teamId, inviteId, new Date().toISOString()).run()
    if (!result.meta.changes) throw unavailable()
  }

  async changeRole(teamId: string, memberId: string, role: TeamRole) {
    try {
      const result = await this.db.prepare(`
        UPDATE team_memberships AS target SET role = ?4
        WHERE target.team_id = ?2 AND target.id = ?3 AND target.revoked_at IS NULL
          AND EXISTS (${activeMembership} AND m.role = 'owner')
      `).bind(this.principal.id, teamId, memberId, role).run()
      if (!result.meta.changes) throw unavailable()
    } catch (error) {
      if (error instanceof Error && error.message.includes('team_last_owner')) {
        throw new VaultError('team_last_owner', 'Assign another team owner first.')
      }
      throw error
    }
  }

  async remove(teamId: string, memberId: string) {
    try {
      const result = await this.db.prepare(`
        UPDATE team_memberships AS target SET revoked_at = ?4
        WHERE target.team_id = ?2 AND target.id = ?3 AND target.revoked_at IS NULL AND ${permittedTarget}
      `).bind(this.principal.id, teamId, memberId, new Date().toISOString()).run()
      if (!result.meta.changes) throw unavailable()
    } catch (error) {
      if (error instanceof Error && error.message.includes('team_last_owner')) {
        throw new VaultError('team_last_owner', 'Assign another team owner first.')
      }
      throw error
    }
  }

  async setSpaceGrant(teamId: string, memberId: string, spaceId: string, role: TeamSpaceRole | null) {
    if (!role) {
      const result = await this.db.prepare(`
        DELETE FROM team_space_grants WHERE team_id = ?2 AND membership_id = ?3 AND space_id = ?4
          AND EXISTS (SELECT 1 FROM team_memberships target WHERE target.team_id = ?2 AND target.id = ?3
            AND target.revoked_at IS NULL AND ${permittedTarget})
      `).bind(this.principal.id, teamId, memberId, spaceId).run()
      if (!result.meta.changes) throw unavailable()
      return
    }
    const result = await this.db.prepare(`
      INSERT INTO team_space_grants (team_id, membership_id, space_id, role)
      SELECT s.vault_id, target.id, s.id, ?5 FROM spaces s
      JOIN team_memberships target ON target.team_id = s.vault_id AND target.id = ?3
      WHERE s.vault_id = ?2 AND s.id = ?4 AND target.revoked_at IS NULL AND ${permittedTarget}
      ON CONFLICT (membership_id, space_id) DO UPDATE SET role = excluded.role
    `).bind(this.principal.id, teamId, memberId, spaceId, role).run()
    if (!result.meta.changes) throw unavailable()
  }
}
