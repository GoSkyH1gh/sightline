import { test, expect } from 'playwright/test'
import type { Page } from 'playwright/test'
import { installMock, MODEL_OPTIONS, API } from './mockApi'

// Round-12 medium coverage: action *wiring* (the buttons post the right
// endpoints with the right payloads), not just rendering.

function modelInfo(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  const o = MODEL_OPTIONS.find((m) => m.id === id)!
  return { id: o.id, repo: o.repo, label: o.label, size_hint: o.size, hint: o.hint, installed: false, bytes: 0, active: false, job: null, ...over }
}

async function openModels(page: Page, models: Record<string, unknown>[], active = 'clip-ViT-L-14') {
  const backend = await installMock(page, { onboarded: true, models })
  backend.state.models.active = active
  backend.state.settings.model = active
  await page.goto('/')
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Search quality', exact: true }).click()
  await expect(page.locator('.model-card').first()).toBeVisible({ timeout: 15_000 })
  return backend
}

function card(page: Page, id: string) {
  return page.locator(`.model-card[data-model-id="${id}"]`)
}

async function booted(page: Page, opts: Parameters<typeof installMock>[1] = { onboarded: true }) {
  const backend = await installMock(page, opts)
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  return backend
}

const sent = (backend: { state: { requests: string[] } }, prefix: string) =>
  backend.state.requests.some((r) => r.startsWith(prefix))

test('model card Download posts /api/models/download with the model id', async ({ page }) => {
  const backend = await openModels(page, [
    modelInfo('clip-ViT-B-32'),
    modelInfo('clip-ViT-L-14', { installed: true, bytes: 1_700_000_000, active: true }),
  ])
  await card(page, 'clip-ViT-B-32').getByRole('button', { name: 'Download' }).click()
  await expect.poll(() => sent(backend, 'POST /api/models/download'), 'download posted').toBe(true)
  expect(backend.state.requests.find((r) => r.startsWith('POST /api/models/download'))).toContain('"model":"clip-ViT-B-32"')
})

test('Set active then Apply and re-index posts /api/model with the chosen model', async ({ page }) => {
  const backend = await openModels(page, [
    modelInfo('clip-ViT-B-16', { installed: true, bytes: 630_000_000 }),
    modelInfo('clip-ViT-L-14', { installed: true, bytes: 1_700_000_000, active: true }),
  ])
  await card(page, 'clip-ViT-B-16').getByRole('button', { name: 'Set active' }).click()
  await page.getByRole('button', { name: 'Apply and re-index' }).click()
  await expect.poll(() => sent(backend, 'POST /api/model'), 'model switch posted').toBe(true)
  expect(backend.state.requests.find((r) => r.startsWith('POST /api/model'))).toContain('"model":"clip-ViT-B-16"')
})

test('Delete arms first, confirms second, then posts /api/models/delete', async ({ page }) => {
  const backend = await openModels(page, [
    modelInfo('clip-ViT-B-16', { installed: true, bytes: 630_000_000 }),
    modelInfo('clip-ViT-L-14', { installed: true, bytes: 1_700_000_000, active: true }),
  ])
  const del = card(page, 'clip-ViT-B-16').getByRole('button', { name: 'Delete' })
  await del.click()
  expect(sent(backend, 'POST /api/models/delete')).toBe(false) // armed only
  await expect(del).toHaveText(/Click again to confirm/)
  await page.waitForTimeout(500) // past the double-click guard
  await del.click()
  await expect.poll(() => sent(backend, 'POST /api/models/delete'), 'delete posted after confirm').toBe(true)
  expect(backend.state.requests.find((r) => r.startsWith('POST /api/models/delete'))).toContain('"model":"clip-ViT-B-16"')
})

test('Stop all indexing posts /api/stop-indexing', async ({ page }) => {
  const backend = await booted(page, { onboarded: true, indexing: { phase: 'Indexing', processed: 5, total: 23 } })
  await page.getByRole('button', { name: /Indexing status/ }).click()
  await page.getByRole('button', { name: 'Stop all indexing' }).click()
  await expect.poll(() => sent(backend, 'POST /api/stop-indexing'), 'stop posted').toBe(true)
})

