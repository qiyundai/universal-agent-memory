import { z } from 'zod'
import { Checkups } from '../checkups'
import {
  createRecord, issueStatus, recordId, recordPatch, revisionNumber, VaultError,
} from '../contracts'
import { recordRelationships, reviewRelationship } from '../graph'
import { json, readBody, RequestTooLarge } from '../http'
import { markdownParser } from '../markdown'
import { createHostedVault, hasOwnerInvite } from '../onboarding'
import { OwnerVault } from '../owner'
import { authenticate, authenticateOwner, requireSpace, Vault } from '../vault'
import {
  connectionsPage, detail, document, editor, html, loginPage, ownerSetupPage, recordList, reviewPage, shell, vaultUrl,
  type VaultPage,
} from './views'
import tokensCss from './tokens.css'
import explorerCss from './explorer.css'
import explorerScript from './explorer.client.js'
import dmSans from './fonts/dm-sans.woff2'

const sessionCookie = 'uam_trial'
const csp = "default-src 'none'; style-src 'self'; script-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
const allowedStatus = z.enum(['all', 'active', 'proposed', 'approved', 'superseded', 'archived'])
const projectName = z.string().trim().min(1, 'Enter a project name.').max(80, 'Use 80 characters or fewer.')

markdownParser.renderer.rules.image = (tokens, index) => html(tokens[index]?.content)

function page(body: string, status = 200, headers = new Headers()) {
  headers.set('Content-Type', 'text/html; charset=utf-8')
  headers.set('Content-Security-Policy', csp)
  headers.set('Cache-Control', 'no-store')
  headers.set('X-Content-Type-Options', 'nosniff')
  headers.set('Referrer-Policy', 'same-origin')
  return new Response(body, { status, headers })
}

function redirect(location: string, cookie?: string) {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' })
  if (cookie !== undefined) headers.set('Set-Cookie', cookie)
  return new Response(null, { status: 303, headers })
}

function asset(content: string | ArrayBuffer, type: string) {
  return new Response(content, {
    headers: { 'Content-Type': type, 'Cache-Control': 'max-age=300', 'X-Content-Type-Options': 'nosniff' },
  })
}

