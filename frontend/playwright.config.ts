import { defineConfig } from 'playwright/test'

// The mock backend in tests/ui/mockApi.ts intercepts every request to this
// base URL, so the Vite dev server never needs a real backend for ui:check.
process.env.VITE_API_URL = process.env.VITE_API_URL || 'http://127.0.0.1:8000'

export default defineConfig({
  testDir: process.env.UI_SHOTS ? './tests/shots' : './tests/ui',
  globalSetup: './tests/ui/globalSetup.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  use: {
    baseURL: 'http://localhost:5199/',
    viewport: { width: 1280, height: 800 },
    actionTimeout: 10_000,
  },
  outputDir: './tests/artifacts/results',
  webServer: {
    command: 'pnpm dev --port 5199 --strictPort',
    url: 'http://localhost:5199/',
    reuseExistingServer: false,
    timeout: 120_000,
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
})
