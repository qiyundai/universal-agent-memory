import { hashToken } from './vault'

export async function hasOwnerInvite(db: D1Database, email: string) {
  return Boolean(await db.prepare(`
    SELECT 1 FROM owner_invites WHERE email = ? AND expires_at > ?
  `).bind(email, new Date().toISOString()).first())
}

export async function createHostedVault(db: D1Database, email: string, project: string) {
  const now = new Date().toISOString()
  const vaultId = crypto.randomUUID()
  const ownerId = crypto.randomUUID()
  const personalId = crypto.randomUUID()
  const projectId = crypto.randomUUID()
  const [created] = await db.batch([
    db.prepare(`
      INSERT INTO vaults (id, owner_email)
      SELECT ?, email FROM owner_invites WHERE email = ? AND expires_at > ?
      ON CONFLICT (owner_email) DO NOTHING
    `).bind(vaultId, email, now),
    db.prepare(`
      INSERT INTO spaces (id, vault_id, title, kind)
      SELECT ?, id, 'Personal', 'personal' FROM vaults WHERE id = ?
      UNION ALL
      SELECT ?, id, ?, 'project' FROM vaults WHERE id = ?
    `).bind(personalId, vaultId, projectId, project, vaultId),
    db.prepare(`
      INSERT INTO connections (id, vault_id, label, role, token_hash, expires_at)
      SELECT ?, id, 'Vault owner', 'owner', ?, ? FROM vaults WHERE id = ?
    `).bind(ownerId, await hashToken(crypto.randomUUID()), now, vaultId),
    db.prepare(`
      INSERT INTO connection_spaces (vault_id, connection_id, space_id, access)
      SELECT vault_id, ?, id, 'write' FROM spaces WHERE vault_id = ?
    `).bind(ownerId, vaultId),
    db.prepare(`
      DELETE FROM owner_invites WHERE email = ? AND EXISTS (SELECT 1 FROM vaults WHERE id = ?)
    `).bind(email, vaultId),
  ])
  return created?.meta.changes ? projectId : null
}
