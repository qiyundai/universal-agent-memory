import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from '../scripts/bundle.mjs'
import { fixtureSql, makeFixture } from '../scripts/fixture.mjs'

const fixture = makeFixture()
const emulator = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1', cf: false, telemetry: { enabled: false },
  workers: [{ name: 'memory', modules: true, ...memoryBundle(), compatibilityDate: '2026-12-01',
    compatibilityFlags: ['nodejs_compat'], bindings: { TRIAL_MODE: 'enabled' }, d1Databases: ['DB'],
    r2Buckets: ['PORTABILITY_BUCKET'], ratelimits: { REQUEST_LIMIT: { namespace_id: '1012', simple: { limit: 120, period: 60 } } } }],
}))

const origin = 'http://localhost'
let worker
let db

before(async () => {
  worker = await emulator.getWorker('memory')
  db = await emulator.getD1Database('DB', 'memory')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const name of (await readdir(migrations)).sort()) {
    const migration = await readFile(new URL(name, migrations), 'utf8')
    try {
      await db.batch(migration.trim().split(/\r?\n\s*\r?\n/).map((sql) => db.prepare(sql)))
    } catch (error) {
      throw new Error(`Migration ${name} failed`, { cause: error })
    }
  }
  await db.batch(fixtureSql(fixture).trim().split(/;\n/).map((sql) => db.prepare(sql)))
})

after(async () => emulator.dispose())

function send(path, body, token = fixture.clients.owner.token) {
  const headers = { Cookie: `uam_trial=${token}`, Origin: origin }
  return worker.fetch(new Request(`${origin}${path}`, { method: body ? 'POST' : 'GET', headers, body, redirect: 'manual' }))
}

function zip(entries) {
  return zipSync(Object.fromEntries(Object.entries(entries).map(([path, content]) => [path, strToU8(content)])))
}

function upload(bytes, format, space = fixture.space) {
  const body = new FormData()
  body.set('archive', new Blob([bytes], { type: 'application/zip' }), 'import.zip')
  body.set('format', format)
  body.set('space', space)
  return send('/vault/import/archive', body)
}

function selection(html, space = fixture.space) {
  const id = html.match(/name="import_id" value="([^"]+)"/)?.[1]
  assert.ok(id, html)
  const fields = new URLSearchParams({ space, import_id: id })
  for (const [, entry] of html.matchAll(/name="entry" value="([^"]+)" checked/g)) fields.append('entry', entry)
  return fields
}

async function textOf(response, status = 200) {
  const html = await response.text()
  assert.equal(response.status, status, html)
  return html
}

test('reviews Notion pages, preserves CSV and attachments, and round-trips an Obsidian-compatible ZIP', async () => {
  const beta = 'Beta 14500853e8dd407f9da829f5f54ef111'
  const archive = zip({
    [`Program/${beta}.md`]: '# Beta\n\nApproved source material.',
    'Program/Alpha.md': `---\ntags: [roadmap]\n---\n# Alpha\n\n[Beta](${encodeURIComponent(beta)}.md)\n\n![Private image](files/example.png)\n`,
    'Program/files/example.png': 'fictional attachment',
    'Program/Tracking.csv': 'Name,Phase\n"Beta, Inc.",Pending\n',
  })
  const html = await textOf(await upload(archive, 'notion'))
  assert.match(html, /3 notes and 1\s+new attachment/)
  assert.match(html, /Program\/Beta.md/)
  assert.equal(await db.prepare("SELECT id FROM records WHERE path = 'Program/Alpha.md'").first(), null)
  const fields = selection(html)
  assert.equal(fields.getAll('entry').length, 3)
  const denied = new URLSearchParams(fields)
  denied.set('space', fixture.otherSpace)
  assert.equal((await send('/vault/import/commit', denied)).status, 404)
  const result = await textOf(await send('/vault/import/commit', fields))
  assert.match(result, /Saved 3 notes/)
  assert.match(await textOf(await send('/vault/import/commit', fields)), /Saved 3 notes/)
  const note = await db.prepare("SELECT id, markdown FROM records WHERE path = 'Program/Alpha.md'").first()
  assert.match(note.markdown, /tags: \[roadmap\]/)
  assert.match(note.markdown, /\[Beta\]\(Beta.md\)/)
  const path = note.markdown.match(/\.\.\/(_uam-assets\/[a-z0-9._-]+)/)?.[1]
  assert.ok(path, note.markdown)
  const noteHtml = await textOf(await send(`/vault?space=${fixture.space}&record=${note.id}`))
  assert.match(noteHtml, /\/vault\/attachment\?space=/)
  const download = await send(`/vault/attachment?${new URLSearchParams({ space: fixture.space, path })}`)
  assert.match(download.headers.get('Content-Disposition'), /^attachment;/)
  assert.equal(await textOf(download), 'fictional attachment')
  assert.equal((await send(`/vault/attachment?${new URLSearchParams({ space: fixture.otherSpace, path })}`)).status, 404)
  const exportResponse = await send(`/vault/export?space=${fixture.space}&format=portable&history=1`)
  assert.equal(exportResponse.status, 200)
  const bytes = new Uint8Array(await exportResponse.arrayBuffer())
  const archiveFiles = unzipSync(bytes)
  assert.equal(strFromU8(archiveFiles[path]), 'fictional attachment')
  assert.match(strFromU8(archiveFiles['Program/Tracking.md']), /"Beta, Inc.",Pending/)
  const manifest = JSON.parse(strFromU8(archiveFiles['.uam/manifest.json']))
  assert.ok(manifest.records.some((record) => record.path === 'Program/Alpha.md'))
  assert.ok(manifest.links.some((edge) => edge.target_path === 'Program/Beta.md'))
  const again = await textOf(await upload(bytes, 'obsidian'))
  assert.match(again, /Path already used/)
  assert.doesNotMatch(again, /name="entry"[^>]+ checked/)
  await send('/vault/import/discard', selection(again))
  await db.prepare('UPDATE portability_assets SET byte_size = ? WHERE space_id = ? AND path = ?')
    .bind(5 * 1024 ** 3, fixture.space, path).run()
  const largeExport = await send(`/vault/export?space=${fixture.space}&format=portable`)
  assert.equal(largeExport.status, 200)
  assert.equal(largeExport.headers.get('Content-Type'), 'application/x-tar')
  assert.match(largeExport.headers.get('Content-Disposition'), /uam-markdown-vault\.tar/)
  const tar = Buffer.from(await largeExport.arrayBuffer())
  assert.equal(tar.subarray(257, 263).toString(), 'ustar\0')
  assert.ok(tar.includes(Buffer.from('Program/Alpha.md')))
  assert.ok(tar.includes(Buffer.from(path)))
  assert.ok(tar.includes(Buffer.from('fictional attachment')))
  await db.prepare('UPDATE portability_assets SET byte_size = ? WHERE space_id = ? AND path = ?')
    .bind('fictional attachment'.length, fixture.space, path).run()
})

