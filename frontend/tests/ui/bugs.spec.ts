import { test, expect } from 'playwright/test'

import type { Page } from 'playwright/test'

import { installMock, API } from './mockApi'

// Phase 3 product/flow findings as failing tests.

test('one Esc closes only the topmost overlay (duplicates over settings)', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Library', exact: true }).click()
  await page.getByRole('button', { name: 'Review duplicates' }).click()
  const dups = page.getByRole('dialog', { name: 'Find duplicates' })
  const settings = page.getByRole('dialog', { name: 'Settings' })
  await expect(dups).toBeVisible()
  await expect(settings).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dups).toHaveCount(0)
  await expect(settings, 'settings stays open under the duplicates overlay').toBeVisible()
  await page.keyboard.press('Escape')
  await expect(settings).toHaveCount(0)
})

test('duplicates: rows use the backend shape; a duplicate opens in the viewer and trash posts real paths', async ({ page }) => {
  const trashed: string[][] = []
  await installMock(page, { onboarded: true })
  await page.route(`${API}/api/trash`, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}') as { paths?: string[] }
    trashed.push(body.paths ?? [])
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ trashed: body.paths ?? [], deleted: [], failed: [] }) })
  })
  await page.goto('/')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Library', exact: true }).click()
  await page.getByRole('button', { name: 'Review duplicates' }).click()
  const dups = page.getByRole('dialog', { name: 'Find duplicates' })
  await expect(dups).toBeVisible()
  await expect(dups.getByText('Exact', { exact: true })).toBeVisible({ timeout: 20_000 })
  // open the first duplicate in the viewer — must not crash the app
  await dups.locator('.dup-thumbs button.thumb').first().click()
  const viewer = page.getByRole('dialog', { name: /Image viewer/ })
  await expect(viewer).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(viewer).toHaveCount(0)
  // trash the group (two clicks: arm + confirm)
  const trash = dups.getByRole('button', { name: /trash all but the first/i }).first()
  await trash.click()
  await trash.click()
  await expect.poll(() => trashed.length).toBeGreaterThan(0)
  expect(trashed[0].every((p) => p.startsWith('/fixtures/')), `trash posts real paths, got ${JSON.stringify(trashed[0])}`).toBe(true)
})

test('similar-image results offer a way back to the library and show match badges', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await page.getByRole('searchbox', { name: 'Search your files' }).fill('photo')
  await expect(page.locator('.gallery-head')).toContainText('Results for', { timeout: 20_000 })
  await page.locator('.grid button.thumb').first().locator('..').getByRole('button', { name: 'Find similar images' }).click()
  await expect(page.locator('.gallery-head')).toContainText('Similar images', { timeout: 20_000 })
  // match-strength badges on similar results too
  await expect(page.locator('.grid .thumb-badge', { hasText: /match/ }).first()).toBeVisible({ timeout: 20_000 })
  // and a way back to the whole library
  await page.getByRole('button', { name: 'Show all photos' }).click()
  await expect(page.getByRole('heading', { name: 'Your photos' })).toBeVisible()
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
})

test('first run with indexing active shows progress, not the add-folder empty state', async ({ page }) => {
  await installMock(page, { onboarded: true, empty: true, indexing: { processed: 2, total: 23 } })
  await page.goto('/')
  await expect(page.locator('.index-status')).toHaveText('Indexing 2 of 23')
  await expect(page.getByRole('heading', { name: 'Index a folder to get started' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Choose folders' })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: /Indexing your first folder/i })).toBeVisible({ timeout: 20_000 })
})

test('re-searching over stale results shows a busy indication', async ({ page }) => {
  // slow the search endpoint so the loading window is observable
  await installMock(page, { onboarded: true, searchDelay: 1200 })
  await page.goto('/')
  const search = page.getByRole('searchbox', { name: 'Search your files' })
  await search.fill('photo')
  await expect(page.locator('.gallery-head')).toContainText('Results for', { timeout: 20_000 })
  await expect(page.locator('.grid button.thumb').first()).toBeVisible()
  // type more: old results stay, but the UI says it's searching
  await search.fill('photos')
  await expect(page.locator('.gallery-sub')).toContainText(/searching/i)
  await expect(page.locator('.grid')).toHaveAttribute('aria-busy', 'true')
  await expect(page.locator('.grid button.thumb').first()).toBeVisible({ timeout: 20_000 })
})

test('similar-image search clears a stale ?q= from the URL', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  const search = page.getByRole('searchbox', { name: 'Search your files' })
  await search.fill('photo')
  await expect(page.locator('.gallery-head')).toContainText('Results for', { timeout: 20_000 })
  expect(page.url()).toContain('q=photo')
  await page.locator('.grid button.thumb').first().locator('..').getByRole('button', { name: 'Find similar images' }).click()
  await expect(page.locator('.gallery-head')).toContainText('Similar images', { timeout: 20_000 })
  expect(page.url(), `url has no stale query param, got ${page.url()}`).not.toContain('q=')
})

test('double-clicking Pause sends only one pause request', async ({ page }) => {
  let pauses = 0
  await installMock(page, { onboarded: true, indexing: { processed: 2, total: 23 } })
  await page.route(`${API}/api/jobs/*/pause`, async (route) => {
    pauses += 1
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'paused', job_id: 1 }) })
  })
  await page.goto('/')
  await page.locator('.index-status').click()
  const pause = page.getByRole('button', { name: /Pause/i }).first()
  await pause.evaluate((b) => { for (let i = 0; i < 5; i++) b.click() })
  await page.waitForTimeout(800)
  expect(pauses, `pause posted ${pauses} times`).toBe(1)
})
