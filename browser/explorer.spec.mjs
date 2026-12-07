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
    VALUES (?, ?, 'notes/glow-test.md', 'Glow test notes', 'note', 'active', ?, '[]', 1, ?, ?, ?, '["state.md"]')
  `).bind(crypto.randomUUID(), fixture.space, 'Check the [project state](../state.md) before running the test.',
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

test('makes connection scope and key actions clear on a phone viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await ownerLogin(page)
  await page.getByRole('link', { name: 'Connections' }).click()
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

for (const [name, width, height] of [['desktop', 1440, 900], ['phone', 390, 844]]) {
  test(`renders accessible file details on ${name}`, async ({ page }) => {
    await page.setViewportSize({ width, height })
    await ownerLogin(page)
    await page.getByRole('link', { name: 'Harbor Sketch state' }).click()
    await expect(page.getByRole('heading', { name: 'Backlinks' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Glow test notes' })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    const accessibility = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze()
    expect(accessibility.violations.map(({ id, nodes }) => [id, nodes.map((node) => node.target)])).toEqual([])
    await expect(page).toHaveScreenshot(`vault-${name}.png`, {
      fullPage: true,
      mask: [page.locator('time'), page.locator('dd.identifier')],
      maskColor: '#f6f8fa',
    })
  })
}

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
  await page.getByRole('link', { name: 'History' }).click()
  await page.getByRole('link', { name: 'Revision 1' }).click()
  await expect(page.getByRole('heading', { name: 'Changes since revision 1' })).toBeVisible()
  await page.getByRole('button', { name: 'Restore this revision' }).click()
  await expect(page.getByText('Fictional initial content.', { exact: true })).toBeVisible()
  await expect(page.getByText('Revision 3', { exact: true })).toBeVisible()
  const response = await page.request.get(new URL('/vault/export', base).href)
  expect(response.ok()).toEqual(true)
  const zip = unzipSync(await response.body())
  const manifest = JSON.parse(strFromU8(zip['manifest.json']))
  const record = manifest.records.find((item) => item.title === 'Browser validation')
  expect(strFromU8(zip[record.filename])).toBe('Fictional initial content.')
  expect(manifest.relationships).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'links_to' })]))
  await page.getByText('Delete', { exact: true }).click()
  await page.getByLabel('Delete this file and its live revisions').check()
  await page.getByRole('button', { name: 'Confirm deletion' }).click()
  await expect(page.getByRole('link', { name: 'Browser validation' })).toHaveCount(0)
})

test('starts an owner-scoped checkup and configures a deterministic reminder', async ({ page }) => {
  await ownerLogin(page)
  await page.getByRole('link', { name: 'Memory Checkup' }).click()
  await page.getByLabel('Unreviewed changes before a reminder').fill('1')
  await page.getByRole('button', { name: 'Save reminders' }).click()
  await expect(page.getByText('Checkup due', { exact: true })).toBeVisible()
  await page.getByLabel('Agent').selectOption({ label: 'Codex (write)' })
  await page.getByRole('button', { name: 'Start checkup' }).click()
  await expect(page.getByLabel('Copy into your agent')).toHaveValue(/Session [0-9a-f-]{36}/)
})
