import { z } from 'zod'
import { Checkups } from '../checkups'
import {
  createRecord, issueStatus, recordId, recordPatch, revisionNumber, VaultError,
} from '../contracts'
import { recordRelationships, reviewRelationship } from '../graph'
import { json, readBody, readBytes, RequestTooLarge } from '../http'
import { maxImportReview, maxImportUpload, previewImports, reviewedImports } from '../imports'
import { markdownParser } from '../markdown'
import { createHostedVault, hasOwnerInvite } from '../onboarding'
import { NoteSources } from '../note-sources'
import { OwnerVault } from '../owner'
import { PersonalProfile, profileDraft, profileFieldKey } from '../profile'
import { configureCheckupReminders, reminderCadences, respondToCheckupReminder, visibleReminder, type ReviewReminder } from '../reminders'
import { selectedNotionPages, sourceKinds, sourceLabel } from '../source-contracts'
import { admitVaultRequest, isVaultStorageLimit, storageLimitMessage, vaultUsage } from '../usage'
import { authenticate, authenticateOwner, requireSpace, type ConnectionScope, Vault } from '../vault'
import { importResult, importReview, importUpload } from './imports'
import {
  connectionsPage, createProfilePage, detail, document, editor, html, loginPage, noteSourcesPage, ownerSetupPage,
  profileEditor, profilePage, recordList, reviewPage, shell, vaultDataPage, vaultRemovedPage, vaultUrl,
  type VaultPage,
} from './views'
import tokensCss from './tokens.css'
import explorerCss from './explorer.css'
import explorerScript from './explorer.client.js'
import dmSans from './fonts/dm-sans.woff2'

const sessionCookie = 'uam_trial'
const csp = "default-src 'none'; style-src 'self'; script-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
const allowedStatus = z.enum(['all', 'active', 'proposed', 'approved', 'superseded', 'archived'])
const recentDays = z.union([z.literal(0), z.literal(7), z.literal(30), z.literal(90)])
const projectName = z.string().trim().min(1, 'Enter a project name.').max(80, 'Use 80 characters or fewer.')
const connectionScope = z.enum(['memory', 'profile']).default('memory')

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

