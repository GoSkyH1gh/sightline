import { test, expect } from 'playwright/test'

import { installMock, API, MODEL_OPTIONS } from './mockApi'

// Boot / first-run transitions that the instant-token mock usually hides.
// Note: page.route handlers here fulfill directly — route.continue() does not
// chain back into installMock's handlers.

const settingsBody = (onboarded: boolean) => JSON.stringify({
  ocr_default: true,
  auto_watch: true,
  search_hybrid_default: true,
  search_top_k: 300,
  near_dup_threshold: 0.98,
  batch_size: 200,
  model: 'clip-ViT-L-14',
  device: 'auto',
  onboarded,
  model_options: MODEL_OPTIONS,
  device_options: ['auto', 'directml', 'cpu'],
})

test('boot screen shows while the backend starts, then the app shell appears', async ({ page }) => {
  await installMock(page, { onboarded: true, bootDelay: 2500 })
  await page.goto('/')
  await expect(page.locator('.boot-screen')).toBeVisible()
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible({ timeout: 15_000 })
  await expect(page.locator('.boot-screen')).toHaveCount(0)
})

test('a settings failure on boot shows a retryable error and Try again recovers', async ({ page }) => {
  await installMock(page, { onboarded: true })
  let fail = true
  await page.route(`${API}/api/settings`, async (route) => {
    if (route.request().method() === 'GET') {
      if (fail) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'boom' }) })
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: settingsBody(true) })
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: settingsBody(true) })
  })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: "Couldn't load your settings" })).toBeVisible()
  const retry = page.getByRole('button', { name: 'Try again' })
  await expect(retry).toBeEnabled()
  fail = false
  await retry.evaluate((b) => (b as HTMLButtonElement).click()) // auto-retries re-render the button; click the node directly
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole('heading', { name: "Couldn't load your settings" })).toHaveCount(0)
})

test('onboarding with unreadable hardware shows the fallback note and still completes with a model choice', async ({ page }) => {
  let modelPosts = 0
  await installMock(page, { onboarded: false, hardwareFail: true })
  await page.route(`${API}/api/model`, async (route) => {
    modelPosts += 1
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ status: 'queued', job_id: 90, settings: JSON.parse(settingsBody(false)) }),
    })
  })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toBeVisible()
  // one focused screen: the primary action has focus, not <body>
  await expect(page.getByRole('button', { name: 'Choose folders to index' })).toBeFocused()
  await expect(page.getByText(/couldn't read this machine's hardware/i)).toBeVisible()
  await page.locator('input[type="radio"][value="clip-ViT-B-32"]').check()
  await page.getByRole('button', { name: 'Finish without indexing' }).click()
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toHaveCount(0)
  expect(modelPosts, 'changing the model during setup posts /api/model').toBe(1)
})

test('finishing setup without changing the model skips /api/model and marks onboarded', async ({ page }) => {
  let modelPosts = 0
  // hardwareFail too, so no recommended device/model differs from the saved ones
  await installMock(page, { onboarded: false, hardwareFail: true })
  await page.route(`${API}/api/model`, async (route) => {
    modelPosts += 1
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ status: 'queued', job_id: 90, settings: JSON.parse(settingsBody(false)) }),
    })
  })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toBeVisible()
  await page.getByRole('button', { name: 'Finish without indexing' }).click()
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible({ timeout: 15_000 })
  expect(modelPosts).toBe(0)
})


test('tauri boot: base URL is polled until the backend answers; no API request hits the default port', async ({ page }) => {
  await installMock(page, { onboarded: true, tauri: true, tauriBaseDelay: 1500, bootDelay: 2500 })
  let defaultHits = 0
  let tauriHits = 0
  page.on('request', (r) => {
    const u = r.url()
    if (u.includes(':8000/')) defaultHits += 1
    if (u.includes(':8899/')) tauriHits += 1
  })
  await page.goto('/')
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible({ timeout: 15_000 })
  expect(tauriHits, 'API requests went to the shell-provided base URL').toBeGreaterThan(0)
  expect(defaultHits, 'no request may go to the default :8000 port (the bearer token must not leak there)').toBe(0)
})


test('onboarding primary path: "Choose folders to index" saves model+device, marks onboarded, lands on Library with the folder input focused', async ({ page }) => {
  const modelPosts: unknown[] = []
  const settingsPuts: unknown[] = []
  let onboarded = false
  await installMock(page, { onboarded: false, hardwareFail: true })
  await page.route(`${API}/api/model`, async (route) => {
    modelPosts.push(JSON.parse(route.request().postData() || '{}'))
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ status: 'queued', job_id: 91, settings: JSON.parse(settingsBody(onboarded)) }),
    })
  })
  await page.route(`${API}/api/settings`, async (route) => {
    if (route.request().method() === 'PUT') {
      const body = JSON.parse(route.request().postData() || '{}')
      settingsPuts.push(body)
      if (body.settings?.onboarded) onboarded = true
      return route.fulfill({ status: 200, contentType: 'application/json', body: settingsBody(onboarded) })
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: settingsBody(onboarded) })
  })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toBeVisible()
  await page.locator('input[type="radio"][value="clip-ViT-B-32"]').check()
  await page.getByRole('button', { name: /^Run on/ }).click()
  await page.getByRole('option', { name: 'CPU', exact: true }).click()
  await page.getByRole('button', { name: 'Choose folders to index' }).click()
  // model + device were posted once, onboarded persisted, and browser mode lands
  // on Settings > Library with the folder input focused
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible({ timeout: 15_000 })
  expect(modelPosts).toEqual([{ model: 'clip-ViT-B-32', device: 'cpu' }])
  expect(settingsPuts.some((p) => (p as { settings?: { onboarded?: boolean } }).settings?.onboarded === true)).toBe(true)
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toHaveCount(0)
  await expect(page.getByLabel('Folder path')).toBeFocused()
})

test('onboarding finish failure keeps the setup screen and shows an error toast', async ({ page }) => {
  await installMock(page, { onboarded: false, hardwareFail: true })
  let fail = true
  let onboarded = false
  await page.route(`${API}/api/settings`, async (route) => {
    if (route.request().method() === 'PUT') {
      if (fail) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'boom' }) })
      }
      onboarded = true
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: settingsBody(onboarded) })
  })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toBeVisible()
  await page.getByRole('button', { name: 'Finish without indexing' }).click()
  await expect(page.getByText(/Could not save setup/i)).toBeVisible({ timeout: 10_000 })
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toBeVisible()
  // retry succeeds
  fail = false
  await page.getByRole('button', { name: 'Finish without indexing' }).click()
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible({ timeout: 15_000 })
})
