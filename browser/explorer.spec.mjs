import { readdir, readFile } from 'node:fs/promises'
import { AxeBuilder } from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { unzipSync, strFromU8 } from 'fflate'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from '../scripts/bundle.mjs'
import { fixtureSql, makeFixture } from '../scripts/fixture.mjs'

const fixture = makeFixture()
let emulator
let base
let database

test.beforeAll(async () => {
  emulator = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1',
    port: 0,
    cf: false,
    telemetry: { enabled: false },
    workers: [{
      modules: true,
      ...memoryBundle(),
      compatibilityDate: '2026-12-01',
      compatibilityFlags: ['nodejs_compat'],
      bindings: { TRIAL_MODE: 'enabled' },
      d1Databases: ['DB'],
      ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 120, period: 60 } } },
    }],
  }))
  base = new URL(await emulator.ready)
  database = await emulator.getD1Database('DB')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const entry of (await readdir(migrations)).sort()) {
    const migration = await readFile(new URL(entry, migrations), 'utf8')
    await database.batch(migration.trim().split(/\r?\n\s*\r?\n/).map((sql) => database.prepare(sql)))
  }
  await database.batch(fixtureSql(fixture).trim().split(/;\n/).map((sql) => database.prepare(sql)))
  await database.prepare(`
    INSERT INTO records (id, space_id, path, title, type, status, markdown, sources,
                         revision, created_at, updated_at, writer_id, linked_paths)
    VALUES (?, ?, 'notes/glow-test.md', 'Glow test notes', 'note', 'active', ?, ?, 1, ?, ?, ?, '["state.md"]')
  `).bind(crypto.randomUUID(), fixture.space, 'Check the [project state](../state.md) before running the test.',
    JSON.stringify([{ label: 'Fictional timing log', url: 'https://example.invalid/glow-test' }]),
    fixture.now, fixture.now, fixture.clients.codex.id).run()
})

test.beforeEach(async () => {
  await database.prepare('UPDATE vault_usage SET window_start = 0, window_requests = 0').run()
})

test.afterAll(async () => {
  await emulator?.dispose()
})

async function ownerLogin(page) {
  await page.goto(new URL('/vault', base).href)
  await page.getByLabel('Trial owner key').fill(fixture.clients.owner.token)
  await page.getByRole('button', { name: 'Open vault' }).click()
  await expect(page.getByRole('heading', { name: 'Harbor Sketch' })).toBeVisible()
}

async function openVaultTool(page, name) {
  await page.getByLabel('Spaces and vault tools').click()
  await page.getByRole('link', { name }).click()
}

