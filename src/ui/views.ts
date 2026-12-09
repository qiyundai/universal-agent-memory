import { localNotePath, markdownParser } from '../markdown'
import { portableAttachmentUrl } from '../portable-files'
import { projectTitleLimit } from '../contracts'
import type { ReviewRevision } from '../checkup-findings'
import type { OwnerVault, Listing, TreeFile } from '../owner'
import type { Principal, Vault } from '../vault'
import type { graphMapConnections, graphNetwork, recordLinkContext, recordRelationships } from '../graph'
import { copyTextPath } from './connect-setup'

const statuses = {
  active: 'Active', proposed: 'Proposed', approved: 'Approved',
  superseded: 'Superseded', archived: 'Archived', open: 'Open', deferred: 'Deferred',
} as const

const icons = {
  vault: '<path d="m12 3 9 5-9 5-9-5 9-5ZM3 12l9 5 9-5M3 16l9 5 9-5"/>',
  tree: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
  search: '<circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 5 5"/>',
  folder: '<path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  file: '<path d="M6 3h8l4 4v14H6zM14 3v5h4M9 12h6m-6 4h6"/>',
  decision: '<path d="m12 3 9 9-9 9-9-9zM12 9l3 3-3 3-3-3z"/>',
  back: '<path d="m14 6-6 6 6 6m-6-6h12"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  chevron: '<path d="m7 10 5 5 5-5"/>',
  edit: '<path d="m14 6 4 4M5 19l4-1L20 7l-4-4L5 14l-1 5z"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8v.1"/>',
  graph: '<circle cx="12" cy="11" r="3"/><circle cx="4" cy="17" r="2"/><circle cx="20" cy="17" r="2"/><circle cx="12" cy="3" r="2"/><path d="M12 5v3m-2.4 4.8-4 3m8.8-3 4 3"/>',
  arrow: '<path d="M5 12h14m-5-5 5 5-5 5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  reset: '<circle cx="12" cy="12" r="5"/><path d="M12 2v4m0 12v4M2 12h4m12 0h4"/>',
} as const

function icon(name: keyof typeof icons) {
  return `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${icons[name]}</svg>`
}

type ViewedRecord = Awaited<ReturnType<Vault['read']>>
type LinkView = Awaited<ReturnType<typeof recordRelationships>>
type History = Awaited<ReturnType<OwnerVault['history']>>

export function html(value: unknown): string {
  return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}

export function vaultUrl(params: Record<string, string | number | undefined> = {}): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value))
  }
  return `/vault${search.size ? `?${search}` : ''}`
}

function link(label: unknown, url: string, classes = '') {
  return `<a href="${html(url)}"${classes ? ` class="${classes}"` : ''}>${html(label)}</a>`
}

function input(name: string, value: unknown) {
  return `<input type="hidden" name="${name}" value="${html(value)}">`
}

function badge(status: string) {
  const label = statuses[status as keyof typeof statuses] ?? status
  return `<span class="tag tag-${html(status)}">${html(label)}</span>`
}

function when(value: string) {
  return `<time datetime="${html(value)}">${html(value.slice(0, 10))}</time>`
}

function action(label: string, intent: string, fields: Record<string, unknown>, classes = '') {
  return `<form method="post" action="/vault/action">${input('intent', intent)}
    ${Object.entries(fields).map(([name, value]) => input(name, value)).join('')}
    <button class="button${classes ? ` ${classes}` : ''}" type="submit">${html(label)}</button>
  </form>`
}

export type SignOut = false | 'trial' | 'email'
type WorkspaceToolbar = { home: string; leading: string; trailing: string; graph?: boolean }

function signOutForm(signOut: SignOut) {
  if (!signOut) return ''
  const path = signOut === 'email' ? '/auth/logout' : '/vault/session'
  return `<form method="post" action="${path}"><button class="button" type="submit" name="sign_out" value="yes">Sign out</button></form>`
}

export function document(title: string, content: string, signOut: SignOut = false, toolbar?: WorkspaceToolbar): string {
  return `<!doctype html>
<html lang="en" data-type="software">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="page-type" content="software">
  <meta name="site-kind" content="software">
  <meta name="description" content="A private Markdown vault for notes your AI assistants can use.">
  <title>${html(title)} | UAM</title>
  <link rel="stylesheet" href="/vault/tokens.css?v=6">
  <link rel="stylesheet" href="/vault/explorer.css?v=4">
  <link rel="stylesheet" href="/vault/onboarding.css?v=4">
  ${toolbar ? '<script src="/vault/explorer.js" defer></script>' : ''}
  ${toolbar?.graph ? '<link rel="stylesheet" href="/vault/graph-map.css?v=8"><script src="/vault/graph-map.js?v=7" type="module"></script>' : ''}
</head>
<body>
  <a class="skip" href="#main">Skip to content</a>
  <header class="bar">
    <div class="masthead row row-spread">
      <div class="row masthead-start">
        <a class="brand" href="${html(toolbar?.home ?? '/vault')}"><span class="brand-mark">${icon('vault')}</span><span>UAM</span></a>
        ${toolbar?.leading ?? ''}
      </div>
      ${toolbar?.trailing ?? signOutForm(signOut)}
    </div>
  </header>
  ${content}
</body>
</html>`
}

export function loginPage(local: boolean, error?: string) {
  const form = `<form method="post" action="/vault/session" class="stack">
    <label class="field" for="key">Trial owner key
      <input class="input" type="password" name="key" id="key" required autocomplete="current-password">
    </label>
    <button class="button button-primary" type="submit">Open vault</button>
  </form>`
  return document('Open vault', `<main class="login" id="main"><div class="panel panel-body stack">
    <h1>Open your vault</h1>
    ${error ? `<p class="notice" role="alert">${html(error)}</p>` : ''}
    ${local ? form : '<p>Use your owner sign-in to open this private vault.</p>'}
  </div></main>`)
}

type TreeFolder = { files: TreeFile[]; children: Map<string, TreeFolder> }

