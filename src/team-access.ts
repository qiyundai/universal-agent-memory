export type TeamEnvironment = {
  UAM_TEAMS?: string
  UAM_TEAM_STAFF?: string
}

export type TeamSpaceRole = 'reader' | 'editor' | 'manager'
export type TeamRole = 'owner' | 'admin' | 'member'

export function teamAccessEnabled(env: TeamEnvironment, email: string) {
  if (env.UAM_TEAMS !== 'enabled') return false
  const normalized = email.trim().toLowerCase()
  return (env.UAM_TEAM_STAFF ?? '').split(',').some((entry) => entry.trim().toLowerCase() === normalized && normalized !== '')
}

export type TeamSpaceRow = {
  membership_id: string
  owner_id: string
  actor_id: string
  team_id: string
  team_title: string
  email: string
  space_id: string
  title: string
  role: TeamSpaceRole
}

export async function teamSpaces(db: D1Database, ownerId: string) {
  const { results } = await db.prepare(`
    SELECT * FROM effective_team_spaces WHERE owner_id = ? ORDER BY team_title, team_id, title, space_id
  `).bind(ownerId).all<TeamSpaceRow>()
  return results
}

export async function teamAgentSpace(db: D1Database, connectionId: string) {
  return db.prepare(`
    SELECT g.*, cs.access FROM team_agent_bindings a
    JOIN effective_team_spaces g ON g.membership_id = a.membership_id AND g.team_id = a.team_id AND g.space_id = a.space_id
    JOIN connections c ON c.id = a.connection_id AND c.vault_id = a.team_id AND c.role = 'agent'
    JOIN connection_spaces cs ON cs.connection_id = c.id AND cs.vault_id = c.vault_id AND cs.space_id = a.space_id
    WHERE c.id = ? AND c.revoked_at IS NULL AND c.expires_at > ?
  `).bind(connectionId, new Date().toISOString()).first<TeamSpaceRow & { access: 'read' | 'write' }>()
}

export async function createTeamAgent(db: D1Database, input: {
  id: string; member: string; human: string; team: string; space: string; label: string;
  tokenHash: string; expires: string; access: 'read' | 'write';
}) {
  const [created] = await db.batch([
    db.prepare(`
      INSERT INTO connections (id, vault_id, label, role, token_hash, expires_at)
      SELECT ?, g.team_id, ?, 'agent', ?, ?
      FROM effective_team_spaces g
      WHERE g.membership_id = ? AND g.owner_id = ? AND g.team_id = ? AND g.space_id = ?
        AND (? = 'read' OR g.role <> 'reader')
    `).bind(input.id, input.label, input.tokenHash, input.expires,
      input.member, input.human, input.team, input.space, input.access),
    db.prepare(`
      INSERT INTO connection_spaces (vault_id, connection_id, space_id, access)
      SELECT vault_id, id, ?, ? FROM connections WHERE id = ? AND vault_id = ?
    `).bind(input.space, input.access, input.id, input.team),
    db.prepare(`
      INSERT INTO team_agent_bindings (team_id, connection_id, membership_id, space_id)
      SELECT vault_id, id, ?, ? FROM connections WHERE id = ? AND vault_id = ?
    `).bind(input.member, input.space, input.id, input.team),
  ])
  return created?.meta.changes === 1
}
