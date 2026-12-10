import { z } from 'zod'
import { billingRoute, meteredSearch, quotaError, type BillingEnvironment } from '../billing'
import { Checkups } from '../checkups'
import { emailAuthEnabled, emailIdentity, emailLoginLocation } from '../email-auth'
import {
  createRecord, issueStatus, projectTitleLimit, recordId, recordPatch, revisionNumber, VaultError,
} from '../contracts'
import { entitiesRoute } from '../entities'
import { evidenceVaultsFor } from '../evidence-index'
import { graphMapConnections, graphMapNoteLinks, graphNetwork, recordLinkContext, recordRelationships, reviewRelationship } from '../graph'
import { reserveFreeRequest } from '../hosted-usage'
import { json, readBody, RequestTooLarge } from '../http'
import { previewImports, readImportForm, reviewedImports } from '../imports'
import { markdownParser } from '../markdown'
import { OwnerVault } from '../owner'
import type { OAuthEnv } from '../oauth'
import { PortableVault, portabilityAvailable, readPortableSelection, readPortableUpload, type PortabilityEnv } from '../portability'
import { portableAttachmentUrl } from '../portable-files'
import { teamAccessEnabled, type TeamEnvironment } from '../team-access'
import { Teams, teamRole, teamSpaceRole } from '../teams'
import { authenticate, authenticateOwner, ownerSignupPolicy, provisionOAuthOwner, requireSpace, spaceVault,
  type OwnerSignupPolicy, Vault } from '../vault'
import { copyTextPath, copyTextScript } from './connect-setup'
import { attachmentList, importResult, importReview, importUpload, portableReview } from './imports'
import { connectPage, signupPage } from './onboarding'
import { teamInvitationPage, teamPage, teamsPage, teamsPath, teamUrl } from './teams'
import { windowsDownload, windowsDownloadPath } from './windows-download'
import {
  connectionsPage, detail, document, editor, exportPage, graphMap, html, loginPage, newSpacePage, recordList, renameProjectPage, reviewPage, revisionPage, shell,
  vaultUrl, type ConnectionSetup, type SignOut, type VaultPage,
} from './views'
import tokensCss from './tokens.css'
import explorerCss from './explorer.css'
import onboardingCss from './onboarding.css'
import graphMapCss from './graph-map.css'
import explorerScript from './explorer.client.js'
import graphMapScript from './graph-map.client.js'
import graphLayoutScript from './graph-layout.client.js'
import graphDepthScript from './graph-depth.client.js'
import dmSans from './fonts/dm-sans.woff2'

const sessionCookie = 'uam_trial'
const signupCookie = '__Host-uam_signup'
const teamCookie = '__Host-uam_team_action'
const connectUrl = '/vault?view=connect'
const signupNonce = z.uuid()
const csp = "default-src 'none'; style-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
const interactiveCsp = `${csp}; script-src 'self'`
const graphCsp = `${interactiveCsp}; connect-src 'self'`
const allowedStatus = z.enum(['all', 'active', 'proposed', 'approved', 'superseded', 'archived'])

markdownParser.renderer.rules.image = (tokens, index, _options, env) => {
  const image = tokens[index]
  const text = html(image?.content)
  const context = env as { space?: string; path?: string } | undefined
  const href = context?.space && context.path
    ? portableAttachmentUrl(context.space, context.path, String(image?.attrGet('src') ?? '')) : undefined
  return href ? `<a href="${html(href)}">${text || 'Download attachment'}</a>` : text
}
markdownParser.renderer.rules.table_open = () => '<div class="prose-table" role="region" aria-label="Markdown table" tabindex="0"><table>\n'
markdownParser.renderer.rules.table_close = () => '</table></div>\n'

