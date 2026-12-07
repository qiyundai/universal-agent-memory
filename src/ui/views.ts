import { markdownParser } from '../markdown'
import type { OwnerVault, LibraryFilters, Listing, ReviewIssue, TreeFile } from '../owner'
import type { ConnectionScope, Principal, Vault } from '../vault'
import type { PersonalProfile, profileDraft } from '../profile'
import type { z } from 'zod'
import type { recordRelationships } from '../graph'
import type { ListedSource } from '../note-sources'
import { reminderCadences } from '../reminders'
import type { VaultUsage } from '../usage'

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
} as const

function icon(name: keyof typeof icons) {
  return `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${icons[name]}</svg>`
}

type ViewedRecord = Awaited<ReturnType<Vault['read']>>
type LinkView = Awaited<ReturnType<typeof recordRelationships>>
type History = Awaited<ReturnType<OwnerVault['history']>>
type ReviewIssues = Awaited<ReturnType<OwnerVault['issues']>>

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

function action(label: string, intent: string, fields: Record<string, unknown>, classes = '', accessibleName?: string) {
  return `<form method="post" action="/vault/action">${input('intent', intent)}
    ${Object.entries(fields).map(([name, value]) => input(name, value)).join('')}
    <button class="button${classes ? ` ${classes}` : ''}" type="submit"${accessibleName ? ` aria-label="${html(accessibleName)}"` : ''}>${html(label)}</button>
  </form>`
}

export function document(title: string, content: string, toolbar?: { home: string; leading: string; trailing: string }): string {
  return `<!doctype html>
<html lang="en" data-type="software">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="page-type" content="software">
  <meta name="site-kind" content="software">
  <title>${html(title)} | Universal Agent Memory</title>
  <link rel="stylesheet" href="/vault/tokens.css">
  <link rel="stylesheet" href="/vault/explorer.css">
  ${toolbar ? '<script src="/vault/explorer.js" defer></script>' : ''}
</head>
<body>
  <a class="skip" href="#main">Skip to content</a>
  <header class="bar">
    <div class="masthead row row-spread">
      <div class="row masthead-start">
        <a class="brand" href="${html(toolbar?.home ?? '/vault')}"><span class="brand-mark">${icon('vault')}</span><span>Memory Vault</span></a>
        ${toolbar?.leading ?? ''}
      </div>
      ${toolbar?.trailing ?? ''}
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

export function ownerSetupPage(project = '', error?: string) {
  return document('Create your vault', `<main class="login" id="main"><div class="panel panel-body stack">
    <h1 id="setup-title">Create your vault</h1>
    <p>You’ll start with a private Personal space and one project. You choose which assistants can access each space.</p>
    <form class="stack" method="post" action="/vault/setup" aria-labelledby="setup-title">
      <div class="field">
        <label for="project-name">First project name</label>
        ${error ? `<p class="notice" id="project-error">${html(error)}</p>` : ''}
        <input class="input" id="project-name" name="project" required maxlength="80" value="${html(project)}"${error ? ' aria-invalid="true" aria-describedby="project-error" autofocus' : ''}>
      </div>
      <button class="button button-primary" type="submit">Create vault</button>
    </form>
  </div></main>`)
}

function readableStorage(bytes: number) {
  const number = new Intl.NumberFormat('en', { maximumFractionDigits: 1 })
  if (bytes < 1024) return number.format(bytes) + ' B'
  if (bytes < 1024 ** 2) return number.format(bytes / 1024) + ' KiB'
  return number.format(bytes / 1024 ** 2) + ' MiB'
}

export function vaultDataPage(space: Principal['spaces'][number] | undefined,
  usage: VaultUsage | null, invalid = false) {
  const href = '/vault/data' + (space ? '?space=' + encodeURIComponent(space.id) : '')
  return document('Vault data', `<main id="main" class="login stack">
    <div class="stack-tight">
      ${link('Back to files', vaultUrl({ space: space?.id }))}
      <h1>Vault data</h1>
    </div>
    ${usage ? `<section class="panel panel-body stack-tight">
      <h2>Usage</h2>
      <dl class="details">
        <div><dt>Notes, profile fields, and history</dt><dd>${readableStorage(usage.content_bytes)} of ${readableStorage(usage.content_limit_bytes)}</dd></div>
        <div><dt>Requests this minute</dt><dd>${usage.window_requests} of ${usage.request_limit}</dd></div>
      </dl>
    </section>` : ''}
    <section class="panel panel-body stack">
      <h2 id="export-title">Export Markdown</h2>
      <p class="quiet">Download a ZIP with notes, sources, and links you can open offline.</p>
      <form class="stack" action="/vault/export" method="get" aria-labelledby="export-title">
        ${space ? `<fieldset class="form-options stack-tight">
          <legend>Scope</legend>
          <label class="row form-option"><input type="radio" name="space" value="" checked> Entire vault</label>
          <label class="row form-option"><input type="radio" name="space" value="${html(space.id)}"> Only ${html(space.title)}</label>
        </fieldset>` : ''}
        <label class="row form-option"><input type="checkbox" name="history" value="1"> Include revision history</label>
        <div><button class="button button-primary" type="submit">Download ZIP</button></div>
      </form>
    </section>
    <section class="panel panel-body stack">
      <h2 id="remove-title">Delete vault</h2>
      <p class="quiet" id="remove-details">Permanently remove every space, profile field, and connection in this vault.
        Recovery copies expire within 30 days.</p>
      <form class="stack" action="${html(href)}" method="post" aria-labelledby="remove-title">
        <div class="field">
          <label for="remove-confirmation">Type DELETE to confirm</label>
          ${invalid ? '<p class="notice" id="remove-error">Enter DELETE to remove this vault.</p>' : ''}
          <input class="input" id="remove-confirmation" name="confirmation" type="text" required pattern="DELETE"
            maxlength="6" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false"
            aria-describedby="remove-details${invalid ? ' remove-error' : ''}"${invalid ? ' aria-invalid="true" autofocus' : ''}>
        </div>
        <div><button class="button button-danger" type="submit">Delete vault</button></div>
      </form>
    </section>
  </main>`)
}

export function vaultRemovedPage() {
  return document('Vault deleted', `<main id="main" class="login"><div class="panel panel-body stack">
    <h1>Vault deleted</h1>
    <p>The vault and its keys have been removed. Recovery copies expire within 30 days.</p>
  </div></main>`)
}

type TreeFolder = { files: TreeFile[]; children: Map<string, TreeFolder> }

function folderName(path: string, sourceNames?: ReadonlyMap<string, string>) {
  if (path === 'connected') return 'Connected notes'
  return sourceNames?.get(path) ?? path.split('/').at(-1) ?? ''
}

function fileMenu(space: string, files: TreeFile[], selectedPath = '', selectedRecord = '') {
  const root: TreeFolder = { files: [], children: new Map() }
  const sourceNames = new Map(files.flatMap((file) => file.source_id && file.source_label
    ? [['connected/' + file.source_id, file.source_label] as const] : []))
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
      const label = folderName(path, sourceNames)
      return `<li><details${open ? ' open' : ''}><summary class="tree-folder">${html(label)}${icon('chevron')}</summary>
        <ul class="tree-list tree-children" role="list">
          <li><a class="tree-file folder-browse" href="${html(vaultUrl({ space, folder: path }))}" aria-label="Browse folder ${html(label)}"${selected ? ' aria-current="page"' : ''}>Browse folder</a></li>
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
  view: 'files' | 'review' | 'connections' | 'profile' | 'import' | 'sources'
  title: string
  content: string
  folder?: string
  record?: string
}

