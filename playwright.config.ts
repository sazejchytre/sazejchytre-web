/**
 * Browser tests of the public site (`pnpm test:e2e`). They need a running app
 * on a disposable local database and are not part of `pnpm test` or CI:
 * SC-011 wires them in.
 *
 * The app must be on this computer. Chrome is the installed one; nothing is
 * downloaded.
 */
import { defineConfig } from '@playwright/test'

const baseURL = process.env.E2E_BASE_URL

if (!baseURL) {
  throw new Error('Set E2E_BASE_URL, e.g. http://127.0.0.1:3000')
}

if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(baseURL).hostname)) {
  throw new Error('E2E_BASE_URL must point at this computer.')
}

export default defineConfig({
  testDir: 'e2e',
  forbidOnly: true,
  retries: 0,
  workers: 1,
  reporter: 'list',
  use: { baseURL, channel: 'chrome', locale: 'cs-CZ' },
})
