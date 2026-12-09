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
  const database = await emulator.getD1Database('DB')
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

test.afterAll(async () => {
  await emulator?.dispose()
})

async function ownerLogin(page) {
  await page.goto(new URL('/vault', base).href)
  await page.getByLabel('Trial owner key').fill(fixture.clients.owner.token)
  await page.getByRole('button', { name: 'Open vault' }).click()
  await expect(page.getByRole('heading', { name: 'Harbor Sketch' })).toBeVisible()
}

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
    await expect(page.locator('#record-details:modal')).toBeVisible()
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
      await expect(page.getByRole('main').getByRole('link', { name: /Harbor Sketch state/ })).toBeVisible()
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
    }
  })
}

test('uses the desktop file tree and keeps pinned details in sync while switching files', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await ownerLogin(page)
  const tree = page.getByRole('navigation', { name: 'File tree' })
  const folder = tree.locator('summary').filter({ hasText: /^notes$/ })
  const glowNote = tree.getByRole('link', { name: 'Glow test notes' })
  await folder.press('Space')
  await expect(glowNote).toBeHidden()
  await folder.press('Space')
  await expect(glowNote).toBeVisible()
  await page.getByRole('button', { name: 'Hide file tree' }).click()
  await expect(tree).toBeHidden()
  await page.getByRole('button', { name: 'Show file tree' }).click()
  const stateNote = tree.getByRole('link', { name: 'Harbor Sketch state' })
  await stateNote.click()
  await expect(stateNote).toHaveAttribute('aria-current', 'page')

  await page.getByRole('button', { name: 'Details', exact: true }).click()
  const details = page.getByRole('dialog', { name: 'Details' })
  await details.getByRole('button', { name: 'Pin', exact: true }).click()
  await expect(details.getByRole('button', { name: 'Unpin' })).toHaveAttribute('aria-pressed', 'true')
  await glowNote.click()
  await expect(page.getByRole('heading', { name: 'Glow test notes' })).toBeVisible()
  await expect(glowNote).toHaveAttribute('aria-current', 'page')
  await expect(details.getByRole('link', { name: 'Harbor Sketch state' })).toBeVisible()
  await expect(details.getByRole('link', { name: 'Fictional timing log' })).toHaveAttribute('href', 'https://example.invalid/glow-test')
  await expect(page.locator('dialog:modal')).toHaveCount(0)
  await details.getByRole('button', { name: 'Close details' }).click()
  await expect(details).toBeHidden()
  await page.reload()
  await expect(details).toBeHidden()
})

test('searches the current space from a keyboard shortcut', async ({ page }) => {
  await ownerLogin(page)
  await page.keyboard.press('Control+k')
  const search = page.getByRole('dialog', { name: 'Find a file' })
  const query = search.getByLabel('Search Harbor Sketch')
  await expect(query).toBeFocused()
  await query.fill('Glow test')
  await search.getByRole('button', { name: 'Search files' }).click()
  const library = page.getByRole('main')
  await expect(library.getByRole('link', { name: /Glow test notes/ })).toBeVisible()
  await expect(library.getByRole('link', { name: /Harbor Sketch state/ })).toHaveCount(0)
})