function fileMenu(space: string, files: TreeFile[], selectedPath = '', selectedRecord = '') {
  const root: TreeFolder = { files: [], children: new Map() }
  for (const file of files) {
    let folder = root
    for (const name of file.path.split('/').slice(0, -1)) {
      let child = folder.children.get(name)
      if (!child) {
        child = { files: [], children: new Map() }
        folder.children.set(name, child)
      }
      folder = child
    }
    folder.files.push(file)
  }
  function entries(folder: TreeFolder, parent = ''): string {
    const folders = Array.from(folder.children, ([name, children]) => {
      const path = parent ? `${parent}/${name}` : name
      const selected = !selectedRecord && selectedPath === path
      const open = !parent || selectedPath === path || selectedPath.startsWith(`${path}/`)
      return `<li><details${open ? ' open' : ''}><summary class="tree-folder">${html(name)}${icon('chevron')}</summary>
        <ul class="tree-list tree-children" role="list">
          <li><a class="tree-file folder-browse" href="${html(vaultUrl({ space, folder: path }))}" aria-label="Browse ${html(name)} folder"${selected ? ' aria-current="page"' : ''}>Browse folder</a></li>
          ${entries(children, path)}
        </ul></details></li>`
    }).join('')
    const notes = folder.files.map((file) => `<li><a class="tree-file" href="${html(vaultUrl({ space, record: file.id }))}"${selectedRecord === file.id ? ' aria-current="page"' : ''}>
      ${icon(file.type === 'decision' ? 'decision' : 'file')}<span>${html(file.title)}</span></a></li>`).join('')
    return folders + notes
  }
  return `<ul class="tree-list" role="list">${entries(root)}</ul>`
}

export type VaultPage = {
  view: 'files' | 'review' | 'connections' | 'rename' | 'new-space' | 'export' | 'import' | 'graph'
  title: string
  content: string
  folder?: string
  record?: string
}

export function shell(principal: Principal, spaceId: string, files: TreeFile[], current: VaultPage, signOut: SignOut) {
  const { view, title, content, folder, record } = current
  const graph = view === 'graph'
  const selected = principal.spaces.find((space) => space.id === spaceId)
  const canManage = !selected?.teamId || selected.role === 'manager'
  const canEdit = selected?.access === 'write'
  const spaceLabel = (space: Principal['spaces'][number]) => space.teamId ? `${space.teamTitle} · ${space.title}` : space.title
  const spaceName = selected ? spaceLabel(selected) : 'Space'
  const spaces = principal.spaces.map((space) => `<li><a class="nav-link" href="${html(vaultUrl({ space: space.id }))}"${space.id === spaceId ? ' aria-current="page"' : ''}>${html(spaceLabel(space))}</a></li>`).join('')
  const tools = ([['import', 'Import memories', canEdit], ['review', 'Memory Checkup', canManage], ['connections', 'Connections', true],
    ['rename', 'Rename memory space', canManage], ['export', 'Export options', canManage]] as const).filter(([, , enabled]) => enabled).map(([key, label]) =>
    `<a class="nav-link" href="${html(vaultUrl({ space: spaceId, view: key }))}"${view === key ? ' aria-current="page"' : ''}>${label}</a>`).join('')
  const graphEntry = graph ? '' : link('Graph map (experimental)', graphUrl(spaceId, record), 'nav-link')
  const pilotLinks = [
    principal.pilotVaultIds?.includes(principal.vault_id) ? link('Pilot plans', '/vault/billing', 'nav-link') : '',
    principal.pilotVaultIds?.includes(selected?.teamId ?? principal.vault_id) ?
      link('Knowledge entities', `/vault/entities?space=${encodeURIComponent(spaceId)}`, 'nav-link') : '',
  ].join('')
  const leading = graph ? '' : `<button class="button button-icon tree-toggle" type="button" id="tree-toggle" aria-controls="file-tree" aria-label="Hide file tree" aria-expanded="true" title="Hide file tree" hidden>${icon('tree')}</button>`
  const trailing = `<div class="row masthead-actions">
    <a id="search-toggle" class="button search-trigger" href="${html(vaultUrl({ space: spaceId }))}#query" aria-label="Find a file">
      ${icon('search')}<span class="toolbar-label">Find a file</span><kbd class="toolbar-key" aria-hidden="true">Ctrl K</kbd></a>
    <details class="space-menu"><summary class="button" aria-label="${html(spaceName)} · Spaces and vault tools" title="${html(spaceName)}">${icon('folder')}<span class="toolbar-label space-menu-label">${html(spaceName)}</span>${icon('chevron')}</summary>
      <div class="space-menu-items stack-tight">
        <nav aria-label="Memory spaces"><ul class="nav-links" role="list">${spaces}
          ${selected?.teamId ? `<li>${link('Team settings', `/vault/teams?team=${encodeURIComponent(selected.teamId)}`, 'nav-link')}</li>` :
            `<li><a class="nav-link" href="${html(vaultUrl({ space: spaceId, view: 'new-space' }))}"${view === 'new-space' ? ' aria-current="page"' : ''}>New memory space</a></li>`}
          ${principal.teamEnabled ? `<li>${link('Teams', '/vault/teams', 'nav-link')}</li>` : ''}</ul></nav>
        <nav aria-label="Vault tools">${tools}${graphEntry}${pilotLinks}</nav>
        ${signOutForm(signOut)}
      </div>
    </details>
  </div>`
  return document(title, `<div class="shell${graph ? ' graph-shell' : ''}">
    ${graph ? '' : `<nav class="file-tree stack-tight" id="file-tree" aria-label="File tree">
      <a class="tree-project" href="${html(vaultUrl({ space: spaceId }))}"${view === 'files' && !record && !folder ? ' aria-current="page"' : ''}>${icon('folder')}<span>${html(spaceName)}</span></a>
      ${fileMenu(spaceId, files, folder, record)}
      ${files.length === 500 ? link('Browse all files', vaultUrl({ space: spaceId }), 'nav-link') : ''}
    </nav>`}
    <main id="main" class="workspace stack" tabindex="-1">${content}</main>
  </div>
  <dialog id="file-search" class="search-dialog" aria-labelledby="file-search-title" closedby="any">
    <div class="row row-spread"><h2 id="file-search-title">Find a file</h2><form method="dialog">
      <button class="button button-icon" type="submit" aria-label="Close search">${icon('close')}</button>
    </form></div>
    <form class="inline-form" action="/vault" method="get">
      ${input('space', spaceId)}
      <div class="field"><label for="file-search-query">Search ${html(spaceName)}</label><input class="input" type="search" name="q" id="file-search-query" autofocus></div>
      <button class="button button-primary" type="submit">Search files</button>
    </form>
  </dialog>`, signOut, { home: vaultUrl({ space: spaceId }), leading, trailing, graph })
}

function breadcrumbs(spaceId: string, name: string, folder: string) {
  const parts = folder ? folder.split('/') : []
  return `<nav aria-label="Breadcrumb"><ol class="breadcrumbs">
    <li>${link(name, vaultUrl({ space: spaceId }))}</li>
    ${parts.map((part, index) => `<li><span aria-hidden="true">/ </span>${link(part, vaultUrl({ space: spaceId, folder: parts.slice(0, index + 1).join('/') }))}</li>`).join('')}
  </ol></nav>`
}

