import { markdownParser } from '../markdown'
import type { OwnerVault, Listing } from '../owner'
import type { Principal, Vault } from '../vault'
import type { recordRelationships } from '../graph'

const statuses = {
  active: 'Active', proposed: 'Proposed', approved: 'Approved',
  superseded: 'Superseded', archived: 'Archived', open: 'Open', deferred: 'Deferred',
} as const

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

function action(label: string, intent: string, fields: Record<string, unknown>, classes = '', accessibleName?: string) {
  return `<form method="post" action="/vault/action">${input('intent', intent)}
    ${Object.entries(fields).map(([name, value]) => input(name, value)).join('')}
    <button class="button${classes ? ` ${classes}` : ''}" type="submit"${accessibleName ? ` aria-label="${html(accessibleName)}"` : ''}>${html(label)}</button>
  </form>`
}

export function document(title: string, content: string, signOut = false): string {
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
</head>
<body>
  <a class="skip" href="#main">Skip to content</a>
  <header class="bar">
    <div class="masthead row row-spread">
      ${link('Universal Agent Memory', '/vault', 'brand')}
      ${signOut ? '<form method="post" action="/vault/session"><button class="button" type="submit" name="sign_out" value="yes">Sign out</button></form>' : ''}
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

export function shell(principal: Principal, spaceId: string, current: string, title: string, content: string, local: boolean) {
  const spaces = principal.spaces.map((space) =>
    `<li><a class="nav-link" href="${html(vaultUrl({ space: space.id }))}"${space.id === spaceId && current === 'files' ? ' aria-current="page"' : ''}>${html(space.title)}</a></li>`).join('')
  const management = [['review', 'Memory Checkup'], ['connections', 'Connections']].map(([view, label]) =>
    `<li><a class="nav-link" href="${html(vaultUrl({ space: spaceId, view }))}"${current === view ? ' aria-current="page"' : ''}>${label}</a></li>`).join('')
  return document(title, `<div class="shell">
    <aside class="sidebar stack">
      <nav class="stack-tight" aria-label="Project spaces"><h2>Spaces</h2><ul class="nav-links">${spaces}</ul></nav>
      ${spaceId ? `<nav aria-label="Vault tools"><ul class="nav-links">${management}</ul></nav>` : ''}
    </aside>
    <main id="main" class="workspace stack">${content}</main>
  </div>`, local)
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
}) {
  const { space, name, folder, query, status, page, records, folders, next } = options
  const rows = records.map((record) => `<tr>
    <td>${link(record.title, vaultUrl({ space, record: record.id }))}<div class="identifier">${html(record.path)}</div></td>
    <td class="file-meta">${badge(record.status)}</td>
    <td class="file-meta">${when(record.updated_at)}</td>
    <td class="file-meta">${html(record.writer)}</td>
  </tr>`).join('')
  const filters = [`<option value="all"${status === 'all' ? ' selected' : ''}>All statuses</option>`,
    ...Object.entries(statuses).filter(([key]) => key !== 'open' && key !== 'deferred').map(([key, label]) =>
      `<option value="${key}"${status === key ? ' selected' : ''}>${label}</option>`)].join('')
  const folderLinks = folders.map((path) => `<li>${link(path.split('/').at(-1), vaultUrl({ space, folder: path }), 'nav-link folder-link')}</li>`).join('')
  return `${breadcrumbs(space, name, folder)}
    <div class="row row-spread"><h1>${html(folder.split('/').at(-1) || name)}</h1>
      <div class="row">${link('Export project', `/vault/export?space=${encodeURIComponent(space)}`, 'button')}
      ${link('New note', vaultUrl({ space, folder, view: 'new' }), 'button button-primary')}</div>
    </div>
    <form class="row" action="/vault" method="get">
      ${input('space', space)}${input('folder', folder)}
      <label for="query" class="sr-only">Search notes</label>
      <input class="input" type="search" name="q" id="query" placeholder="Search notes" value="${html(query)}">
      <label for="status" class="sr-only">Record status</label><select class="input" id="status" name="status">${filters}</select>
      <button class="button" type="submit">Search</button>
    </form>
    ${folderLinks ? `<nav class="panel panel-body stack-tight" aria-label="Folders"><h2>Folders</h2><ul class="nav-links">${folderLinks}</ul></nav>` : ''}
    ${rows ? `<div class="panel table-wrap" tabindex="0" role="region" aria-label="Files">
      <table class="files"><thead><tr><th scope="col">File</th><th scope="col">Status</th><th scope="col">Updated</th><th scope="col">Writer</th></tr></thead><tbody>${rows}</tbody></table>
    </div>` : '<p class="panel panel-body">No matching notes.</p>'}
    <nav class="row" aria-label="File pages">
      ${page > 0 ? link('Previous', vaultUrl({ space, folder, q: query, status, page: page - 1 }), 'button') : ''}
      ${next ? link('Next', vaultUrl({ space, folder, q: query, status, page: page + 1 }), 'button') : ''}
      ${link('Export entire vault', '/vault/export', 'button')}
    </nav>`
}