export function shell(principal: Principal, spaceId: string, files: TreeFile[], current: VaultPage, local: boolean, checkupDue = false) {
  const { view, title, content, folder, record } = current
  const spaceName = principal.spaces.find((space) => space.id === spaceId)?.title ?? 'Space'
  const spaces = principal.spaces.map((space) => `<li><a class="nav-link" href="${html(vaultUrl({ space: space.id }))}"${space.id === spaceId ? ' aria-current="page"' : ''}>${html(space.title)}</a></li>`).join('')
  const tools = [['profile', 'Personal profile'], ['import', 'Import memories'], ['sources', 'Note sources'],
    ['review', 'Memory Checkup'], ['connections', 'Connections']].map(([key, label]) =>
    `<a class="nav-link" href="${html(vaultUrl({ space: spaceId, view: key }))}"${view === key ? ' aria-current="page"' : ''}>${label}</a>`).join('')
  const leading = `<button class="button button-icon tree-toggle" type="button" id="tree-toggle" aria-controls="file-tree" aria-label="Hide file tree" aria-expanded="true" title="Hide file tree">${icon('tree')}</button>`
  const trailing = `<div class="row masthead-actions">
    <a id="search-toggle" class="button search-trigger" href="${html(vaultUrl({ space: spaceId }))}#query" aria-label="Find a file Ctrl K" aria-keyshortcuts="Control+K Meta+K">
      ${icon('search')}<span class="toolbar-label">Find a file</span> <kbd class="toolbar-key" aria-hidden="true">Ctrl K</kbd></a>
    <details class="space-menu"><summary class="button" aria-label="${html(spaceName)} spaces and vault tools">${icon('folder')}<span class="toolbar-label">${html(spaceName)}</span>${icon('chevron')}</summary>
      <div class="space-menu-items stack-tight">
        <nav aria-label="Spaces"><ul class="nav-links" role="list">${spaces}</ul></nav>
        <nav aria-label="Vault tools">${tools}${link('Vault data', '/vault/data?space=' + encodeURIComponent(spaceId), 'nav-link')}</nav>
        ${local ? '<form method="post" action="/vault/session"><button class="button" type="submit" name="sign_out" value="yes">Sign out</button></form>' : ''}
      </div>
    </details>
  </div>`
  return document(title, `<div class="shell">
    <nav class="file-tree stack-tight" id="file-tree" aria-label="File tree">
      <a class="tree-project" href="${html(vaultUrl({ space: spaceId }))}"${view === 'files' && !record && !folder ? ' aria-current="page"' : ''}>${icon('folder')}<span>${html(spaceName)}</span></a>
      ${fileMenu(spaceId, files, folder, record)}
      ${files.length === 500 ? link('Browse all files', vaultUrl({ space: spaceId }), 'nav-link') : ''}
    </nav>
    <main id="main" class="workspace stack" tabindex="-1">
      ${checkupDue ? `<div class="row">${link('Memory Checkup is due', vaultUrl({ space: spaceId, view: 'review' }), 'button')}</div>` : ''}
      ${content}</main>
  </div>
  <dialog id="file-search" class="search-dialog" aria-labelledby="file-search-title" closedby="any">
    <div class="row row-spread"><h2 id="file-search-title">Find a file</h2><form method="dialog">
      <button class="button button-icon" type="submit" aria-label="Close search">${icon('close')}</button>
    </form></div>
    <form class="stack-tight" action="/vault" method="get">
      ${input('space', spaceId)}
      <div class="field"><label for="file-search-query">Search ${html(spaceName)}</label><input class="input" type="search" name="q" id="file-search-query" autofocus></div>
      <div><button class="button button-primary" type="submit">Search files</button></div>
    </form>
  </dialog>`, { home: vaultUrl({ space: spaceId }), leading, trailing })
}

function breadcrumbs(spaceId: string, name: string, folder: string, sourceNames?: ReadonlyMap<string, string>) {
  const parts = folder ? folder.split('/') : []
  return `<nav aria-label="Breadcrumb"><ol class="breadcrumbs">
    <li>${link(name, vaultUrl({ space: spaceId }))}</li>
    ${parts.map((_, index) => {
      const path = parts.slice(0, index + 1).join('/')
      return `<li><span aria-hidden="true">/ </span>${link(folderName(path, sourceNames), vaultUrl({ space: spaceId, folder: path }))}</li>`
    }).join('')}
  </ol></nav>`
}