export function recordList(options: {
  space: string
  name: string
  folder: string
  query: string
  status: string
  page: number
  records: Listing[]
  folders: string[]
  next: boolean
  canEdit?: boolean
  canExport?: boolean
}) {
  const { space, name, folder, query, status, page, records, folders, next, canEdit = true, canExport = true } = options
  const rows = records.map((record) => `<li class="library-file">
    <a class="file-link" href="${html(vaultUrl({ space, record: record.id }))}">
      <span class="file-icon">${icon(record.type === 'decision' ? 'decision' : 'file')}</span>
      <span class="stack-tight"><strong>${html(record.title)}</strong><span class="identifier">${html(record.path)}</span></span>
    </a>
    <div class="file-meta row">${badge(record.status)}<span>${html(record.writer)}</span>${when(record.updated_at)}</div>
  </li>`).join('')
  const filters = [`<option value="all"${status === 'all' ? ' selected' : ''}>All statuses</option>`,
    ...Object.entries(statuses).filter(([key]) => key !== 'open' && key !== 'deferred').map(([key, label]) =>
      `<option value="${key}"${status === key ? ' selected' : ''}>${label}</option>`)].join('')
  const folderLinks = folders.map((path) => `<li><a class="nav-link folder-link" href="${html(vaultUrl({ space, folder: path }))}">${icon('folder')}${html(path.split('/').at(-1))}</a></li>`).join('')
  return `<div class="library stack">${folder ? breadcrumbs(space, name, folder) : ''}
    <div class="row row-spread"><h1 class="view-title">${html(folder.split('/').at(-1) || name)}</h1>
      <div class="row">${canExport ? link('Export memory space', `/vault/export?space=${encodeURIComponent(space)}`, 'button') : ''}
      ${canEdit ? link('New note', vaultUrl({ space, folder, view: 'new' }), 'button button-primary') : ''}</div>
    </div>
    <search><form class="inline-form inline-form-pair" action="/vault" method="get">
      ${input('space', space)}${input('folder', folder)}
      <label class="field" for="query">Search notes<input class="input" type="search" name="q" id="query" value="${html(query)}"></label>
      <div class="field"><label for="status">Record status</label><select class="input" id="status" name="status">${filters}</select></div>
      <button class="button" type="submit">Search</button>
    </form></search>
    ${folderLinks ? `<nav aria-label="Folders"><ul class="folder-grid" role="list">${folderLinks}</ul></nav>` : ''}
    ${rows ? `<ul class="library-files" role="list" aria-label="Files">${rows}</ul>` : `<p class="quiet">${query || status !== 'all' ? 'No notes match these filters.' : 'No notes here yet.'}</p>`}
    <nav class="row" aria-label="File pages and export">
      ${page > 0 ? link('Previous', vaultUrl({ space, folder, q: query, status, page: page - 1 }), 'button') : ''}
      ${next ? link('Next', vaultUrl({ space, folder, q: query, status, page: page + 1 }), 'button') : ''}
      ${link('Export entire vault', '/vault/export', 'button')}
    </nav></div>`
}

export function editor(space: string, name: string, folder: string, record?: ViewedRecord, draft?: {
  title: string; path: string; markdown: string; type: string; revision?: number
}) {
  const recordTypes = ['note', 'decision', 'state', 'lesson', 'topic']
  const title = record ? `Edit ${record.title}` : 'New note'
  return `<div class="library stack">${breadcrumbs(space, name, folder)}<h1 class="view-title">${html(title)}</h1>
    <form class="panel panel-body stack" method="post" action="/vault/action">
      ${input('intent', record ? 'save' : 'create')}${input('space', space)}
      ${record ? input('record', record.id) + input('revision', draft?.revision ?? record.revision) : ''}
      <label class="field" for="note-title">Title<input class="input" id="note-title" name="title" required maxlength="160" value="${html(draft?.title ?? record?.title)}"></label>
      <label class="field" for="path">Markdown path<input class="input" id="path" name="path" required maxlength="240" value="${html(draft?.path ?? record?.path ?? (folder ? `${folder}/` : ''))}" placeholder="notes/example.md"></label>
      ${record ? '' : `<label class="field" for="type">Type<select class="input" id="type" name="type">${recordTypes.map((type) =>
        `<option value="${type}"${draft?.type === type ? ' selected' : ''}>${type}</option>`).join('')}</select></label>`}
      <div class="field"><label for="markdown">Markdown</label><textarea class="input editor" id="markdown" name="markdown" rows="14" maxlength="24000">${html(draft?.markdown ?? record?.markdown)}</textarea></div>
      <div class="row"><button class="button button-primary" type="submit">${record?.status === 'approved' ? 'Save and approve' : 'Save note'}</button>
        <button class="button" type="submit" formaction="/vault/editor/preview" formnovalidate>Preview</button>
        ${link('Cancel', vaultUrl({ space, folder, record: record?.id }), 'button')}</div>
    </form>
    ${draft ? `<section class="panel panel-body markdown" aria-labelledby="preview-heading">
      <h2 id="preview-heading">Preview</h2>${markdownParser.render(draft.markdown)}</section>` : ''}
    </div>`
}

export function renameProjectPage(space: string, name: string, error?: { value: string; message: string }) {
  return `<div class="library stack">${breadcrumbs(space, name, '')}
    <h1 class="view-title" id="rename-title">Rename memory space</h1>
    <form class="panel panel-body stack" method="post" action="/vault/action" aria-labelledby="rename-title">
      ${input('intent', 'rename_project')}${input('space', space)}
      <div class="field">
        <label for="project-name">Memory space name</label>
        <input class="input" id="project-name" name="title" type="text" required maxlength="${projectTitleLimit}"
          value="${html(error?.value ?? name)}"${error ? ' aria-invalid="true" aria-describedby="project-name-error" autofocus' : ''}>
        ${error ? `<p class="notice" id="project-name-error" role="alert">${html(error.message)}</p>` : ''}
      </div>
      <div class="row"><button class="button button-primary" type="submit">Save name</button>
        ${link('Cancel', vaultUrl({ space }), 'button')}</div>
    </form></div>`
}