function notice(message: string, status: number, action = { href: '/vault', label: 'Back to vault' }) {
  const headers = status === 429 ? new Headers({ 'Retry-After': '60' }) : new Headers()
  return page(document('Vault message', `<main id="main" class="login"><div class="panel panel-body stack">
    <h1>Vault message</h1><p role="alert" class="notice">${html(message)}</p>
    <a class="button" href="${html(action.href)}">${html(action.label)}</a>
  </div></main>`), status, headers)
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

async function workspacePage(owner: OwnerVault, space: string, view: VaultPage, local: boolean, status = 200) {
  const [files, reminder] = await Promise.all([
    owner.fileTree(space),
    view.view === 'files' ? visibleReminder(owner.vault.db, space).first<ReviewReminder>() : null,
  ])
  return page(shell(owner.vault.principal, space, files, view, local, reminder?.status === 'due'), status)
}

async function connectionView(owner: OwnerVault, space: string, scope: ConnectionScope, local: boolean, token?: string) {
  const profile = scope === 'profile'
  if (profile) await new PersonalProfile(owner.vault).requireOwnerSpace(space)
  const spaceName = owner.vault.principal.spaces.find((grant) => grant.id === space)?.title ?? 'Space'
  return workspacePage(owner, space, {
    view: profile ? 'profile' : 'connections', title: profile ? 'Profile keys' : 'Connections',
    content: connectionsPage(space, spaceName, await owner.connections(space, scope), token, scope),
  }, local)
}

async function sourcesView(owner: OwnerVault, space: string, endpoint: string, local: boolean,
  issued?: { id: string; token: string }) {
  const sources = new NoteSources(owner.vault)
  const project = await sources.isProject(space)
  const content = noteSourcesPage(space, project, project ? await sources.list(space) : [], endpoint, issued)
  return workspacePage(owner, space, { view: 'sources', title: 'Note sources', content }, local)
}

async function saveProfileField(owner: OwnerVault, space: string, fields: URLSearchParams, local: boolean) {
  const profile = new PersonalProfile(owner.vault)
  await profile.requireOwnerSpace(space)
  const expected = z.int().min(0).max(Number.MAX_SAFE_INTEGER - 1).parse(Number(fields.get('revision') ?? '-1'))
  const draft = {
    key: fields.get('key') ?? '', label: fields.get('label') ?? '', value: fields.get('value') ?? '',
    sourceLabel: fields.get('source_label') ?? '', sourceUrl: fields.get('source_url') ?? '',
  }
  const parsed = profileDraft.safeParse(draft)
  if (!parsed.success) {
    const history = expected > 0 ? await profile.history(space, profileFieldKey.parse(draft.key)) : []
    if (expected > 0 && history[0]?.revision !== expected) {
      throw new VaultError('revision_conflict', 'Open the latest profile field before saving.')
    }
    const errors = Object.fromEntries(parsed.error.issues.map((issue) => [String(issue.path[0]), issue.message]))
    return workspacePage(owner, space, { view: 'profile', title: 'Edit profile field',
      content: profileEditor(space, { draft, history, errors }) }, local, 400)
  }
  await profile.save(space, parsed.data, expected)
  return redirect(vaultUrl({ space, view: 'profile', field: parsed.data.key }))
}

async function profileView(owner: OwnerVault, workspace: string, params: URLSearchParams, local: boolean) {
  const profile = new PersonalProfile(owner.vault)
  const space = await profile.space()
  if (!space) return workspacePage(owner, workspace, { view: 'profile', title: 'Personal profile', content: createProfilePage(workspace) }, local)
  const requested = params.get('field')
  const content = requested !== null ? profileEditor(space.id, { history: await profile.history(space.id, profileFieldKey.parse(requested)) })
    : params.has('new') ? profileEditor(space.id, {}) : profilePage(space.id, await profile.list(space.id))
  return workspacePage(owner, space.id, { view: 'profile', title: 'Personal profile', content }, local)
}

async function uploadImport(request: Request, owner: OwnerVault, local: boolean) {
  const type = request.headers.get('Content-Type') ?? ''
  if (!/^multipart\/form-data(?:\s*;|$)/i.test(type)) throw new VaultError('invalid_import', 'Choose files with the import form.')
  const body = await readBytes(request, maxImportUpload)
  let form: FormData
  try {
    form = await new Response(body, { headers: { 'Content-Type': type } }).formData()
  } catch {
    throw new VaultError('invalid_import', 'The upload could not be read. Choose the files again.')
  }
  const space = recordId.parse(form.get('space'))
  requireSpace(owner.vault.principal, space, true)
  const files = form.getAll('files')
  if (!files.every((file): file is File => file instanceof File && file.size > 0)) {
    throw new VaultError('invalid_import', 'Choose text files with content.')
  }
  const entries = await previewImports(files)
  const matches = await owner.vault.importMatches(space, entries)
  const name = owner.vault.principal.spaces.find((item) => item.id === space)?.title ?? 'this space'
  return workspacePage(owner, space, { view: 'import', title: 'Review import', content: importReview(space, name, entries, matches) }, local)
}

async function saveImport(request: Request, owner: OwnerVault, local: boolean) {
  const fields = new URLSearchParams(await readBody(request, maxImportReview))
  const space = recordId.parse(fields.get('space'))
  requireSpace(owner.vault.principal, space, true)
  const { records, skipped } = await owner.vault.importRecords(space, reviewedImports(space, fields))
  return workspacePage(owner, space, { view: 'import', title: 'Import finished', content: importResult(space, records, skipped) }, local)
}

function formTags(fields: URLSearchParams) {
  return fields.get('tags')?.split(',').map((tag) => tag.trim()).filter(Boolean)
}

function formReview(fields: URLSearchParams) {
  if (!fields.has('review_on')) return undefined
  const value = fields.get('structured_value')?.trim()
  let structured: unknown
  if (value) {
    try {
      structured = JSON.parse(value) as unknown
    } catch {
      throw new VaultError('invalid_record_review', 'Enter the structured value as JSON.')
    }
  }
  return {
    review_on: fields.get('review_on') || undefined,
    subject_key: fields.get('subject_key') || undefined,
    structured_value: structured,
    effective_from: fields.get('effective_from') || undefined,
    effective_until: fields.get('effective_until') || undefined,
  }
}

async function ownerAction(request: Request, owner: OwnerVault, local: boolean) {
  const { vault } = owner
  const fields = new URLSearchParams(await readBody(request, 200_000))
  const space = recordId.parse(fields.get('space'))
  requireSpace(vault.principal, space, true)
  const spaceName = vault.principal.spaces.find((grant) => grant.id === space)?.title ?? 'Project'
  const intent = fields.get('intent')
  if (intent === 'create_profile_space') {
    const personal = await new PersonalProfile(vault).createSpace()
    return redirect(vaultUrl({ space: personal, view: 'profile' }))
  }
  if (intent === 'save_profile_field') return saveProfileField(owner, space, fields, local)
  if (intent === 'verify_profile_field') {
    const key = profileFieldKey.parse(fields.get('key'))
    const verified = z.enum(['yes', 'no']).parse(fields.get('verified')) === 'yes'
    await new PersonalProfile(vault).verify(space, key, revisionNumber.parse(Number(fields.get('revision'))), verified)
    return redirect(vaultUrl({ space, view: 'profile', field: key }))
  }
  if (intent === 'create') {
    const created = await vault.create(createRecord.parse({
      space_id: space, type: fields.get('type'), path: fields.get('path'), title: fields.get('title'),
      markdown: fields.get('markdown') ?? '',
      tags: formTags(fields),
      review: formReview(fields),
    }))
    return redirect(vaultUrl({ space, record: created.id }))
  }
  if (intent === 'create_connection') {
    const label = z.string().trim().min(1).max(80).parse(fields.get('label'))
    const access = z.enum(['read', 'write']).parse(fields.get('access'))
    const scope = connectionScope.parse(fields.get('scope') ?? undefined)
    const token = await owner.createConnection(space, label, access, scope)
    return connectionView(owner, space, scope, local, token)
  }
  if (intent === 'replace_connection') {
    const scope = connectionScope.parse(fields.get('scope') ?? undefined)
    const token = await owner.replaceConnection(space, recordId.parse(fields.get('connection')), scope)
    return connectionView(owner, space, scope, local, token)
  }
  if (intent === 'revoke_connection') {
    const scope = connectionScope.parse(fields.get('scope') ?? undefined)
    await owner.revokeConnection(space, recordId.parse(fields.get('connection')), scope)
    return redirect(vaultUrl({ space, view: 'connections', scope: scope === 'profile' ? scope : undefined }))
  }
  if (intent === 'create_source') {
    const kind = sourceKinds.parse(fields.get('kind'))
    const selected = kind === 'notion' ? selectedNotionPages(fields.get('pages') ?? '') : []
    const issued = await new NoteSources(vault).create(space, kind, sourceLabel.parse(fields.get('label')), selected)
    return sourcesView(owner, space, new URL(request.url).origin, local, issued)
  }
  if (intent === 'replace_source_key') {
    const issued = await new NoteSources(vault).replaceKey(space, recordId.parse(fields.get('source')))
    return sourcesView(owner, space, new URL(request.url).origin, local, issued)
  }
  if (intent === 'disconnect_source') {
    if (fields.get('confirmed') !== 'yes') return notice('Confirm disconnect to remove this source’s copies.', 400)
    await new NoteSources(vault).disconnect(space, recordId.parse(fields.get('source')))
    return redirect(vaultUrl({ space, view: 'sources' }))
  }
  if (intent === 'start_review') {
    const reminder = fields.has('reminder') ? revisionNumber.parse(Number(fields.get('reminder'))) : null
    const checkup = await new Checkups(vault).start(space, recordId.parse(fields.get('delegate')), reminder)
    return redirect(vaultUrl({ space, view: 'review', session: checkup.id }))
  }
  if (intent === 'set_reminders') {
    await configureCheckupReminders(vault, space,
      z.literal(reminderCadences).parse(Number(fields.get('cadence') ?? (fields.get('weekly') === 'yes' ? 7 : 0))),
      z.int().min(0).max(10_000).parse(Number(fields.get('threshold'))))
    return redirect(vaultUrl({ space, view: 'review' }))
  }
  if (intent === 'respond_to_reminder') {
    await respondToCheckupReminder(vault, space, revisionNumber.parse(Number(fields.get('reminder'))),
      z.enum(['deferred', 'dismissed']).parse(fields.get('response')))
    return redirect(vaultUrl({ space, view: 'review' }))
  }
  if (intent === 'resolve_issue') {
    const record = fields.get('record') ? await vault.read(recordId.parse(fields.get('record'))) : undefined
    if (record && record.space_id !== space) throw new VaultError('not_found', 'This file is unavailable in the space.')
    await owner.resolveIssue(space, recordId.parse(fields.get('issue')), issueStatus.parse(fields.get('status')))
    return redirect(record ? vaultUrl({ space, record: record.id, view: 'history' }) + '#record-issues'
      : vaultUrl({ space, view: 'review' }))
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
        tags: formTags(fields),
        review: formReview(fields),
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
  if (view === 'profile') return profileView(owner, space.id, params, local)
  if (view === 'sources') return sourcesView(owner, space.id, url.origin, local)
  if (view === 'import') return workspacePage(owner, space.id, { view: 'import', title: 'Import memories',
    content: importUpload(space.id, vault.principal.spaces) }, local)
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
    return connectionView(owner, space.id, connectionScope.parse(params.get('scope') ?? undefined), local)
  }
  const folderSource = params.get('folder_space')
  const folder = folderSource && folderSource !== space.id ? '' : (params.get('folder') ?? '').slice(0, 240)
  if (view === 'new') return workspacePage(owner, space.id, { view: 'files', title: 'New note', folder,
    content: editor(space.id, space.title, folder) }, local)
  const recordIdParam = params.get('record')
  if (recordIdParam) {
    const record = await vault.read(recordId.parse(recordIdParam))
    if (record.space_id !== space.id) return notice('This file is unavailable in the space.', 404)
    const recordFolder = record.path.split('/').slice(0, -1).join('/')
    if (view === 'edit') {
      if (record.connected_from) return notice('Edit this note in its connected source.', 403)
      return workspacePage(owner, space.id, { view: 'files', title: record.title, folder: recordFolder, record: record.id,
        content: editor(space.id, space.title, recordFolder, record) }, local)
    }
    const previous = params.get('previous')
    const [graph, history, old, issues] = await Promise.all([
      recordRelationships(vault, record.id),
      owner.history(record.id),
      previous && view === 'history' ? vault.read(record.id, revisionNumber.parse(Number(previous))) : undefined,
      owner.issues(space.id, record.id),
    ])
    return workspacePage(owner, space.id, { view: 'files', title: record.title, folder: recordFolder, record: record.id,
      content: detail(space.title, record, graph, history, issues, view === 'history' && !previous, old) }, local)
  }
  const filters = {
    query: (params.get('q') ?? '').trim().slice(0, 200),
    status: allowedStatus.catch('all').parse(params.get('status')),
    tag: (params.get('tag') ?? '').trim().slice(0, 160),
    days: recentDays.catch(0).parse(Number(params.get('days'))),
    pending: params.get('pending') === 'yes',
  }
  const pageNumber = z.int().min(0).max(10_000).catch(0).parse(Number(params.get('page')))
  const listing = await owner.listing(space.id, folder, filters, pageNumber)
  const sourceNames = folder === 'connected' || folder.startsWith('connected/')
    ? new Map((await new NoteSources(vault).list(space.id)).map((source) => ['connected/' + source.id, source.label]))
    : undefined
  return workspacePage(owner, space.id, { view: 'files', title: space.title, folder, content: recordList({
    ...listing, space: space.id, name: space.title, folder, filters, page: pageNumber, sourceNames, spaces: vault.principal.spaces,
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
    if (url.pathname === '/vault/data') {
      const space = principal.spaces.find(({ id }) => id === url.searchParams.get('space')) ?? principal.spaces[0]
      if (request.method === 'GET') return page(vaultDataPage(space, await vaultUsage(env.DB, principal.vault_id)))
      if (request.method === 'POST') {
        const fields = new URLSearchParams(await readBody(request, 128))
        if (fields.get('confirmation') !== 'DELETE') {
          return page(vaultDataPage(space, await vaultUsage(env.DB, principal.vault_id), true), 400)
        }
        await owner.removeVault()
        const headers = new Headers()
        if (local) headers.set('Set-Cookie', sessionValue('', 0, url.protocol === 'https:'))
        return page(vaultRemovedPage(), 200, headers)
      }
    }
    const kind = url.pathname === '/vault/export' ? 'export' : url.searchParams.get('q') ? 'search'
      : url.searchParams.get('view') === 'review' ? 'checkup' : 'general'
    if (!(await admitVaultRequest(env.DB, principal.vault_id, kind))) {
      return notice('This vault has reached its request limit. Try again in a minute.', 429,
        { href: '/vault/data', label: 'View vault usage' })
    }
    if (request.method === 'POST' && url.pathname === '/vault/action') return await ownerAction(request, owner, local)
    if (request.method === 'POST' && url.pathname === '/vault/import/preview') return await uploadImport(request, owner, local)
    if (request.method === 'POST' && url.pathname === '/vault/import/save') return await saveImport(request, owner, local)
    if (request.method === 'GET' && url.pathname === '/vault/export') {
      const requestedSpace = url.searchParams.get('space')
      const spaces = requestedSpace ? [recordId.parse(requestedSpace)] : principal.spaces.map((space) => space.id)
      return new Response(await owner.export(spaces, url.searchParams.get('history') === '1'), {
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
    if (isVaultStorageLimit(error)) return notice(storageLimitMessage, 409)
    if (error instanceof RequestTooLarge) return notice(url.pathname.startsWith('/vault/import/')
      ? 'This import is too large. Try fewer or smaller files.' : 'This form is too large. Shorten the note and try again.', 413)
    console.error({ event: 'explorer_request_failed', error: error instanceof Error ? error.name : 'UnknownError' })
    return notice('The vault is temporarily unavailable.', 503)
  }
}
