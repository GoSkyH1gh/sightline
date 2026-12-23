import { test, expect } from 'playwright/test'

import type { Page, Locator } from 'playwright/test'

import { installMock } from './mockApi'

import { bootWithResults, openViewerFromSearch, expectSameBox } from './helpers'

// Shared Tooltip primitive: real tooltips on icon-only buttons and
// truncated paths, placed so they NEVER cover their anchor and never
// intercept pointer events. No native title= attributes anywhere.

async function expectInsideWindow(page: Page, locator: Locator, what: string): Promise<void> {
  const box = await locator.boundingBox()
  expect(box, `${what} should have a box`).not.toBeNull()
  const vw = await page.evaluate(() => window.innerWidth)
  const vh = await page.evaluate(() => window.innerHeight)
  expect(box!.x, `${what} left ${box!.x} >= 0`).toBeGreaterThanOrEqual(-0.5)
  expect(box!.y, `${what} top ${box!.y} >= 0`).toBeGreaterThanOrEqual(-0.5)
  expect(box!.x + box!.width, `${what} right <= ${vw}`).toBeLessThanOrEqual(vw + 0.5)
  expect(box!.y + box!.height, `${what} bottom <= ${vh}`).toBeLessThanOrEqual(vh + 0.5)
}

/** The tooltip bubble must not overlap the element it describes. */
async function expectNoOverlapWithAnchor(page: Page, anchor: Locator, tip: Locator): Promise<void> {
  const a = await anchor.boundingBox()
  const t = await tip.boundingBox()
  expect(a && t, 'both boxes exist').toBeTruthy()
  const overlap = a!.x < t!.x + t!.width && t!.x < a!.x + a!.width && a!.y < t!.y + t!.height && t!.y < a!.y + a!.height
  expect(overlap, `tooltip ${JSON.stringify(t)} must not cover its anchor ${JSON.stringify(a)}`).toBe(false)
}

test('icon-only viewer button shows a tooltip on hover that stays inside the window and never covers the button', async ({ page }) => {
  await bootWithResults(page)
  const thumbBefore = await page.locator('.grid button.thumb').first().boundingBox()
  const dialog = await openViewerFromSearch(page, 'photo')
  const copy = dialog.getByRole('button', { name: 'Copy picture' })
  await copy.hover()
  const tip = page.getByRole('tooltip', { name: 'Copy picture to the clipboard' })
  await expect(tip).toBeVisible({ timeout: 5_000 })
  await expectInsideWindow(page, tip, 'viewer tooltip')
  await expectNoOverlapWithAnchor(page, copy, tip)
  // screen-reader link
  await expect(copy).toHaveAttribute('aria-describedby', (await tip.getAttribute('id'))!)
  // pointer-events none: the bubble can never block a click on the button
  expect(await tip.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe('none')
  // opening the tooltip shifted nothing
  expectSameBox(await page.locator('.grid button.thumb').first().boundingBox(), thumbBefore, 'grid cell')
  // hides on mouse leave
  await page.mouse.move(5, 5)
  await expect(tip).toHaveCount(0)
  // keyboard focus (Tab inside the dialog) shows the focused button's tooltip
  // (Tab may first land on the unwrapped nav arrows, so keep tabbing)
  const focusTip = page.locator('.tooltip[role="tooltip"]')
  for (let i = 0; i < 6 && (await focusTip.count()) === 0; i++) await page.keyboard.press('Tab')
  await expect(focusTip).toBeVisible({ timeout: 5_000 })
  const focusId = await page.evaluate(() => document.activeElement?.getAttribute('aria-describedby'))
  expect(focusId).toBe(await focusTip.getAttribute('id'))
  // Esc hides that tooltip (and, propagating, closes the viewer; focus then
  // returns to the thumbnail, which may show its own path tooltip)
  await page.keyboard.press('Escape')
  await expect(page.locator(`#${focusId}`)).toHaveCount(0)
})

test('titlebar gear tooltip appears without covering the gear (top-right corner)', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
  const gear = page.getByRole('button', { name: 'Settings', exact: true })
  await gear.hover()
  const tip = page.locator('.tooltip[role="tooltip"]')
  await expect(tip).toBeVisible({ timeout: 5_000 })
  await expect(tip).toContainText('Settings')
  await expectInsideWindow(page, tip, 'gear tooltip')
  await expectNoOverlapWithAnchor(page, gear, tip)
})

test('thumb hover shows the full path tooltip below the cell, not over it', async ({ page }) => {
  await bootWithResults(page)
  const thumb = page.locator('.grid button.thumb').first()
  await thumb.hover()
  const tip = page.locator('.tooltip[role="tooltip"]')
  await expect(tip).toBeVisible({ timeout: 5_000 })
  await expect(tip).toContainText(/fixtures/)
  await expectInsideWindow(page, tip, 'thumb tooltip')
  await expectNoOverlapWithAnchor(page, thumb, tip)
})

test('no tooltip on controls whose label is already visible text', async ({ page }) => {
  await bootWithResults(page)
  // "Search by image" and "Match text in images" show their text already
  await page.getByRole('button', { name: /Search by image/ }).hover()
  await page.locator('.switch', { hasText: 'Match text in images' }).hover()
  await page.waitForTimeout(600) // past the hover delay
  expect(await page.locator('.tooltip').count(), 'no tooltip on visible-text controls').toBe(0)
  // the indexing status shows its text; hovering it must not produce a tooltip either
  await page.locator('.index-status').hover()
  await page.waitForTimeout(600)
  expect(await page.locator('.tooltip').count()).toBe(0)
})

test('no native title attributes remain on any element across the main surfaces', async ({ page }) => {
  await bootWithResults(page)
  expect(await page.locator('[title]').count(), 'no title attrs on the grid').toBe(0)
  const dialog = await openViewerFromSearch(page, 'photo')
  expect(await dialog.locator('[title]').count(), 'no title attrs in the viewer').toBe(0)
  await page.keyboard.press('Escape')
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  for (const sec of ['Library', 'Search quality', 'Indexing', 'Search', 'Appearance', 'Storage & privacy', 'About']) {
    await page.getByRole('button', { name: sec, exact: true }).click()
    await page.waitForTimeout(120)
    expect(await page.locator('.overlay-full [title]').count(), `no title attrs in settings/${sec}`).toBe(0)
  }
})