export function newSpacePage(space: string, name: string, requestId: string, error?: { value: string; message: string }) {
  return `<div class="library stack">${breadcrumbs(space, name, '')}
    <h1 class="view-title" id="new-space-title">New memory space</h1>
    <form class="panel panel-body stack" method="post" action="/vault/action" aria-labelledby="new-space-title">
      ${input('intent', 'create_space')}${input('space', space)}${input('request_id', requestId)}
      <div class="field">
        <label for="space-name">Memory space name</label>
        <input class="input" id="space-name" name="title" type="text" required maxlength="${projectTitleLimit}"
          value="${html(error?.value ?? '')}"${error ? ' aria-invalid="true" aria-describedby="space-name-error" autofocus' : ''}>
        ${error ? `<p class="notice" id="space-name-error" role="alert">${html(error.message)}</p>` : ''}
      </div>
      <div class="row"><button class="button button-primary" type="submit">Create memory space</button>
        ${link('Cancel', vaultUrl({ space }), 'button')}</div>
    </form></div>`
}

export function copyControl(target: string, label: string, primary = false) {
  return `<button class="button${primary ? ' button-primary' : ''}" type="button" command="--copy" commandfor="${html(target)}" hidden>${html(label)}</button><span class="copy-status quiet" role="status"></span>`
}

export function exportPage(space: string, name: string, portable = false) {
  return `<div class="library stack">${breadcrumbs(space, name, '')}
    <h1 class="view-title" id="export-title">Export options</h1>
    ${portable ? `<form class="panel panel-body stack" method="get" action="/vault/export" aria-labelledby="portable-export-title">
      <h2 id="portable-export-title">Portable Markdown vault</h2>
      ${input('space', space)}${input('format', 'portable')}
      <p>Downloads this space with its folder structure and attachments. Open the extracted folder in Obsidian.</p>
      <label class="choice-row"><input type="checkbox" name="history" value="1"> Include revision history</label>
      <div><button class="button button-primary" type="submit">Download portable archive</button></div>
    </form>` : ''}
    <form class="panel panel-body stack" method="get" action="/vault/export" aria-labelledby="export-title">
      ${input('space', space)}
      <div class="field"><label for="export-scope">Export scope</label>
        <select class="input" id="export-scope" name="scope"><option value="project">This memory space</option><option value="all">Entire vault</option></select></div>
      <label class="choice-row"><input type="checkbox" name="history" value="1" aria-describedby="export-history-help"> Include revision history</label>
      <p class="quiet" id="export-history-help">Adds earlier saved Markdown revisions and their sources to the ZIP.</p>
      <div class="row"><button class="button button-primary" type="submit">Download ZIP</button>
        ${link('Cancel', vaultUrl({ space }), 'button')}</div>
    </form></div>`
}

function differences(current: string, old: string) {
  const before = old.split('\n')
  const after = current.split('\n')
  let commonStart = 0
  let commonEnd = 0
  while (commonStart < before.length && commonStart < after.length && before[commonStart] === after[commonStart]) commonStart++
  while (commonEnd < before.length - commonStart && commonEnd < after.length - commonStart &&
         before[before.length - commonEnd - 1] === after[after.length - commonEnd - 1]) commonEnd++
  const lines = (entries: string[], prefix: string, style: string) => entries.map((entry) =>
    `<div class="diff-line ${style}">${prefix} ${html(entry)}</div>`).join('')
  return `<div class="line-diff" tabindex="0" role="region" aria-label="Markdown changes">
    ${lines(before.slice(Math.max(0, commonStart - 2), commonStart), ' ', '')}
    ${lines(before.slice(commonStart, before.length - commonEnd), '−', 'diff-removed')}
    ${lines(after.slice(commonStart, after.length - commonEnd), '+', 'diff-added')}
    ${lines(after.slice(after.length - commonEnd, after.length - Math.max(0, commonEnd - 2)), ' ', '')}
  </div>`
}

function noteContent(record: ViewedRecord, links = new Map<string, string>()) {
  const env = { space: String(record.space_id), path: String(record.path) }
  const tokens = markdownParser.parse(record.markdown, env)
  for (const token of tokens) {
    for (const child of token.children ?? []) {
      if (child.type !== 'link_open') continue
      const href = String(child.attrGet('href') ?? '')
      const attachment = portableAttachmentUrl(env.space, env.path, href)
      if (attachment) {
        child.attrSet('href', attachment)
        continue
      }
      const target = localNotePath(href, String(record.path), false)
      const id = target && links.get(target.toLowerCase())
      if (id) child.attrSet('href', vaultUrl({ space: record.space_id, record: id }))
    }
  }
  return `<div class="prose">${markdownParser.renderer.render(tokens, markdownParser.options, env) || '<p class="quiet">This note is empty.</p>'}</div>`
}

type MapConnection = Awaited<ReturnType<typeof graphMapConnections>>['connections'][number]
type MapContext = Awaited<ReturnType<typeof recordLinkContext>>
type MapTopology = Awaited<ReturnType<typeof graphNetwork>>
type MapDirection = 'incoming' | 'outgoing' | 'both'
type MapOptions = { space: string; name: string; query: string; topology: MapTopology } & (
  { record?: never } |
  { record: ViewedRecord; connections: MapConnection[]; context: MapContext; noteLinks: Map<string, string>; page: number; next: boolean }
)

const graphDirections = { outgoing: 'Outgoing', incoming: 'Incoming', both: 'Both ways' } as const

function graphUrl(space: string, record?: string, page?: number, query?: string) {
  return vaultUrl({ space, view: 'graph', record, page: page || undefined, q: query })
}

function graphNeighbors(edges: MapTopology['edges'], selected?: string) {
  const neighbors = new Map<string, MapDirection>()
  for (const { source, target } of edges) {
    if (source !== selected && target !== selected) continue
    const outgoing = source === selected
    const id = outgoing ? target : source
    const direction = outgoing ? 'outgoing' : 'incoming'
    const previous = neighbors.get(id)
    neighbors.set(id, !previous || previous === direction ? direction : 'both')
  }
  return neighbors
}

function graphNoteBody(record: ViewedRecord, links: Map<string, string>, query: string) {
  const env = {}
  const tokens = markdownParser.parse(record.markdown, env)
  for (const token of tokens) {
    for (const part of token.children ?? []) {
      if (part.type !== 'link_open') continue
      const href = part.attrGet('href')
      if (typeof href !== 'string') continue
      const path = localNotePath(href, record.path, false)
      if (!path) continue
      const target = links.get(path.toLowerCase())
      if (target) {
        part.attrSet('href', graphUrl(record.space_id, target, undefined, query))
        part.attrSet('data-graph-travel', '')
      } else {
        part.attrs = part.attrs?.filter(([name]) => name !== 'href') ?? null
      }
    }
  }
  return `<div class="prose">${markdownParser.renderer.render(tokens, markdownParser.options, env) || '<p>This note is empty.</p>'}</div>`
}

