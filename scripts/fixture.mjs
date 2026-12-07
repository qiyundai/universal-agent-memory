import { createHash, randomBytes, randomUUID } from 'node:crypto'

export function makeFixture() {
  const vault = randomUUID()
  const otherVault = randomUUID()
  const space = randomUUID()
  const privateSpace = randomUUID()
  const otherSpace = randomUUID()
  const stateId = randomUUID()
  const privateId = randomUUID()
  const otherId = randomUUID()
  const now = new Date().toISOString()
  const future = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString()
  const expired = new Date(Date.now() - 1).toISOString()
  const client = (label, scope = space, tenant = vault, access = 'write', role = 'agent', expires = future) => ({
    id: randomUUID(),
    label,
    scope,
    tenant,
    access,
    role,
    expires,
    token: `uam_${randomBytes(32).toString('base64url')}`,
  })
  return {
    vault, otherVault, space, privateSpace, otherSpace, stateId, privateId, otherId, now,
    clients: {
      owner: client('Trial owner', space, vault, 'write', 'owner'),
      codex: client('Codex'),
      claude: client('Claude'),
      chatgpt: client('ChatGPT'),
      reader: client('Read-only client', space, vault, 'read'),
      outsider: client('Other project', privateSpace),
      secondOwner: client('Second account', otherSpace, otherVault, 'write', 'owner'),
      expired: client('Expired connection', space, vault, 'write', 'agent', expired),
    },
  }
}

export function quote(value) {
  return `'${value.replaceAll("'", "''")}'`
}

export function fixtureSql(fixture) {
  const { vault, otherVault, space, privateSpace, otherSpace, now, clients, hosted } = fixture
  const ownerEmail = hosted ? quote(hosted.ownerEmail) : 'NULL'
  const statements = [
    `INSERT INTO vaults (id, owner_email) VALUES (${quote(vault)}, ${ownerEmail}), (${quote(otherVault)}, NULL)
      ON CONFLICT (id) DO NOTHING`,
    `INSERT INTO spaces (id, vault_id, title) VALUES
      (${quote(space)}, ${quote(vault)}, 'Harbor Sketch'),
      (${quote(privateSpace)}, ${quote(vault)}, 'Unrelated Observatory'),
      (${quote(otherSpace)}, ${quote(otherVault)}, 'Second Account') ON CONFLICT (id) DO NOTHING`,
  ]
  for (const client of Object.values(clients)) {
    const hash = createHash('sha256').update(client.token).digest('hex')
    const expires = hosted && client.role === 'owner' ? now : client.expires
    statements.push(`INSERT INTO connections (id, vault_id, label, role, token_hash, expires_at)
      VALUES (${[client.id, client.tenant, client.label, client.role, hash, expires].map(quote).join(', ')})
      ON CONFLICT (id) DO NOTHING`)
    statements.push(`INSERT INTO connection_spaces (vault_id, connection_id, space_id, access)
      VALUES (${[client.tenant, client.id, client.scope, client.access].map(quote).join(', ')})
      ON CONFLICT (connection_id, space_id) DO NOTHING`)
  }
  for (const [id, scope, path, title, body, writer] of [
    [fixture.stateId, space, 'state.md', 'Harbor Sketch state', 'The lighthouse display is in planning. Verify the glow timing during the trial.', clients.owner.id],
    [fixture.privateId, privateSpace, 'state.md', 'Private Observatory', 'Hidden marker ultramarine-observatory.', clients.outsider.id],
    [fixture.otherId, otherSpace, 'state.md', 'Private Second Account', 'Hidden marker ultramarine-second-account.', clients.secondOwner.id],
  ]) {
    statements.push(`INSERT INTO records (id, space_id, path, title, type, status, markdown, sources,
      revision, created_at, updated_at, writer_id)
      VALUES (${[id, scope, path, title, 'state', 'active', body, '[]'].map(quote).join(', ')},
      1, ${[now, now, writer].map(quote).join(', ')}) ON CONFLICT (id) DO NOTHING`)
  }
  return statements.join(';\n') + ';\n'
}
