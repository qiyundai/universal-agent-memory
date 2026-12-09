import { maxImportEntries, type ImportPreview } from '../imports'
import type { PortableVault } from '../portability'
import { comparableMarkdown, type Principal } from '../vault'
import { html, vaultUrl } from './views'

type Match = { id: string; title: string } | undefined

export function importUpload(space: string, spaces: Principal['spaces'], portable = false,
  drafts: Awaited<ReturnType<PortableVault['drafts']>> = [], canManage = false) {
  const options = spaces.filter((item) => item.access === 'write').map((item) =>
    `<option value="${html(item.id)}"${item.id === space ? ' selected' : ''}>${html(item.title)}</option>`).join('')
  return `<div class="library stack"><h1 class="view-title" id="import-upload-title">Import memories</h1>
    ${drafts.length ? `<section class="panel panel-body stack"><h2>Pending imports</h2><ul class="stack-tight">
      ${drafts.map((draft) => `<li><a href="${html(`/vault/import/review?${new URLSearchParams({ space, import_id: draft.id })}`)}">
        Review ${html(draft.format === 'notion' ? 'Notion' : draft.format === 'obsidian' ? 'Obsidian' : 'Markdown')} import
        from ${html(draft.created_at.slice(0, 10))}</a></li>`).join('')}</ul></section>` : ''}
    ${portable ? portableUpload(options) : ''}
    <form class="panel panel-body stack" method="post" action="/vault/import/preview" enctype="multipart/form-data"
      aria-labelledby="import-upload-title">
      <div class="field"><label for="import-files">Files</label>
        <p class="quiet" id="import-formats">Choose up to ${maxImportEntries} notes in Markdown, plain text, or a supported JSON memory export.</p>
        <input class="input" type="file" id="import-files" name="files" multiple required accept=".md,.markdown,.txt,.json"
          aria-describedby="import-formats"></div>
      <div class="field"><label for="import-space">Destination</label>
        <select class="input" id="import-space" name="space" required>${options}</select></div>
      <div><button class="button button-primary" type="submit">Preview notes</button></div>
    </form>${canManage ? `<div><a class="button" href="${html(vaultUrl({ space, view: 'import' }) + '&attachments=1')}">Manage attachments</a></div>` : ''}</div>`
}

export function attachmentList(space: string, listing: Awaited<ReturnType<PortableVault['listAttachments']>>) {
  const location = vaultUrl({ space, view: 'import' })
  const entries = listing.assets.map((asset) => {
    const href = `/vault/attachment?${new URLSearchParams({ space, path: asset.path })}`
    return `<li class="stack-tight"><a href="${html(href)}">${html(asset.display_name)}</a>
      <details><summary>Remove ${html(asset.display_name)}</summary>
        <form class="stack-tight" method="post" action="/vault/attachment/remove">
          <input type="hidden" name="space" value="${html(space)}"><input type="hidden" name="path" value="${html(asset.path)}">
          <label class="choice-row"><input type="checkbox" name="confirmed" value="yes" required> Remove this attachment from the space</label>
          <div><button class="button" type="submit">Remove attachment</button></div>
        </form>
      </details></li>`
  }).join('')
  return `<div class="library stack"><h1 class="view-title">Attachments</h1>
    ${entries ? `<ul class="panel panel-body stack">${entries}</ul>` : '<p>No attachments on this page.</p>'}
    <div class="row"><a class="button" href="${html(location)}">Back to imports</a>
      ${listing.next ? `<a class="button" href="${html(`${location}&attachments=1&after=${encodeURIComponent(listing.next)}`)}">More attachments</a>` : ''}
    </div></div>`
}

function portableUpload(spaces: string) {
  return `<form class="panel panel-body stack" method="post" action="/vault/import/archive" enctype="multipart/form-data"
    id="import-archive-form" aria-labelledby="import-archive-title">
    <h2 id="import-archive-title">Import a knowledge base</h2>
    <div class="field"><label for="archive-format">Source</label>
      <select class="input" id="archive-format" name="format">
        <option value="notion">Notion Markdown &amp; CSV</option>
        <option value="obsidian">Obsidian vault</option>
        <option value="markdown">Markdown</option>
      </select></div>
    <div class="field"><label for="archive-file">ZIP archive</label>
      <input class="input" id="archive-file" type="file" name="archive" accept=".zip,application/zip" required
        aria-describedby="archive-help">
      <p class="quiet" id="archive-help">Up to 24 MiB. UAM previews notes and reports links it could not resolve before saving.</p></div>
    <div class="field" id="import-folder-field" hidden><label for="archive-folder">Or choose a folder</label>
      <input class="input" id="archive-folder" type="file" name="folder" webkitdirectory multiple></div>
    <div class="field"><label for="archive-space">Destination</label>
      <select class="input" id="archive-space" name="space" required>${spaces}</select></div>
    <div><button class="button button-primary" type="submit">Preview import</button></div>
  </form>`
}

