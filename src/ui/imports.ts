import { maxImportEntries, type ImportPreview } from '../imports'
import { comparableMarkdown, type Principal } from '../vault'
import { html, vaultUrl } from './views'

type Match = { id: string; title: string } | undefined

export function importUpload(space: string, spaces: Principal['spaces']) {
  const options = spaces.filter((item) => item.access === 'write').map((item) =>
    `<option value="${html(item.id)}"${item.id === space ? ' selected' : ''}>${html(item.title)}</option>`).join('')
  return `<div class="library stack"><h1 class="view-title" id="import-upload-title">Import memories</h1>
    <form class="panel panel-body stack" method="post" action="/vault/import/preview" enctype="multipart/form-data"
      aria-labelledby="import-upload-title">
      <div class="field"><label for="import-files">Files</label>
        <p class="quiet" id="import-formats">Choose up to ${maxImportEntries} notes in Markdown, plain text, or a supported JSON memory export.</p>
        <input class="input" type="file" id="import-files" name="files" multiple required accept=".md,.markdown,.txt,.json"
          aria-describedby="import-formats"></div>
      <div class="field"><label for="import-space">Destination</label>
        <select class="input" id="import-space" name="space" required>${options}</select></div>
      <div><button class="button button-primary" type="submit">Preview notes</button></div>
    </form></div>`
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