function graphContext(record: ViewedRecord, connections: MapConnection[], context: MapContext,
  neighbors: Map<string, MapDirection>, query: string, page: number, next: boolean) {
  const { space_id: space, id, sources } = record
  const links = connections.map((item) => `<li><a href="${html(graphUrl(space, item.id, undefined, query))}" data-graph-travel>${html(item.title)}</a>
    <ul>${item.edges.map((edge) => `<li><strong>${graphDirections[edge.direction]} · ${html(edge.kind.replaceAll('_', ' '))}</strong><br>${html(edge.evidence)}</li>`).join('')}</ul>
    ${neighbors.has(item.id) ? `<button class="button button-quiet" type="button" data-graph-inspect-edge="${html(item.id)}">Inspect link</button>` : ''}</li>`).join('')
  const broken = context.broken.map((path) => `<li>${html(path)}</li>`).join('')
  const proposals = context.proposed.map((item) => `<li class="stack-tight">
    <p><strong>${graphDirections[item.source_id === id ? 'outgoing' : 'incoming']} · ${html(item.kind.replaceAll('_', ' '))}</strong><br>${html(item.evidence)}</p>
    <div class="row">${action('Accept link', 'review_link', { space, record: id, relationship: item.id, status: 'accepted', return_view: 'graph' })}
      ${action('Dismiss', 'review_link', { space, record: id, relationship: item.id, status: 'dismissed', return_view: 'graph' })}</div></li>`).join('')
  const disclosure = (label: string, items: string, footer = '') => items || footer
    ? `<details class="graph-disclosure"${items ? '' : ' open'}><summary>${label}</summary>
      ${items ? `<ul>${items}</ul>` : '<p>No links on this page.</p>'}${footer}</details>` : ''
  const pageLink = (offset: number, label: string) => `<a href="${html(graphUrl(space, id, page + offset, query))}" data-graph-overview>${label}</a>`
  const paging = page || next ? `<nav class="graph-evidence-pages" aria-label="Connection evidence pages">
    ${page > 0 ? pageLink(-1, 'Previous links') : ''}${next ? pageLink(1, 'More links') : ''}</nav>` : ''
  return [disclosure('Connection evidence', links, paging), disclosure('Sources', sources.map((source) => `<li>${link(source.label, source.url)}</li>`).join('')),
    disclosure('Unresolved links', broken), disclosure('Proposed links', proposals)].join('')
}

const graphControls = [
  ['left', 'Pan left', 'back'], ['right', 'Pan right', 'arrow'], ['up', 'Pan up', 'chevron'], ['down', 'Pan down', 'chevron'],
  ['zoom-in', 'Zoom in', 'plus'], ['zoom-out', 'Zoom out', 'minus'], ['fit', 'Fit graph', 'reset'],
] as const

export function graphMap(options: MapOptions) {
  const { space, name, record, query, topology } = options
  const { nodes, edges, truncated } = topology
  const neighbors = graphNeighbors(edges, record?.id)
  const dots = nodes.map((item) => {
    const direction = neighbors.get(item.id)
    const scale = `${item.connectionCount} connected ${item.connectionCount === 1 ? 'note' : 'notes'}, ${item.bodyLength} ${item.bodyLength === 1 ? 'character' : 'characters'}`
    return `<li class="graph-node" data-graph-node="${html(item.id)}" data-note-type="${html(item.type)}"${direction ? ` data-direction="${direction}"` : ''}>
      <a href="${html(graphUrl(space, item.id, undefined, query))}" data-graph-travel${record?.id === item.id ? ' aria-current="location"' : ''}
        aria-description="${html(scale)}" title="${html(`${item.path}\n${scale}`)}">
        <span class="graph-node-dot" aria-hidden="true"></span><span class="graph-node-label">${html(item.title)}</span></a></li>`
  }).join('')
  const titles = new Map(nodes.map((item) => [item.id, item.title]))
  const pairs = new Map<string, string>()
  for (const [index, { source, target }] of edges.entries()) {
    const key = [source, target].sort().join(' ')
    if (!pairs.has(key)) pairs.set(key, `<option value="${index}">${html(titles.get(source))} / ${html(titles.get(target))}</option>`)
  }
  return `<section class="graph-map" data-graph-map data-graph-dimension="2d" data-graph-selected="${html(record?.id)}" aria-labelledby="graph-title">
    <div data-graph-topology="${html(JSON.stringify(topology))}" hidden></div>
    <header class="graph-header">
      <div><p class="graph-space">${html(name)}</p><div class="graph-title-row"><h1 id="graph-title">Graph map</h1><span class="graph-experimental">Experimental</span></div></div>
      <nav class="row graph-nav" data-graph-navigation aria-label="Map navigation">
        ${record || query ? `<a href="${html(graphUrl(space))}" class="button" data-graph-overview>${icon('graph')} Space overview</a>` : ''}
        <a class="button" href="${html(vaultUrl({ space, record: record?.id }))}">${icon('back')} ${record ? 'Open in vault' : 'Back to files'}</a>
      </nav>
    </header>
    <div class="graph-toolbar">
      <form class="graph-search" data-graph-search action="/vault" method="get" role="search" aria-label="Find notes on map">
        ${input('space', space)}${input('view', 'graph')}
        <label for="graph-query" class="graph-visually-hidden">Note title or path</label>
        <input class="input" id="graph-query" type="search" name="q" maxlength="200" value="${html(query)}" placeholder="Find by title or path">
        <button class="button" type="submit">${icon('search')} Find</button>
      </form>
      <div class="row graph-interactive" role="group" aria-label="Graph selection">
        <button class="button button-quiet" type="button" data-graph-local aria-pressed="false"${record ? '' : ' disabled'}>Neighbors only</button>
        <button class="button button-quiet" type="button" data-graph-center${record ? '' : ' disabled'}>Center note</button>
        <button class="button button-quiet" type="button" data-graph-step-back hidden>${icon('back')} Back a step</button>
      </div>
    </div>
    <div class="graph-workspace">
      <div class="graph-map-area">
        <div class="graph-viewport" data-graph-viewport role="region" aria-label="Note network" aria-describedby="graph-viewport-hint">
          <canvas data-graph-canvas aria-hidden="true"></canvas>
          <button class="graph-dimension graph-interactive" type="button" data-graph-dimension-toggle aria-label="3D view" aria-pressed="false" title="Switch between 2D and 3D">
            <span aria-hidden="true">2D</span><span aria-hidden="true">3D</span>
          </button>
          <ul class="graph-nodes" aria-label="Notes on map" role="list" data-graph-nodes>${dots}</ul>
        </div>
        <div class="graph-map-footer">
          <div class="graph-camera graph-interactive" role="group" aria-label="Map controls">
            ${graphControls.map(([key, label, mark]) => `<button type="button" class="button button-icon graph-action" data-graph-control="${key}" aria-label="${label}" title="${label}">${icon(mark)}</button>`).join('')}
          </div>
          <div class="graph-readout">
            <p class="graph-meta" data-graph-meta>${nodes.length} ${nodes.length === 1 ? 'note' : 'notes'} · ${pairs.size} ${pairs.size === 1 ? 'link' : 'links'}${truncated ? ' shown' : ''}</p>
            <div data-graph-link-browser>
              ${pairs.size ? `<details class="graph-link-browser graph-interactive"><summary>Browse links</summary>
                <label for="graph-edge-picker" class="graph-visually-hidden">Link to inspect</label>
                <select id="graph-edge-picker" class="input" data-graph-edge-picker><option value="">Choose a link</option>${[...pairs.values()].join('')}</select>
              </details>` : ''}
            </div>
          </div>
        </div>
        <p id="graph-viewport-hint" class="graph-visually-hidden" data-graph-viewport-hint>Drag the background or use the arrow keys to pan. Use the plus and minus keys to zoom.</p>
      </div>
      <article class="graph-inspector" data-graph-inspector aria-labelledby="graph-location"${record ? ' tabindex="0"' : ''}>
        <header class="graph-inspector-header">${record ? `<span class="graph-location-label">${icon(record.type === 'decision' ? 'decision' : 'file')}Note</span>` : ''}
          <h2 id="graph-location" data-graph-focus tabindex="-1">${record ? html(record.title) : nodes.length ? 'Explore notes' : query ? 'No matching notes' : 'No notes yet'}</h2>
          ${record ? `<p class="graph-record-path">${html(record.path)}</p>` : ''}</header>
        ${options.record ? `<div class="graph-context" role="region" aria-label="Note context">
          ${graphNoteBody(options.record, options.noteLinks, query)}${graphContext(options.record, options.connections, options.context, neighbors, query, options.page, options.next)}</div>` :
          `<p class="graph-welcome">${nodes.length ? 'Select a dot to read the note, or a line to see what connects two notes.' : query ? 'Try another title or path.' : 'Add a note in the vault to see it here.'}</p>
          ${nodes.length ? '<p class="graph-welcome graph-scale-hint">Larger dots have more connections or text. Thicker lines group multiple links between the same notes.</p>' : ''}`}
      </article>
      <section class="graph-inspector" data-graph-edge-inspector hidden></section>
    </div>
    <div class="graph-visually-hidden" data-graph-status role="status" aria-live="polite"></div>
  </section>`
}