test('exports the selected scope from Vault data and requires deletion confirmation on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await ownerLogin(page)
  await openVaultTool(page, 'Vault data')
  await expect(page.getByRole('heading', { name: 'Vault data' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Usage' })).toBeVisible()
  await expect(page.getByText('Requests this minute')).toBeVisible()
  await expect(page.getByRole('radio', { name: 'Entire vault' })).toBeChecked()
  await page.getByRole('radio', { name: 'Only Harbor Sketch' }).check()
  await page.getByLabel('Include revision history').check()
  const downloaded = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download ZIP' }).click()
  const archive = unzipSync(await readFile(await (await downloaded).path()))
  const manifest = JSON.parse(strFromU8(archive['manifest.json']))
  expect(manifest.records.map(({ space_id }) => space_id)).toContain(fixture.space)
  expect(manifest.records.every(({ space_id }) => space_id === fixture.space)).toBe(true)
  expect(manifest.history.records).toBeDefined()
  await page.getByRole('button', { name: 'Delete vault' }).click()
  const confirmation = page.getByLabel('Type DELETE to confirm')
  await expect(confirmation).toBeFocused()
  expect(await confirmation.evaluate((input) => input.validity.valueMissing)).toBe(true)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
})

test('makes connection scope and key actions clear on a phone viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await ownerLogin(page)
  await openVaultTool(page, 'Connections')
  await expect(page.getByText(/assistant can read notes and links in Harbor Sketch/)).toBeVisible()
  await expect(page.getByRole('radio', { name: 'Read only' })).toBeChecked()
  await page.getByLabel('Assistant name').fill('Phone review')
  await page.getByRole('button', { name: 'Create key' }).click()
  await expect(page.getByLabel('Agent key')).toBeVisible()
  await page.getByRole('button', { name: 'Replace key for Phone review' }).click()
  await expect(page.getByRole('heading', { name: 'New agent key' })).toBeVisible()
  await page.getByRole('button', { name: 'Revoke key for Phone review' }).click()
  await expect(page.getByText('Revoked', { exact: false })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
})

test('reviews and corrects a private profile field on a phone viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await ownerLogin(page)
  await openVaultTool(page, 'Personal profile')
  await page.getByRole('button', { name: 'Create Personal space' }).click()
  await page.getByRole('link', { name: 'Add field' }).click()
  await page.getByLabel('Field key').fill('business_registration_number')
  await page.getByLabel('Label', { exact: true }).fill('Registration number')
  await page.getByLabel('Value', { exact: true }).fill('FICTIONAL-001')
  await page.getByLabel('Source URL').fill('https://registry.example.invalid/fixture')
  await page.getByRole('button', { name: 'Save private revision' }).click()
  const sourceLabel = page.getByLabel('Source label')
  await expect(sourceLabel).toHaveAttribute('aria-invalid', 'true')
  await expect(sourceLabel).toHaveAccessibleDescription('Enter a label for the source.')
  await expect(sourceLabel).toBeFocused()
  await sourceLabel.fill('Fictional registry')
  await page.getByRole('button', { name: 'Save private revision' }).click()
  await page.getByRole('button', { name: 'Verify saved value' }).click()
  await expect(page.getByRole('button', { name: 'Make private' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Fictional registry' })).toHaveAttribute('href', 'https://registry.example.invalid/fixture')
  await page.getByLabel('Value', { exact: true }).fill('FICTIONAL-002')
  await page.getByRole('button', { name: 'Save private revision' }).click()
  await expect(page.getByRole('button', { name: 'Verify saved value' })).toBeVisible()
  await page.getByText('Previous revisions', { exact: true }).click()
  await expect(page.getByText('FICTIONAL-001', { exact: true }).first()).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
})

test('previews files and saves only the corrected notes selected by the owner', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await ownerLogin(page)
  await openVaultTool(page, 'Personal profile')
  const setup = page.getByRole('button', { name: 'Create Personal space' })
  if (await setup.isVisible()) await setup.click()
  await openVaultTool(page, 'Import memories')
  await page.getByLabel('Destination').selectOption({ label: 'Personal' })
  await page.getByLabel('Files').setInputFiles([
    { name: 'bench.md', mimeType: 'text/markdown', buffer: Buffer.from('# Bench review\n\nFictional draft.') },
    { name: 'retired.txt', mimeType: 'text/plain', buffer: Buffer.from('Retired display notes.') },
  ])
  await page.getByRole('button', { name: 'Preview notes' }).click()
  await expect(page.getByRole('heading', { name: 'Review import' })).toBeVisible()
  const bench = page.getByRole('region', { name: 'Bench review' })
  await bench.getByLabel('Title').fill('Reviewed bench note')
  await bench.getByLabel('Markdown').fill('Use the spare tabletop controller.')
  await page.getByRole('checkbox', { name: 'Include retired' }).uncheck()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
  await page.getByRole('button', { name: 'Save selected notes' }).click()
  await expect(page.getByText('Saved 1 note.', { exact: true })).toBeVisible()
  const saved = page.getByRole('list', { name: 'Imported notes' })
  await expect(saved.getByRole('link')).toHaveCount(1)
  await saved.getByRole('link', { name: 'Reviewed bench note' }).click()
  await expect(page.getByText('Use the spare tabletop controller.', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Details', exact: true }).click()
  const details = page.getByRole('dialog', { name: 'Details' })
  await details.getByText('Properties', { exact: true }).click()
  await expect(details.getByText('bench.md', { exact: true })).toBeVisible()
})

for (const [name, width, height] of [['desktop', 1440, 900], ['phone', 390, 844]]) {
  test(`renders accessible file details on ${name}`, async ({ page }) => {
    await page.setViewportSize({ width, height })
    await ownerLogin(page)
    await page.getByRole('main').getByRole('link', { name: /Harbor Sketch state/ }).click()
    const details = page.getByRole('dialog', { name: 'Details' })
    await expect(details).toBeHidden()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    const accessibility = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze()
    expect(accessibility.violations.map(({ id, nodes }) => [id, nodes.map((node) => node.target)])).toEqual([])
    await expect(page).toHaveScreenshot(`vault-${name}.png`, { fullPage: true })
    const trigger = page.getByRole('button', { name: 'Details', exact: true })
    await trigger.click()
    await expect(details.getByRole('heading', { name: 'Backlinks' })).toBeVisible()
    await expect(details.getByRole('link', { name: 'Glow test notes' })).toBeVisible()
    if (name === 'phone') await expect(details.getByRole('button', { name: 'Pin', exact: true })).toBeHidden()
    const dialogAccess = await new AxeBuilder({ page }).include('#record-details').analyze()
    expect(dialogAccess.violations.map(({ id, nodes }) => [id, nodes.map((node) => node.target)])).toEqual([])
    await page.keyboard.press('Escape')
    await expect(details).toBeHidden()
    await expect(trigger).toBeFocused()
    if (name === 'phone') {
      await page.setViewportSize({ width: 320, height: 720 })
      await expect(page.getByRole('navigation', { name: 'File tree' })).toBeHidden()
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
      await page.getByRole('link', { name: 'Back to files' }).click()
      await expect(page.getByRole('heading', { name: 'Harbor Sketch' })).toBeVisible()
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
    }
  })
}

test('uses the file tree and keeps the pinned details in sync while switching files', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await ownerLogin(page)
  const tree = page.getByRole('navigation', { name: 'File tree' })
  const folder = tree.locator('summary').filter({ hasText: /^notes$/ })
  await folder.focus()
  await folder.press('Space')
  await expect(tree.getByRole('link', { name: 'Glow test notes' })).toBeHidden()
  await folder.press('Space')
  await expect(tree.getByRole('link', { name: 'Glow test notes' })).toBeVisible()
  await page.getByRole('button', { name: 'Hide file tree' }).click()
  await expect(tree).toBeHidden()
  await page.getByRole('button', { name: 'Show file tree' }).click()
  await tree.getByRole('link', { name: 'Harbor Sketch state' }).click()
  await expect(tree.getByRole('link', { name: 'Harbor Sketch state' })).toHaveAttribute('aria-current', 'page')
  await page.getByRole('button', { name: 'Details', exact: true }).click()
  const details = page.getByRole('dialog', { name: 'Details' })
  await details.getByRole('button', { name: 'Pin', exact: true }).click()
  await expect(details.getByRole('button', { name: 'Unpin' })).toHaveAttribute('aria-pressed', 'true')
  await tree.getByRole('link', { name: 'Glow test notes' }).click()
  await expect(page.getByRole('heading', { name: 'Glow test notes' })).toBeVisible()
  await expect(details.getByRole('link', { name: 'Harbor Sketch state' })).toBeVisible()
  await expect(details.getByRole('link', { name: 'Fictional timing log' })).toHaveAttribute('href', 'https://example.invalid/glow-test')
  await expect(tree.getByRole('link', { name: 'Glow test notes' })).toHaveAttribute('aria-current', 'page')
  await expect(page.locator('dialog:modal')).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('pinned-details.png') })
  await details.getByRole('button', { name: 'Close details' }).click()
  await expect(details).toBeHidden()
  await page.reload()
  await expect(details).toBeHidden()
})

test('searches the current space from a keyboard shortcut', async ({ page }) => {
  await ownerLogin(page)
  await page.keyboard.press('Control+k')
  const search = page.getByRole('dialog', { name: 'Find a file' })
  await expect(search.getByLabel('Search Harbor Sketch')).toBeFocused()
  await search.getByLabel('Search Harbor Sketch').fill('Glow test')
  await search.getByRole('button', { name: 'Search files' }).click()
  await expect(page.getByRole('main').getByRole('link', { name: /Glow test notes/ })).toBeVisible()
  await expect(page.getByRole('main').getByRole('link', { name: /Harbor Sketch state/ })).toHaveCount(0)
})

test('edits, restores, exports, and deletes the same canonical Markdown', async ({ page }) => {
  await ownerLogin(page)
  await page.getByRole('link', { name: 'New note' }).click()
  await page.getByLabel('Title').fill('Browser validation')
  await page.getByLabel('Markdown path').fill('notes/browser-validation.md')
  await page.getByLabel('Tags', { exact: true }).fill('before')
  await page.getByText('Review metadata', { exact: true }).click()
  await page.getByLabel('Review on', { exact: true }).fill('2027-04-02')
  await page.getByLabel('Markdown', { exact: true }).fill('Fictional initial content.')
  await page.getByRole('button', { name: 'Save note' }).click()
  await page.getByRole('link', { name: 'Edit note' }).click()
  await page.getByLabel('Tags', { exact: true }).fill('after')
  await page.getByText('Review metadata', { exact: true }).click()
  await page.getByLabel('Review on', { exact: true }).fill('2027-05-02')
  await page.getByLabel('Markdown', { exact: true }).fill('Fictional corrected content.')
  await page.getByRole('button', { name: 'Save note' }).click()
  await expect(page.getByText('Fictional corrected content.', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Details', exact: true }).click()
  await page.getByRole('link', { name: 'Revision 1' }).click()
  await expect(page.getByRole('heading', { name: 'Changes since revision 1' })).toBeVisible()
  await page.getByRole('button', { name: 'Restore this revision' }).click()
  await expect(page.getByText('Fictional initial content.', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Details', exact: true }).click()
  await expect(page.getByRole('link', { name: 'Revision 3', exact: true })).toBeVisible()
  const response = await page.request.get(new URL('/vault/export', base).href)
  expect(response.ok()).toEqual(true)
  const zip = unzipSync(await response.body())
  const manifest = JSON.parse(strFromU8(zip['manifest.json']))
  const record = manifest.records.find((item) => item.title === 'Browser validation')
  expect(strFromU8(zip[record.filename])).toBe('Fictional initial content.')
  expect(record.tags).toEqual(['before'])
  expect(record.review).toEqual({ review_on: '2027-04-02' })
  expect(manifest.relationships).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'links_to' })]))
  await page.getByText('Manage file', { exact: true }).click()
  await page.getByText('Delete', { exact: true }).click()
  await page.getByLabel('Delete this file and its live revisions').check()
  await page.getByRole('button', { name: 'Confirm deletion' }).click()
  await expect(page.getByRole('link', { name: 'Browser validation' })).toHaveCount(0)
})

test('opens and resumes an invited checkup while keeping manual review available', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await ownerLogin(page)
  await openVaultTool(page, 'Memory Checkup')
  await page.getByLabel('Unreviewed changes before a reminder').fill('1')
  await page.getByRole('button', { name: 'Save reminders' }).click()
  await expect(page.getByRole('heading', { name: 'Checkup due' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Start checkup', exact: true })).toBeVisible()
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
  const invite = page.getByRole('form', { name: 'Checkup due' })
  await invite.getByLabel('Agent').selectOption({ label: 'Codex (write)' })
  await invite.getByRole('button', { name: 'Start from reminder' }).click()
  const prompt = page.getByLabel('Copy into your agent')
  await expect(prompt).toHaveValue(/Session [0-9a-f-]{36}/)
  const text = await prompt.inputValue()
  await openVaultTool(page, 'Memory Checkup')
  await page.getByRole('link', { name: 'Resume checkup' }).click()
  await expect(prompt).toHaveValue(text)
})

test('manages a read-only note source on a phone viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await ownerLogin(page)
  await openVaultTool(page, 'Note sources')
  const form = page.getByRole('form', { name: 'Connect Obsidian' })
  await form.getByLabel('Source name').fill('Field notes')
  await form.getByRole('button', { name: 'Connect Obsidian' }).click()
  await expect(page.getByText(/Waiting for first refresh/)).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
  const key = await page.getByRole('textbox', { name: 'Refresh key', exact: true }).inputValue()
  const path = (await page.getByText(/npm run notes:sync/).textContent()).match(/--source ([a-f0-9-]{36})/)[1]
  const updated = await page.request.post(new URL('/sources/' + path, base).href, {
    headers: { Authorization: 'Bearer ' + key },
    data: { result: 'obsidian', revision: 0, folder_identity: 'a'.repeat(64), notes: [{
      id: crypto.randomUUID(), path: 'Shoreline.md', title: 'Fictional shoreline', markdown: 'Measurements from rehearsal.',
      upstream_updated_at: fixture.now, digest: 'b'.repeat(64), file_identity: null, tags: ['fixture'],
    }] },
  })
  expect(updated.ok()).toBe(true)
  await page.goto(new URL('/vault?view=sources', base).href)
  await expect(page.getByText(/Up to date/)).toBeVisible()
  await page.getByRole('link', { name: 'Browse notes' }).click()
  await expect(page.getByRole('heading', { name: 'Field notes' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'New note' })).toHaveCount(0)
  await page.getByRole('main').getByRole('link', { name: /Fictional shoreline/ }).click()
  await expect(page.getByText('Read-only note from')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Edit note' })).toHaveCount(0)
  await page.getByText('Read-only note from').getByRole('link', { name: 'Field notes' }).click()
  await page.getByText('Disconnect', { exact: true }).click()
  await page.getByLabel('Remove this source’s copies from the vault').check()
  await page.getByRole('button', { name: 'Confirm disconnect' }).click()
  await expect(page.getByText(/Disconnected/)).toBeVisible()
  await expect(page.getByRole('link', { name: 'Browse notes' })).toHaveCount(0)
})

test('opens unresolved project links from the checkup queue', async ({ page }) => {
  await ownerLogin(page)
  await page.getByRole('link', { name: 'New note' }).click()
  await page.getByLabel('Title').fill('Sound check')
  await page.getByLabel('Markdown path').fill('sound-check.md')
  await page.getByLabel('Markdown', { exact: true }).fill('Review [the audio notes](missing-audio.md).')
  await page.getByRole('button', { name: 'Save note' }).click()
  await openVaultTool(page, 'Memory Checkup')
  await expect(page.getByRole('heading', { name: 'Unresolved links' })).toBeVisible()
  await expect(page.getByText('missing-audio.md', { exact: true })).toBeVisible()
  await page.getByRole('main').getByRole('link', { name: 'Sound check', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Sound check', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Unresolved links' })).toBeVisible()
})

for (const { name, width, action, address } of [
  { name: 'desktop', width: 1440, action: 'Resolve', address: '192.0.2.30' },
  { name: 'phone', width: 390, action: 'Dismiss', address: '192.0.2.31' },
]) {
  test(`filters pending notes and reviews the affected revision on ${name}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    await page.setExtraHTTPHeaders({ 'CF-Connecting-IP': address })
    await ownerLogin(page)
    await page.getByRole('link', { name: 'New note' }).click()
    const title = 'Fictional tide log ' + name
    await page.getByLabel('Title').fill(title)
    await page.getByLabel('Markdown path').fill('tide-log-' + name + '.md')
    await page.getByLabel('Tags', { exact: true }).fill('tides, rehearsal')
    await page.getByLabel('Markdown', { exact: true }).fill('Original tide reading.')
    await page.getByRole('button', { name: 'Save note' }).click()
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible()
    const record = new URL(page.url()).searchParams.get('record')
    expect(record).toBeTruthy()
    const evidence = await page.request.post(new URL('/mcp', base).href, {
      headers: { Authorization: 'Bearer ' + fixture.clients.codex.token, Accept: 'application/json, text/event-stream' },
      data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'flag_issue', arguments: {
        space_id: fixture.space, kind: 'ambiguous', record_ids: [record], reason: 'Confirm the original observation.',
      } } },
    })
    expect(evidence.ok()).toBe(true)
    await page.getByRole('link', { name: 'Edit note' }).click()
    await page.getByLabel('Markdown', { exact: true }).fill('Updated tide reading.')
    await page.getByRole('button', { name: 'Save note' }).click()
    await page.getByRole('link', { name: 'Pending review', exact: true }).click()
    await expect(page.getByText('Confirm the original observation.')).toBeVisible()
    await page.getByRole('link', { name: title + ' · Revision 1', exact: true }).click()
    await page.getByText('Read revision 1', { exact: true }).click()
    await expect(page.getByText('Original tide reading.', { exact: true })).toBeVisible()
    await page.getByRole('link', { name: 'Pending review', exact: true }).click()
    await page.getByText('Properties', { exact: true }).click()
    await expect(page.getByText('tides, rehearsal', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Defer', exact: true }).click()
    await expect(page.getByText('Deferred', { exact: true })).toBeVisible()
    await page.goto(new URL('/vault?space=' + fixture.space, base).href)
    await page.getByText('Filters', { exact: true }).click()
    await expect(page.getByLabel('Space', { exact: true })).toHaveValue(fixture.space)
    await page.getByLabel('Tag', { exact: true }).selectOption('tides')
    await page.getByLabel('Status', { exact: true }).selectOption('active')
    await page.getByLabel('Updated', { exact: true }).selectOption('7')
    await page.getByLabel('Pending review only').check()
    await page.getByRole('button', { name: 'Apply filters' }).click()
    const filtered = page.url()
    const main = page.getByRole('main')
    const rows = main.getByRole('list', { name: 'Files' }).getByRole('listitem')
    await expect(rows).toHaveCount(1)
    await expect(rows.first()).toContainText(title)
    await expect(rows.first()).toContainText('Pending review')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
    await rows.first().getByRole('link').click()
    await page.getByRole('link', { name: 'Pending review', exact: true }).click()
    await page.getByRole('button', { name: action, exact: true }).click()
    await page.goto(filtered)
    await expect(page.getByText('No matching notes.')).toBeVisible()
  })
}