export function recordList(options: {
  space: string
  name: string
  folder: string
  filters: LibraryFilters
  spaces: Principal['spaces']
  page: number
  records: Listing[]
  folders: string[]
  tags: string[]
  next: boolean
  sourceNames?: ReadonlyMap<string, string>
}) {
  const { space, name, folder, filters, spaces, page, records, folders, tags, next, sourceNames } = options
  const { query, status, tag, days, pending } = filters
  const rows = records.map((record) => `<li class="library-file">
    <a class="file-link" href="${html(vaultUrl({ space, record: record.id }))}">
      <span class="file-icon">${icon(record.type === 'decision' ? 'decision' : 'file')}</span>
      <span class="stack-tight"><strong>${html(record.title)}</strong><span class="identifier">${html(record.path)}</span></span>
    </a>
    <div class="file-meta row">${badge(record.status)}
      ${record.pending_review ? '<span class="tag tag-proposed">Pending review</span>' : ''}
      <span>${html(record.writer)}</span>${when(record.updated_at)}</div>
  </li>`).join('')
  const statusesList = [`<option value="all"${status === 'all' ? ' selected' : ''}>All statuses</option>`,
    ...Object.entries(statuses).filter(([key]) => key !== 'open' && key !== 'deferred').map(([key, label]) =>
      `<option value="${key}"${status === key ? ' selected' : ''}>${label}</option>`)].join('')
  const folderLinks = folders.map((path) => `<li><a class="nav-link folder-link" href="${html(vaultUrl({ space, folder: path }))}">${icon('folder')}${html(folderName(path, sourceNames))}</a></li>`).join('')
  const filterTags = tag && !tags.includes(tag) ? [tag, ...tags] : tags
  const filterParams = { space, folder, q: query, status, tag, days: days || undefined, pending: pending ? 'yes' : undefined }
  const connectedFolder = folder === 'connected' || folder.startsWith('connected/')
  return `<div class="library stack">${breadcrumbs(space, name, folder, sourceNames)}
    <div class="row row-spread"><h1 class="view-title">${html(folderName(folder, sourceNames) || name)}</h1>
      <div class="row">${link('Export project', `/vault/export?space=${encodeURIComponent(space)}`, 'button')}
      ${connectedFolder ? '' : link('New note', vaultUrl({ space, folder, view: 'new' }), 'button button-primary')}</div>
    </div>
    <search><form class="stack-tight" action="/vault" method="get">
      ${input('folder', folder)}${input('folder_space', space)}
      <div class="row library-filter">
        <label for="query" class="sr-only">Search notes</label>
        <input class="input" type="search" name="q" id="query" placeholder="Search notes" value="${html(query)}">
        <button class="button" type="submit">Search</button>
      </div>
      <details${status !== 'all' || tag || days || pending ? ' open' : ''}>
        <summary class="button button-quiet">Filters</summary>
        <fieldset class="form-options stack-tight">
          <legend class="sr-only">Filter notes</legend>
          <div class="row">
            <div class="field"><label for="filter-space">Space</label>
              <select class="input" id="filter-space" name="space">${spaces.map((grant) =>
                `<option value="${html(grant.id)}"${grant.id === space ? ' selected' : ''}>${html(grant.title)}</option>`).join('')}</select></div>
            <div class="field"><label for="filter-tag">Tag</label>
              <select class="input" id="filter-tag" name="tag"><option value="">Any tag</option>${filterTags.map((item) =>
                `<option value="${html(item)}"${tag === item ? ' selected' : ''}>${html(item)}</option>`).join('')}</select></div>
            <div class="field"><label for="filter-status">Status</label>
              <select class="input" id="filter-status" name="status">${statusesList}</select></div>
            <div class="field"><label for="filter-days">Updated</label>
              <select class="input" id="filter-days" name="days">${[0, 7, 30, 90].map((value) =>
                `<option value="${value}"${value === days ? ' selected' : ''}>${value ? 'Past ' + value + ' days' : 'Any time'}</option>`).join('')}</select></div>
          </div>
          <label class="row"><input type="checkbox" name="pending" value="yes"${pending ? ' checked' : ''}> Pending review only</label>
          <div class="row"><button class="button" type="submit">Apply filters</button>
            ${link('Clear filters', vaultUrl({ space, folder, q: query }), 'button button-quiet')}</div>
        </fieldset>
      </details>
    </form></search>
    ${folderLinks ? `<nav aria-label="Folders"><ul class="folder-grid" role="list">${folderLinks}</ul></nav>` : ''}
    ${rows ? `<ul class="library-files" role="list" aria-label="Files">${rows}</ul>` : '<p class="quiet">No matching notes.</p>'}
    <nav class="row" aria-label="File pages and export">
      ${page > 0 ? link('Previous', vaultUrl({ ...filterParams, page: page - 1 }), 'button') : ''}
      ${next ? link('Next', vaultUrl({ ...filterParams, page: page + 1 }), 'button') : ''}
      ${link('Export entire vault', '/vault/export', 'button')}
    </nav></div>`
}