test('opens Connections in the selected space and shows a new agent key once', async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base.origin })
  await ownerLogin(page)
  await page.getByLabel('Spaces and vault tools').click()
  await page.getByRole('link', { name: 'Connections' }).click()
  const connections = page.getByRole('heading', { name: 'Connections', exact: true })
  await expect(connections).toBeVisible()
  await expect(page.getByRole('link', { name: 'Memory instructions' })).toHaveCount(0)
  await page.goto(new URL(`/vault?space=${fixture.space}&view=instructions`, base).href)
  const connectionsUrl = new URL(`/vault?space=${fixture.space}&view=connections`, base).href
  await expect(page).toHaveURL(connectionsUrl)
  await expect(connections).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)

  await expect(page.getByRole('heading', { name: 'Create an agent key' })).toBeVisible()
  const guideSummary = page.locator('summary').filter({ hasText: /^How to use an agent key$/ })
  const guide = guideSummary.locator('..')
  const endpoint = guide.getByLabel('MCP server URL', { exact: true })
  await expect(endpoint).toBeHidden()
  await guideSummary.press('Enter')
  await expect(endpoint).toBeVisible()
  await expect(endpoint).not.toBeEditable()
  await expect(endpoint).toHaveValue(`${base.origin}/mcp`)
  await expect(guide).toContainText('Authorization: Bearer')
  await expect(guide).toContainText('API key')
  await expect(guide).toContainText('UAM_AGENT_KEY')
  await guide.getByRole('button', { name: 'Copy server URL' }).press('Enter')
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(`${base.origin}/mcp`)
  await page.setViewportSize({ width: 320, height: 720 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)

  await page.getByLabel(/^(Agent )?name$/i).fill('Browser test agent')
  await page.getByLabel('Access', { exact: true }).selectOption('write')
  await page.getByRole('button', { name: 'Create key', exact: true }).press('Enter')
  const issuedKey = page.getByLabel('Agent key', { exact: true })
  await expect(issuedKey).toBeVisible()
  await expect(issuedKey).not.toBeEditable()
  const key = await issuedKey.inputValue()
  expect(key).toMatch(/^uam_[a-zA-Z0-9_-]{43}$/)
  await expect(endpoint).toBeVisible()
  expect(await guide.evaluate((element, value) => element.outerHTML.includes(value), key)).toBe(false)
  await page.getByRole('button', { name: 'Copy agent key', exact: true }).press('Enter')
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(key)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)

  await page.goto(connectionsUrl)
  await expect(page.getByText('Browser test agent', { exact: true })).toBeVisible()
  await expect(issuedKey).toHaveCount(0)
  expect((await page.content()).includes(key)).toBe(false)
})

test('edits, restores, exports, and deletes the same canonical Markdown', async ({ page }) => {
  await ownerLogin(page)
  await page.getByRole('link', { name: 'New note' }).click()
  await page.getByLabel('Title').fill('Browser validation')
  await page.getByLabel('Markdown path').fill('notes/browser-validation.md')
  await page.getByLabel('Markdown', { exact: true }).fill('Fictional initial content.')
  await page.getByRole('button', { name: 'Save note' }).click()
  await page.getByRole('link', { name: 'Edit note' }).click()
  await page.getByLabel('Markdown', { exact: true }).fill('Fictional corrected content.')
  await page.getByRole('button', { name: 'Save note' }).click()
  await expect(page.getByText('Fictional corrected content.', { exact: true })).toBeVisible()
  const detailsButton = page.getByRole('button', { name: 'Details', exact: true })
  const details = page.getByRole('dialog', { name: 'Details' })
  await detailsButton.click()
  await details.getByRole('link', { name: 'Revision 1', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Changes since revision 1' })).toBeVisible()
  await page.getByRole('button', { name: 'Restore this revision' }).click()
  await expect(page.getByText('Fictional initial content.', { exact: true })).toBeVisible()
  await detailsButton.click()
  await expect(details.getByRole('link', { name: 'Revision 3', exact: true })).toBeVisible()
  const response = await page.request.get(new URL('/vault/export', base).href)
  expect(response.ok()).toEqual(true)
  const zip = unzipSync(await response.body())
  const manifest = JSON.parse(strFromU8(zip['manifest.json']))
  const record = manifest.records.find((item) => item.title === 'Browser validation')
  expect(strFromU8(zip[record.filename])).toBe('Fictional initial content.')
  expect(manifest).not.toHaveProperty('history')
  expect(manifest.relationships).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'links_to' })]))

  await page.keyboard.press('Escape')
  await page.getByLabel('Spaces and vault tools').click()
  await page.getByRole('link', { name: 'Export options' }).click()
  await page.getByRole('checkbox', { name: 'Include revision history' }).check()
  const downloaded = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download ZIP' }).click()
  const archive = unzipSync(await readFile(await (await downloaded).path()))
  const history = JSON.parse(strFromU8(archive['manifest.json'])).history.records
  const earlier = history.find((item) => item.record_id === record.id && item.revision === 2)
  expect(strFromU8(archive[earlier.filename])).toBe('Fictional corrected content.')
  expect(history.every((item) => item.space_id === fixture.space)).toBe(true)
  const deniedExport = await page.request.get(new URL(`/vault/export?space=${fixture.otherSpace}&history=1`, base).href)
  expect(deniedExport.status()).toBe(404)

  await page.goBack()
  await detailsButton.click()
  await details.getByText('Manage file', { exact: true }).click()
  await details.getByText('Delete', { exact: true }).click()
  await details.getByLabel('Delete this file and its live revisions').check()
  await details.getByRole('button', { name: 'Confirm deletion' }).click()
  await expect(page.getByRole('link', { name: 'Browser validation' })).toHaveCount(0)
})