function page(body: string, status = 200, headers = new Headers(), policy = csp) {
  headers.set('Content-Type', 'text/html; charset=utf-8')
  headers.set('Content-Security-Policy', policy)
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

function asset(content: string | ArrayBuffer, type = 'text/css; charset=utf-8') {
  return new Response(content, {
    headers: { 'Content-Type': type, 'Cache-Control': 'max-age=300', 'X-Content-Type-Options': 'nosniff' },
  })
}

function localTrial(url: URL, env: Env) {
  return env.TRIAL_MODE === 'enabled' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

function cookieValue(request: Request, key: string) {
  for (const cookie of request.headers.get('Cookie')?.split(';') ?? []) {
    const [name, value] = cookie.trim().split('=')
    if (name === key && value) return value
  }
  return null
}

function signupCookieValue(token: string, lifetime: number) {
  return `${signupCookie}=${token}; Path=/; Max-Age=${lifetime}; Secure; HttpOnly; SameSite=Strict`
}

async function createOwnerFromSignup(request: Request, env: Env, email: string, signup: OwnerSignupPolicy, existing: boolean) {
  if (request.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
    return notice('Submit the signup form to create a vault.', 415)
  }
  const fields = new URLSearchParams(await readBody(request, 1024))
  const csrf = cookieValue(request, signupCookie)
  if (!csrf || fields.get('csrf') !== csrf || !signupNonce.safeParse(csrf).success) {
    return notice('Open the signup page again before creating a vault.', 403)
  }
  if (!existing && !(await provisionOAuthOwner(env.DB, email, signup)) && !(await authenticateOwner(env.DB, email))) {
    return notice('Signup is unavailable for this account.', 403)
  }
  return redirect(connectUrl, signupCookieValue('', 0))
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

async function workspacePage(owner: OwnerVault, space: string, view: VaultPage, signOut: SignOut, status = 200) {
  const isGraph = view.view === 'graph'
  const tree = isGraph ? [] : await owner.fileTree(space)
  await owner.vault.assertSpaceAccess(space)
  return page(shell(owner.vault.principal, space, tree, view, signOut),
    status, new Headers(), isGraph ? graphCsp : interactiveCsp)
}

async function serveTeam(request: Request, url: URL, owner: OwnerVault, signOut: SignOut, env: TeamEnvironment) {
  const teams = new Teams(owner.vault.db, owner.vault.principal)
  const current = signupNonce.safeParse(cookieValue(request, teamCookie)).data
  const csrf = current ?? crypto.randomUUID()
  const headers = new Headers({ 'Set-Cookie': `${teamCookie}=${csrf}; Path=/; Max-Age=3600; Secure; HttpOnly; SameSite=Strict` })
  const respond = (body: string) => {
    const response = page(body, 200, headers)
    response.headers.set('Referrer-Policy', 'strict-origin')
    return response
  }
  if (request.method === 'GET') {
    const code = url.searchParams.get('invite')
    if (code) return respond(teamInvitationPage(await teams.invitation(code), code, csrf, signOut))
    const team = url.searchParams.get('team')
    if (team) return respond(teamPage(await teams.details(recordId.parse(team)), csrf, signOut))
    return respond(teamsPage(await teams.list(), csrf, signOut))
  }
  if (request.method !== 'POST') return notice('Open the teams page to continue.', 405)
  if (request.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
    return notice('Submit the team form to continue.', 415)
  }
  const fields = new URLSearchParams(await readBody(request, 4096))
  if (!current || fields.get('csrf') !== current) return notice('Open the team page again before submitting.', 403)
  const intent = fields.get('intent')
  if (intent === 'create') return redirect(teamUrl(await teams.create(fields.get('title') ?? '', fields.get('request') ?? '')))
  if (intent === 'accept') return redirect(vaultUrl({ space: await teams.accept(fields.get('code') ?? '') }))
  const team = recordId.parse(fields.get('team'))
  if (intent === 'create_space') {
    await teams.createSpace(team, fields.get('title') ?? '', fields.get('request') ?? '')
  } else if (intent === 'invite') {
    const email = fields.get('email') ?? ''
    if (!teamAccessEnabled(env, email)) return notice('Choose a staff email address enrolled in the team pilot.', 400)
    const code = await teams.invite(team, recordId.parse(fields.get('space')), email)
    const link = new URL(teamsPath, url.origin)
    link.searchParams.set('invite', code)
    return respond(teamPage(await teams.details(team), csrf, signOut, link.href))
  } else if (intent === 'revoke_invite') {
    await teams.revokeInvite(team, recordId.parse(fields.get('invitation')))
  } else if (intent === 'grant') {
    const role = fields.get('role')
    await teams.setSpaceGrant(team, recordId.parse(fields.get('member')), recordId.parse(fields.get('space')),
      role === 'none' ? null : teamSpaceRole.parse(role))
  } else if (intent === 'member') {
    const member = recordId.parse(fields.get('member'))
    const role = fields.get('role')
    if (role === 'none') await teams.remove(team, member)
    else await teams.changeRole(team, member, teamRole.parse(role))
  } else {
    return notice('This team action is unavailable.', 400)
  }
  return redirect(teamUrl(team))
}

async function previewEdit(request: Request, owner: OwnerVault, signOut: SignOut) {
  const fields = new URLSearchParams(await readBody(request, 200_000))
  const space = recordId.parse(fields.get('space'))
  const grant = await owner.vault.assertSpaceAccess(space, 'write')
  const id = fields.get('record')
  const record = id ? await owner.vault.read(recordId.parse(id)) : undefined
  if (record && record.space_id !== space) throw new VaultError('not_found', 'This file is unavailable in the space.')
  const draft = {
    title: (fields.get('title') ?? '').slice(0, 160),
    path: (fields.get('path') ?? '').slice(0, 240),
    markdown: (fields.get('markdown') ?? '').slice(0, 24_000),
    type: fields.get('type') ?? 'note',
    revision: record ? revisionNumber.parse(Number(fields.get('revision'))) : undefined,
  }
  const folder = draft.path.split('/').slice(0, -1).join('/')
  return workspacePage(owner, space, { view: 'files', title: 'Preview note', folder, record: record?.id,
    content: editor(space, grant.title, folder, record, draft) }, signOut)
}

async function uploadImport(request: Request, owner: OwnerVault, signOut: SignOut) {
  const fields = await readImportForm(request, 'upload')
  const space = recordId.parse(fields.get('space'))
  requireSpace(owner.vault.principal, space, true)
  const entries = await previewImports(fields.getAll('files'))
  const matches = await owner.vault.importMatches(space, entries)
  const name = owner.vault.principal.spaces.find((item) => item.id === space)?.title ?? 'this space'
  return workspacePage(owner, space, { view: 'import', title: 'Review import',
    content: importReview(space, name, entries, matches) }, signOut)
}

async function saveImport(request: Request, owner: OwnerVault, signOut: SignOut) {
  const fields = await readImportForm(request, 'review')
  const space = recordId.parse(fields.get('space'))
  requireSpace(owner.vault.principal, space, true)
  const { records, skipped } = await owner.vault.importRecords(space, reviewedImports(space, fields))
  return workspacePage(owner, space, { view: 'import', title: 'Import finished',
    content: importResult(space, records, skipped) }, signOut)
}

async function ownerAction(request: Request, owner: OwnerVault, signOut: SignOut, connectionSetup: ConnectionSetup) {
  const { vault } = owner
  const fields = new URLSearchParams(await readBody(request, 200_000))
  const space = recordId.parse(fields.get('space'))
  const intent = fields.get('intent')
  const spaceName = vault.principal.spaces.find((grant) => grant.id === space)?.title ?? 'Memory space'
  if (intent === 'create_space') {
    requireSpace(vault.principal, space)
    const requestId = recordId.parse(fields.get('request_id'))
    const title = fields.get('title') ?? ''
    try {
      const created = await owner.createSpace(requestId, title)
      return redirect(vaultUrl({ space: created }))
    } catch (error) {
      if (!(error instanceof z.ZodError)) throw error
      return workspacePage(owner, space, { view: 'new-space', title: 'New memory space',
        content: newSpacePage(space, spaceName, requestId, {
          value: title.slice(0, projectTitleLimit), message: error.issues[0]?.message ?? 'Check the space name.',
        }) }, signOut, 400)
    }
  }
  if (intent !== 'create_connection' && intent !== 'revoke_connection') await vault.assertSpaceAccess(space, 'write')
  if (intent === 'rename_project') {
    const value = fields.get('title') ?? ''
    try {
      await owner.renameProject(space, value)
    } catch (error) {
      if (!(error instanceof z.ZodError)) throw error
      return workspacePage(owner, space, { view: 'rename', title: 'Rename memory space',
        content: renameProjectPage(space, spaceName, {
          value: value.slice(0, projectTitleLimit), message: error.issues[0]?.message ?? 'Check the space name.',
        }) }, signOut, 400)
    }
    return redirect(vaultUrl({ space }))
  }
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
      content: connectionsPage(space, await owner.connections(space), connectionSetup, token, requireSpace(vault.principal, space).access === 'write') }, signOut)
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
      z.enum(['accepted', 'dismissed']).parse(fields.get('status')), space)
    return redirect(fields.get('return_view') === 'graph' ? vaultUrl({ space, record: id, view: 'graph' }) : location)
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
    case 'set_review_date':
      await owner.setReviewDate(space, id, revision, z.iso.date().or(z.literal('')).parse(fields.get('review_on')))
      return redirect(vaultUrl({ space, record: record.id, view: 'history' }))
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

async function ownerView(url: URL, owner: OwnerVault, signOut: SignOut, connectionSetup: ConnectionSetup,
  env: BillingEnvironment, portable?: PortableVault, archiveSpaces = new Set<string>()) {
  const { vault } = owner
  const params = url.searchParams
  const spaceId = params.get('space') ?? vault.principal.personalSpaceId ?? vault.principal.spaces[0]?.id ?? ''
  const space = vault.principal.spaces.find((grant) => grant.id === spaceId)
  if (!space) return notice('Choose an available memory space.', 404)
  await vault.assertSpaceAccess(spaceId)
  const view = params.get('view') ?? 'files'
  if (view === 'new-space') {
    return workspacePage(owner, space.id, { view, title: 'New memory space',
      content: newSpacePage(space.id, space.title, crypto.randomUUID()) }, signOut)
  }
  if (view === 'import') {
    await vault.assertSpaceAccess(space.id, 'write')
    if (portable && params.get('attachments') === '1') {
      return workspacePage(owner, space.id, { view: 'import', title: 'Attachments',
        content: attachmentList(space.id, await portable.listAttachments(space.id, (params.get('after') ?? '').slice(0, 190))) }, signOut)
    }
    return workspacePage(owner, space.id, { view: 'import', title: 'Import memories',
      content: importUpload(space.id, vault.principal.spaces.filter((grant) => grant.teamId === space.teamId), archiveSpaces.has(space.id),
        await portable?.drafts(space.id), Boolean(portable) && space.access === 'write' && (!space.teamId || space.role === 'manager')) }, signOut)
  }
  if (view === 'instructions') {
    return redirect(vaultUrl({ space: space.id, view: 'connections' }))
  }
  if (view === 'export') {
    await vault.assertExportSpace(space.id)
    return workspacePage(owner, space.id, { view: 'export', title: 'Export options',
      content: exportPage(space.id, space.title, Boolean(portable)) }, signOut)
  }
  if (view === 'rename') {
    await vault.assertSpaceAccess(space.id, 'manage')
    return workspacePage(owner, space.id, { view: 'rename', title: 'Rename memory space',
      content: renameProjectPage(space.id, space.title) }, signOut)
  }
  if (view === 'review') {
    if (space.teamId) await vault.assertSpaceAccess(space.id, 'manage')
    const sessionId = params.get('session')
    const [issues, connections, overview, session] = await Promise.all([
      owner.issues(space.id),
      owner.connections(space.id),
      owner.reviewOverview(space.id),
      sessionId ? new Checkups(vault).read(recordId.parse(sessionId), 0, 1) : null,
    ])
    if (session && session.space_id !== space.id) return notice('This checkup belongs to a different space.', 404)
    const prompt = session
      ? `Run a UAM checkup for ${space.title}. Session ${session.id}. Read each exact revision you examine, check related evidence, and propose missing relationships when the current records support them. Acknowledge only the changes you actually reviewed.`
      : undefined
    return workspacePage(owner, space.id, { view: 'review', title: 'Memory Checkup',
      content: reviewPage(space.id, issues, connections, overview, prompt) }, signOut)
  }
  if (view === 'connections') {
    return workspacePage(owner, space.id, { view: 'connections', title: 'Connections',
      content: connectionsPage(space.id, await owner.connections(space.id), connectionSetup, undefined, space.access === 'write') }, signOut)
  }
  const folder = (params.get('folder') ?? '').slice(0, 240)
  if (view === 'new') {
    await vault.assertSpaceAccess(space.id, 'write')
    return workspacePage(owner, space.id, { view: 'files', title: 'New note', folder,
      content: editor(space.id, space.title, folder) }, signOut)
  }
  const recordIdParam = params.get('record')
  const pageNumber = z.int().min(0).max(10_000).catch(0).parse(Number(params.get('page')))
  const query = (params.get('q') ?? '').trim().slice(0, 200)
  if (view === 'graph' && !recordIdParam) {
    const topology = await graphNetwork(vault, space.id, { query })
    return workspacePage(owner, space.id, { view, title: `Graph map · ${space.title}`,
      content: graphMap({ space: space.id, name: space.title, query, topology }) }, signOut)
  }
  if (recordIdParam) {
    const record = await vault.read(recordId.parse(recordIdParam))
    if (record.space_id !== space.id) return notice('This file is unavailable in the space.', 404)
    if (view === 'graph') {
      const [topology, { connections, next }, context, noteLinks] = await Promise.all([
        graphNetwork(vault, space.id, { recordId: record.id, query }),
        graphMapConnections(vault, record, pageNumber),
        recordLinkContext(vault, record),
        graphMapNoteLinks(vault, record),
      ])
      return workspacePage(owner, space.id, { view, title: `Graph map · ${record.title}`, record: record.id,
        content: graphMap({ space: space.id, name: space.title, query, topology, page: pageNumber, next, record, connections, context, noteLinks }) }, signOut)
    }
    const recordFolder = record.path.split('/').slice(0, -1).join('/')
    if (view === 'edit') {
      await vault.assertSpaceAccess(space.id, record.status === 'approved' ? 'manage' : 'write')
      return workspacePage(owner, space.id, { view: 'files', title: record.title, folder: recordFolder, record: record.id,
        content: editor(space.id, space.title, recordFolder, record) }, signOut)
    }
    if (view === 'revision') {
      const historical = await vault.read(record.id, revisionNumber.parse(Number(params.get('revision'))))
      return workspacePage(owner, space.id, { view: 'files', title: historical.title, folder: recordFolder, record: record.id,
        content: revisionPage(space.title, historical) }, signOut)
    }
    const previous = params.get('previous')
    const [graph, history, reviewOn, old] = await Promise.all([
      recordRelationships(vault, record.id),
      owner.history(record.id),
      owner.reviewDate(space.id, record.id),
      previous && view === 'history' ? vault.read(record.id, revisionNumber.parse(Number(previous))) : undefined,
    ])
    return workspacePage(owner, space.id, { view: 'files', title: record.title, folder: recordFolder, record: record.id,
      content: detail(space.title, record, graph, history, view === 'history' && !previous, reviewOn, old,
        space.access === 'write', !space.teamId || space.role === 'manager') }, signOut)
  }
  const status = allowedStatus.catch('all').parse(params.get('status'))
  const load = () => owner.listing(space.id, folder, query, status, pageNumber)
  const listing = query ? await meteredSearch(vault.db, space.id, load, env) : await load()
  return workspacePage(owner, space.id, { view: 'files', title: space.title, folder, content: recordList({
    ...listing, space: space.id, name: space.title, folder, query, status, page: pageNumber,
    canEdit: space.access === 'write', canExport: !space.teamId || space.role === 'manager',
  }) }, signOut)
}

export async function explorer(request: Request, env: OAuthEnv & PortabilityEnv & BillingEnvironment, ctx: ExecutionContext, connectOrigin: string): Promise<Response> {
  const url = new URL(request.url)
  if (request.method === 'GET' && url.pathname === '/vault/tokens.css') return asset(tokensCss)
  if (request.method === 'GET' && url.pathname === '/vault/explorer.css') return asset(explorerCss)
  if (request.method === 'GET' && url.pathname === '/vault/onboarding.css') return asset(onboardingCss)
  if (request.method === 'GET' && url.pathname === '/vault/explorer.js') return asset(explorerScript, 'text/javascript; charset=utf-8')
  if (request.method === 'GET' && url.pathname === '/vault/graph-map.css') return asset(graphMapCss)
  if (request.method === 'GET' && url.pathname === '/vault/graph-map.js') return asset(graphMapScript, 'text/javascript; charset=utf-8')
  if (request.method === 'GET' && url.pathname === '/vault/graph-layout.js') return asset(graphLayoutScript, 'text/javascript; charset=utf-8')
  if (request.method === 'GET' && url.pathname === '/vault/graph-depth.js') return asset(graphDepthScript, 'text/javascript; charset=utf-8')
  if (request.method === 'GET' && url.pathname === '/vault/fonts/dm-sans.woff2') return asset(dmSans, 'font/woff2')
  if (request.method === 'GET' && url.pathname === copyTextPath) return asset(copyTextScript, 'text/javascript; charset=utf-8')
  if (request.method === 'GET' && url.pathname === windowsDownloadPath) return windowsDownload()
  const connectionSetup = {
    endpoint: new URL('/mcp', connectOrigin).href,
    oauth: Boolean(env.OAUTH_KV && url.origin === env.OAUTH_ISSUER),
  }
  const emailMode = emailAuthEnabled(env)
  if (emailMode && !connectionSetup.oauth) return json({ code: 'not_found' }, 404)
  const signup = ownerSignupPolicy(env, emailMode)
  const signupEnabled = connectionSetup.oauth && (signup.vaultLimit !== null || signup.freeVaultLimit !== null)
  if (url.pathname === '/') return signupEnabled ? redirect(connectUrl) : json({ code: 'not_found' }, 404)
  const local = !emailMode && localTrial(url, env)
  const signOut = emailMode ? 'email' : local ? 'trial' : false
  try {
    if (!(await env.REQUEST_LIMIT.limit({ key: `vault:${request.headers.get('CF-Connecting-IP') ?? 'local'}` })).success) {
      return notice('Too many requests. Try again in a minute.', 429)
    }
    if (request.method === 'POST' && request.headers.get('Origin') !== url.origin) {
      return notice('Open the vault before submitting this form.', 403)
    }
    if (url.pathname === '/vault/session' && request.method === 'POST') return await ownerSession(request, url, env, local)
    const email = emailMode ? await emailIdentity(request, env) : (await ctx.access?.getIdentity())?.email?.trim()
    if (emailMode && !email && request.method === 'GET') return redirect(emailLoginLocation(url))
    const token = local ? cookieValue(request, sessionCookie) : null
    const principal = email ? await authenticateOwner(env.DB, email, env) :
      token ? await authenticate(env.DB, `Bearer ${token}`) : null
    if (url.pathname === '/vault/signup' && request.method === 'POST' && signupEnabled && email) {
      return await createOwnerFromSignup(request, env, email, signup, principal?.role === 'owner')
    }
    if (!principal && request.method === 'GET' && url.pathname === '/vault' && email && signupEnabled) {
      if (signup.closed) return notice('UAM signups are closed.', 403)
      const csrf = signupNonce.safeParse(cookieValue(request, signupCookie)).data ?? crypto.randomUUID()
      const headers = new Headers({ 'Set-Cookie': signupCookieValue(csrf, 900) })
      return page(signupPage(email, csrf, signOut), 200, headers)
    }
    if (principal?.role !== 'owner') return page(loginPage(local), 401)
    if (url.pathname !== '/vault/billing' && !await reserveFreeRequest(env.DB, env, principal.vault_id)) {
      return notice('Free usage has reached its daily limit. Try again after 00:00 UTC.', 429)
    }
    const enabledVaults = await evidenceVaultsFor(env.DB, env, principal.vault_id)
    principal.pilotVaultIds = enabledVaults
    const owner = new OwnerVault(new Vault(env.DB, principal))
    if (url.pathname === teamsPath) return await serveTeam(request, url, owner, signOut, env)
    if (url.pathname === '/vault/billing') return await billingRoute(request, env, principal)
    if (url.pathname === '/vault/entities') {
      const space = recordId.parse(url.searchParams.get('space'))
      if (!enabledVaults.includes(spaceVault(principal, space)) && env.TRIAL_MODE !== 'enabled') {
        return json({ code: 'not_found' }, 404)
      }
      return await entitiesRoute(request, owner.vault, space)
    }
    if (request.method === 'POST' && url.pathname === '/vault/editor/preview') return await previewEdit(request, owner, signOut)
    const portable = portabilityAvailable(env) ? new PortableVault(owner.vault, env.PORTABILITY_BUCKET, env) : undefined
    const archiveSpaces = new Set(portable ? principal.spaces.filter((grant) =>
      local || enabledVaults.includes(grant.teamId ?? principal.vault_id)).map((grant) => grant.id) : [])
    if (request.method === 'POST' && url.pathname === '/vault/action') return await ownerAction(request, owner, signOut, connectionSetup)
    if (request.method === 'POST' && url.pathname === '/vault/import/preview') return await uploadImport(request, owner, signOut)
    if (request.method === 'POST' && url.pathname === '/vault/import/save') return await saveImport(request, owner, signOut)
    if (portable && request.method === 'POST' && url.pathname === '/vault/import/archive') {
      if (!archiveSpaces.size) return notice('Archive import is unavailable.', 404)
      const { space, format, files } = await readPortableUpload(request)
      if (!archiveSpaces.has(space)) return notice('Archive import is unavailable in this space.', 404)
      const preview = await portable.stage(space, format, files)
      const name = requireSpace(principal, space, true).title
      return workspacePage(owner, space, { view: 'import', title: 'Review import',
        content: portableReview(space, name, preview) }, signOut)
    }
    if (portable && request.method === 'POST' && ['/vault/import/commit', '/vault/import/discard'].includes(url.pathname)) {
      const { space, id, selected } = await readPortableSelection(request)
      if (url.pathname === '/vault/import/discard') {
        await portable.discard(space, id)
        return redirect(vaultUrl({ space, view: 'import' }))
      }
      if (!archiveSpaces.has(space)) return notice('Archive import is unavailable in this space.', 404)
      const { records, skipped } = await portable.commit(space, id, selected)
      return workspacePage(owner, space, { view: 'import', title: 'Import finished',
        content: importResult(space, records, skipped) }, signOut)
    }
    if (portable && request.method === 'GET' && url.pathname === '/vault/attachment') {
      return await portable.attachment(recordId.parse(url.searchParams.get('space')), url.searchParams.get('path') ?? '')
    }
    if (portable && request.method === 'POST' && url.pathname === '/vault/attachment/remove') {
      const fields = new URLSearchParams(await readBody(request, 2048))
      const space = recordId.parse(fields.get('space'))
      if (fields.get('confirmed') !== 'yes') return notice('Confirm attachment removal before saving.', 400)
      await portable.removeAttachment(space, fields.get('path') ?? '')
      return redirect(`${vaultUrl({ space, view: 'import' })}&attachments=1`)
    }
    if (portable && request.method === 'GET' && url.pathname === '/vault/import/review') {
      const space = recordId.parse(url.searchParams.get('space'))
      const id = recordId.parse(url.searchParams.get('import_id'))
      const name = requireSpace(principal, space, true).title
      const preview = await portable.review(space, id)
      return workspacePage(owner, space, { view: 'import', title: 'Review import',
        content: portableReview(space, name, preview) }, signOut)
    }
    if (request.method === 'GET' && url.pathname === '/vault/export') {
      const requestedSpace = url.searchParams.get('scope') === 'all' ? null : url.searchParams.get('space')
      if (portable && url.searchParams.get('format') === 'portable' && requestedSpace) {
        return await portable.export(recordId.parse(requestedSpace), url.searchParams.get('history') === '1')
      }
      const team = url.searchParams.get('scope') === 'team' ? recordId.parse(url.searchParams.get('team')) : null
      const spaces = requestedSpace ? [recordId.parse(requestedSpace)] : principal.spaces
        .filter((space) => team ? space.teamId === team && space.role === 'manager' : !space.teamId)
        .map((space) => space.id)
      if (team && !spaces.length) throw new VaultError('not_found', 'This team export is unavailable.')
      return new Response(await owner.export(spaces, url.searchParams.get('history') === '1'), {
        headers: {
          'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="memory-vault.zip"',
          'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        },
      })
    }
    if (request.method === 'GET' && url.pathname === '/vault') {
      if (connectionSetup.oauth && url.searchParams.get('view') === 'connect') {
        const id = url.searchParams.get('space') ?? principal.personalSpaceId ?? principal.spaces[0]?.id
        const selected = principal.spaces.find((space) => space.id === id)
        if (!selected) return notice('Choose a space available to this owner.', 404)
        const run = signupNonce.safeParse(url.searchParams.get('seed')).data ?? crypto.randomUUID()
        const display = selected.teamId ? { ...selected, title: `${selected.teamTitle} · ${selected.title}` } : selected
        return page(connectPage(connectionSetup.endpoint, display, run, signOut), 200, new Headers(), interactiveCsp)
      }
      return await ownerView(url, owner, signOut, connectionSetup, env, portable, archiveSpaces)
    }
    return notice('This page is unavailable.', 404)
  } catch (error) {
    const quota = quotaError(error)
    if (quota) return notice(quota.message, 429)
    if (error instanceof VaultError) {
      const status = error.code === 'revision_conflict' ? 409 : error.code === 'not_found' ? 404 : 400
      return notice(error.message, status)
    }
    if (error instanceof z.ZodError) return notice(error.issues[0]?.message ?? 'Check the submitted fields.', 400)
    if (error instanceof RequestTooLarge) return notice(url.pathname.startsWith('/vault/import/')
      ? 'This import is too large. Try fewer or smaller files.' : 'This form is too large. Shorten the note and try again.', 413)
    console.error({ event: 'explorer_request_failed', error: error instanceof Error ? error.name : 'UnknownError' })
    return notice('The vault is temporarily unavailable.', 503)
  }
}