export function editor(space: string, name: string, folder: string, record?: ViewedRecord) {
  const recordTypes = ['note', 'decision', 'state', 'lesson', 'topic']
  const title = record ? `Edit ${record.title}` : 'New note'
  return `<div class="library stack">${breadcrumbs(space, name, folder)}<h1 class="view-title">${html(title)}</h1>
    <form class="panel panel-body stack" method="post" action="/vault/action">
      ${input('intent', record ? 'save' : 'create')}${input('space', space)}
      ${record ? input('record', record.id) + input('revision', record.revision) : ''}
      <label class="field" for="note-title">Title<input class="input" id="note-title" name="title" required maxlength="160" value="${html(record?.title)}"></label>
      <label class="field" for="path">Markdown path<input class="input" id="path" name="path" required maxlength="240" value="${html(record?.path ?? (folder ? `${folder}/` : ''))}" placeholder="notes/example.md"></label>
      ${record ? '' : `<label class="field" for="type">Type<select class="input" id="type" name="type">${recordTypes.map((type) => `<option value="${type}">${type}</option>`).join('')}</select></label>`}
      <div class="field"><label for="note-tags">Tags</label><input class="input" id="note-tags" name="tags"
        value="${html(record?.tags.join(', '))}" maxlength="505" aria-describedby="tag-hint">
        <p class="quiet" id="tag-hint">Separate tags with commas.</p></div>
      <details class="stack-tight"><summary>Review metadata</summary>
        <div class="field"><label for="review-on">Review on</label><input class="input" type="date" name="review_on"
          id="review-on" value="${html(record?.review?.review_on)}"></div>
        <div class="field"><label for="subject-key">Subject key</label><input class="input" id="subject-key"
          name="subject_key" value="${html(record?.review?.subject_key)}" maxlength="120"></div>
        <div class="field"><label for="structured-value">Structured value</label><textarea class="input editor" id="structured-value"
          name="structured_value" rows="2" maxlength="6000" aria-describedby="structured-value-help">${html(JSON.stringify(record?.review?.structured_value))}</textarea>
          <p class="quiet" id="structured-value-help">Use a JSON scalar or a flat object with a subject key.</p></div>
        <div class="row">
          <div class="field"><label for="effective-from">Effective from</label><input class="input" type="date"
            id="effective-from" name="effective_from" value="${html(record?.review?.effective_from)}"></div>
          <div class="field"><label for="effective-until">Effective until</label><input class="input" type="date"
            id="effective-until" name="effective_until" value="${html(record?.review?.effective_until)}"></div>
        </div>
      </details>
      <div class="field"><label for="markdown">Markdown</label><textarea class="input editor" id="markdown" name="markdown" rows="14" maxlength="24000">${html(record?.markdown)}</textarea></div>
      <div class="row"><button class="button button-primary" type="submit">${record?.status === 'approved' ? 'Save and approve' : 'Save note'}</button>
        ${link('Cancel', vaultUrl({ space, folder, record: record?.id }), 'button')}</div>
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

const findingLabels: Record<string, string> = {
  exact_duplicate: 'Identical Markdown', rejected_revision: 'Rejected edit',
  subject_collision: 'Overlapping structured values', overdue_review: 'Review date reached',
}

function reviewEvidence(issue: ReviewIssue, space: string) {
  return `
    <div class="row">${badge(issue.status)}<span class="quiet">${html(findingLabels[issue.origin] ?? issue.kind.replaceAll('_', ' '))}</span></div>
    <p>${html(issue.reason)}</p>
    ${issue.affected_revisions.length ? `<ul class="linked-notes" role="list">${issue.affected_revisions.map((affected) => `<li class="row">
      ${link(affected.title + ' · Revision ' + affected.revision,
        vaultUrl({ space, record: affected.id, view: 'history', previous: affected.revision }))}
      ${badge(affected.status)}
      ${affected.current_status !== affected.status ? `<span class="quiet">Now ${badge(affected.current_status)}</span>` : ''}
      ${issue.expected_revision ? link('Rejected edit base · Revision ' + issue.expected_revision,
        vaultUrl({ space, record: affected.id, view: 'history', previous: issue.expected_revision })) : ''}
    </li>`).join('')}</ul>` : ''}
  `
}

function reviewIssues(items: ReviewIssues, space: string, record?: string) {
  return `<ul class="review-list">${items.map((issue) => `<li class="stack-tight" id="issue-${html(issue.id)}">
    ${reviewEvidence(issue, space)}
    <div class="row">
      ${action('Resolve', 'resolve_issue', { space, issue: issue.id, status: 'resolved', ...(record ? { record } : {}) })}
      ${action('Defer', 'resolve_issue', { space, issue: issue.id, status: 'deferred', ...(record ? { record } : {}) })}
      ${action('Dismiss', 'resolve_issue', { space, issue: issue.id, status: 'dismissed', ...(record ? { record } : {}) })}
      ${record ? link('View in checkup', vaultUrl({ space, view: 'review' }) + '#issue-' + issue.id) : ''}
    </div>
  </li>`).join('')}</ul>`
}

export function detail(name: string, record: ViewedRecord, graph: LinkView, revisions: History, issues: ReviewIssues,
  showHistory: boolean, previous?: ViewedRecord) {
  const { id, space_id: space, title, status, revision } = record
  const origin = record.connected_from
  const sourceNames = origin ? new Map([['connected/' + origin.source_id, origin.label]]) : undefined
  const folder = record.path.split('/').slice(0, -1).join('/')
  const listing = { space, record: id }
  const fields = { space, record: id, revision }
  const group = (direction: string, heading: string) => {
    const links = graph.related.filter((item) => item.direction === direction).map((item) =>
      `<li>${link(item.title, vaultUrl({ space, record: String(item.id) }))}<div class="quiet">${html(String(item.kind).replaceAll('_', ' '))}</div></li>`).join('')
    return links ? `<section class="detail-section stack-tight"><h3>${heading}</h3><ul class="linked-notes" role="list">${links}</ul></section>` : ''
  }
  const sourceList = record.sources.map((source) => `<li>${link(source.label, source.url)}</li>`).join('')
  const proposed = graph.proposed.map((item) => `<li class="stack-tight"><p>${html(item.evidence)}</p><div class="row">
    ${action('Accept link', 'review_link', { space, record: id, relationship: item.id, status: 'accepted' })}
    ${action('Dismiss', 'review_link', { space, record: id, relationship: item.id, status: 'dismissed' })}
  </div></li>`).join('')
  const supersessions = graph.supersessions.map((item) => {
    const previous = item.replacement_id === id
    const otherId = previous ? item.previous_id : item.replacement_id
    const otherTitle = previous ? item.previous_title : item.replacement_title
    return `<li><span class="quiet">${previous ? 'Replaces' : 'Replaced by'}</span>
      ${link(otherTitle, vaultUrl({ space, record: otherId }))}</li>`
  }).join('')
  return `<div class="reading-layout">
    <article class="note stack">
      <a class="mobile-back" href="${html(vaultUrl({ space, folder }))}">${icon('back')}<span>Back to files</span></a>
      <header class="note-heading stack">
        <div class="row">${breadcrumbs(space, name, folder, sourceNames)}${badge(status)}</div>
        <h1 class="view-title">${html(title)}</h1>
        ${origin ? `<p class="quiet">Read-only note from ${link(origin.label, vaultUrl({ space, view: 'sources' }))}</p>` : ''}
        <div class="row note-actions">
          ${!origin && status !== 'archived' && status !== 'superseded' ? `<a class="button button-quiet" href="${html(vaultUrl({ ...listing, view: 'edit' }))}">${icon('edit')}Edit note</a>` : ''}
          <button class="button button-quiet" type="button" id="details-toggle" aria-controls="record-details" aria-expanded="false" hidden>${icon('info')}Details</button>
          <noscript>${link('History and details', vaultUrl({ ...listing, view: 'history' }), 'button')}</noscript>
          ${issues.length ? link('Pending review', vaultUrl({ ...listing, view: 'history' }) + '#record-issues', 'button button-quiet') : ''}
          ${status === 'proposed' ? action('Approve decision', 'approve', fields) : ''}
        </div>
      </header>
      ${previous ? `<div class="stack"><h2>Changes since revision ${previous.revision}</h2>
        ${differences(record.markdown, previous.markdown)}
        <details class="stack-tight"><summary>Read revision ${previous.revision}</summary>
          <div class="prose">${markdownParser.render(previous.markdown) || '<p class="quiet">This revision is empty.</p>'}</div></details>
        <div class="row">${origin ? '' : action('Restore this revision', 'restore', { ...fields, previous: previous.revision })}
          ${link('Back to file', vaultUrl(listing), 'button')}</div></div>` :
        `<div class="prose">${markdownParser.render(record.markdown) || '<p class="quiet">This note is empty.</p>'}</div>`}
      <code class="identifier note-path">${html(record.path)}</code>
    </article>
    <dialog id="record-details" class="record-details" aria-labelledby="record-details-title" closedby="any"${showHistory ? ' data-initial-open open data-mode="inline"' : ''}>
      <div class="row row-spread detail-header"><h2 id="record-details-title">Details</h2>
        <div class="row"><button class="button button-quiet pin-details" id="details-pin" type="button" aria-pressed="false">Pin</button>
          <form method="dialog"><button class="button button-icon" type="submit" value="close" aria-label="Close details" autofocus>${icon('close')}</button></form>
        </div>
      </div>
      ${group('outgoing', 'Related notes')}${group('incoming', 'Backlinks')}
      ${issues.length ? `<section class="detail-section stack-tight" id="record-issues"><h3>Pending review</h3>
        ${reviewIssues(issues, space, id)}</section>` : ''}
      ${supersessions ? `<section class="detail-section stack-tight"><h3>Supersession history</h3>
        <ul class="linked-notes" role="list">${supersessions}</ul></section>` : ''}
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
        ${record.tags.length ? `<div><dt>Tags</dt><dd>${html(record.tags.join(', '))}</dd></div>` : ''}
        ${record.review?.review_on ? `<div><dt>Review on</dt><dd>${when(record.review.review_on)}</dd></div>` : ''}
        ${record.review?.subject_key ? `<div><dt>Subject key</dt><dd class="identifier">${html(record.review.subject_key)}</dd></div>
          <div><dt>Structured value</dt><dd class="identifier">${html(JSON.stringify(record.review.structured_value))}</dd></div>` : ''}
        ${record.review?.effective_from ? `<div><dt>Effective from</dt><dd>${when(record.review.effective_from)}</dd></div>` : ''}
        ${record.review?.effective_until ? `<div><dt>Effective until</dt><dd>${when(record.review.effective_until)}</dd></div>` : ''}
        ${origin ? `<div><dt>Source note</dt><dd>${origin.url ? link('Open in Notion', origin.url) : html(origin.path)}</dd></div>
          <div><dt>Source updated</dt><dd>${when(origin.upstream_updated_at)}</dd></div>` : ''}
        ${record.imported_from ? `<div><dt>Imported from</dt><dd>${html(record.imported_from.name)}${record.imported_from.format === 'memory_export' ? ` · Entry ${record.imported_from.entry}` : ''}</dd></div>
          <div><dt>Imported</dt><dd>${when(record.imported_from.imported_at)}</dd></div>` : ''}
      </dl></details>
      ${origin ? '' : `<details class="detail-section"><summary>Manage file</summary><div class="stack-tight manage-file">
        ${status !== 'archived' ? action('Archive', 'archive', fields) : ''}
        <details><summary class="button button-danger">Delete</summary>
          <form class="stack-tight" method="post" action="/vault/action">
            ${input('intent', 'delete')}${Object.entries(fields).map(([key, value]) => input(key, value)).join('')}
            <label><input type="checkbox" name="confirmed" required value="yes"> Delete this file and its live revisions</label>
            <button class="button button-danger" type="submit">Confirm deletion</button>
          </form>
        </details>
      </div></details>`}
    </dialog>
  </div>`
}

export function reviewPage(space: string, issues: ReviewIssues,
  connections: Awaited<ReturnType<OwnerVault['connections']>>,
  overview: Awaited<ReturnType<OwnerVault['reviewOverview']>>, prompt?: string) {
  const choices = connections.filter((connection) => !connection.revoked_at && connection.expires_at > new Date().toISOString())
  const reminder = overview.reminder
  const startForm = (heading: string, label: string, reminderId?: number) => {
    const selectId = heading + '-delegate'
    return choices.length ? `<form class="row" method="post" action="/vault/action" aria-labelledby="${heading}">
      ${input('intent', 'start_review')}${input('space', space)}${reminderId ? input('reminder', reminderId) : ''}
      <div class="field"><label for="${selectId}">Agent</label>
        <select id="${selectId}" class="input" name="delegate">${choices.map((choice) =>
          `<option value="${html(choice.id)}">${html(choice.label)} (${choice.access})</option>`).join('')}</select></div>
      <button class="button button-primary" type="submit">${label}</button></form>` : '<p>Add an active agent in Connections.</p>'
  }
  const cadenceLabels = { 0: 'Off', 1: 'Daily', 7: 'Weekly', 30: 'Every 30 days' }
  return `<h1 class="view-title">Memory Checkup</h1>
    ${reminder?.status === 'due' ? `<section class="panel panel-body stack" aria-labelledby="checkup-reminder">
      <h2 id="checkup-reminder">Checkup due</h2>
      <p>${reminder.reason === 'cadence' ? 'Your scheduled review is ready.' : 'This space reached its change threshold.'}</p>
      ${startForm('checkup-reminder', 'Start from reminder', reminder.id)}
      <div class="row">
        ${action('Defer for a day', 'respond_to_reminder', { space, reminder: reminder.id, response: 'deferred' })}
        ${action('Dismiss reminder', 'respond_to_reminder', { space, reminder: reminder.id, response: 'dismissed' })}
      </div>
    </section>` : reminder?.status === 'deferred' && reminder.deferred_until ? `<section class="panel panel-body stack">
      <h2>Reminder deferred</h2>
      <p>Next reminder ${when(reminder.deferred_until)}</p>
      <div>${action('Dismiss reminder', 'respond_to_reminder', { space, reminder: reminder.id, response: 'dismissed' })}</div>
    </section>` : reminder?.session_id && !prompt ? `<section class="panel panel-body stack"><h2>Checkup in progress</h2>
      <div>${link('Resume checkup', vaultUrl({ space, view: 'review', session: reminder.session_id }), 'button')}</div>
    </section>` : ''}
    <section class="panel panel-body stack"><h2 id="start-checkup">Start a checkup</h2>
      <div class="row"><span>${overview.counts?.new_records ?? 0} new records</span>
        <span>${overview.counts?.updated_records ?? 0} updated records</span>
        <span>${overview.counts?.overdue_reviews ?? 0} overdue reviews</span></div>
      ${startForm('start-checkup', 'Start checkup')}
      ${prompt ? `<div class="field"><label for="review-prompt">Copy into your agent</label>
        <textarea class="input editor" id="review-prompt" rows="4" readonly>${html(prompt)}</textarea></div>` : ''}
    </section>
    <section class="panel panel-body stack"><h2 id="checkup-settings">Reminders</h2>
      <form class="stack-tight" method="post" action="/vault/action" aria-labelledby="checkup-settings">
        ${input('intent', 'set_reminders')}${input('space', space)}
        <fieldset class="form-options stack-tight">
          <legend>Reminder cadence</legend>
          <div class="row">${reminderCadences.map((cadence) =>
            `<label class="row form-option"><input type="radio" name="cadence" value="${cadence}"${cadence === overview.cadence ? ' checked' : ''}>
              ${cadenceLabels[cadence]}</label>`).join('')}</div>
        </fieldset>
        <div class="field"><label for="threshold">Unreviewed changes before a reminder</label>
          <input class="input" type="number" id="threshold" name="threshold" min="0" max="10000"
            value="${overview.threshold}" aria-describedby="threshold-help">
          <p class="quiet" id="threshold-help">Use 0 to turn off change-count reminders.</p>
        </div>
        <div><button class="button" type="submit">Save reminders</button></div>
      </form>
    </section>
    <section class="panel panel-body stack"><h2>Review queue</h2>
      ${issues.length ? reviewIssues(issues, space) : '<p class="quiet">No open issues</p>'}
    </section>
    ${overview.broken.length ? `<section class="panel panel-body stack"><h2>Unresolved links</h2>
      <ul class="review-list">${overview.broken.map((item) => `<li>
        ${link(item.title, vaultUrl({ space, record: item.id, view: 'history' }))}
        <div class="identifier">${html(item.target_path)}</div>
      </li>`).join('')}</ul></section>` : ''}
    <section class="panel panel-body stack"><h2>Recent outcomes</h2>
      ${overview.history.length ? `<ul class="review-list">${overview.history.map((entry) =>
        `<li class="stack-tight"><p>${html(entry.summary)}</p>
          <span class="quiet">${html(entry.examined)} revisions reviewed · ${when(String(entry.completed_at))}</span>
          ${entry.issues.length ? `<details><summary>Finding outcomes</summary><ul class="review-list">
            ${entry.issues.map((issue) => `<li class="stack-tight">${reviewEvidence(issue, space)}</li>`).join('')}
          </ul></details>` : ''}
        </li>`).join('')}</ul>` :
        '<p class="quiet">No completed work yet</p>'}
    </section>`
}

type ProfileDraft = z.infer<typeof profileDraft>
type ProfileHistory = Awaited<ReturnType<PersonalProfile['history']>>
type ProfileFields = Awaited<ReturnType<PersonalProfile['list']>>
type ProfileErrors = Partial<Record<keyof ProfileDraft, string>>

function verifiedTag(verifiedAt: string | null) {
  return verifiedAt ? '<span class="tag tag-approved">Verified</span>' : '<span class="tag">Private</span>'
}

export function createProfilePage(space: string) {
  return `<div class="library stack"><h1 class="view-title">Personal profile</h1>
    <p>Create a Personal space to keep reusable form details and preferences.</p>
    <div>${action('Create Personal space', 'create_profile_space', { space }, 'button-primary')}</div></div>`
}

export function profilePage(space: string, fields: ProfileFields) {
  const profileUrl = vaultUrl({ space, view: 'profile' })
  const rows = fields.map((field) => `<li class="library-file">
    <a class="file-link" href="${html(vaultUrl({ space, view: 'profile', field: field.field_key }))}">
      <span class="stack-tight"><strong>${html(field.label)}</strong><span class="identifier">${html(field.field_key)}</span></span></a>
    <div>${verifiedTag(field.verified_at)}</div>
  </li>`).join('')
  return `<div class="library stack"><h1 class="view-title">Personal profile</h1>
    <p>Assistants with a profile key can request your verified fields.</p>
    <div class="row">${link('Add field', `${profileUrl}&new=1`, 'button button-primary')}
      ${link('Manage profile keys', vaultUrl({ space, view: 'connections', scope: 'profile' }), 'button')}</div>
    ${rows ? `<ul class="library-files" role="list" aria-label="Profile fields">${rows}</ul>` : '<p class="quiet">Add a field such as your name, mailing address, or a preference you reuse.</p>'}
  </div>`
}

export function profileEditor(space: string, options: {
  history?: ProfileHistory
  draft?: ProfileDraft
  errors?: ProfileErrors
}) {
  const { history = [], errors = {} } = options
  const latest = history[0]
  const draft = options.draft ?? {
    key: latest?.field_key ?? '', label: latest?.label ?? '', value: latest?.value ?? '',
    sourceLabel: latest?.sources[0]?.label ?? '', sourceUrl: latest?.sources[0]?.url ?? '',
  }
  const firstError = Object.keys(errors)[0]
  const attributes = (field: keyof ProfileDraft, hint?: string) => {
    const id = [hint, errors[field] ? `profile-error-${field}` : undefined].filter(Boolean).join(' ')
    return ` aria-invalid="${Boolean(errors[field])}"${id ? ` aria-describedby="${id}"` : ''}${firstError === field ? ' autofocus' : ''}`
  }
  const fieldError = (field: keyof ProfileDraft) => errors[field]
    ? `<p class="notice" id="profile-error-${field}">${html(errors[field])}</p>` : ''
  const draftLabel = latest ? `Edit ${latest.label}` : 'Add profile field'
  const previous = history.slice(1)
  const profileUrl = vaultUrl({ space, view: 'profile' })
  return `<div class="library stack">
    <div>${link('Personal profile', profileUrl, 'button button-quiet')}</div>
    <h1 class="view-title">${html(draftLabel)}</h1>
    <form class="panel panel-body stack" method="post" action="/vault/action">
      ${input('intent', 'save_profile_field')}${input('space', space)}${input('revision', latest?.revision ?? 0)}
      <div class="field"><label for="profile-key">Field key</label>
        ${latest ? '' : '<p class="quiet" id="profile-key-hint">Use a name such as full_name, mailing_address, phone, or business_registration_number.</p>'}
        <input class="input" id="profile-key" name="key" value="${html(draft.key)}" required maxlength="64"
          pattern="[a-z][a-z0-9_]{0,63}"${latest ? ' readonly' : ''}${attributes('key', latest ? undefined : 'profile-key-hint')}>${fieldError('key')}</div>
      <div class="field"><label for="profile-label">Label</label><input class="input" id="profile-label" name="label"
        required maxlength="80" value="${html(draft.label)}"${attributes('label')}>${fieldError('label')}</div>
      <div class="field"><label for="profile-value">Value</label><textarea class="input" id="profile-value" name="value"
        required maxlength="2000" rows="3"${attributes('value')}>${html(draft.value)}</textarea>${fieldError('value')}</div>
      <fieldset class="form-options stack-tight"><legend>Source (optional)</legend>
        <div class="field"><label for="profile-source-label">Source label</label><input class="input" id="profile-source-label"
          name="source_label" maxlength="160" value="${html(draft.sourceLabel)}"${attributes('sourceLabel')}>${fieldError('sourceLabel')}</div>
        <div class="field"><label for="profile-source-url">Source URL</label><input class="input" id="profile-source-url"
          type="url" name="source_url" maxlength="2048" value="${html(draft.sourceUrl)}"${attributes('sourceUrl')}>${fieldError('sourceUrl')}</div>
      </fieldset>
      <div class="row"><button class="button button-primary" type="submit">Save private revision</button>${link('Cancel', profileUrl, 'button')}</div>
    </form>
    ${latest ? `<section class="panel panel-body stack-tight"><h2>Saved value</h2><div class="row">${verifiedTag(latest.verified_at)}
      <span class="quiet">Revision ${latest.revision}${latest.verified_at ? ` · ${when(latest.verified_at)}` : ''}</span></div>
      <p class="profile-value">${html(latest.value)}</p>
      ${latest.sources.map((source) => `<div>${link(source.label, source.url)}</div>`).join('')}
      ${action(latest.verified_at ? 'Make private' : 'Verify saved value', 'verify_profile_field', {
        space, key: latest.field_key, revision: latest.revision, verified: latest.verified_at ? 'no' : 'yes',
      })}</section>` : ''}
    ${previous.length ? `<details class="panel panel-body stack-tight"><summary>Previous revisions</summary>
      <ol class="review-list" role="list">${previous.map((field) => `<li class="stack-tight"><p>Revision ${field.revision} · ${when(field.committed_at)} ${verifiedTag(field.verified_at)}</p>
        <p class="profile-value">${html(field.value)}</p>${field.sources.map((source) => `<div>${link(source.label, source.url)}</div>`).join('')}</li>`).join('')}</ol></details>` : ''}
  </div>`
}

export function connectionsPage(space: string, spaceName: string,
  connections: Awaited<ReturnType<OwnerVault['connections']>>, token?: string, scope: ConnectionScope = 'memory') {
  const profile = scope === 'profile'
  return `<h1 class="view-title">${profile ? 'Profile keys' : 'Connections'}</h1>
    ${profile ? `<div>${link('Personal profile', vaultUrl({ space, view: 'profile' }), 'button button-quiet')}</div>` : ''}
    ${token ? `<section class="panel panel-body stack"><h2>New agent key</h2><p>Copy this key into the agent’s credential settings. It is shown once.</p>
      <label class="field" for="issued-key">Agent key<input class="input editor" id="issued-key" readonly value="${html(token)}" autocomplete="off"></label></section>` : ''}
    <section class="panel panel-body stack"><h2 id="connection-title">Add an agent</h2>
      <form method="post" action="/vault/action" class="stack" aria-labelledby="connection-title">
        ${input('intent', 'create_connection')}${input('space', space)}${input('scope', scope)}
        <div class="field"><label for="label">Assistant name</label><input class="input" id="label" name="label" maxlength="80" required></div>
        ${profile ? `${input('access', 'read')}<p class="quiet">A profile key can read verified values and their sources.</p>` : `<fieldset class="form-options stack-tight" aria-describedby="connection-scope">
          <legend>Access</legend>
          <p class="quiet" id="connection-scope">The assistant can read notes and links in <strong>${html(spaceName)}</strong>. Write access also lets it save and edit notes there.</p>
          <div class="row">
            <label class="row form-option" for="key-read"><input type="radio" id="key-read" name="access" value="read" checked>Read only</label>
            <label class="row form-option" for="key-write"><input type="radio" id="key-write" name="access" value="write">Read and write</label>
          </div>
        </fieldset>`}
        <div><button class="button button-primary" type="submit">Create key</button></div>
      </form>
    </section>
    <section class="panel panel-body stack"><h2>Agent keys</h2>
      ${connections.some((item) => !item.revoked_at) ? '<p class="quiet">Replacing a key disables the old one immediately.</p>' : ''}
      ${connections.length ? `<ul class="review-list">${connections.map((item) => `<li class="row row-spread"><div>
        <strong>${html(item.label)}</strong><p class="quiet">${item.access === 'read' ? 'Read only' : 'Read and write'}
        ${item.revoked_at ? ' · Revoked' : ` · Expires ${when(item.expires_at)}`}</p></div>
        ${item.revoked_at ? '' : `<div class="row">
          ${action('Replace key', 'replace_connection', { space, scope, connection: item.id }, '', `Replace key for ${item.label}`)}
          ${action('Revoke', 'revoke_connection', { space, scope, connection: item.id }, '', `Revoke key for ${item.label}`)}
        </div>`}</li>`).join('')}</ul>` :
        '<p class="quiet">No agent keys in this space</p>'}
    </section>`
}

const sourceStatuses = {
  pending: 'Waiting for first refresh', ready: 'Up to date', partial: 'Some pages unavailable',
  error: 'Refresh failed', revoked: 'Notion access revoked', disconnected: 'Disconnected',
}

const sourceErrors: Record<string, string> = {
  notion_unavailable: 'Notion could not be reached. Try refreshing again.',
  folder_unavailable: 'The refresh tool could not read the selected folder.',
  source_limits: 'The selection exceeds a pilot limit. Check the refresh tool for details.',
}

export function noteSourcesPage(space: string, project: boolean, sources: ListedSource[],
  endpoint: string, issued?: { id: string; token: string }) {
  const newSource = issued && sources.find(({ id }) => id === issued.id)
  const connect = (kind: 'notion' | 'obsidian', name: string, more = '') => `
    <section class="panel panel-body stack"><h2 id="connect-${kind}">Connect ${name}</h2>
      <form method="post" action="/vault/action" class="stack" aria-labelledby="connect-${kind}">
        ${input('intent', 'create_source')}${input('space', space)}${input('kind', kind)}
        <div class="field"><label for="${kind}-label">Source name</label>
          <input class="input" id="${kind}-label" name="label" maxlength="80" required></div>
        ${more}<div><button class="button button-primary" type="submit">Connect ${name}</button></div>
      </form>
    </section>`
  return `<h1 class="view-title">Note sources</h1>
    ${!project ? '<p class="quiet">Choose a project to connect a note source.</p>' : `
      ${issued && newSource ? `<section class="panel panel-body stack"><h2>Set up ${html(newSource.label)}</h2>
        <p>Copy this refresh key now. Store it as <code>UAM_SOURCE_KEY</code> on the computer that will refresh the source.</p>
        <div class="field"><label for="issued-source-key">Refresh key</label>
          <input class="input editor" id="issued-source-key" readonly value="${html(issued.token)}" autocomplete="off"></div>
        <p>${newSource.kind === 'obsidian' ? 'Run from your copy of the vault app and supply the path to your selected folder.' :
          'Share the selected pages with a read-only Notion connection. Set its token as UAM_NOTION_TOKEN on this computer.'}</p>
        <p><code class="identifier">${html('npm run notes:sync -- --vault ' + endpoint + ' --source ' + issued.id +
          (newSource.kind === 'obsidian' ? ' --folder "YOUR NOTE FOLDER"' : ''))}</code></p>
      </section>` : ''}
      ${sources.length ? `<section class="panel panel-body stack"><h2>Connected sources</h2>
        <ul class="review-list">${sources.map((item) => `<li class="stack-tight">
          <div class="row row-spread">
            <div><strong>${html(item.label)}</strong><p class="quiet">${item.kind === 'notion' ? 'Notion' : 'Obsidian'}
              · ${sourceStatuses[item.status]} · ${item.note_count} ${item.note_count === 1 ? 'note' : 'notes'}
              ${item.selected_count ? ` of ${item.selected_count} selected` : ''}
              ${item.last_refreshed_at ? ` · Refreshed ${when(item.last_refreshed_at)}` : ''}
              ${item.status === 'error' && item.last_attempt_at ? ` · Attempted ${when(item.last_attempt_at)}` : ''}</p></div>
            ${item.note_count ? link('Browse notes', vaultUrl({ space, folder: 'connected/' + item.id }), 'button') : ''}
          </div>
          ${item.error_code ? `<p class="quiet">${html(sourceErrors[item.error_code])}</p>` : ''}
          ${item.status === 'disconnected' ? '' : `<div class="row">
            ${action('Replace refresh key', 'replace_source_key', { space, source: item.id }, '', 'Replace refresh key for ' + item.label)}
            <details><summary class="button button-danger">Disconnect</summary>
              <form class="stack-tight" method="post" action="/vault/action" aria-label="${html('Disconnect ' + item.label)}">
                ${input('intent', 'disconnect_source')}${input('space', space)}${input('source', item.id)}
                <label><input type="checkbox" name="confirmed" required value="yes"> Remove this source’s copies from the vault</label>
                <button class="button button-danger" type="submit">Confirm disconnect</button>
              </form>
            </details><span class="quiet">Key ${item.expires_at > new Date().toISOString() ? 'expires' : 'expired'} ${when(item.expires_at)}</span>
          </div>`}
        </li>`).join('')}</ul>
      </section>` : ''}
      ${connect('notion', 'Notion', `<div class="field"><label for="notion-pages">Selected pages</label>
        <textarea class="input" id="notion-pages" name="pages" rows="3" required maxlength="24000"
          aria-describedby="notion-pages-hint" spellcheck="false"></textarea>
        <p class="quiet" id="notion-pages-hint">Enter up to 80 page links or page IDs, one per line.</p></div>`)}
      ${connect('obsidian', 'Obsidian')}
    `}`
}