export function revisionPage(name: string, record: ViewedRecord) {
  const folder = record.path.split('/').slice(0, -1).join('/')
  return `<article class="note stack">
    ${breadcrumbs(record.space_id, name, folder)}
    <header class="note-heading stack-tight">
      <h1 class="view-title">${html(record.title)}</h1>
      <p class="quiet">Revision ${record.revision} · ${when(record.updated_at)}</p>
      <div>${link('Back to current note', vaultUrl({ space: record.space_id, record: record.id }), 'button')}</div>
    </header>
    ${noteContent(record)}
    <code class="identifier note-path">${html(record.path)}</code>
  </article>`
}

export function detail(name: string, record: ViewedRecord, graph: LinkView, revisions: History,
  showHistory: boolean, reviewOn: string, previous?: ViewedRecord, canEdit = true, canManage = true) {
  const { id, space_id: space, title, status, revision } = record
  const folder = record.path.split('/').slice(0, -1).join('/')
  const listing = { space, record: id }
  const fields = { space, record: id, revision }
  const group = (direction: string, heading: string) => {
    const links = graph.related.filter((item) => item.direction === direction).map((item) =>
      `<li>${link(item.title, vaultUrl({ space, record: String(item.id) }))}<div class="quiet">${html(String(item.kind).replaceAll('_', ' '))}</div></li>`).join('')
    return links ? `<section class="detail-section stack-tight"><h3>${heading}</h3><ul class="linked-notes" role="list">${links}</ul></section>` : ''
  }
  const sourceList = record.sources.map((source) => `<li>${link(source.label, source.url)}</li>`).join('')
  const proposed = canManage ? graph.proposed.map((item) => `<li class="stack-tight"><p>${html(item.evidence)}</p><div class="row">
    ${action('Accept link', 'review_link', { space, record: id, relationship: item.id, status: 'accepted' })}
    ${action('Dismiss', 'review_link', { space, record: id, relationship: item.id, status: 'dismissed' })}
  </div></li>`).join('') : ''
  return `<div class="reading-layout">
    <article class="note stack">
      <a class="mobile-back" href="${html(vaultUrl({ space, folder }))}">${icon('back')}<span>Back to files</span></a>
      <header class="note-heading stack">
        <div class="row">${breadcrumbs(space, name, folder)}${badge(status)}</div>
        <h1 class="view-title">${html(title)}</h1>
        <div class="row note-actions">
          ${(canEdit && (status === 'active' || status === 'proposed')) || (canManage && status === 'approved') ?
            `<a class="button button-quiet" href="${html(vaultUrl({ ...listing, view: 'edit' }))}">${icon('edit')}Edit note</a>` : ''}
          <button class="button button-quiet" type="button" id="details-toggle" aria-controls="record-details" aria-expanded="false" hidden>${icon('info')}Details</button>
          <noscript>${link('History and details', vaultUrl({ ...listing, view: 'history' }), 'button')}</noscript>
          ${canManage && status === 'proposed' ? action('Approve decision', 'approve', fields) : ''}
        </div>
      </header>
      ${previous ? `<div class="stack"><h2>Changes since revision ${previous.revision}</h2>
        ${differences(record.markdown, previous.markdown)}
        <div class="row">${canManage ? action('Restore this revision', 'restore', { ...fields, previous: previous.revision }) : ''}
          ${link('Back to file', vaultUrl(listing), 'button')}</div></div>` :
        noteContent(record, new Map(graph.related.filter((item) => item.direction === 'outgoing' && typeof item.path === 'string')
          .map((item) => [String(item.path).toLowerCase(), String(item.id)])))}
      <code class="identifier note-path">${html(record.path)}</code>
    </article>
    <dialog id="record-details" class="record-details" aria-labelledby="record-details-title" closedby="any"${showHistory ? ' data-initial-open open data-mode="inline"' : ''}>
      <div class="row row-spread detail-header"><h2 id="record-details-title">Details</h2>
        <div class="row"><button class="button button-quiet pin-details" id="details-pin" type="button" aria-pressed="false">Pin</button>
          <form method="dialog"><button class="button button-icon" type="submit" value="close" aria-label="Close details" autofocus>${icon('close')}</button></form>
        </div>
      </div>
      ${group('outgoing', 'Related notes')}${group('incoming', 'Backlinks')}
      ${graph.broken.length ? `<section class="detail-section stack-tight"><h3>Unresolved links</h3><ul>${graph.broken.map((path) => `<li class="identifier">${html(path)}</li>`).join('')}</ul></section>` : ''}
      ${proposed ? `<section class="detail-section stack-tight"><h3>Proposed links</h3><ul class="review-list" role="list">${proposed}</ul></section>` : ''}
      ${sourceList ? `<section class="detail-section stack-tight"><h3>Sources</h3><ul class="linked-notes" role="list">${sourceList}</ul></section>` : ''}
      <section class="detail-section stack-tight"><div class="row row-spread"><h3>History</h3><span class="quiet">Current revision ${revision}</span></div>
        <ul class="review-list" role="list">${revisions.map((item) =>
        `<li>${link(`Revision ${item.revision}`, vaultUrl({ ...listing, view: 'history', previous: item.revision }))}
          <div class="quiet">${html(item.writer)} · ${when(item.committed_at)} · ${html(statuses[item.status as keyof typeof statuses] ?? item.status)}</div></li>`).join('')}</ul></section>
      <details class="detail-section"><summary>Properties</summary><dl class="details manage-file">
        <div><dt>Last writer</dt><dd>${html(record.writer ?? 'Unknown')}</dd></div>
        <div><dt>Updated</dt><dd>${when(record.updated_at)}</dd></div>
        <div><dt>Record ID</dt><dd class="identifier">${html(record.id)}</dd></div>
        ${record.imported_from ? `<div><dt>Imported from</dt><dd>${html(record.imported_from.name)}${record.imported_from.format === 'memory_export' ? ` · Entry ${record.imported_from.entry}` : ''}</dd></div>
          <div><dt>Imported</dt><dd>${when(record.imported_from.imported_at)}</dd></div>` : ''}
        ${record.seeded_from ? `<div><dt>Seeded from</dt><dd>${html(record.seeded_from.source)}</dd></div>
          <div><dt>Seeded</dt><dd>${when(record.seeded_from.seeded_at)}</dd></div>
          ${record.seeded_from.conflict ? `<div><dt>Conflicted with</dt><dd>${link(
            'Existing record', vaultUrl({ space, record: record.seeded_from.conflict.record_id }),
          )} · ${link('Review issues', vaultUrl({ space, view: 'review' }))}</dd></div>` : ''}` : ''}
      </dl></details>
      ${canManage && (status === 'active' || status === 'approved' || status === 'proposed') ? `<section class="detail-section stack-tight">
        <h3 id="record-review-title">Review</h3>
        <form class="stack-tight" method="post" action="/vault/action" aria-labelledby="record-review-title">
          ${input('intent', 'set_review_date')}${Object.entries(fields).map(([key, value]) => input(key, value)).join('')}
          <div class="field">
            <label for="review-on">Review date</label>
            <input class="input" type="date" id="review-on" name="review_on" value="${html(reviewOn)}" aria-describedby="review-date-help">
          </div>
          <p class="quiet" id="review-date-help">Checkups flag notes once their review date arrives. Leave blank to clear the date.</p>
          <div><button class="button" type="submit">Save review date</button></div>
        </form>
      </section>` : ''}
      ${canManage ? `<details class="detail-section"><summary>Manage file</summary><div class="stack-tight manage-file">
        ${status !== 'archived' ? action('Archive', 'archive', fields) : ''}
        <details><summary class="button button-danger">Delete</summary>
          <form class="stack-tight manage-file" method="post" action="/vault/action">
            ${input('intent', 'delete')}${Object.entries(fields).map(([key, value]) => input(key, value)).join('')}
            <label class="choice-row"><input type="checkbox" name="confirmed" required value="yes"> Delete this file and its live revisions</label>
            <button class="button button-danger" type="submit">Confirm deletion</button>
          </form>
        </details>
      </div></details>` : ''}
    </dialog>
  </div>`
}