export function editor(space: string, name: string, folder: string, record?: ViewedRecord) {
  const recordTypes = ['note', 'decision', 'state', 'lesson', 'topic']
  const title = record ? `Edit ${record.title}` : 'New note'
  return `${breadcrumbs(space, name, folder)}<h1>${html(title)}</h1>
    <form class="panel panel-body stack" method="post" action="/vault/action">
      ${input('intent', record ? 'save' : 'create')}${input('space', space)}
      ${record ? input('record', record.id) + input('revision', record.revision) : ''}
      <label class="field" for="note-title">Title<input class="input" id="note-title" name="title" required maxlength="160" value="${html(record?.title)}"></label>
      <label class="field" for="path">Markdown path<input class="input" id="path" name="path" required maxlength="240" value="${html(record?.path ?? (folder ? `${folder}/` : ''))}" placeholder="notes/example.md"></label>
      ${record ? '' : `<label class="field" for="type">Type<select class="input" id="type" name="type">${recordTypes.map((type) => `<option value="${type}">${type}</option>`).join('')}</select></label>`}
      <div class="field"><label for="markdown">Markdown</label><textarea class="input editor" id="markdown" name="markdown" rows="14" maxlength="24000">${html(record?.markdown)}</textarea></div>
      <div class="row"><button class="button button-primary" type="submit">${record?.status === 'approved' ? 'Save and approve' : 'Save note'}</button>
        ${link('Cancel', vaultUrl({ space, folder, record: record?.id }), 'button')}</div>
    </form>`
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

export function detail(name: string, record: ViewedRecord, graph: LinkView, revisions?: History, previous?: ViewedRecord) {
  const { id, space_id: space, title, status, revision } = record
  const folder = record.path.split('/').slice(0, -1).join('/')
  const listing = { space, record: id }
  const fields = { space, record: id, revision }
  const group = (direction: string, heading: string) => {
    const links = graph.related.filter((item) => item.direction === direction).map((item) =>
      `<li>${link(item.title, vaultUrl({ space, record: String(item.id) }))}<div class="quiet">${html(String(item.kind).replaceAll('_', ' '))}</div></li>`).join('')
    return `<section class="stack-tight"><h2>${heading}</h2>${links ? `<ul class="review-list">${links}</ul>` : '<p class="quiet">None yet</p>'}</section>`
  }
  const sourceList = record.sources.map((source) => `<li>${link(source.label, source.url)}</li>`).join('')
  const proposed = graph.proposed.map((item) => `<li class="stack-tight"><p>${html(item.evidence)}</p><div class="row">
    ${action('Accept link', 'review_link', { space, record: id, relationship: item.id, status: 'accepted' })}
    ${action('Dismiss', 'review_link', { space, record: id, relationship: item.id, status: 'dismissed' })}
  </div></li>`).join('')
  return `${breadcrumbs(space, name, folder)}
    <div class="row row-spread"><h1>${html(title)}</h1><div class="row">
      ${status !== 'archived' && status !== 'superseded' ? link('Edit note', vaultUrl({ ...listing, view: 'edit' }), 'button button-primary') : ''}
      ${link(revisions ? 'Back to file' : 'History', vaultUrl({ ...listing, view: revisions ? undefined : 'history' }), 'button')}
      ${status === 'proposed' ? action('Approve decision', 'approve', fields) : ''}
    </div></div>
    <div class="reading-layout">
      <article class="panel">
        <div class="panel-body stack">
          <div class="row">${badge(status)}<span class="quiet">Revision ${revision}</span><code class="identifier">${html(record.path)}</code></div>
          ${revisions ? `<h2>Revision history</h2><ul class="review-list">${revisions.map((item) =>
            `<li class="row row-spread">${link(`Revision ${item.revision}`, vaultUrl({ ...listing, view: 'history', previous: item.revision }))}
              ${badge(item.status)}<span class="quiet">${html(item.writer)} · ${when(item.committed_at)}</span></li>`).join('')}</ul>` :
            `<div class="prose">${markdownParser.render(record.markdown) || '<p class="quiet">This note is empty.</p>'}</div>`}
          ${previous ? `<h2>Changes since revision ${previous.revision}</h2>
            ${differences(record.markdown, previous.markdown)}
            ${action('Restore this revision', 'restore', { ...fields, previous: previous.revision })}` : ''}
        </div>
        ${!revisions ? `<div class="panel-section row">
          ${status !== 'archived' ? action('Archive', 'archive', fields) : ''}
          <details><summary class="button button-danger">Delete</summary>
            <form class="stack-tight" method="post" action="/vault/action">
              ${input('intent', 'delete')}${Object.entries(fields).map(([key, value]) => input(key, value)).join('')}
              <label><input type="checkbox" name="confirmed" required value="yes"> Delete this file and its live revisions</label>
              <button class="button button-danger" type="submit">Confirm deletion</button>
            </form>
          </details>
        </div>` : ''}
      </article>
      <aside class="stack">
        <div class="panel panel-body stack">
          <section class="stack-tight"><h2>File details</h2><dl class="details">
            <div><dt>Last writer</dt><dd>${html(record.writer ?? 'Unknown')}</dd></div>
            <div><dt>Updated</dt><dd>${when(record.updated_at)}</dd></div>
            <div><dt>Record ID</dt><dd class="identifier">${html(record.id)}</dd></div>
          </dl></section>
          <section class="stack-tight"><h2>Sources</h2>${sourceList ? `<ul>${sourceList}</ul>` : '<p class="quiet">No source links</p>'}</section>
        </div>
        <div class="panel panel-body stack">${group('outgoing', 'Related notes')}${group('incoming', 'Backlinks')}
          ${graph.broken.length ? `<section class="stack-tight"><h2>Unresolved links</h2><ul>${graph.broken.map((path) => `<li class="identifier">${html(path)}</li>`).join('')}</ul></section>` : ''}
          ${proposed ? `<section class="stack-tight"><h2>Proposed links</h2><ul class="review-list">${proposed}</ul></section>` : ''}
        </div>
      </aside>
    </div>`
}

export function reviewPage(space: string, issues: Awaited<ReturnType<OwnerVault['issues']>>,
  connections: Awaited<ReturnType<OwnerVault['connections']>>,
  overview: Awaited<ReturnType<OwnerVault['reviewOverview']>>, prompt?: string) {
  const choices = connections.filter((connection) => !connection.revoked_at && connection.expires_at > new Date().toISOString())
  return `<h1>Memory Checkup</h1>
    <section class="panel panel-body stack"><h2>Start a checkup</h2>
      <p class="row">${overview.due ? '<span class="tag tag-proposed">Checkup due</span>' : ''}<span>${overview.pending} unreviewed changes</span></p>
      ${choices.length ? `<form class="row" method="post" action="/vault/action">
        ${input('intent', 'start_review')}${input('space', space)}
        <label class="field" for="delegate">Agent<select id="delegate" class="input" name="delegate">${choices.map((choice) =>
          `<option value="${html(choice.id)}">${html(choice.label)} (${choice.access})</option>`).join('')}</select></label>
        <button class="button button-primary" type="submit">Start checkup</button></form>` : '<p>Add an active agent in Connections.</p>'}
      ${prompt ? `<div class="field"><label for="review-prompt">Copy into your agent</label>
        <textarea class="input editor" id="review-prompt" rows="4" readonly>${html(prompt)}</textarea></div>` : ''}
    </section>
    <section class="panel panel-body stack"><h2>Reminders</h2>
      <form class="stack-tight" method="post" action="/vault/action">
        ${input('intent', 'set_reminders')}${input('space', space)}
        <label><input type="checkbox" name="weekly" value="yes"${overview.weekly ? ' checked' : ''}> Show a weekly reminder</label>
        <label class="field" for="threshold">Unreviewed changes before a reminder
          <input class="input" type="number" id="threshold" name="threshold" min="0" max="10000" value="${overview.threshold}">
        </label>
        <p class="quiet">Use 0 to turn off change-count reminders.</p>
        <div><button class="button" type="submit">Save reminders</button></div>
      </form>
    </section>
    <section class="panel panel-body stack"><h2>Review queue</h2>
      ${issues.length ? `<ul class="review-list">${issues.map((issue) => `<li class="stack-tight">
        <div class="row">${badge(issue.status)}<span class="quiet">${html(issue.kind.replaceAll('_', ' '))}</span></div>
        <p>${html(issue.reason)}</p><div class="row">
        ${action('Resolve', 'resolve_issue', { space, issue: issue.id, status: 'resolved' })}
        ${action('Defer', 'resolve_issue', { space, issue: issue.id, status: 'deferred' })}
        ${action('Dismiss', 'resolve_issue', { space, issue: issue.id, status: 'dismissed' })}
      </div></li>`).join('')}</ul>` : '<p class="quiet">No open issues</p>'}
    </section>
    <section class="panel panel-body stack"><h2>Recent outcomes</h2>
      ${overview.history.length ? `<ul class="review-list">${overview.history.map((entry) =>
        `<li><p>${html(entry.summary)}</p><span class="quiet">${html(entry.examined)} revisions reviewed · ${when(String(entry.completed_at))}</span></li>`).join('')}</ul>` :
        '<p class="quiet">No completed work yet</p>'}
    </section>`
}

export function connectionsPage(space: string, spaceName: string,
  connections: Awaited<ReturnType<OwnerVault['connections']>>, token?: string) {
  return `<h1>Connections</h1>
    ${token ? `<section class="panel panel-body stack"><h2>New agent key</h2><p>Copy this key into the agent’s credential settings. It is shown once.</p>
      <label class="field" for="issued-key">Agent key<input class="input editor" id="issued-key" readonly value="${html(token)}" autocomplete="off"></label></section>` : ''}
    <section class="panel panel-body stack"><h2 id="connection-title">Add an agent</h2>
      <form method="post" action="/vault/action" class="stack" aria-labelledby="connection-title">
        ${input('intent', 'create_connection')}${input('space', space)}
        <div class="field"><label for="label">Assistant name</label><input class="input" id="label" name="label" maxlength="80" required></div>
        <fieldset class="form-options stack-tight" aria-describedby="connection-scope">
          <legend>Access</legend>
          <p class="quiet" id="connection-scope">The assistant can read notes and links in <strong>${html(spaceName)}</strong>. Write access also lets it save and edit notes there.</p>
          <div class="row">
            <label class="row form-option" for="key-read"><input type="radio" id="key-read" name="access" value="read" checked>Read only</label>
            <label class="row form-option" for="key-write"><input type="radio" id="key-write" name="access" value="write">Read and write</label>
          </div>
        </fieldset>
        <div><button class="button button-primary" type="submit">Create key</button></div>
      </form>
    </section>
    <section class="panel panel-body stack"><h2>Agent keys</h2>
      ${connections.some((item) => !item.revoked_at) ? '<p class="quiet">Replacing a key disables the old one immediately.</p>' : ''}
      ${connections.length ? `<ul class="review-list">${connections.map((item) => `<li class="row row-spread"><div>
        <strong>${html(item.label)}</strong><p class="quiet">${item.access === 'read' ? 'Read only' : 'Read and write'}
        ${item.revoked_at ? ' · Revoked' : ` · Expires ${when(item.expires_at)}`}</p></div>
        ${item.revoked_at ? '' : `<div class="row">
          ${action('Replace key', 'replace_connection', { space, connection: item.id }, '', `Replace key for ${item.label}`)}
          ${action('Revoke', 'revoke_connection', { space, connection: item.id }, '', `Revoke key for ${item.label}`)}
        </div>`}</li>`).join('')}</ul>` :
        '<p class="quiet">No agent keys in this space</p>'}
    </section>`
}