test('preserves fenced text, resolves Obsidian aliases, and rejects an unsafe archive path', async () => {
  const html = await textOf(await upload(zip({
    'Logs/Journal.md': '# Journal\n[[Report#Summary|read this]]\n\n```\n[[Report]]\n```\n\n[[No such note]]',
    'Reports/Report.md': '# Report\n\n## Summary',
  }), 'obsidian'))
  assert.match(html, /Unresolved link in Logs\/Journal.md to No such note/)
  assert.match(await textOf(await send('/vault/import/commit', selection(html))), /Saved 2 notes/)
  const journal = await db.prepare("SELECT markdown FROM records WHERE path = 'Logs/Journal.md'").first()
  assert.match(journal.markdown, /\[read this\]\(\.\.\/Reports\/Report.md#Summary\)/)
  assert.match(journal.markdown, /```\n\[\[Report\]\]\n```/)
  const unsafe = await textOf(await upload(zip({ '../unsafe.md': '# outside', 'Notes.md': '# safe' }), 'markdown'), 400)
  assert.match(unsafe, /unsafe file path/)
})

test('unpacks a Notion export wrapper and enforces attachment quotas before and after review', async () => {
  const changes = await db.prepare("INSERT INTO vault_entitlements VALUES (?, 'free', 1, 5000, 3, 30, 3000)")
    .bind(fixture.vault).run()
  assert.equal(changes.meta.changes, 1)
  const nested = zipSync({ 'Export-fixture-Part-1.zip': zip({
    'Quotas/Report.md': '# Quota report\n[Data](example.jpg)\n', 'Quotas/example.jpg': 'new fictional attachment',
  }) })
  const limited = await textOf(await upload(nested, 'notion'), 400)
  assert.match(limited, /would exceed the attachment storage limit/)
  await db.prepare('UPDATE vault_entitlements SET attachment_bytes = 1000 WHERE vault_id = ?').bind(fixture.vault).run()
  const html = await textOf(await upload(nested, 'notion'))
  const fields = selection(html)
  assert.equal(fields.getAll('entry').length, 1)
  const draft = await textOf(await send(`/vault/import/review?space=${fixture.space}&import_id=${fields.get('import_id')}`))
  assert.match(draft, /Quotas\/Report.md/)
  await db.prepare('UPDATE vault_entitlements SET attachment_bytes = 1 WHERE vault_id = ?').bind(fixture.vault).run()
  assert.match(await textOf(await send('/vault/import/commit', fields), 400), /storage or note limit/)
  assert.equal(await db.prepare("SELECT id FROM records WHERE path = 'Quotas/Report.md'").first(), null)
  assert.equal((await send('/vault/import/discard', fields)).status, 303)
})
