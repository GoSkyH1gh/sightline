import { test, expect } from 'playwright/test'
import type { Page } from 'playwright/test'

import { installMock, API } from './mockApi'

// Document viewer (PDF/doc) flow — the whole modal was uncovered until now.

async function bootDocs(page: Page): Promise<void> {
  await installMock(page, { onboarded: true, docs: 4 }) // doc0.pdf, doc1.txt, doc2.pdf, doc3.txt(empty text)
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
}

test('pdf tile opens the document viewer; arrows page through with a new render request and announce the position', async ({ page }) => {
  await bootDocs(page)
  const renders: string[] = []
  page.on('request', (r) => { if (r.url().includes('/api/render')) renders.push(r.url()) })
  await page.getByRole('button', { name: 'Open document doc0.pdf' }).click()
  const dialog = page.getByRole('dialog', { name: /Document viewer/ })
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('.lightbox-meta')).toContainText('Page 1 of 3')
  await page.keyboard.press('ArrowRight')
  await expect(dialog.locator('.lightbox-meta')).toContainText('Page 2 of 3')
  await page.waitForTimeout(200)
  expect(renders.some((u) => u.includes('page=2')), 'page 2 must trigger a render request with page=2').toBe(true)
  // the counter is a live region so screen readers announce the change
  const counter = dialog.locator('.lightbox-meta span[aria-live="polite"]')
  await expect(counter).toHaveText('Page 2 of 3')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})

test('render failure shows an inline error with Try again', async ({ page }) => {
  await bootDocs(page)
  await page.route(`**/api/render**`, (route) => route.fulfill({
    status: 404, contentType: 'application/json', body: JSON.stringify({ detail: 'That page could not be rendered from this file' }),
  }))
  await page.getByRole('button', { name: 'Open document doc0.pdf' }).click()
  const dialog = page.getByRole('dialog', { name: /Document viewer/ })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText(/couldn't render/i)).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Try again' })).toBeVisible()
})

test('text document shows the extracted text panel; empty extraction shows the empty note', async ({ page }) => {
  await bootDocs(page)
  await page.getByRole('button', { name: 'Open document doc1.txt' }).click()
  const dialog = page.getByRole('dialog', { name: /Document viewer/ })
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('Quarterly report draft')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await page.getByRole('button', { name: 'Open document doc3.txt' }).click()
  await expect(page.getByRole('dialog', { name: /Document viewer/ })).toContainText(/No text could be extracted/i)
})