export function portableReview(space: string, destination: string, preview: Awaited<ReturnType<PortableVault['review']>>) {
  const entries = preview.entries.map((entry) => `<li class="stack-tight">
    <label class="choice-row"><input type="checkbox" name="entry" value="${html(entry.id)}"${entry.conflict ? ' disabled' : ' checked'}>
      ${html(entry.title)}${entry.conflict ? ' · Path already used' : ''}</label>
    <details><summary>${html(entry.path)}</summary><p>Source ${html(entry.source_path)}</p><p>${html(entry.markdown)}</p></details>
  </li>`).join('')
  const diagnostics = preview.diagnostics.length ? `<details class="panel panel-body">
    <summary>Import notes (${preview.diagnostics.length})</summary><ul>${preview.diagnostics.map((item) => `<li>${html(item)}</li>`).join('')}</ul>
  </details>` : ''
  const fields = `<input type="hidden" name="space" value="${html(space)}">
    <input type="hidden" name="import_id" value="${html(preview.job.id)}">`
  return `<div class="library stack"><h1 class="view-title" id="archive-review-title">Review import</h1>
    <p>${preview.entries.length} ${preview.entries.length === 1 ? 'note' : 'notes'} and ${preview.count}
      ${preview.count === 1 ? 'new attachment' : 'new attachments'} for <strong>${html(destination)}</strong>.</p>${diagnostics}
    <form class="panel panel-body stack" method="post" action="/vault/import/commit" aria-labelledby="archive-review-title">
      ${fields}<ul class="stack">${entries}</ul><div><button class="button button-primary" type="submit">Import selected notes</button></div>
    </form>
    <form method="post" action="/vault/import/discard">${fields}<button class="button" type="submit">Discard import</button></form>
  </div>`
}

export function importReview(space: string, destination: string, entries: ImportPreview[], matches: Match[]) {
  const manifest = entries.map(({ fingerprint, origin, sources }) => ({ fingerprint, origin, sources }))
  const seen = new Map<string, string>()
  const options = entries.map((entry, index) => {
    const match = matches[index]
    const comparison = comparableMarkdown(entry.markdown)
    const earlier = seen.get(comparison)
    if (!earlier) seen.set(comparison, entry.title)
    const duplicate = Boolean(match || earlier)
    return `<section class="panel panel-body stack" aria-labelledby="import-heading-${index}">
      <div class="row row-spread"><h2 id="import-heading-${index}">${html(entry.title)}</h2>${duplicate ? '<span class="tag tag-proposed">Duplicate</span>' : ''}</div>
      <p class="quiet">${html(entry.origin.name)}${entry.origin.format === 'memory_export' ? ` · Entry ${entry.origin.entry}` : ''}</p>
      ${match ? `<p>Matches <a href="${html(vaultUrl({ space, record: match.id }))}">${html(match.title)}</a> in this space.</p>` :
        earlier ? `<p>Matches ${html(earlier)} in this preview.</p>` : ''}
      <label class="choice-row" for="import-include-${index}">
        <input type="checkbox" id="import-include-${index}" name="include" value="${index}"${duplicate ? '' : ' checked'}>Include ${html(entry.title)}</label>
      <div class="field"><label for="import-title-${index}">Title</label><input class="input" id="import-title-${index}"
        name="title_${index}" maxlength="160" value="${html(entry.title)}"></div>
      <div class="field"><label for="import-markdown-${index}">Markdown</label><textarea class="input editor" id="import-markdown-${index}"
        name="markdown_${index}" maxlength="24000" rows="5">\n${html(entry.markdown)}</textarea></div>
      ${entry.sources.length ? `<ul>${entry.sources.map((source) => `<li><a href="${html(source.url)}">${html(source.label)}</a></li>`).join('')}</ul>` : ''}
    </section>`
  }).join('')
  return `<div class="library stack"><h1 class="view-title" id="import-review-title">Review import</h1>
    <p>Review and edit the notes you want to save to <strong>${html(destination)}</strong>.</p>
    <form class="stack" method="post" action="/vault/import/save" enctype="multipart/form-data" aria-labelledby="import-review-title">
      <input type="hidden" name="space" value="${html(space)}">
      <input type="hidden" name="entries" value="${html(JSON.stringify(manifest))}">
      ${options}
      <div class="row"><button class="button button-primary" type="submit">Save selected notes</button>
        <a class="button" href="${html(vaultUrl({ space, view: 'import' }))}">Choose files and destination</a></div>
    </form></div>`
}

export function importResult(space: string, records: { id: string; title: string }[], skipped: number) {
  return `<div class="library stack"><h1 class="view-title">Import finished</h1>
    <p>Saved ${records.length} ${records.length === 1 ? 'note' : 'notes'}.${skipped ? ` Skipped ${skipped} ${skipped === 1 ? 'entry' : 'entries'} already in this space or using an existing path.` : ''}</p>
    ${records.length ? `<ul class="library-files" aria-label="Imported notes" role="list">${records.map((record) => `<li class="library-file">
      <a class="file-link" href="${html(vaultUrl({ space, record: record.id }))}">${html(record.title)}</a></li>`).join('')}</ul>` : ''}
    <div class="row"><a class="button" href="${html(vaultUrl({ space }))}">Back to files</a>
      <a class="button" href="${html(vaultUrl({ space, view: 'import' }))}">Import more</a></div></div>`
}
