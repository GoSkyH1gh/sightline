import { test, expect } from 'playwright/test'

import { installMock, API, MODEL_OPTIONS } from './mockApi'


// Boot / first-run transitions that the instant-token mock usually hides.
// Note: page.route handlers here fulfill directly — route.continue() does not
// chain back into installMock's handlers.

const settingsBody = (onboarded: boolean, model = 'clip-ViT-L-14') => JSON.stringify({
  ocr_default: true,
  auto_watch: true,
  search_hybrid_default: true,
  search_top_k: 300,
  near_dup_threshold: 0.98,
  batch_size: 200,
  model,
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

test('setup accordion progresses model -> ocr -> folders; finish saves the choices and indexes the folders', async ({ page }) => {
  const modelPosts: unknown[] = []
  const settingsPuts: unknown[] = []
  const indexPosts: unknown[] = []
  const saved = { onboarded: false }
  await installMock(page, { onboarded: false, hardwareFail: true, noModel: true })
  await page.route(`${API}/api/model`, async (route) => {
    modelPosts.push(JSON.parse(route.request().postData() || '{}'))
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ status: 'queued', job_id: 91, settings: JSON.parse(settingsBody(saved.onboarded, '')) }),
    })
  })
  await page.route(`${API}/api/settings`, async (route) => {
    if (route.request().method() === 'PUT') {
      const body = JSON.parse(route.request().postData() || '{}')
      settingsPuts.push(body)
      if (body.settings?.onboarded) saved.onboarded = true
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: settingsBody(saved.onboarded, '') })
  })
  await page.route(`${API}/index`, async (route) => {
    indexPosts.push(JSON.parse(route.request().postData() || '{}'))
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'queued', job_id: 92 }) })
  })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toBeVisible()
  // the card itself takes focus on mount — no stray ring on a random control
  await expect(page.locator('.onboard-card')).toBeFocused()
  await expect(page.locator('#setup-model-header')).not.toBeFocused()
  // unreadable hardware still shows the fallback note
  await expect(page.getByText(/couldn't read this machine's hardware/i)).toBeVisible()
  const finish = page.getByRole('button', { name: 'Finish setup' })
  await expect(finish).toBeDisabled()
  // choosing a model does not yank the screen away; Next moves on
  await page.locator('input[type="radio"][value="clip-ViT-B-16"]').check()
  await expect(page.locator('#setup-model-header')).toHaveAttribute('aria-expanded', 'true')
  await page.locator('.setup-section.open .setup-next .btn').click()
  await expect(page.locator('#setup-model-header')).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('#setup-model-header .setup-summary')).toHaveText('Balanced · ~630 MB')
  await expect(page.locator('#setup-ocr-header')).toHaveAttribute('aria-expanded', 'true')
  // the ocr section quotes the per-image cost the backend measured on this machine
  await expect(page.getByText(/measured on this machine/i)).toBeVisible()
  // flipping the ocr toggle does not auto-advance either (the switch input
  // itself is visually hidden; click its label)
  await page.locator('.setup-ocr-head').click()
  await expect(page.locator('#setup-ocr-header')).toHaveAttribute('aria-expanded', 'true')
  await page.locator('.setup-section.open .setup-next .btn').click()
  await expect(page.locator('#setup-ocr-header')).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('#setup-ocr-header .setup-summary')).toHaveText('Off')
  await expect(page.locator('#setup-folders-header')).toHaveAttribute('aria-expanded', 'true')
  // only one section open at a time: going back to the model section closes folders
  await page.locator('#setup-model-header').click()
  await expect(page.locator('#setup-model-header')).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('#setup-folders-header')).toHaveAttribute('aria-expanded', 'false')
  await page.locator('#setup-folders-header').click()
  // add a folder by typing, then finish
  await page.getByLabel('Folder path').fill('/photos/summer')
  await page.getByRole('button', { name: 'Add folder', exact: true }).click()
  await expect(page.getByText('/photos/summer')).toBeVisible()
  await expect(finish).toBeEnabled()
  await finish.click()
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toHaveCount(0)
  expect(modelPosts).toEqual([{ model: 'clip-ViT-B-16', device: 'auto' }])
  expect(settingsPuts).toEqual([{ settings: { onboarded: true, ocr_default: false } }])
  expect(indexPosts).toEqual([{ folder_path: '/photos/summer', ocr: false }])
})