test('failed job Retry in the titlebar popover posts /api/jobs/:id/retry', async ({ page }) => {
  const backend = await installMock(page, {
    onboarded: true,
    jobs: [{ id: 5, type: 'index_folder', payload: { folder_path: '/fixtures' }, status: 'failed', phase: '', total: 0, processed: 0, error: 'permission denied', created_at: '', updated_at: '' }],
  })
  await page.goto('/')
  const status = page.locator('.index-status')
  await expect(status).toHaveText('1 job failed', { timeout: 20_000 })
  await status.click()
  const pop = page.getByRole('dialog', { name: 'Indexing status' })
  await expect(pop).toContainText('permission denied')
  await pop.getByRole('button', { name: 'Retry' }).click()
  await expect.poll(() => sent(backend, 'POST /api/jobs/5/retry'), 'retry posted').toBe(true)
})

test('partial trash failure shows a human error, not a silent success', async ({ page }) => {
  await installMock(page, { onboarded: true, trashFail: 1 })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Library', exact: true }).click()
  await page.getByRole('button', { name: 'Review duplicates' }).click()
  const dups = page.getByRole('dialog', { name: 'Find duplicates' })
  await expect(dups.getByText('Exact', { exact: true })).toBeVisible({ timeout: 20_000 })
  const trash = dups.getByRole('button', { name: /Move duplicates to the recycle bin/i }).first()
  await trash.click()
  await page.waitForTimeout(500)
  await trash.click()
  await expect(page.getByText(/couldn't be moved/i)).toBeVisible({ timeout: 10_000 })
})

test('search + folder filter round-trip through the URL hash on reload', async ({ page }) => {
  await booted(page)
  await page.getByRole('searchbox', { name: 'Search your files' }).fill('red')
  await expect(page.locator('.gallery-head')).toContainText('Results for', { timeout: 20_000 })
  await page.getByRole('button', { name: /Filters/ }).click()
  await page.getByRole('button', { name: /^\s*Folder\b/ }).click()
  await page.getByRole('option').nth(1).click()
  const chip = page.locator('.gallery-head .filter-chip')
  await expect(chip).toBeVisible()
  const hash = await page.evaluate(() => window.location.hash)
  expect(hash).toContain('q=red')
  expect(hash).toMatch(/folder=/)
  await page.reload()
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toHaveValue('red')
  await expect(page.locator('.gallery-head .filter-chip')).toBeVisible()
  await expect(page.locator('.gallery-head')).toContainText('Results for')
})

test('dropping an image file on the app posts /api/search-image once', async ({ page }) => {
  const backend = await booted(page)
  let imageSearches = 0
  await page.route(`${API}/api/search-image**`, async (route) => {
    imageSearches += 1
    await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
  })
  await page.evaluate(() => {
    const dt = new DataTransfer()
    dt.items.add(new File(['x'], 'shot.png', { type: 'image/png' }))
    document.querySelector('.app')!.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
  })
  await expect.poll(() => imageSearches, 'visual search fired exactly once').toBe(1)
})

test('storage actions post the right endpoints: rebuild -> /api/compact, clear -> /api/reset, reset everything -> /api/factory-reset', async ({ page }) => {
  const backend = await booted(page)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Storage & privacy', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })

  await dialog.locator('button', { hasText: 'Rebuild the index' }).click()
  await expect.poll(() => sent(backend, 'POST /api/compact'), 'compact posted').toBe(true)

  const clear = dialog.locator('button', { hasText: /Clear the index|Click again to confirm/ })
  await clear.click()
  expect(sent(backend, 'POST /api/reset')).toBe(false)
  await expect(clear).toHaveText(/Click again to confirm/)
  await page.waitForTimeout(500)
  await clear.click()
  await expect.poll(() => sent(backend, 'POST /api/reset'), 'reset posted after confirm').toBe(true)

  const factory = dialog.getByRole('button', { name: 'Reset everything' })
  await factory.click()
  expect(sent(backend, 'POST /api/factory-reset')).toBe(false)
  await expect(factory).toHaveAttribute('aria-label', 'Reset everything — click again to confirm')
  await page.waitForTimeout(500)
  await factory.click()
  await expect.poll(() => sent(backend, 'POST /api/factory-reset'), 'factory reset posted after confirm').toBe(true)
  await expect.poll(() => backend.state.settings.onboarded).toBe(false)
})


test('remove-folder button is two-step: a fast double-click sends no request, a deliberate second click sends exactly one', async ({ page }) => {
  const backend = await booted(page)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('button', { name: 'Library', exact: true }).click()
  const rm = dialog.locator('.library-folder-row').first().locator('button.icon-btn')  // aria-label changes when armed
  await rm.click() // arms
  await rm.click() // ~100ms later: inside the 400ms double-click guard
  await page.waitForTimeout(300)
  expect(sent(backend, 'POST /api/remove-folder'), 'double-click must not fire the removal').toBe(false)
  await page.waitForTimeout(300) // now >400ms since arming
  await rm.click() // deliberate confirm
  await expect.poll(() => sent(backend, 'POST /api/remove-folder')).toBe(true)
  const calls = backend.state.requests.filter((r) => r.startsWith('POST /api/remove-folder'))
  expect(calls.length, 'exactly one removal request').toBe(1)
})

test('native folder picker: cancelling sends no request and shows no error', async ({ page }) => {
  const backend = await installMock(page, { onboarded: false, tauri: true, tauriBaseDelay: 200, bootDelay: 100, pickFoldersResult: null })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toBeVisible({ timeout: 20_000 })
  await page.locator('input[type="radio"][value="clip-ViT-B-16"]').check()
  await page.locator('#setup-folders-header').click()
  await page.getByRole('button', { name: 'Browse folders' }).click()
  await page.waitForTimeout(600)
  expect(sent(backend, 'POST /index'), 'cancel must not index anything').toBe(false)
  await expect(page.getByText(/Folder picker failed/)).toHaveCount(0)
  // skipping setup afterwards completes without indexing anything
  await page.getByRole('button', { name: 'Skip setup' }).click()
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible({ timeout: 15_000 })
  expect(sent(backend, 'POST /index'), 'skip must not index anything').toBe(false)
})

test('native folder picker: picking folders in setup posts /index with the exact paths', async ({ page }) => {
  const backend = await installMock(page, { onboarded: false, tauri: true, tauriBaseDelay: 200, bootDelay: 100, pickFoldersResult: ['/fixtures/picked'] })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toBeVisible({ timeout: 20_000 })
  await page.locator('input[type="radio"][value="clip-ViT-B-16"]').check()
  await page.locator('#setup-folders-header').click()
  await page.getByRole('button', { name: 'Browse folders' }).click()
  await expect(page.getByText('/fixtures/picked')).toBeVisible()
  await page.getByRole('button', { name: 'Finish setup' }).click()
  await expect.poll(() => sent(backend, 'POST /index'), 'index posted for the picked folder').toBe(true)
  expect(backend.state.requests.find((r) => r.startsWith('POST /index'))).toContain('/fixtures/picked')
})

test('factory reset brings back first-run setup after the app reloads itself', async ({ page }) => {
  const backend = await booted(page)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Storage & privacy', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  const factory = dialog.getByRole('button', { name: 'Reset everything' })
  await factory.click()
  expect(sent(backend, 'POST /api/factory-reset')).toBe(false)
  await page.waitForTimeout(500)
  await factory.click()
  await expect.poll(() => sent(backend, 'POST /api/factory-reset'), 'factory reset posted after confirm').toBe(true)
  // the mock flips onboarded back to false; the app reloads itself and must land on setup
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toBeVisible({ timeout: 20_000 })
})

test('a failed settings save snaps the slider back to the stored value', async ({ page }) => {
  await booted(page, { settingsPutFail: 1 })
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  const slider = page.getByRole('slider', { name: 'Near-duplicate sensitivity' })
  await expect(slider).toHaveAttribute('aria-valuetext', '98 percent')
  await slider.focus()
  await page.keyboard.press('ArrowRight') // 0.98 -> 0.985; debounced save fires after 600 ms
  await page.waitForTimeout(1500)
  await expect(page.getByText(/Could not save settings/)).toBeVisible({ timeout: 10_000 })
  await expect(slider, 'snaps back to the stored 0.98 after the failed save').toHaveAttribute('aria-valuetext', '98 percent')
})