function reviewedRevisions(space: string, revisions: ReviewRevision[]) {
  if (!revisions.length) return ''
  return `<ul class="linked-notes" role="list">${revisions.map((entry) => {
    const label = entry.title ? `${entry.title} · revision ${entry.revision}` : `Deleted note · revision ${entry.revision}`
    if (!entry.title) return `<li>${html(label)}</li>`
    return `<li>${link(label, vaultUrl({ space, record: entry.record_id, view: 'revision', revision: entry.revision }))}</li>`
  }).join('')}</ul>`
}

export function reviewPage(space: string, issues: Awaited<ReturnType<OwnerVault['issues']>>,
  connections: Awaited<ReturnType<OwnerVault['connections']>>,
  overview: Awaited<ReturnType<OwnerVault['reviewOverview']>>, prompt?: string) {
  const choices = connections.filter((connection) => !connection.revoked_at && connection.expires_at > new Date().toISOString())
  return `<h1 class="view-title">Memory Checkup</h1>
    <section class="panel panel-body stack"><h2>Start a checkup</h2>
      <p class="row quiet"><span>${overview.pending} unreviewed ${overview.pending === 1 ? 'change' : 'changes'}</span>${overview.due ? '<span class="tag tag-proposed">Checkup due</span>' : ''}</p>
      ${choices.length ? `<form class="inline-form checkup-form" method="post" action="/vault/action">
        ${input('intent', 'start_review')}${input('space', space)}
        <div class="field"><label for="delegate">Agent</label><select id="delegate" class="input" name="delegate">${choices.map((choice) =>
          `<option value="${html(choice.id)}">${html(choice.label)} (${choice.access})</option>`).join('')}</select></div>
        <button class="button button-primary" type="submit">Start checkup</button></form>` : `<p>Add an active agent in ${link('Connections', vaultUrl({ space, view: 'connections' }))} to start a checkup.</p>`}
      ${prompt ? `<div class="field"><label for="review-prompt">Copy into your agent</label>
        <textarea class="input editor" id="review-prompt" rows="4" readonly>${html(prompt)}</textarea></div>` : ''}
    </section>
    <section class="panel panel-body stack"><h2>Reminders</h2>
      <form class="stack checkup-form" method="post" action="/vault/action">
        ${input('intent', 'set_reminders')}${input('space', space)}
        <label class="choice-row"><input type="checkbox" name="weekly" value="yes"${overview.weekly ? ' checked' : ''}> Show a weekly reminder</label>
        <div class="field">
          <label for="threshold">Unreviewed changes before a reminder</label>
          <input class="input input-count" type="number" id="threshold" name="threshold" min="0" max="10000" value="${overview.threshold}" aria-describedby="threshold-help">
          <p class="quiet" id="threshold-help">Use 0 to turn off change-count reminders.</p>
        </div>
        <div><button class="button" type="submit">Save reminders</button></div>
      </form>
    </section>
    <section class="panel panel-body stack"><h2>Review queue</h2>
      ${issues.length ? `<ul class="review-list" role="list">${issues.map((issue) => `<li class="stack-tight">
        <div class="row">${badge(issue.status)}<span class="quiet">${html(issue.kind.replaceAll('_', ' '))}</span></div>
        <p>${html(issue.reason)}</p>${reviewedRevisions(space, issue.affected_revisions)}<div class="row">
        ${action('Resolve', 'resolve_issue', { space, issue: issue.id, status: 'resolved' })}
        ${action('Defer', 'resolve_issue', { space, issue: issue.id, status: 'deferred' })}
        ${action('Dismiss', 'resolve_issue', { space, issue: issue.id, status: 'dismissed' })}
      </div></li>`).join('')}</ul>` : '<p class="quiet">No open issues</p>'}
    </section>
    <section class="panel panel-body stack"><h2>Recent outcomes</h2>
      ${overview.history.length ? `<ul class="review-list" role="list">${overview.history.map((entry) =>
        `<li class="stack-tight"><p>${html(entry.summary)}</p>
          <span class="quiet">${html(entry.examined)} revisions reviewed · ${when(entry.completed_at)}</span>
          ${reviewedRevisions(space, entry.examined_revisions)}
          ${entry.issue_outcomes.length ? `<ul class="linked-notes" role="list">${entry.issue_outcomes.map((issue) =>
            `<li>${badge(issue.status)} ${html(issue.reason)}</li>`).join('')}</ul>` : ''}</li>`).join('')}</ul>` :
        '<p class="quiet">No completed work yet</p>'}
    </section>`
}

