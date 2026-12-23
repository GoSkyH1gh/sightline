import { test, expect } from 'playwright/test'
import { installMock } from './mockApi'

// Smoke tests for the ui:check harness itself: the mocked backend serves the
// generated fixtures and the app boots into the shell.

test('boots into the app shell with the search view', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
  await expect(page.locator('.titlebar .brand-name')).toHaveText('Sightline')
  // indexed + no query = browse the library by date
  await expect(page.getByRole('heading', { name: 'Your photos' })).toBeVisible()
  await expect(page.locator('.grid button.thumb').first()).toBeVisible({ timeout: 20_000 })
})

test('search returns fixture photos in the grid with real thumbnails', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await page.getByRole('searchbox', { name: 'Search your files' }).fill('photo')
  const thumbs = page.locator('.grid button.thumb')
  await expect(thumbs.first()).toBeVisible({ timeout: 20_000 })
  expect(await thumbs.count()).toBeGreaterThan(20)
  // at least one thumbnail actually decoded image bytes
  await expect(page.locator('.grid button.thumb img.loaded').first()).toBeVisible()
})

test('first run shows the fullscreen setup screen when not onboarded', async ({ page }) => {
  await installMock(page, { onboarded: false })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toBeVisible()
})

test('opening a photo shows the viewer serving the image bytes; Esc closes it', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await page.getByRole('searchbox', { name: 'Search your files' }).fill('photo')
  const first = page.locator('.grid button.thumb').first()
  await expect(first).toBeVisible({ timeout: 20_000 })
  await first.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  const img = dialog.locator('img')
  await expect(img).toBeVisible()
  await expect.poll(async () => await img.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})