function localTrial(url: URL, env: Env) {
  return env.TRIAL_MODE === 'enabled' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

function cookieToken(request: Request) {
  for (const cookie of request.headers.get('Cookie')?.split(';') ?? []) {
    const [name, value] = cookie.trim().split('=')
    if (name === sessionCookie && value) return value
  }
  return null
}

function sessionValue(token: string, lifetime: number, secure: boolean) {
  return `${sessionCookie}=${token}; Path=/vault; Max-Age=${lifetime}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`
}

function notice(message: string, status: number) {
  return page(document('Vault message', `<main id="main" class="login"><div class="panel panel-body stack">
    <h1>Vault message</h1><p role="alert" class="notice">${html(message)}</p>
    <a class="button" href="/vault">Back to vault</a>
  </div></main>`), status)
}

async function ownerSession(request: Request, url: URL, env: Env, local: boolean) {
  if (!local) return json({ code: 'not_found' }, 404)
  const fields = new URLSearchParams(await readBody(request, 2048))
  if (fields.has('sign_out')) return redirect('/vault', sessionValue('', 0, url.protocol === 'https:'))
  const token = fields.get('key') ?? ''
  const principal = await authenticate(env.DB, `Bearer ${token}`)
  if (principal?.role !== 'owner') return page(loginPage(true, 'Check the trial owner key.'), 401)
  return redirect('/vault', sessionValue(token, 3600, url.protocol === 'https:'))
}

async function ownerSetup(request: Request, db: D1Database, email: string) {
  const fields = new URLSearchParams(await readBody(request, 2048))
  const project = fields.get('project') ?? ''
  const name = projectName.safeParse(project)
  if (!name.success) {
    return await hasOwnerInvite(db, email)
      ? page(ownerSetupPage(project, name.error.issues[0]?.message ?? 'Check the project name.'), 400)
      : page(loginPage(false), 401)
  }
  const space = await createHostedVault(db, email, name.data)
  if (space) return redirect(vaultUrl({ space }))
  if (await authenticateOwner(db, email)) return redirect(vaultUrl())
  return page(loginPage(false), 401)
}

async function workspacePage(owner: OwnerVault, space: string, view: VaultPage, local: boolean) {
  return page(shell(owner.vault.principal, space, await owner.fileTree(space), view, local))
}

async function ownerAction(request: Request, owner: OwnerVault, local: boolean) {
  const { vault } = owner
  const fields = new URLSearchParams(await readBody(request, 200_000))
  const space = recordId.parse(fields.get('space'))
  requireSpace(vault.principal, space, true)
  const spaceName = vault.principal.spaces.find((grant) => grant.id === space)?.title ?? 'Project'
  const intent = fields.get('intent')
  if (intent === 'create') {
    const created = await vault.create(createRecord.parse({
      space_id: space, type: fields.get('type'), path: fields.get('path'), title: fields.get('title'),
      markdown: fields.get('markdown') ?? '',
    }))
    return redirect(vaultUrl({ space, record: created.id }))
  }
  if (intent === 'create_connection') {
    const label = z.string().trim().min(1).max(80).parse(fields.get('label'))
    const access = z.enum(['read', 'write']).parse(fields.get('access'))
    const token = await owner.createConnection(space, label, access)
    return workspacePage(owner, space, { view: 'connections', title: 'Connections',
      content: connectionsPage(space, spaceName, await owner.connections(space), token) }, local)
  }
  if (intent === 'replace_connection') {
    const token = await owner.replaceConnection(space, recordId.parse(fields.get('connection')))
    return workspacePage(owner, space, { view: 'connections', title: 'Connections',
      content: connectionsPage(space, spaceName, await owner.connections(space), token) }, local)
  }
  if (intent === 'revoke_connection') {
    await owner.revokeConnection(space, recordId.parse(fields.get('connection')))
    return redirect(vaultUrl({ space, view: 'connections' }))
  }
  if (intent === 'start_review') {
    const checkup = await new Checkups(vault).start(space, recordId.parse(fields.get('delegate')))
    return redirect(vaultUrl({ space, view: 'review', session: checkup.id }))
  }
  if (intent === 'set_reminders') {
    await owner.setReviewPreferences(space, fields.get('weekly') === 'yes',
      z.int().min(0).max(10_000).parse(Number(fields.get('threshold'))))
    return redirect(vaultUrl({ space, view: 'review' }))
  }
  if (intent === 'resolve_issue') {
    await owner.resolveIssue(space, recordId.parse(fields.get('issue')), issueStatus.parse(fields.get('status')))
    return redirect(vaultUrl({ space, view: 'review' }))
  }
  const id = recordId.parse(fields.get('record'))
  const record = await vault.read(id)
  if (record.space_id !== space) throw new VaultError('not_found', 'This file is unavailable in the space.')
  const location = vaultUrl({ space, record: record.id })
  if (intent === 'review_link') {
    await reviewRelationship(vault, recordId.parse(fields.get('relationship')),
      z.enum(['accepted', 'dismissed']).parse(fields.get('status')))
    return redirect(location)
  }
  const revision = revisionNumber.parse(Number(fields.get('revision')))
  switch (intent) {
    case 'save':
      await vault.update(id, revision, recordPatch.parse({
        path: fields.get('path'), title: fields.get('title'), markdown: fields.get('markdown') ?? '',
      }), true)
      break
    case 'approve':
      await vault.approve(id, revision)
      break
    case 'archive':
      await owner.archive(id, revision)
      break
    case 'restore':
      await owner.restore(id, revision, revisionNumber.parse(Number(fields.get('previous'))))
      break
    case 'delete':
      if (fields.get('confirmed') !== 'yes') return notice('Confirm deletion before removing this file.', 400)
      await owner.delete(id, revision)
      return redirect(vaultUrl({ space }))
    default:
      return notice(`This action is unavailable in ${spaceName}.`, 400)
  }
  return redirect(location)
}

async function ownerView(url: URL, owner: OwnerVault, local: boolean) {
  const { vault } = owner
  const params = url.searchParams
  const spaceId = params.get('space') ?? vault.principal.spaces[0]?.id ?? ''
  const space = vault.principal.spaces.find((grant) => grant.id === spaceId)
  if (!space) return notice('Choose a space available to this owner.', 404)
  const view = params.get('view') ?? 'files'
  if (view === 'review') {
    const sessionId = params.get('session')
    const [issues, connections, overview, session] = await Promise.all([
      owner.issues(space.id),
      owner.connections(space.id),
      owner.reviewOverview(space.id),
      sessionId ? new Checkups(vault).read(recordId.parse(sessionId), 0, 1) : null,
    ])
    if (session && session.space_id !== space.id) return notice('This checkup belongs to a different space.', 404)
    const prompt = session
      ? `Run a Universal Agent Memory checkup for ${space.title}. Session ${session.id}. Read each exact revision you examine, check related evidence, and acknowledge only the changes you actually reviewed.`
      : undefined
    return workspacePage(owner, space.id, { view: 'review', title: 'Memory Checkup',
      content: reviewPage(space.id, issues, connections, overview, prompt) }, local)
  }
  if (view === 'connections') {
    return workspacePage(owner, space.id, { view: 'connections', title: 'Connections',
      content: connectionsPage(space.id, space.title, await owner.connections(space.id)) }, local)
  }
  const folder = (params.get('folder') ?? '').slice(0, 240)
  if (view === 'new') return workspacePage(owner, space.id, { view: 'files', title: 'New note', folder,
    content: editor(space.id, space.title, folder) }, local)
  const recordIdParam = params.get('record')
  if (recordIdParam) {
    const record = await vault.read(recordId.parse(recordIdParam))
    if (record.space_id !== space.id) return notice('This file is unavailable in the space.', 404)
    const recordFolder = record.path.split('/').slice(0, -1).join('/')
    if (view === 'edit') {
      return workspacePage(owner, space.id, { view: 'files', title: record.title, folder: recordFolder, record: record.id,
        content: editor(space.id, space.title, recordFolder, record) }, local)
    }
    const previous = params.get('previous')
    const [graph, history, old] = await Promise.all([
      recordRelationships(vault, record.id),
      owner.history(record.id),
      previous && view === 'history' ? vault.read(record.id, revisionNumber.parse(Number(previous))) : undefined,
    ])
    return workspacePage(owner, space.id, { view: 'files', title: record.title, folder: recordFolder, record: record.id,
      content: detail(space.title, record, graph, history, view === 'history' && !previous, old) }, local)
  }
  const query = (params.get('q') ?? '').trim().slice(0, 200)
  const status = allowedStatus.catch('all').parse(params.get('status'))
  const pageNumber = z.int().min(0).max(10_000).catch(0).parse(Number(params.get('page')))
  const listing = await owner.listing(space.id, folder, query, status, pageNumber)
  return workspacePage(owner, space.id, { view: 'files', title: space.title, folder, content: recordList({
    ...listing, space: space.id, name: space.title, folder, query, status, page: pageNumber,
  }) }, local)
}

export async function explorer(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url)
  if (request.method === 'GET') {
    if (url.pathname === '/vault/tokens.css') return asset(tokensCss, 'text/css; charset=utf-8')
    if (url.pathname === '/vault/explorer.css') return asset(explorerCss, 'text/css; charset=utf-8')
    if (url.pathname === '/vault/explorer.js') return asset(explorerScript, 'text/javascript; charset=utf-8')
    if (url.pathname === '/vault/fonts/dm-sans.woff2') return asset(dmSans, 'font/woff2')
  }
  const local = localTrial(url, env)
  try {
    if (!(await env.REQUEST_LIMIT.limit({ key: `vault:${request.headers.get('CF-Connecting-IP') ?? 'local'}` })).success) {
      return notice('Too many requests. Try again in a minute.', 429)
    }
    if (request.method === 'POST' && request.headers.get('Origin') !== url.origin) {
      return notice('Open the vault before submitting this form.', 403)
    }
    if (url.pathname === '/vault/session' && request.method === 'POST') return await ownerSession(request, url, env, local)
    const identity = await ctx.access?.getIdentity()
    const email = identity?.email?.trim().toLowerCase()
    const token = local ? cookieToken(request) : null
    const principal = email ? await authenticateOwner(env.DB, email) :
      token ? await authenticate(env.DB, `Bearer ${token}`) : null
    if (email && request.method === 'POST' && url.pathname === '/vault/setup') {
      return principal?.role === 'owner' ? redirect(vaultUrl()) : await ownerSetup(request, env.DB, email)
    }
    if (principal?.role !== 'owner') {
      if (email && request.method === 'GET' && url.pathname === '/vault' && await hasOwnerInvite(env.DB, email)) {
        return page(ownerSetupPage())
      }
      return page(loginPage(local), 401)
    }
    const owner = new OwnerVault(new Vault(env.DB, principal))
    if (request.method === 'POST' && url.pathname === '/vault/action') return await ownerAction(request, owner, local)
    if (request.method === 'GET' && url.pathname === '/vault/export') {
      const requestedSpace = url.searchParams.get('space')
      const spaces = requestedSpace ? [recordId.parse(requestedSpace)] : principal.spaces.map((space) => space.id)
      return new Response(await owner.export(spaces), {
        headers: {
          'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="memory-vault.zip"',
          'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        },
      })
    }
    if (request.method === 'GET' && url.pathname === '/vault') return await ownerView(url, owner, local)
    return notice('This page is unavailable.', 404)
  } catch (error) {
    if (error instanceof VaultError) {
      const status = error.code === 'revision_conflict' ? 409 : error.code === 'not_found' ? 404 : 400
      return notice(error.message, status)
    }
    if (error instanceof z.ZodError) return notice(error.issues[0]?.message ?? 'Check the submitted fields.', 400)
    if (error instanceof RequestTooLarge) return notice('This form is too large. Shorten the note and try again.', 413)
    console.error({ event: 'explorer_request_failed', error: error instanceof Error ? error.name : 'UnknownError' })
    return notice('The vault is temporarily unavailable.', 503)
  }
}