export type ConnectionSetup = { endpoint: string; oauth: boolean }

export function connectionsPage(space: string, connections: Awaited<ReturnType<OwnerVault['connections']>>,
  { endpoint, oauth }: ConnectionSetup, token?: string, canWrite = true) {
  return `<h1 class="view-title">Connections</h1>
    ${oauth && !token ? `<div>${link('Connect with OAuth', vaultUrl({ space, view: 'connect' }), 'button button-primary')}</div>` : ''}
    ${token ? `<section class="panel panel-body stack agent-key-panel">
      <div class="stack-tight"><h2>New agent key</h2><p>Copy the key now. UAM shows it only once.</p></div>
      <div class="field">
        <label for="issued-key">Agent key</label>
        <div class="copy-field">
          <input class="input editor" id="issued-key" readonly value="${html(token)}" autocomplete="off" spellcheck="false">
          ${copyControl('issued-key', 'Copy agent key', true)}
        </div>
      </div>
    </section>` : ''}
    <section id="create-agent-key" class="panel panel-body stack agent-key-panel">
      <div class="stack-tight"><h2>Create an agent key</h2><p>For MCP clients that accept a bearer token. The key grants access to this memory space.</p></div>
      <form method="post" action="/vault/action" class="inline-form inline-form-pair">
        ${input('intent', 'create_connection')}${input('space', space)}
        <label class="field" for="label">Name<input class="input" id="label" name="label" maxlength="80" required></label>
        <div class="field"><label for="access">Access</label><select class="input" id="access" name="access"><option value="read">Read only</option>${canWrite ? '<option value="write">Read and write</option>' : ''}</select></div>
        <button class="button${oauth ? '' : ' button-primary'}" type="submit">Create key</button>
      </form>
      <details class="connect-disclosure"${token ? ' open' : ''}>
        <summary>How to use an agent key</summary>
        <div class="connect-disclosure-body stack">
          <p>Add a <strong>Streamable HTTP</strong> MCP server in your client using this URL.</p>
          <div class="field">
            <label for="agent-key-url">MCP server URL</label>
            <div class="copy-field">
              <input class="input" id="agent-key-url" type="url" value="${html(endpoint)}" readonly spellcheck="false">
              ${copyControl('agent-key-url', 'Copy server URL')}
            </div>
          </div>
          <div class="stack-tight">
            <h3>Claude</h3>
            <p>For a personal connection, add a custom connector under <strong>Customize → Connectors</strong>. Choose <strong>API key</strong> and send it as <strong>Authorization: Bearer</strong>. Paste the key as issued.</p>
          </div>
          <div class="stack-tight">
            <h3>Codex CLI</h3>
            <p>Set <code>UAM_AGENT_KEY</code> to your key in the environment that launches Codex, then run this command.</p>
            <pre class="setup-code"><code>codex mcp add uam-key --url ${html(endpoint)} --bearer-token-env-var UAM_AGENT_KEY</code></pre>
          </div>
          <p>For other clients, use the <code>Authorization</code> header with <code>Bearer YOUR_KEY</code>. Store the key in the client’s credential settings.</p>
          <p>To verify, ask the assistant which UAM memory space it can access.</p>
        </div>
      </details>
    </section>
    <section class="panel panel-body stack"><h2>Agent keys</h2>
      ${connections.length ? `<ul class="review-list" role="list">${connections.map((item) => `<li class="connection-row"><div>
        <strong>${html(item.label)}</strong><p class="quiet">${item.access === 'read' ? 'Read only' : 'Read and write'}
        ${item.revoked_at ? ' · Revoked' : ` · Expires ${when(item.expires_at)}`}</p></div>
        ${item.revoked_at ? '' : action('Revoke', 'revoke_connection', { space, connection: item.id })}</li>`).join('')}</ul>` :
        '<p class="quiet">No agent keys in this space</p>'}
    </section><script src="${copyTextPath}?v=2" defer></script>`
}
