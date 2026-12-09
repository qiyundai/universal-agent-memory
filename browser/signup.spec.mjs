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

async function expectSeedActionsToFit(copy, next, { allowWrap }) {
  const [copyBox, nextBox] = await Promise.all([copy.boundingBox(), next.boundingBox()])
  expect(copyBox).not.toBeNull()
  expect(nextBox).not.toBeNull()
  if (allowWrap && nextBox.y >= copyBox.y + copyBox.height) return
  expect(nextBox.x).toBeGreaterThanOrEqual(copyBox.x + copyBox.width)
  const copyCenter = copyBox.y + copyBox.height / 2
  const nextCenter = nextBox.y + nextBox.height / 2
  expect(Math.abs(copyCenter - nextCenter)).toBeLessThanOrEqual(1)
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
      bindings: { UAM_SIGNUP_LIMIT: '1', OAUTH_ISSUER: issuer, UAM_TEAMS: 'enabled',
        UAM_TEAM_STAFF: 'browser@example.com,invitee@example.com' },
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
    await expect(page.getByRole('heading', { name: 'Connect an assistant' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Seed and verify' })).toBeVisible()
    const connecting = page.getByRole('region', { name: 'Connect an assistant' })
    const windowsDownload = connecting.getByRole('link', { name: 'Download Windows wizard' })
    const guidedSetup = connecting.locator('summary').filter({ hasText: /^Guided setup with ChatGPT or Claude$/ })
    const guidedPrompt = connecting.getByLabel('Guided setup prompt', { exact: true })
    const seeding = page.getByRole('region', { name: 'Seed and verify' })
    const copySeed = seeding.getByRole('button', { name: 'Copy seed command' })
    const nextCommand = seeding.getByRole('link', { name: 'New command for another assistant' })
    await expect(windowsDownload).toBeVisible()
    await expect(guidedSetup).toBeVisible()
    await expect(guidedPrompt).toBeHidden()
    await expect(copySeed).toBeVisible()
    await expect(nextCommand).toBeVisible()
    await expect(page.getByLabel('MCP server URL')).toBeHidden()
    await expect(page.getByLabel('Read-only test prompt')).toBeHidden()
    await expectSeedActionsToFit(copySeed, nextCommand, { allowWrap: true })
    await expectAccessiblePage(page, 390)

    const packageUrl = await windowsDownload.getAttribute('href')
    const windowsPackage = await context.request.get(new URL(packageUrl, issuer).href)
    expect(windowsPackage.ok()).toBe(true)
    expect(windowsPackage.headers()['content-disposition']).toContain('uam-onboarding-windows.zip')
    const files = unzipSync(new Uint8Array(await windowsPackage.body()))
    expect(Object.keys(files).sort()).toEqual(['Onboarding.Core.ps1', 'Start-UAM.cmd', 'UAM-Onboarding.ps1', 'seed-prompt.txt'])
    expect(strFromU8(files['seed-prompt.txt'])).toContain('read_seed_receipt')
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: issuer })

    await guidedSetup.press('Enter')
    await expect(guidedPrompt).toBeVisible()
    await expect(connecting.getByRole('link', { name: 'Open ChatGPT', exact: true })).toHaveAttribute('href', 'https://chatgpt.com/')
    await expect(connecting.getByRole('link', { name: 'Open Claude', exact: true })).toHaveAttribute('href', 'https://claude.ai/new')
    const vaultPath = await page.getByRole('link', { name: 'Open your vault' }).getAttribute('href')
    const selectedSpace = new URL(vaultPath, issuer).searchParams.get('space')
    expect(selectedSpace).toBeTruthy()
    const setupInstructions = await guidedPrompt.inputValue()
    expect(setupInstructions).toContain(`${issuer}/mcp`)
    const connectLink = setupInstructions.match(/`(https?:\/\/[^`\s]+\/vault\?[^`\s]+)`/)?.[1]
    expect(connectLink).toBeTruthy()
    const scopedConnect = new URL(connectLink)
    expect(scopedConnect.origin).toBe(issuer)
    expect(scopedConnect.pathname).toBe('/vault')
    expect(scopedConnect.searchParams.get('view')).toBe('connect')
    expect(scopedConnect.searchParams.get('space')).toBe(selectedSpace)
    expect(setupInstructions.replace(connectLink, '')).toContain(selectedSpace)
    expect(setupInstructions).toMatch(/sign[ -]in/i)
    expect(setupInstructions).toMatch(/authoriz|approv|grant/i)
    expect(setupInstructions).toMatch(/seed/i)
    await connecting.getByRole('button', { name: 'Copy guided setup prompt' }).press('Enter')
    await expect.poll(async () => (await page.evaluate(() => navigator.clipboard.readText())).replaceAll('\r\n', '\n')).toBe(setupInstructions)
    await expectAccessiblePage(page, 390)
    await guidedSetup.press('Enter')
    await expect(guidedPrompt).toBeHidden()

    const manualSetup = page.locator('summary').filter({ hasText: /^Manual setup$/ })
    const keySetup = page.getByRole('link', { name: 'Set up with an agent key', exact: true })
    await manualSetup.press('Enter')
    await expect(keySetup).toBeVisible()
    await expect(keySetup).toHaveAttribute('href', `/vault?space=${selectedSpace}&view=connections#create-agent-key`)
    await expect(page.getByLabel('MCP server URL')).toBeVisible()
    await expect(page.getByLabel('MCP server URL')).toHaveValue(`${issuer}/mcp`)
    await page.getByRole('button', { name: 'Copy server URL' }).press('Enter')
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(`${issuer}/mcp`)

    const chatgptSummary = page.locator('summary').filter({ hasText: /^ChatGPT$/ })
    await chatgptSummary.press('Enter')
    const chatgptSteps = chatgptSummary.locator('..').getByRole('listitem')
    await expect(chatgptSteps.first()).toContainText('custom MCP access')
    await expect(chatgptSteps.last()).toContainText('approve access')
    await expect(page.getByRole('link', { name: 'Open ChatGPT Plugins' })).toHaveAttribute('href', 'https://chatgpt.com/plugins')
    await page.locator('summary').filter({ hasText: /^Claude$/ }).press('Enter')
    await expect(page.getByRole('link', { name: 'Open Claude Connectors' })).toHaveAttribute('href', /^https:\/\/claude\.ai\/customize\/connectors\b/)
    const codexSummary = page.locator('summary').filter({ hasText: /^Codex$/ })
    await codexSummary.press('Enter')
    await expect(codexSummary.locator('..').getByText('codex mcp login uam')).toBeVisible()
    await page.locator('summary').filter({ hasText: /^Terminal commands$/ }).press('Enter')
    for (const shell of ['Windows PowerShell', 'macOS and Linux Terminal']) {
      const command = await page.getByRole('region', { name: shell }).innerText()
      expect(command).toContain(`${issuer}/mcp`)
      expect(command).toContain('codex mcp add uam --url')
      expect(command).toContain('claude mcp add --web uam')
      expect(command).not.toMatch(/[\r\n]/)
      await page.getByRole('button', { name: `Copy ${shell} command` }).press('Enter')
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(command)
    }
    await copySeed.press('Enter')
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toMatch(/Seed run ID: [a-f0-9-]{36}/)
    const seedCommand = await page.evaluate(() => navigator.clipboard.readText())
    expect(seedCommand).toContain('The intended space ID is')
    expect(seedCommand).toContain('read_seed_receipt')
    expect(seedCommand).not.toContain('{{RUN_ID}}')
    const verificationSummary = page.locator('summary').filter({ hasText: /^Read-only check and import$/ })
    await verificationSummary.press('Enter')
    const verification = verificationSummary.locator('..')
    const testPrompt = verification.getByRole('textbox', { name: 'Read-only test prompt' })
    await expect(testPrompt).toBeVisible()
    const prompt = await testPrompt.inputValue()
    await verification.getByRole('button', { name: 'Copy test prompt' }).press('Enter')
    await expect(verification.getByRole('status')).toHaveText('Copied')
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(prompt)
    await expect(verification.getByRole('link', { name: 'Import memories' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Memory instructions' })).toHaveCount(0)
    await expectAccessiblePage(page, 390)
    await nextCommand.click()
    await copySeed.press('Enter')
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toMatch(/Seed run ID: [a-f0-9-]{36}/)
    const nextSeed = await page.evaluate(() => navigator.clipboard.readText())
    expect(nextSeed.match(/Seed run ID: ([a-f0-9-]{36})/)[1]).not.toEqual(seedCommand.match(/Seed run ID: ([a-f0-9-]{36})/)[1])
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.reload()
    await expect(guidedSetup).toBeVisible()
    await expect(guidedPrompt).toBeHidden()
    await expect(copySeed).toBeVisible()
    await expectSeedActionsToFit(copySeed, nextCommand, { allowWrap: false })
    await page.evaluate(() => navigator.clipboard.writeText(''))
    await copySeed.press('Enter')
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toEqual(nextSeed)
    await expectAccessiblePage(page, 1440)

    await manualSetup.press('Enter')
    await keySetup.press('Enter')
    await expect(page).toHaveURL(`${issuer}/vault?space=${selectedSpace}&view=connections#create-agent-key`)
    await expect(page.getByRole('heading', { name: 'Create an agent key' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Connect with OAuth' })).toHaveAttribute('href', `/vault?space=${selectedSpace}&view=connect`)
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

    await page.setViewportSize({ width: 320, height: 800 })
    await page.getByLabel('Spaces and vault tools').press('Enter')
    await page.getByRole('link', { name: 'Teams', exact: true }).press('Enter')
    await page.getByLabel('Team name').fill('Fieldwork')
    await page.getByRole('button', { name: 'Create team' }).press('Enter')
    await expect(page.getByRole('heading', { name: 'Fieldwork', exact: true })).toBeVisible()
    await page.getByLabel('Email address').fill('invitee@example.com')
    await page.getByRole('button', { name: 'Create invitation' }).press('Enter')
    await expect(page.getByLabel('Invitation link')).toHaveValue(/\/vault\/teams\?invite=[a-f0-9]{64}$/)
    await expectAccessiblePage(page, 320)
    await page.setViewportSize({ width: 1440, height: 900 })
    await expectAccessiblePage(page, 1440)
  } finally {
    await emulator.dispose()
  }
})
