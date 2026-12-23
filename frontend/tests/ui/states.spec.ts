import { test, expect } from 'playwright/test'

import type { Page } from 'playwright/test'

import { installMock, API } from './mockApi'

// Phase 3 states audit: every screen keeps a designed error state — no silent
// failures, no contradictory "0 matches"/"0 groups" while loading failed,
// and network-level errors get human copy.

const FAILED_JOB = {
  id: 9, type: 'index_folder', payload: { folder_path: '/fixtures/photos' },
  status: 'failed', phase: 'Failed', total: 23, processed: 5,
  error: 'folder not readable: permission denied', created_at: '2026-12-21T10:00:00', updated_at: '2026-12-21T10:05:00',
}

test('a failed indexing job is visible in the titlebar and its popover, with Retry', async ({ page }) => {
  await installMock(page, { onboarded: true, jobs: [FAILED_JOB] })
  await page.goto('/')
  const status = page.locator('.index-status')
  await expect(status).toHaveText('1 job failed')
  await status.click()
  const pop = page.getByRole('dialog', { name: 'Indexing status' })
  await expect(pop).toContainText('permission denied')
  await expect(pop.getByRole('button', { name: 'Retry' })).toBeVisible()
})

test('search failure: no "0 matches" lie, human copy for network errors, retryable state after dismissing the banner', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.route(`${API}/search`, (r) => r.abort()) // network-level failure
  await page.goto('/')
  await page.getByRole('searchbox', { name: 'Search your files' }).fill('photo')
  await expect(page.locator('.gallery-head')).toContainText('Results for', { timeout: 20_000 })
  const banner = page.locator('.error-banner')
  await expect(banner).toBeVisible()
  await expect(banner).not.toContainText('Failed to fetch')
  await expect(banner).toContainText(/isn't responding|couldn't|failed/i)
  await expect(page.locator('.gallery-sub')).not.toContainText('0 matches')
  // dismiss the banner: a designed error state with retry must remain
  await banner.getByRole('button', { name: 'Dismiss error' }).click()
  await expect(banner).toHaveCount(0)
  await expect(page.getByRole('heading', { name: /couldn't search|search failed/i })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible()
})

test('library load failure after dismissing the banner shows a retryable error state, not the idle screen', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.route(`${API}/api/files**`, (r) => r.abort())
  await page.goto('/')
  const banner = page.locator('.error-banner')
  await expect(banner).toBeVisible({ timeout: 20_000 })
  await banner.getByRole('button', { name: 'Dismiss error' }).click()
  await expect(page.getByRole('heading', { name: /couldn't load/i })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Search your library' })).toHaveCount(0)
})

test('duplicates failure: header does not claim "0 groups"; a retryable error state remains after dismissing', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.route(`${API}/api/duplicates**`, (r) => r.abort())
  await page.goto('/')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Library', exact: true }).click()
  await page.getByRole('button', { name: 'Review duplicates' }).click()
  const dups = page.getByRole('dialog', { name: 'Find duplicates' })
  await expect(dups).toBeVisible()
  const banner = dups.locator('.error-banner')
  await expect(banner).toBeVisible({ timeout: 20_000 })
  await expect(dups.locator('.gallery-sub')).not.toContainText('0 groups')
  await banner.getByRole('button', { name: 'Dismiss error' }).click()
  await expect(dups.getByRole('button', { name: 'Try again' })).toBeVisible()
})

test('storage failure in Settings shows an error with retry instead of a stuck placeholder', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.route(`${API}/api/storage**`, (r) => r.abort())
  await page.goto('/')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Storage & privacy', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog.locator('.error-banner')).toBeVisible({ timeout: 20_000 })
  await expect(dialog.locator('.error-banner').getByRole('button', { name: 'Try again' })).toBeVisible()
})

test('when the model list fails, the active model never shows a Download button', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.route(`${API}/api/models**`, (r) => r.abort())
  await page.goto('/')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Search quality', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  // active model card (clip-ViT-L-14, Highest quality) must not offer Download
  const activeCard = dialog.locator('.model-card', { hasText: 'Highest quality' })
  await expect(activeCard).toBeVisible({ timeout: 20_000 })
  await expect(activeCard.getByRole('button', { name: 'Download', exact: true })).toHaveCount(0)
})

test('in browser (non-Tauri) mode, "Choose folders" opens Settings > Library instead of doing nothing', async ({ page }) => {
  await installMock(page, { onboarded: true, empty: true })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Index a folder to get started' })).toBeVisible()
  await page.getByRole('button', { name: 'Choose folders' }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible({ timeout: 10_000 })
  await expect(dialog.getByRole('button', { name: 'Library', exact: true })).toBeVisible()
})
