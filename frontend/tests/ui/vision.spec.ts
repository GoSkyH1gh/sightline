import { test, expect } from 'playwright/test'

import { installMock } from './mockApi'

import { bootWithResults } from './helpers'

// VISION.md conformance checks for the Phase 2 shell: one window (titlebar +
// search row + one grid), no page navigation, titlebar indexing status,
// Relevance/Date views, photo context menu, keyboard shortcuts.

test('Locations is cut: no sidebar, no nav entry, no GPS display', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
  await expect(page.locator('.sidebar')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Locations' })).toHaveCount(0)
  await page.goto('/#/locations')
  await page.waitForTimeout(500)
  await expect(page.getByText(/GPS|latitude|longitude|map/i)).toHaveCount(0)
})

test('titlebar shows indexing status text and a details popover', async ({ page }) => {
  await installMock(page, { onboarded: true, indexing: { processed: 5, total: 23, phase: 'Indexing' } })
  await page.goto('/')
  const status = page.locator('.index-status')
  await expect(status).toBeVisible()
  await expect(status).toHaveText('Indexing 5 of 23')
  await status.click()
  const pop = page.getByRole('dialog', { name: 'Indexing status' })
  await expect(pop).toBeVisible()
  await expect(pop.getByRole('button', { name: 'Pause indexing' })).toBeVisible()
  await expect(pop.getByRole('button', { name: 'Stop indexing', exact: true })).toBeVisible()
  await expect(pop.getByRole('button', { name: 'Stop all indexing' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(pop).toHaveCount(0)
})

test('titlebar reads Idle with no active jobs', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.locator('.index-status')).toHaveText('Idle')
})

test('default view is Date (month headers) without a query and Relevance with one', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Your photos' })).toBeVisible()
  // browse mode groups under sticky month headers
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  const viewBtn = page.getByRole('button', { name: 'View', exact: true })
  await expect(viewBtn).toContainText('Date')

  await page.getByRole('searchbox', { name: 'Search your files' }).fill('photo')
  await expect(page.locator('.gallery-head')).toContainText('Results for', { timeout: 20_000 })
  // search results are flat relevance order, no month headers
  await expect(page.locator('.month-head')).toHaveCount(0)
  await expect(viewBtn).toContainText('Relevance')
})

test('view choice persists across reload', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  const viewBtn = page.getByRole('button', { name: 'View', exact: true })
  await viewBtn.click()
  await page.getByRole('option', { name: 'Relevance' }).click()
  await expect(viewBtn).toContainText('Relevance')
  await await expect.poll(async () => await page.evaluate(() => localStorage.getItem('sightline.view'))).toBe('relevance')
  await page.reload()
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'View', exact: true })).toContainText('Relevance')
})

test('right-click on a photo opens a context menu inside the window; Esc closes it', async ({ page }) => {
  await bootWithResults(page)
  const thumb = page.locator('.grid button.thumb').first()
  await thumb.click({ button: 'right' })
  const menu = page.getByRole('menu')
  await expect(menu).toBeVisible()
  for (const item of ['Open in folder', 'Copy path', 'Find similar', 'Remove from index']) {
    await expect(menu.getByRole('menuitem', { name: item })).toBeVisible()
  }
  const box = await menu.boundingBox()
  const vw = await page.evaluate(() => window.innerWidth)
  const vh = await page.evaluate(() => window.innerHeight)
  expect(box!.x).toBeGreaterThanOrEqual(-0.5)
  expect(box!.x + box!.width).toBeLessThanOrEqual(vw + 0.5)
  expect(box!.y + box!.height).toBeLessThanOrEqual(vh + 0.5)
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(thumb).toBeFocused()
})

test('keyboard: / and Ctrl+K focus search, arrows move across the grid, Enter opens the viewer', async ({ page }) => {
  await bootWithResults(page)
  const search = page.getByRole('searchbox', { name: 'Search your files' })
  await page.keyboard.press('/')
  await expect(search).toBeFocused()
  await page.keyboard.press('Control+k')
  await expect(search).toBeFocused()

  const thumbs = page.locator('.grid button.thumb')
  await thumbs.first().focus()
  await page.keyboard.press('ArrowRight')
  await expect(thumbs.nth(1)).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(thumbs.nth(0)).toBeFocused()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})

test('arrow keys move across month headers in the Date view', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  const thumbs = page.locator('.grid button.thumb')
  await expect(thumbs.first()).toBeVisible()
  const count = await thumbs.count()
  await thumbs.first().focus()
  // walk to the last thumbnail; must not get stuck at a month boundary
  for (let i = 0; i < count + 2; i++) await page.keyboard.press('ArrowRight')
  await expect(thumbs.nth(count - 1)).toBeFocused()
})

test('settings opens as an overlay from the titlebar and closes with Esc', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible()
  // the grid stays mounted behind the overlay
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})

test('duplicates review opens from Settings > Library', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Library', exact: true }).click()
  await page.getByRole('button', { name: 'Review duplicates' }).click()
  const dups = page.getByRole('dialog', { name: 'Find duplicates' })
  await expect(dups).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dups).toHaveCount(0)
})

test('folder filter shows a removable chip in the grid header', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: /Filters/ }).click()
  await page.getByRole('button', { name: 'Folder', exact: true }).click()
  // first option is 'All folders'; pick an actual folder
  await page.getByRole('option').nth(1).click()
  const chip = page.locator('.gallery-head .filter-chip')
  await expect(chip).toBeVisible()
  await chip.getByRole('button', { name: /Remove filter/ }).click()
  await expect(chip).toHaveCount(0)
})

test('corrupt files show a preview error badge instead of a blank tile', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await page.getByRole('searchbox', { name: 'Search your files' }).fill('corrupt')
  await expect(page.locator('.gallery-head')).toContainText('Results for', { timeout: 20_000 })
  await expect(page.locator('.grid button.thumb').first()).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText("Couldn't load preview").first()).toBeVisible({ timeout: 10_000 })
})
