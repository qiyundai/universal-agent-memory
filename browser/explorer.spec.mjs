import { readdir, readFile } from 'node:fs/promises'
import { AxeBuilder } from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { unzipSync, strFromU8, strToU8, zipSync } from 'fflate'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { memoryBundle } from '../scripts/bundle.mjs'
import { fixtureSql, makeFixture } from '../scripts/fixture.mjs'

const fixture = makeFixture()
let emulator
let base
let browserClientNumber = 0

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
      r2Buckets: ['PORTABILITY_BUCKET'],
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

test.beforeEach(async ({ context }) => {
  browserClientNumber += 1
  await context.setExtraHTTPHeaders({ 'CF-Connecting-IP': `2001:db8::${browserClientNumber.toString(16)}` })
})

async function ownerLogin(page, token = fixture.clients.owner.token, spaceTitle = 'Harbor Sketch') {
  await page.goto(new URL('/vault', base).href)
  await page.getByLabel('Trial owner key').fill(token)
  await page.getByRole('button', { name: 'Open vault' }).click()
  await expect(page.getByRole('heading', { name: spaceTitle })).toBeVisible()
}

test('previews an Obsidian vault and opens its imported note and attachment', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await ownerLogin(page, fixture.clients.secondOwner.token, 'Second Account')
  await page.goto(new URL(`/vault?space=${fixture.otherSpace}&view=import`, base).href)
  await page.getByLabel('Source', { exact: true }).selectOption('obsidian')
  const buffer = Buffer.from(zipSync({
    'Workbench/Sketch.md': strToU8('# Portable sketch\n\n[[Reference|Open the reference]]\n\n![[fixture.png|Sketch image]]'),
    'Workbench/Reference.md': strToU8('# Portable reference\n\nReference content.'),
    'Workbench/fixture.png': strToU8('fictional media'),
  }))
  await page.getByLabel('ZIP archive', { exact: true }).setInputFiles({ name: 'vault.zip', mimeType: 'application/zip', buffer })
  await page.getByRole('button', { name: 'Preview import', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Review import' })).toBeVisible()
  await expect(page.getByRole('checkbox', { name: 'Portable sketch' })).toBeChecked()
  const accessibility = await new AxeBuilder({ page }).include('main').analyze()
  expect(accessibility.violations.map(({ id }) => id)).toEqual([])
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  await page.getByRole('button', { name: 'Import selected notes' }).click()
  await page.getByRole('main').getByRole('link', { name: 'Portable sketch' }).click()
  await expect(page.locator('.note-heading').getByRole('heading', { name: 'Portable sketch' })).toBeVisible()
  const attachment = await page.getByRole('link', { name: 'Sketch image' }).getAttribute('href')
  const download = await page.request.get(new URL(attachment, base).href)
  expect(download.status()).toBe(200)
  expect(await download.text()).toBe('fictional media')
  await page.getByRole('link', { name: 'Open the reference' }).click()
  await expect(page.locator('.note-heading').getByRole('heading', { name: 'Portable reference' })).toBeVisible()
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

test('opts into the graph map, follows directional links, and returns to the note', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await ownerLogin(page)
  await page.getByRole('main').getByRole('link', { name: /Harbor Sketch state/ }).click()
  const graph = page.locator('[data-graph-map]')
  const vaultNoteUrl = page.url()
  await expect(graph).toHaveCount(0)
  await page.getByLabel('Spaces and vault tools').click()
  await page.getByRole('link', { name: 'Graph map (experimental)', exact: true }).click()

  const note = graph.locator('[data-graph-inspector]')
  const state = note.getByRole('heading', { name: 'Harbor Sketch state', exact: true })
  const glow = note.getByRole('heading', { name: 'Glow test notes', exact: true })
  const backStep = graph.getByRole('button', { name: 'Back a step', exact: true })
  await expect(graph).toHaveAttribute('data-graph-ready', /.*/)
  await expect(state).toBeVisible()
  await expect(backStep).toBeHidden()
  await expect(note.getByText(/The lighthouse display is in planning/)).toBeVisible()
  const stateUrl = page.url()
  const sceneSession = await page.evaluate(() => {
    window.graphTestSession = crypto.randomUUID()
    return window.graphTestSession
  })

  const incoming = graph.locator('[data-direction="incoming"] [data-graph-travel]').filter({ hasText: 'Glow test notes' })
  await expect(incoming).toBeInViewport()
  const accessibility = await new AxeBuilder({ page }).include('[data-graph-map]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze()
  expect(accessibility.violations.map(({ id, nodes }) => [id, nodes.map(({ target }) => target)])).toEqual([])
  await incoming.press('Enter')
  await expect(glow).toBeVisible()
  await expect(page).toHaveURL(/view=graph/)
  const glowUrl = page.url()
  expect(glowUrl).not.toBe(stateUrl)
  expect(await page.evaluate(() => window.graphTestSession)).toBe(sceneSession)
  await expect(note.getByText(/Check the project state before running the test/)).toBeVisible()
  await expect(graph.locator('[data-direction="outgoing"] [data-graph-travel]').filter({ hasText: 'Harbor Sketch state' })).toBeVisible()

  await page.goBack()
  await expect(page).toHaveURL(stateUrl)
  await expect(state).toBeVisible()
  expect(await page.evaluate(() => window.graphTestSession)).toBe(sceneSession)

  await page.goForward()
  await expect(page).toHaveURL(glowUrl)
  await expect(glow).toBeVisible()
  await note.getByRole('link', { name: 'project state', exact: true }).click()
  await expect(page).toHaveURL(stateUrl)
  await expect(state).toBeVisible()
  expect(await page.evaluate(() => window.graphTestSession)).toBe(sceneSession)

  await backStep.click()
  await expect(page).toHaveURL(glowUrl)
  await expect(glow).toBeVisible()
  expect(await page.evaluate(() => window.graphTestSession)).toBe(sceneSession)
  await backStep.click()
  await expect(page).toHaveURL(stateUrl)
  await expect(state).toBeVisible()
  await expect(backStep).toBeHidden()

  await graph.getByRole('link', { name: 'Open in vault', exact: true }).click()
  await expect(page).toHaveURL(vaultNoteUrl)
  await expect(graph).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Harbor Sketch state', exact: true })).toBeVisible()
})

test('keeps graph history synchronized when a Back request is still loading', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await ownerLogin(page)
  const stateUrl = new URL(`/vault?space=${fixture.space}&view=graph&record=${fixture.stateId}`, base).href
  await page.goto(stateUrl)
  const graph = page.locator('[data-graph-map]')
  const nodes = graph.getByRole('list', { name: 'Notes on map' })
  const inspector = graph.locator('[data-graph-inspector]')
  const state = nodes.getByRole('link', { name: 'Harbor Sketch state', exact: true })
  const glow = nodes.getByRole('link', { name: 'Glow test notes', exact: true })
  const stateHeading = inspector.getByRole('heading', { name: 'Harbor Sketch state', exact: true })
  const glowHeading = inspector.getByRole('heading', { name: 'Glow test notes', exact: true })
  await expect(graph).toHaveAttribute('data-graph-ready', /.*/)
  await glow.press('Enter')
  await expect(glowHeading).toBeVisible()
  const glowUrl = page.url()

  let hold
  let release
  await page.route((url) => url.href === stateUrl, async (route) => {
    await hold
    await route.continue().catch(() => {})
  })
  async function startBack() {
    hold = new Promise((resolve) => { release = resolve })
    const request = page.waitForRequest((request) => request.url() === stateUrl)
    await page.goBack()
    await request
  }

  try {
    await startBack()
    await state.press('Enter')
    release()
    await expect(stateHeading).toBeVisible()
    await expect(graph.getByRole('button', { name: 'Back a step', exact: true })).toBeHidden()

    await page.goForward()
    await expect(glowHeading).toBeVisible()
    await startBack()
    await glow.press('Enter')
    await expect(page).toHaveURL(glowUrl)
    await expect(glowHeading).toBeVisible()
    release()
    await page.goBack()
    await expect(page).toHaveURL(stateUrl)
    await expect(stateHeading).toBeVisible()
  } finally {
    release?.()
  }
})

test('inspects real connections, drags notes, and searches without replacing the map', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await ownerLogin(page)
  await page.getByLabel('Spaces and vault tools').click()
  await page.getByRole('link', { name: 'Graph map (experimental)', exact: true }).click()
  const graph = page.locator('[data-graph-map]')
  const nodes = graph.getByRole('list', { name: 'Notes on map' })
  const state = nodes.getByRole('link', { name: 'Harbor Sketch state', exact: true })
  const glow = nodes.getByRole('link', { name: 'Glow test notes', exact: true })
  const canvas = graph.locator('[data-graph-canvas]')
  const canvasHandle = await canvas.elementHandle()
  await expect(state).toBeInViewport()
  await expect(glow).toBeInViewport()
  const center = ({ x, y, width, height }) => ({ x: x + width / 2, y: y + height / 2 })
  const a = center(await state.boundingBox())
  const b = center(await glow.boundingBox())
  await page.mouse.click((a.x + b.x) / 2, (a.y + b.y) / 2)
  const connection = graph.locator('[data-graph-edge-inspector]')
  await expect(connection.getByRole('heading', { name: 'Connection' })).toBeVisible()
  await expect(connection.getByText('Glow test notes → Harbor Sketch state', { exact: true })).toBeVisible()
  await connection.getByRole('button', { name: 'Close connection' }).click()

  const start = center(await glow.boundingBox())
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  await page.mouse.move(start.x + 55, start.y - 45, { steps: 5 })
  await page.mouse.up()
  await expect.poll(async () => center(await glow.boundingBox()).x).toBeGreaterThan(start.x + 40)
  await expect(graph.getByRole('heading', { name: 'Explore notes' })).toBeVisible()

  const search = graph.getByRole('search', { name: 'Find notes on map' })
  await search.getByRole('searchbox', { name: 'Note title or path' }).fill('glow-test.md')
  await search.getByRole('button', { name: 'Find' }).click()
  await expect(state).toHaveCount(0)
  await expect(glow).toBeInViewport()
  expect(await canvas.evaluate((element, original) => element === original, canvasHandle)).toBe(true)
  await page.goBack()
  await expect(state).toBeVisible()
  await graph.getByText('Browse links', { exact: true }).click()
  await graph.getByLabel('Link to inspect').selectOption({ index: 1 })
  await expect(connection.getByRole('heading', { name: 'Connection' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(connection).toBeHidden()
  await expect(graph.getByLabel('Link to inspect')).toBeFocused()
})

test('orbits the same graph in 3D and restores its flat layout', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await ownerLogin(page)
  await page.goto(new URL(`/vault?space=${fixture.space}&view=graph&record=${fixture.stateId}`, base).href)
  const graph = page.locator('[data-graph-map]')
  const viewport = graph.locator('[data-graph-viewport]')
  const toggle = viewport.getByRole('button', { name: '3D view', exact: true })
  const canvas = viewport.locator('[data-graph-canvas]')
  const glow = viewport.getByRole('link', { name: 'Glow test notes', exact: true })
  const heading = graph.locator('[data-graph-inspector]').getByRole('heading', { name: 'Glow test notes', exact: true })
  const positions = () => viewport.locator('[data-graph-node]').evaluateAll((nodes) => Object.fromEntries(
    nodes.map((node) => [node.dataset.graphNode, ['--node-x', '--node-y'].map((axis) => node.style.getPropertyValue(axis))]),
  ))
  const gridOpacity = () => viewport.evaluate((stage) => getComputedStyle(stage, '::before').opacity)
  await expect(graph).toHaveAttribute('data-graph-ready', /.*/)
  await expect(graph).toHaveAttribute('data-graph-dimension', '2d')
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  await expect.poll(gridOpacity).toBe('1')
  await expect.poll(async () => (await positions())[fixture.stateId]?.every((axis) => axis.endsWith('px'))).toBe(true)
  const flat = await positions()
  const canvasHandle = await canvas.elementHandle()
  const glowHandle = await glow.elementHandle()
  await viewport.evaluate((stage) => {
    window.graphMorphCount = 0
    new MutationObserver((entries) => { window.graphMorphCount += entries.length })
      .observe(stage, { attributes: true, attributeFilter: ['data-graph-morphing'] })
  })

  await toggle.click()
  await expect(graph).toHaveAttribute('data-graph-dimension', '3d')
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => page.evaluate(() => window.graphMorphCount)).toBeGreaterThan(0)
  await expect(viewport).not.toHaveAttribute('data-graph-morphing', /.*/)
  await expect.poll(positions).not.toEqual(flat)
  await expect.poll(gridOpacity).toBe('0')
  expect(await glow.evaluate((element, original) => element === original, glowHandle)).toBe(true)
  const depth = await positions()
  const stacking = await viewport.evaluate((stage) => {
    const order = (node) => node.style.getPropertyValue('--node-depth-order')
    const nodes = [...stage.querySelectorAll('[data-graph-node]')].sort((a, b) => Number(order(a)) - Number(order(b)))
    const rear = nodes[0]
    const front = nodes.at(-1)
    const rearLink = rear.querySelector('a')
    const axes = ['--node-x', '--node-y']
    const original = axes.map((axis) => rear.style.getPropertyValue(axis))
    rearLink.focus({ preventScroll: true })
    try {
      for (const axis of axes) rear.style.setProperty(axis, front.style.getPropertyValue(axis))
      const { x, y, width, height } = front.querySelector('.graph-node-dot').getBoundingClientRect()
      const hit = document.elementFromPoint(x + width / 2, y + height / 2)?.closest('[data-graph-node]')
      return { assigned: nodes.map(order), painted: nodes.map((node) => getComputedStyle(node).zIndex),
        front: front.dataset.graphNode, hit: hit?.dataset.graphNode }
    } finally {
      axes.forEach((axis, index) => rear.style.setProperty(axis, original[index]))
      rearLink.blur()
    }
  })
  expect(stacking.assigned).toEqual(stacking.assigned.map((_, index) => String(index + 1)))
  expect(stacking.painted).toEqual(stacking.assigned)
  expect(stacking.hit).toBe(stacking.front)

  const bounds = await canvas.boundingBox()
  const start = { x: bounds.x + 35, y: bounds.y + 40 }
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  await page.mouse.move(start.x + 80, start.y + 40, { steps: 5 })
  await page.mouse.up()
  await expect.poll(positions).not.toEqual(depth)
  await glow.click()
  await expect(heading).toBeVisible()
  await expect(graph).toHaveAttribute('data-graph-dimension', '3d')

  await toggle.click()
  await expect(graph).toHaveAttribute('data-graph-dimension', '2d')
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  await expect.poll(positions).toEqual(flat)
  await expect.poll(gridOpacity).toBe('1')
  await expect(heading).toBeVisible()
  await expect.poll(() => glow.evaluate((link) => getComputedStyle(link.closest('[data-graph-node]')).zIndex)).toBe('100')
  expect(await canvas.evaluate((element, original) => element === original, canvasHandle)).toBe(true)

  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.evaluate(() => { window.graphMorphCount = 0 })
  await toggle.press('Enter')
  await expect(graph).toHaveAttribute('data-graph-dimension', '3d')
  await expect.poll(positions).not.toEqual(flat)
  await expect.poll(gridOpacity).toBe('0')
  expect(await page.evaluate(() => window.graphMorphCount)).toBe(0)
})

test('sizes graph dots by connections and note length with reduced motion', async ({ page }) => {
  const database = await emulator.getD1Database('DB')
  const insert = database.prepare(`
    INSERT INTO records (id, space_id, path, title, type, status, markdown, sources,
                         revision, created_at, updated_at, writer_id, linked_paths)
    VALUES (?, ?, ?, ?, 'note', 'active', ?, '[]', 1, ?, ?, ?, ?)
  `)
  const notes = [
    { path: 'hub.md', title: 'Network hub', body: 'Quick note.', links: ['brief.md', 'detailed.md', 'checklist.md'] },
    { path: 'brief.md', title: 'Brief note', body: 'Quick note.', links: ['hub.md'] },
    { path: 'detailed.md', title: 'Detailed note', body: 'Fictional observation about the harbor route. '.repeat(60), links: [] },
    { path: 'checklist.md', title: 'Checklist', body: 'Check the rail.', links: [] },
  ]
  await database.batch(notes.map(({ path, title, body, links }) => {
    const markdown = [body, ...links.map((target) => `[Connection](${target})`)].join('\n\n')
    return insert.bind(crypto.randomUUID(), fixture.otherSpace, path, title, markdown,
      fixture.now, fixture.now, fixture.clients.secondOwner.id, JSON.stringify(links))
  }))

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await ownerLogin(page, fixture.clients.secondOwner.token, 'Second Account')
  await page.goto(new URL(`/vault?space=${fixture.otherSpace}&view=graph`, base).href)
  const graph = page.locator('[data-graph-map]')
  await expect(graph).toHaveAttribute('data-graph-ready', /.*/)

  const nodes = graph.getByRole('list', { name: 'Notes on map' })
  const diameter = async (name) => (await nodes.getByRole('link', { name, exact: true })
    .locator('.graph-node-dot').boundingBox()).width
  await expect.poll(async () => await diameter('Network hub') - await diameter('Brief note')).toBeGreaterThan(1)
  await expect.poll(async () => await diameter('Detailed note') - await diameter('Brief note')).toBeGreaterThan(1)

  await nodes.getByRole('link', { name: 'Network hub', exact: true }).press('Enter')
  await expect(graph.locator('[data-graph-inspector]').getByRole('heading', { name: 'Network hub', exact: true })).toBeFocused()
  await graph.getByText('Browse links', { exact: true }).click()
  const picker = graph.getByLabel('Link to inspect')
  const reciprocal = picker.locator('option').filter({ hasText: /Network hub.*Brief note|Brief note.*Network hub/ })
  await picker.selectOption({ label: await reciprocal.textContent() })
  const connection = graph.locator('[data-graph-edge-inspector]')
  await expect(connection.getByText('Network hub → Brief note', { exact: true })).toBeVisible()
  await expect(connection.getByText('Brief note → Network hub', { exact: true })).toBeVisible()
})

test.describe('graph map touch controls', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, reducedMotion: 'reduce' })

  test('follows a graph link with reduced motion and keeps controls within the viewport', async ({ page }) => {
    await ownerLogin(page)
    await page.goto(new URL(`/vault?space=${fixture.space}&view=graph&record=${fixture.stateId}`, base).href)
    const graph = page.locator('[data-graph-map]')
    const note = graph.locator('[data-graph-inspector]')
    await expect(graph).toHaveAttribute('data-graph-ready', /.*/)
    await expect(graph.locator('[data-graph-control="left"]')).toBeInViewport()
    await graph.locator('[data-graph-control="zoom-in"]').tap()
    await graph.locator('[data-graph-control="fit"]').tap()
    await graph.locator('[data-direction="incoming"] [data-graph-travel]').filter({ hasText: 'Glow test notes' }).tap()
    await expect(note.getByRole('heading', { name: 'Glow test notes', exact: true })).toBeInViewport()
    const state = graph.locator('[data-direction="outgoing"] [data-graph-travel]').filter({ hasText: 'Harbor Sketch state' })
    await expect(state).toBeInViewport()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)

    await page.setViewportSize({ width: 390, height: 620 })
    await state.press('Enter')
    const heading = note.getByRole('heading', { name: 'Harbor Sketch state', exact: true })
    await expect(heading).toBeFocused()
    await expect(heading).toBeInViewport()
  })
})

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
  await page.getByRole('form', { name: 'Export options' }).getByRole('checkbox', { name: 'Include revision history' }).check()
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
