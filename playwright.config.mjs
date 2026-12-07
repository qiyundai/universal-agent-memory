import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './browser',
  workers: 1,
  reporter: 'list',
  use: { browserName: 'chromium', channel: 'chrome' },
  expect: { toHaveScreenshot: { animations: 'disabled' } },
})