test('starts an owner-scoped checkup and configures a deterministic reminder', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await ownerLogin(page)
  await page.getByLabel('Spaces and vault tools').click()
  await page.getByRole('link', { name: 'Memory Checkup' }).click()
  const agent = page.getByLabel('Agent', { exact: true })
  const start = page.getByRole('button', { name: 'Start checkup' })
  const desktopSelect = await agent.boundingBox()
  const desktopButton = await start.boundingBox()
  expect(desktopButton.y).toBeCloseTo(desktopSelect.y)
  expect(desktopButton.height).toBeCloseTo(desktopSelect.height)
  expect(desktopButton.x).toBeGreaterThan(desktopSelect.x + desktopSelect.width)

  await page.setViewportSize({ width: 320, height: 720 })
  const phoneSelect = await agent.boundingBox()
  const phoneButton = await start.boundingBox()
  expect(phoneButton.x).toBeCloseTo(phoneSelect.x)
  expect(phoneButton.width).toBeCloseTo(phoneSelect.width)
  expect(phoneButton.y).toBeGreaterThan(phoneSelect.y + phoneSelect.height)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)

  await page.getByLabel('Unreviewed changes before a reminder').fill('1')
  await page.getByRole('button', { name: 'Save reminders' }).click()
  await expect(page.getByText('Checkup due', { exact: true })).toBeVisible()
  await agent.selectOption({ label: 'Codex (write)' })
  await start.click()
  await expect(page.getByLabel('Copy into your agent')).toHaveValue(/Session [0-9a-f-]{36}/)
})

test('saves a note review date and links the finding to its revision', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await ownerLogin(page)
  await page.getByRole('list', { name: 'Files' }).getByRole('link', { name: /Harbor Sketch state/ }).click()
  await page.getByRole('button', { name: 'Details', exact: true }).click()
  const details = page.getByRole('dialog', { name: 'Details' })
  await details.getByLabel('Review date', { exact: true }).fill('2000-01-01')
  await details.getByRole('button', { name: 'Save review date' }).click()
  await expect(details.getByLabel('Review date', { exact: true })).toHaveValue('2000-01-01')
  await details.getByRole('button', { name: 'Close details' }).click()
  await page.getByLabel('Spaces and vault tools').click()
  await page.getByRole('link', { name: 'Memory Checkup' }).click()
  await page.getByLabel('Agent', { exact: true }).selectOption({ label: 'Codex (write)' })
  await page.getByRole('button', { name: 'Start checkup' }).click()
  await expect(page.getByText('The review date for this revision has arrived.')).toBeVisible()
  const revision = page.getByRole('link', { name: 'Harbor Sketch state · revision 1' })
  await expect(revision).toHaveAttribute('href', `/vault?space=${fixture.space}&record=${fixture.stateId}&view=revision&revision=1`)
  await revision.click()
  await expect(page.getByRole('link', { name: 'Back to current note' })).toBeVisible()
  await expect(page.getByText('The lighthouse display is in planning.', { exact: false })).toBeVisible()
})

