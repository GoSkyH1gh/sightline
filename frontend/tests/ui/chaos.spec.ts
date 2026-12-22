import { test, expect } from 'playwright/test'

import { installMock } from './mockApi'

// Round-13 chaos/durability, UI side: concurrent 401 burst, storage-disabled
// boot, debounced-save flush on unmount, thumb decode-failure retry.

test('a concurrent burst of 401s shares one token refresh and everything recovers', async ({ page }) => {
  const backend = await installMock(page, { onboarded: true, burst401: 6 })
  await page.goto('/')
  // boot fired six distinct requests that each 401 once; they must share ONE
  // refresh (boot itself fetches /dev/token twice, so 3 total, not 2+6)
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText('Unauthorized')).toHaveCount(0)
  const fetches = backend.tokenFetches()
  expect(fetches, 'one shared refresh for the whole burst, not one per 401').toBeLessThanOrEqual(3)
  await page.waitForTimeout(6000) // a few more idle polls
  expect(backend.tokenFetches(), 'no refresh storm afterwards').toBe(fetches)
  expect(await page.locator('.boot-screen').count()).toBe(0)
  await expect(page.getByText(/isn't responding right now/i)).toHaveCount(0)
  await expect(page.locator('.thumb img.loaded').first()).toBeVisible({ timeout: 15_000 })
})

test('boots fine when localStorage is disabled (private mode)', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', {
      get() { throw new Error('storage denied') },
    })
  })
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
})

test('slider change + closing Settings inside the debounce window still saves', async ({ page }) => {
  const backend = await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('button', { name: 'Search', exact: true }).click()
  await dialog.getByLabel('Near-duplicate sensitivity').fill('0.95')
  // close within the 600 ms debounce window — the pending save must be flushed
  await page.keyboard.press('Escape')
  await expect.poll(() => backend.state.settings.near_dup_threshold, 'debounced save flushed on unmount').toBe(0.95)
})

test('a thumb whose bytes fail to decode once is refetched, not badged permanently', async ({ page }) => {
  await installMock(page, { onboarded: true, thumbCorruptOnce: true })
  await page.goto('/')
  await expect(page.locator('.thumb img.loaded').first()).toBeVisible({ timeout: 20_000 })
  await page.waitForTimeout(1500) // let the decode-error retry run
  await expect(page.getByText("Couldn't load preview")).toHaveCount(0)
  await expect(page.locator('.thumb img.loaded').first()).toBeVisible()
})


// Round 18: the lightbox must auto-retry a one-time corrupt /image (evicted or
// bad bytes) instead of showing a permanent error until manual "Try again".
test('lightbox recovers from a one-time corrupt /image without clicking Try again', async ({ page }) => {
  await installMock(page, { onboarded: true, imageCorruptOnce: true })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: /Open image/ }).first().click()
  const dialog = page.getByRole('dialog', { name: /Photo viewer|Lightbox|Viewer/i }).first()
  await expect(dialog).toBeVisible()
  // first /image was garbage -> img onError -> forced refetch -> img loads
  await expect.poll(async () => {
    const img = dialog.locator('img')
    if (await img.count() === 0) return 0
    return await img.evaluate((el) => (el as HTMLImageElement).naturalWidth)
  }, 'image must load after the automatic retry').toBeGreaterThan(0)
  await expect(page.getByText("Couldn't load the full image")).toHaveCount(0)
})