test('ocr estimate shows a skeleton while measuring, then the measured value', async ({ page }) => {
  await installMock(page, { onboarded: false, noModel: true, hardwareFail: true, ocrEstimateDelay: 900 })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toBeVisible()
  await page.locator('.setup-section.open .setup-next .btn').click()
  await expect(page.locator('#setup-ocr-header')).toHaveAttribute('aria-expanded', 'true')
  // skeleton while the backend measures on this machine
  await expect(page.locator('.ocr-est-skeleton')).toBeVisible()
  await expect(page.getByText(/measured on this machine/i)).toBeVisible({ timeout: 10_000 })
  await expect(page.locator('.ocr-est-skeleton')).toHaveCount(0)
})

test('ocr estimate shows a plain error when the backend cannot measure', async ({ page }) => {
  await installMock(page, { onboarded: false, noModel: true, hardwareFail: true, ocrEstimateMs: null })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toBeVisible()
  await page.locator('.setup-section.open .setup-next .btn').click()
  await expect(page.getByText('Estimate could not be loaded.')).toBeVisible({ timeout: 10_000 })
})

test('setup card fits a short window: actions stay visible, only the sections scroll', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 620 })
  await installMock(page, { onboarded: false, noModel: true })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toBeVisible()
  // the action bar is visible without any scrolling, even with section 1 open
  await expect(page.getByRole('button', { name: 'Finish setup' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Skip setup' })).toBeVisible()
  const noPageScroll = await page.evaluate(() => {
    const el = document.querySelector('.onboard-full') as HTMLElement | null
    return !!el && el.scrollHeight <= el.clientHeight + 1
  })
  expect(noPageScroll, 'page fits without scrolling at 620px height').toBe(true)
  const sectionsScroll = await page.locator('.setup-sections').evaluate((el) => el.scrollHeight > el.clientHeight)
  expect(sectionsScroll, 'the sections list scrolls inside the capped card').toBe(true)
})

test('skip setup installs no model, queues no indexing, and lands on the no-model empty state', async ({ page }) => {
  let modelPosts = 0
  let indexPosts = 0
  const settingsPuts: unknown[] = []
  const saved = { onboarded: false }
  await installMock(page, { onboarded: false, noModel: true, empty: true, hardwareFail: true })
  await page.route(`${API}/api/model`, async (route) => {
    modelPosts += 1
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'queued', job_id: 90, settings: JSON.parse(settingsBody(false, '')) }) })
  })
  await page.route(`${API}/index`, async (route) => {
    indexPosts += 1
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'queued', job_id: 93 }) })
  })
  await page.route(`${API}/api/settings`, async (route) => {
    if (route.request().method() === 'PUT') {
      const body = JSON.parse(route.request().postData() || '{}')
      settingsPuts.push(body)
      if (body.settings?.onboarded) saved.onboarded = true
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: settingsBody(saved.onboarded, '') })
  })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toBeVisible()
  await page.getByRole('button', { name: 'Skip setup' }).click()
  // no model installed: the empty state says so and points at Settings
  await expect(page.getByRole('heading', { name: 'No search model yet' })).toBeVisible({ timeout: 15_000 })
  expect(modelPosts).toBe(0)
  expect(indexPosts).toBe(0)
  expect(settingsPuts).toEqual([{ settings: { onboarded: true } }])
  // nothing is indexed, so the search box stays disabled; the empty state
  // points at Settings, where a model can be picked
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeDisabled()
  await page.getByRole('button', { name: 'Choose a model' }).click()
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible()
})