test('reviews import files on a phone before saving selected notes with their origin', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await ownerLogin(page)
  await page.getByLabel('Spaces and vault tools').click()
  await page.getByRole('link', { name: 'Import memories' }).click()
  await expect(page.getByRole('heading', { name: 'Import memories' })).toBeVisible()
  const action = page.getByRole('form', { name: 'Import memories' })
  await expect(action.getByLabel('Destination')).toHaveValue(fixture.space)
  await action.getByLabel('Files').setInputFiles([
    { name: 'bench.md', mimeType: 'text/markdown', buffer: Buffer.from('# Bench review\n\nFictional draft.') },
    { name: 'retired.txt', mimeType: 'text/plain', buffer: Buffer.from('Retired display notes.') },
  ])
  await action.getByRole('button', { name: 'Preview notes' }).click()
  const review = page.getByRole('form', { name: 'Review import' })
  await expect(review).toBeVisible()
  const bench = review.getByRole('region', { name: 'Bench review' })
  await bench.getByLabel('Title').fill('Reviewed bench note')
  await bench.getByLabel('Markdown').fill('Use the spare tabletop controller.')
  await review.getByRole('checkbox', { name: 'Include retired' }).uncheck()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  const accessibility = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze()
  expect(accessibility.violations.map(({ id, nodes }) => [id, nodes.map((node) => node.target)])).toEqual([])
  await review.getByRole('button', { name: 'Save selected notes' }).click()
  await expect(page.getByText('Saved 1 note.', { exact: true })).toBeVisible()
  const saved = page.getByRole('list', { name: 'Imported notes' })
  await expect(saved.getByRole('link')).toHaveCount(1)
  await saved.getByRole('link', { name: 'Reviewed bench note' }).click()
  await expect(page.getByText('Use the spare tabletop controller.', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Details', exact: true }).click()
  const details = page.getByRole('dialog', { name: 'Details' })
  await details.getByText('Properties', { exact: true }).click()
  await expect(details.getByText('bench.md', { exact: true })).toBeVisible()

  const download = await page.request.get(new URL(`/vault/export?space=${fixture.space}`, base).href)
  const archive = unzipSync(await download.body())
  const manifest = JSON.parse(strFromU8(archive['manifest.json']))
  expect(manifest.records.find(({ title }) => title === 'Reviewed bench note')?.imported_from).toMatchObject({
    name: 'bench.md', format: 'markdown', entry: 1,
  })
})

test('renames the same project through the vault menu and preserves assistant access', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await ownerLogin(page)
  await page.getByLabel('Spaces and vault tools').click()
  await page.getByRole('link', { name: 'Rename memory space' }).click()
  await expect(page.getByRole('heading', { name: 'Rename memory space' })).toBeVisible()
  const name = page.getByRole('textbox', { name: 'Memory space name' })
  await expect(name).toHaveValue('Harbor Sketch')

  const denied = await page.request.post(new URL('/vault/action', base).href, {
    headers: { Origin: base.origin },
    form: { intent: 'rename_project', space: fixture.otherSpace, title: 'Another account' },
  })
  expect(denied.status()).toBe(404)

  await name.fill('   ')
  await page.getByRole('button', { name: 'Save name' }).click()
  await expect(name).toHaveAccessibleDescription('Enter a memory space name.')
  await expect(name).toBeFocused()
  const accessibility = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze()
  expect(accessibility.violations.map(({ id }) => id)).toEqual([])
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)

  await name.fill('  Harbor Archive  ')
  await page.getByRole('button', { name: 'Save name' }).click()
  await expect(page).toHaveURL(new URL(`/vault?space=${fixture.space}`, base).href)
  await expect(page.getByRole('heading', { name: 'Harbor Archive', exact: true })).toBeVisible()
  await expect(page.getByRole('main').getByRole('link', { name: /Harbor Sketch state/ })).toBeVisible()

  const discovery = await page.request.post(new URL('/mcp', base).href, {
    headers: { Authorization: `Bearer ${fixture.clients.codex.token}`, Accept: 'application/json, text/event-stream' },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_spaces', arguments: {} } },
  })
  const body = await discovery.text()
  expect(discovery.status(), body).toBe(200)
  const result = discovery.headers()['content-type']?.includes('text/event-stream')
    ? JSON.parse(body.split('\n').find((line) => line.startsWith('data: ')).slice(6))
    : JSON.parse(body)
  expect(result.result.structuredContent.spaces).toEqual([{ id: fixture.space, title: 'Harbor Archive', access: 'write' }])
})
