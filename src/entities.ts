import { z } from 'zod'
import { recordId, revisionNumber, VaultError } from './contracts'
import { json, readBody } from './http'
import { searchWords } from './search'
import { spaceActor, type Vault } from './vault'

const kind = z.enum(['person', 'project', 'decision', 'concept'])
const label = z.string().trim().min(1).max(100)
const date = z.iso.date()
const entity = z.object({ name: label, kind })
export const entityClaim = z.object({
  space_id: recordId,
  subject: entity,
  predicate: z.enum(['about', 'alias', 'depends_on', 'supports', 'supersedes']),
  object: entity.optional(),
  record_id: recordId,
  revision: revisionNumber,
  quote: z.string().min(1).max(600),
  valid_from: date.optional(),
  valid_until: date.optional(),
}).refine(({ predicate, object, valid_from, valid_until }) =>
  (predicate === 'about') === !object && (!valid_from || !valid_until || valid_from < valid_until))

type Claim = {
  id: string; entity_label: string; predicate: string; object_label: string; quote: string;
  title: string; revision: number; current_revision: number; record_id: string; status: string; ambiguous: number;
}

const safe = (value: string) => value.replace(/[&<>"']/g, (char) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char)

function entityKey(name: string) {
  return searchWords(name).join(' ')
}

export async function proposeEntity(vault: Vault, input: z.infer<typeof entityClaim>) {
  await vault.assertSpaceAccess(input.space_id, 'write')
  const subject = entityKey(input.subject.name)
  const object = input.object ? entityKey(input.object.name) : ''
  if (!subject || (input.object && (!object || subject === object))) {
    throw new VaultError('invalid_entity', 'Choose distinct entity names containing letters or numbers.')
  }
  const actor = spaceActor(vault.principal, input.space_id)
  const fields = [
    input.space_id, subject, input.subject.name, input.subject.kind, input.predicate, object,
    input.object?.name ?? '', input.object?.kind ?? 'concept', input.record_id, input.revision, input.quote,
    input.valid_from ?? '', input.valid_until ?? '',
  ] as const
  const result = await vault.db.prepare(`
    INSERT INTO entity_claims (id, space_id, entity_key, entity_label, entity_kind, predicate, object_key,
      object_label, object_kind, record_id, revision, quote, valid_from, valid_until, proposer_id, proposed_at)
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16
    FROM records r WHERE r.id = ?10 AND r.space_id = ?2 AND r.revision = ?11
      AND r.status NOT IN ('archived', 'superseded') AND instr(r.markdown, ?12) > 0
      AND (NOT EXISTS (SELECT 1 FROM teams t JOIN spaces s ON s.vault_id = t.id WHERE s.id = ?2)
        OR EXISTS (SELECT 1 FROM effective_team_writers WHERE space_id = ?2 AND actor_id = ?15))
    ON CONFLICT DO NOTHING RETURNING id, status
  `).bind(crypto.randomUUID(), ...fields, actor, new Date().toISOString()).first()
  if (result) return result
  const prior = await vault.db.prepare(`
    SELECT id, status FROM entity_claims WHERE space_id = ? AND entity_key = ? AND predicate = ? AND object_key = ?
    AND record_id = ? AND revision = ? AND quote = ? AND valid_from = ? AND valid_until = ?
  `).bind(input.space_id, subject, input.predicate, object, input.record_id, input.revision, input.quote,
    input.valid_from ?? '', input.valid_until ?? '').first()
  if (prior) return prior
  throw new VaultError('invalid_entity', 'Use an exact excerpt from a current record in this space.')
}

export async function reviewEntity(vault: Vault, space: string, id: string, status: 'accepted' | 'dismissed') {
  await vault.assertSpaceAccess(space, 'manage')
  const actor = spaceActor(vault.principal, space)
  const reviewedAt = new Date().toISOString()
  const update = vault.db.prepare(`
    UPDATE entity_claims SET status = ?1, reviewer_id = ?2, reviewed_at = ?3
    WHERE id = ?4 AND space_id = ?5 AND status = 'proposed'
    AND (NOT EXISTS (SELECT 1 FROM teams t JOIN spaces s ON s.vault_id = t.id WHERE s.id = ?5)
      OR EXISTS (SELECT 1 FROM effective_team_spaces WHERE space_id = ?5 AND actor_id = ?2 AND role = 'manager'))
    AND (?1 = 'dismissed' OR EXISTS (
      SELECT 1 FROM records r WHERE r.id = entity_claims.record_id AND r.space_id = ?5
      AND r.revision = entity_claims.revision AND r.status NOT IN ('archived', 'superseded')
    ))
    RETURNING id, status
  `).bind(status, actor, reviewedAt, id, space)
  const [result] = await vault.db.batch([
    update,
    vault.db.prepare(`
      INSERT OR IGNORE INTO knowledge_entities
      SELECT space_id, entity_key, entity_label, entity_kind FROM entity_claims
      WHERE id = ?1 AND space_id = ?2 AND status = 'accepted' AND reviewed_at = ?3
      UNION
      SELECT space_id, object_key, object_label, object_kind FROM entity_claims
      WHERE id = ?1 AND space_id = ?2 AND status = 'accepted' AND reviewed_at = ?3
        AND predicate NOT IN ('about', 'alias')
    `).bind(id, space, reviewedAt),
  ])
  if (!result?.results[0]) throw new VaultError('not_found', 'This proposal is unavailable or its evidence has changed.')
  return result.results[0]
}

export async function entityEvidence(db: D1Database, space: string, query: string, date: string) {
  const normalized = ` ${entityKey(query)} `
  const { results } = await db.prepare(`
    WITH active AS (
      SELECT c.* FROM entity_claims c JOIN records r ON r.id = c.record_id AND r.space_id = c.space_id
      WHERE c.space_id = ?1 AND c.status = 'accepted' AND r.revision = c.revision
      AND r.status NOT IN ('archived', 'superseded')
      AND (c.valid_from = '' OR c.valid_from <= ?3) AND (c.valid_until = '' OR c.valid_until > ?3)
    ), aliases AS (
      SELECT min(entity_key) AS key FROM active WHERE predicate = 'alias' AND instr(?2, ' ' || object_key || ' ') > 0
      GROUP BY object_key HAVING count(DISTINCT entity_key) = 1
    ), seeds AS (
      SELECT entity_key AS key FROM active WHERE instr(?2, ' ' || entity_key || ' ') > 0
      UNION SELECT key FROM aliases ORDER BY key LIMIT 8
    ), edge AS (
      SELECT entity_key AS source, object_key AS target FROM active
      WHERE predicate IN ('depends_on', 'supports')
      UNION SELECT object_key, entity_key FROM active WHERE predicate IN ('depends_on', 'supports', 'supersedes')
    ), neighbors AS (
      SELECT target AS key FROM edge JOIN seeds ON source = key GROUP BY target ORDER BY target LIMIT 16
    ), hops AS (
      SELECT target AS key FROM edge JOIN neighbors ON source = key GROUP BY target ORDER BY target LIMIT 20
    ), selected AS (
      SELECT key FROM seeds UNION SELECT key FROM neighbors UNION SELECT key FROM hops
    )
    SELECT a.record_id, a.revision, a.quote FROM active a JOIN selected s ON a.entity_key = s.key
    WHERE a.predicate <> 'alias' AND NOT EXISTS (
      SELECT 1 FROM active successor WHERE successor.predicate = 'supersedes' AND successor.object_key = a.entity_key
    )
    ORDER BY (a.entity_key IN (SELECT key FROM seeds)) DESC, a.record_id, a.quote LIMIT 25
  `).bind(space, normalized, date).all<{ record_id: string; revision: number; quote: string }>()
  return results
}

export async function entitiesRoute(request: Request, vault: Vault, space: string) {
  await vault.assertSpaceAccess(space, 'read')
  const manager = await vault.canAccessSpace(space, 'manage')
  if (request.method === 'POST') {
    if (!manager || request.headers.get('Origin') !== new URL(request.url).origin) return json({ code: 'forbidden' }, 403)
    if (!request.headers.get('Content-Type')?.startsWith('application/x-www-form-urlencoded')) {
      return json({ code: 'unsupported_media_type' }, 415)
    }
    const fields = new URLSearchParams(await readBody(request, 2048))
    const input = z.object({ id: recordId, decision: z.enum(['accepted', 'dismissed']) })
      .parse(Object.fromEntries(fields))
    await reviewEntity(vault, space, input.id, input.decision)
    return new Response(null, { status: 303, headers: {
      Location: `/vault/entities?space=${space}`, 'Cache-Control': 'no-store',
    } })
  }
  if (request.method !== 'GET') return json({ code: 'method_not_allowed' }, 405)
  const { results } = await vault.db.prepare(`
    SELECT c.id, c.entity_label, c.predicate, c.object_label, c.quote, r.title, c.revision,
      r.revision AS current_revision, c.record_id, c.status, (c.predicate = 'alias' AND EXISTS (
        SELECT 1 FROM entity_claims other JOIN records source ON source.id = other.record_id AND source.space_id = other.space_id
        WHERE other.space_id = c.space_id AND other.predicate = 'alias' AND other.status = 'accepted'
        AND other.object_key = c.object_key AND other.entity_key <> c.entity_key AND source.revision = other.revision
        AND source.status NOT IN ('archived', 'superseded')
      )) AS ambiguous
    FROM entity_claims c JOIN records r ON r.id = c.record_id AND r.space_id = c.space_id
    WHERE c.space_id = ? AND (c.status = 'accepted' OR (? AND c.status = 'proposed'))
    ORDER BY (c.status = 'proposed') DESC, c.proposed_at DESC, c.id LIMIT 100
  `).bind(space, Number(manager)).all<Claim>()
  await vault.assertSpaceAccess(space, 'read')
  const items = results.map((claim) => {
    const stale = claim.revision !== claim.current_revision
    const form = manager && claim.status === 'proposed' ? `<form class="row" method="post">
      <input type="hidden" name="id" value="${claim.id}">
      ${stale ? '' : '<button class="button button-primary" name="decision" value="accepted">Accept</button>'}
      <button class="button" name="decision" value="dismissed">Dismiss</button></form>` : ''
    return `<li class="panel panel-body stack"><h2>${safe(claim.entity_label)} · ${safe(claim.predicate.replaceAll('_', ' '))}
      ${safe(claim.object_label)}</h2><p><a href="/vault?space=${space}&amp;record=${claim.record_id}">${safe(claim.title)}</a>
      · Revision ${claim.revision} · ${stale ? 'Stale evidence' : claim.ambiguous ? 'Ambiguous alias' : claim.status}</p>
      ${stale ? '' : `<blockquote>${safe(claim.quote)}</blockquote>`}${form}</li>`
  })
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><title>Knowledge entities · UAM</title>
    <link rel="stylesheet" href="/vault/tokens.css"><link rel="stylesheet" href="/vault/explorer.css"></head>
    <body><main class="library stack"><a href="/vault?space=${space}">Vault</a><h1>Knowledge entities</h1>
    ${items.length ? `<ul class="stack" role="list">${items.join('')}</ul>` : '<p>No entity claims in this space yet.</p>'}</main></body></html>`, {
    headers: {
      'Content-Type': 'text/html; charset=UTF-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; style-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'",
    },
  })
}
