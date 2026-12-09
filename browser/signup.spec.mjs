import { readdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { AxeBuilder } from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { strFromU8, unzipSync } from 'fflate'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from '../scripts/bundle.mjs'

async function availablePort() {
  const server = createServer()
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

async function expectAccessiblePage(page, width) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
  const analysis = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze()
  expect(analysis.violations.map(({ id, nodes }) => [id, nodes.map((node) => node.target)])).toEqual([])
}

test('creates a vault and reaches client setup from the onboarding URL', async ({ page, context }) => {
  const port = await availablePort()
  const issuer = `http://127.0.0.1:${port}`
  const emulator = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1', port, cf: false, telemetry: { enabled: false },
    workers: [{
      name: 'memory', modules: true, ...memoryBundle(), compatibilityDate: '2026-12-01',
      compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
      access: { aud: 'memory-signup-browser-test', identity: { email: 'browser@example.com' } },
      bindings: { UAM_SIGNUP_LIMIT: '1', OAUTH_ISSUER: issuer },
      d1Databases: ['DB'], kvNamespaces: ['OAUTH_KV'],
      ratelimits: { REQUEST_LIMIT: { namespace_id: '1001', simple: { limit: 120, period: 60 } } },
    }],
  }))

  try {
    const database = await emulator.getD1Database('DB', 'memory')
    const migrations = new URL('../migrations/', import.meta.url)
    for (const entry of (await readdir(migrations)).sort()) {
      const migration = await readFile(new URL(entry, migrations), 'utf8')
      await database.batch(migration.trim().split(/\r?\n\s*\r?\n/).map((sql) => database.prepare(sql)))
    }

    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(issuer)
    await expect(page).toHaveURL(`${issuer}/vault?view=connect`)
    await expect(page.getByRole('heading', { name: 'Create your vault' })).toBeVisible()
    await expectAccessiblePage(page, 390)
    const cookie = (await context.cookies()).find(({ name }) => name === '__Host-uam_signup')
    expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Strict', path: '/' })

    await page.getByRole('button', { name: 'Create vault' }).press('Enter')
    await expect(page.getByRole('heading', { name: 'Connect UAM' })).toBeVisible()
    await expect(page).toHaveURL(`${issuer}/vault?view=connect`)
    await expect(page.getByLabel('MCP server URL')).toHaveValue(`${issuer}/mcp`)
    for (const name of ['ChatGPT', 'Codex', 'Claude']) {
      await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
    }
    await expect(page.getByRole('link', { name: 'Open ChatGPT Plugins' })).toHaveAttribute('href', 'https://chatgpt.com/plugins')
    const chatgpt = page.getByRole('region', { name: 'ChatGPT', exact: true })
    await expect(chatgpt.getByRole('listitem').first()).toContainText('On a computer')
    await expect(chatgpt.getByRole('listitem').last()).toContainText('same account and workspace')
    await expect(page.getByRole('link', { name: 'Open Claude Connectors' })).toHaveAttribute('href', /^https:\/\/claude\.ai\/customize\/connectors\b/)
    const windowsDownload = page.getByRole('link', { name: 'Download Windows wizard' })
    const packageUrl = await windowsDownload.getAttribute('href')
    const windowsPackage = await context.request.get(new URL(packageUrl, issuer).href)
    expect(windowsPackage.ok()).toBe(true)
    expect(windowsPackage.headers()['content-disposition']).toContain('uam-onboarding-windows.zip')
    const files = unzipSync(new Uint8Array(await windowsPackage.body()))
    expect(Object.keys(files).sort()).toEqual(['Onboarding.Core.ps1', 'Start-UAM.cmd', 'UAM-Onboarding.ps1', 'seed-prompt.txt'])
    expect(strFromU8(files['seed-prompt.txt'])).toContain('read_seed_receipt')
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: issuer })
    await page.getByRole('button', { name: 'Copy server URL' }).press('Enter')
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(`${issuer}/mcp`)
    for (const shell of ['Windows PowerShell', 'macOS and Linux Terminal']) {
      const command = await page.getByRole('region', { name: shell }).innerText()
      expect(command).toContain(`${issuer}/mcp`)
      expect(command).toContain('codex mcp add uam --url')
      expect(command).toContain('claude mcp add --web uam')
      expect(command).not.toMatch(/[\r\n]/)
      await page.getByRole('button', { name: `Copy ${shell} command` }).press('Enter')
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(command)
    }
    const seeding = page.getByRole('region', { name: 'Seed and verify' })
    await seeding.getByRole('button', { name: 'Copy seed command' }).press('Enter')
    const seedCommand = await page.evaluate(() => navigator.clipboard.readText())
    expect(seedCommand).toMatch(/Seed run ID: [a-f0-9-]{36}/)
    expect(seedCommand).toContain('The intended space ID is')
    expect(seedCommand).toContain('read_seed_receipt')
    expect(seedCommand).not.toContain('{{RUN_ID}}')
    const verification = page.getByRole('region', { name: 'Verify your connection' })
    const prompt = await verification.getByRole('textbox', { name: 'Read-only test prompt' }).inputValue()
    await verification.getByRole('button', { name: 'Copy test prompt' }).press('Enter')
    await expect(verification.getByRole('status')).toHaveText('Copied')
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(prompt)
    await expect(verification.getByRole('link', { name: 'Import memories' })).toBeVisible()
    await expect(verification.getByRole('link', { name: 'Memory instructions' })).toBeVisible()
    await expectAccessiblePage(page, 390)
    await seeding.getByRole('link', { name: 'New command for another assistant' }).click()
    await seeding.getByRole('button', { name: 'Copy seed command' }).press('Enter')
    const nextSeed = await page.evaluate(() => navigator.clipboard.readText())
    expect(nextSeed).not.toEqual(seedCommand)
    await page.reload()
    await seeding.getByRole('button', { name: 'Copy seed command' }).press('Enter')
    expect(await page.evaluate(() => navigator.clipboard.readText())).toEqual(nextSeed)
    await page.setViewportSize({ width: 1440, height: 900 })
    await expectAccessiblePage(page, 1440)

    await page.goto(issuer)
    await expect(page.getByRole('heading', { name: 'Connect UAM' })).toBeVisible()
    await page.getByRole('link', { name: 'Open your vault' }).click()
    await expect(page).toHaveURL(new RegExp(`${issuer}/vault\\?space=`))
    await expect(page.getByRole('heading', { name: 'Personal', exact: true })).toBeVisible()
    await expect(page.getByRole('navigation', { name: 'File tree' })).toBeVisible()
    await expect(page.getByText('No notes here yet.', { exact: true })).toBeVisible()
    const project = await database.prepare(`
      SELECT s.title FROM spaces s JOIN vaults v ON v.id = s.vault_id WHERE v.owner_email = ?
    `).bind('browser@example.com').first()
    expect(project?.title).toBe('Personal')

    await page.getByLabel('Spaces and vault tools').click()
    await page.getByRole('link', { name: 'New memory space' }).click()
    await expectAccessiblePage(page, 1440)
    await page.getByLabel('Memory space name').fill('Workshop')
    await page.getByRole('button', { name: 'Create memory space' }).click()
    await expect(page.getByRole('heading', { name: 'Workshop', exact: true })).toBeVisible()
    await expect(page.getByText('No notes here yet.', { exact: true })).toBeVisible()
  } finally {
    await emulator.dispose()
  }
})
