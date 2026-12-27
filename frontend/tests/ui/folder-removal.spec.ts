import { test, expect } from 'playwright/test'
import type { Locator, Page } from 'playwright/test'
import { installMock } from './mockApi'

// Regressions for folder removal: the async remove_folder job is the commit
// point (not the enqueue response), stale responses must not resurrect the
// folder or its photos, storage counts must refresh, and Load more must not
// append rows from a filter that is no longer active.

async function openLibrary(page: Page) {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('button', { name: 'Library', exact: true }).click()
  return dialog
}

async function confirmRemoveFolder(page: Page, dialog: Locator, path: string) {
  const row = dialog.locator('.library-folder-row', { hasText: path })
  const rm = row.locator('button.icon-btn')
  await rm.click() // arm
  await page.waitForTimeout(450) // past the 400 ms double-click guard
  await rm.click() // confirm
  return row
}

test('folder removal waits for the queued job, then drops the folder, storage counts and photos', async ({ page }) => {
  const backend = await installMock(page, { onboarded: true, removeFolderDelay: 1200 })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  await expect(page.locator('.gallery-head .gallery-sub')).toContainText('80 files')

  const dialog = await openLibrary(page)
  await dialog.getByRole('button', { name: 'Storage & privacy', exact: true }).click()
  await expect(dialog).toContainText('80 indexed files in 5 folders', { timeout: 10_000 })
  await dialog.getByRole('button', { name: 'Library', exact: true }).click()

  const photoRow = await confirmRemoveFolder(page, dialog, '/fixtures/photos')
  await expect.poll(() => backend.state.requests.some((r) => r.startsWith('POST /api/remove-folder'))).toBe(true)

  // the job is still pending: the folder stays listed and no success toast fires
  await page.waitForTimeout(250)
  await expect(photoRow, 'folder stays listed while the removal job is pending').toHaveCount(1)
  await expect(page.getByText('Folder removed from the index.')).toHaveCount(0)

  // job finishes: folder disappears, success toast shows, storage counts refresh
  await expect(page.getByText('Folder removed from the index.')).toBeVisible({ timeout: 10_000 })
  await expect(photoRow).toHaveCount(0)
  await expect(dialog.locator('.library-folder-row')).toHaveCount(4)
  await dialog.getByRole('button', { name: 'Storage & privacy', exact: true }).click()
  await expect(dialog).toContainText('29 indexed files in 4 folders', { timeout: 10_000 })

  // main grid drops the removed folder's photos and totals in one refresh
  await page.getByRole('button', { name: 'Close settings' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('.gallery-head .gallery-sub')).toContainText('29 files')
  const labels = await page.locator('.grid button.thumb').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label') || ''))
  expect(labels.length).toBeGreaterThan(0)
  expect(labels.every((l) => !l.includes('photo_')), `removed photos still rendered: ${labels.filter((l) => l.includes('photo_')).join(', ')}`).toBe(true)
})

test('a slow search response landing after folder removal does not bring its photos back', async ({ page }) => {
  const backend = await installMock(page, { onboarded: true, removeFolderDelay: 150, searchDelay: 2500 })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  await page.getByRole('searchbox', { name: 'Search your files' }).fill('fixtures')
  await expect.poll(() => backend.state.requests.some((r) => r.startsWith('POST /search'))).toBe(true)

  const dialog = await openLibrary(page)
  await confirmRemoveFolder(page, dialog, '/fixtures/photos')
  await expect(page.getByText('Folder removed from the index.')).toBeVisible({ timeout: 10_000 })
  await page.getByRole('button', { name: 'Close settings' }).click()

  await expect(page.locator('.gallery-head')).toContainText('Results for', { timeout: 20_000 })
  await expect(page.locator('.gallery-head .gallery-sub')).toContainText('29 matches', { timeout: 20_000 })
  const labels = await page.locator('.grid button.thumb').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label') || ''))
  expect(labels.some((l) => l.includes('photo_')), 'removed folder photos came back in search results').toBe(false)
})

test('a failed removal job keeps the folder and reports failure instead of success', async ({ page }) => {
  const backend = await installMock(page, { onboarded: true, removeFolderDelay: 250, removeFolderFail: true })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  const dialog = await openLibrary(page)
  const photoRow = await confirmRemoveFolder(page, dialog, '/fixtures/photos')

  await expect(page.getByText(`Couldn't remove that folder from the index. Try again.`)).toBeVisible({ timeout: 10_000 })
  await expect(page.getByText('Folder removed from the index.')).toHaveCount(0)
  await expect(photoRow).toHaveCount(1)
  expect(backend.state.rows.some((r) => r.folder === '/fixtures/photos')).toBe(true)
})

test('changing the filter during Load more discards the stale page and resets the cursor', async ({ page }) => {
  await installMock(page, { onboarded: true, huge: 500, loadMoreDelay: 1200 })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  await expect(page.locator('.gallery-head .gallery-sub')).toContainText('580 files')
  const loadBtn = page.locator('.load-more-row button')
  await expect(loadBtn).toContainText('200/580')
  // let the boot-time hash settle (the app applies the URL hash once after ready)
  await page.waitForTimeout(700)

  await loadBtn.click()
  await expect(loadBtn).toContainText('Loading')

  // switch to the huge folder while the slow second page of "all" is in flight
  await page.getByRole('button', { name: /Filters/ }).click()
  await page.getByRole('button', { name: /^\s*Folder\b/ }).click()
  await page.getByRole('option', { name: 'huge (fixtures)', exact: true }).click()
  await page.getByRole('button', { name: /Filters/ }).click()
  await expect(page.locator('.gallery-head .filter-chip')).toContainText('huge')
  await expect(page.locator('.gallery-head .gallery-sub')).toContainText('500 files')
  await expect(loadBtn).toContainText('200/500')

  // let the stale response's delay elapse: it must not append rows or overwrite total
  await page.waitForTimeout(1600)
  await expect(loadBtn).toContainText('200/500')
  await expect(page.locator('.gallery-head .gallery-sub')).toContainText('500 files')
  const labels = await page.locator('.grid button.thumb').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label') || ''))
  expect(labels.length).toBeGreaterThan(0)
  expect(labels.every((l) => /h\d{5}\.jpg/.test(l)), 'stale page mixed non-huge rows into the filtered grid').toBe(true)

  // the next page continues from the new folder's own cursor, with no duplicates
  await loadBtn.click()
  await expect(loadBtn).toContainText('400/500', { timeout: 10_000 })
  const after = await page.locator('.grid button.thumb').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label') || ''))
  expect(new Set(after).size).toBe(after.length)
  expect(after.every((l) => /h\d{5}\.jpg/.test(l))).toBe(true)
})