test('setup finish failure keeps the setup screen and shows an error toast, retry recovers', async ({ page }) => {
  await installMock(page, { onboarded: false, noModel: true, empty: true, hardwareFail: true, settingsPutFail: 1 })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toBeVisible()
  await page.getByRole('button', { name: 'Skip setup' }).click()
  await expect(page.getByText(/Could not save setup/i)).toBeVisible({ timeout: 10_000 })
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toBeVisible()
  // retry succeeds
  await page.getByRole('button', { name: 'Skip setup' }).click()
  await expect(page.getByRole('heading', { name: 'No search model yet' })).toBeVisible({ timeout: 15_000 })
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

test('no model but a folder is registered: empty state sends the user to the Search quality tab, and adding a folder says nothing is indexing', async ({ page }) => {
  await installMock(page, { onboarded: true, empty: true, noModel: true, registeredFolders: ['/photos/summer'] })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'No search model yet' })).toBeVisible()
  await expect(page.getByText(/1 folder added, but indexing needs a model/)).toBeVisible()
  const box = page.getByRole('searchbox', { name: 'Search your files' })
  await expect(box).toBeDisabled()
  await expect(box).toHaveAttribute('placeholder', 'Choose a model in Settings first')
  await page.getByRole('button', { name: 'Choose a model' }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible()
  // lands on the Search quality (model) tab, not Library
  await expect(dialog.getByRole('button', { name: 'Search quality', exact: true })).toHaveAttribute('aria-current', 'page')
  await expect(dialog.getByText(/downloaded once from Hugging Face/i)).toBeVisible()
  // adding another folder without a model says so instead of "indexing started"
  await dialog.getByRole('button', { name: 'Library', exact: true }).click()
  await dialog.getByLabel('Folder path').fill('/photos/winter')
  await dialog.getByRole('button', { name: 'Index folder', exact: true }).click()
  await expect(page.getByText('Folder added. Choose a search model in Settings to start indexing it.')).toBeVisible({ timeout: 10_000 })
})

test('status pill shows a model download with byte progress, not "indexing"', async ({ page }) => {
  await installMock(page, { onboarded: true, modelJob: { phase: 'downloading', label: 'Highest quality', processed: 120_000_000, total: 1_700_000_000 } })
  await page.goto('/')
  const pill = page.locator('.index-status')
  await expect(pill).toBeVisible({ timeout: 15_000 })
  await expect(pill).toHaveText('Downloading model Highest quality: 120.0 MB of 1.7 GB')
})

test('status pill says Loading model while the model loads into memory', async ({ page }) => {
  await installMock(page, { onboarded: true, modelJob: { phase: 'loading-model' } })
  await page.goto('/')
  await expect(page.locator('.index-status')).toHaveText('Loading model', { timeout: 15_000 })
})

test('status pill shows queued jobs instead of sitting on Idle', async ({ page }) => {
  await installMock(page, { onboarded: true, modelJob: { status: 'pending' } })
  await page.goto('/')
  await expect(page.locator('.index-status')).toHaveText('1 job queued', { timeout: 15_000 })
})

test('setup in the desktop shell: Browse folders multi-picks and finish indexes each folder', async ({ page }) => {
  const backend = await installMock(page, {
    onboarded: false, noModel: true, empty: true, tauri: true,
    pickFoldersResult: ['C:\\photos\\a', 'C:\\photos\\b'],
  })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toBeVisible({ timeout: 15_000 })
  await page.locator('input[type="radio"][value="clip-ViT-B-16"]').check()
  await page.locator('.setup-section.open .setup-next .btn').click()
  await expect(page.locator('#setup-ocr-header')).toHaveAttribute('aria-expanded', 'true')
  await page.locator('#setup-folders-header').click()
  // desktop shell: browse is the one flow — no path input in setup
  await expect(page.getByLabel('Folder path')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Browse folders' })).toBeVisible()
  await page.getByRole('button', { name: 'Browse folders' }).click()
  await expect(page.getByText('C:\\photos\\a')).toBeVisible()
  await expect(page.getByText('C:\\photos\\b')).toBeVisible()
  // after picking, the button offers to add another
  await expect(page.getByRole('button', { name: 'Add another folder' })).toBeVisible()
  // the collapsed folders section summarizes the pick
  await page.locator('#setup-ocr-header').click()
  await expect(page.locator('#setup-folders-header .setup-summary')).toHaveText('2 folders')
  await page.locator('#setup-folders-header').click()
  await page.getByRole('button', { name: 'Finish setup' }).click()
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible({ timeout: 15_000 })
  // the status pill reflects the queued work right away, not "Idle"
  await expect(page.locator('.index-status')).toContainText('0 of 23')
  // indexing is kicked off after the settings save, so poll for both posts
  await expect.poll(
    () => (backend.state.jobs as { type: string; payload: { folder_path?: string } }[])
      .filter((j) => j.type === 'index_folder').length,
    'both picked folders queued for indexing',
  ).toBe(2)
  const indexJobs = (backend.state.jobs as { type: string; payload: { folder_path?: string } }[])
    .filter((j) => j.type === 'index_folder')
  expect(indexJobs.map((j) => j.payload.folder_path).sort()).toEqual(['C:\\photos\\a', 'C:\\photos\\b'])
})
