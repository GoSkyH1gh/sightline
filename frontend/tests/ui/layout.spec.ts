import { test, expect } from 'playwright/test'
import type { Page } from 'playwright/test'
import { installMock } from './mockApi'
import { bootWithResults, expectNoHorizontalOverflow, expectNoPageHScroll, expectNoChromeOverlap, expectFolderInputNotClipped } from './helpers'

// Phase 1.4: no overflow, clipping or overlapping interactive elements at
// 640/800/1024/1280/1920/2560 px wide, at 100%, 125% and 150% display scaling.
// Folder path inputs must never be cut off.

const WIDTHS = [640, 800, 1024, 1280, 1920, 2560]

async function checkSearchView(page: Page): Promise<void> {
  await bootWithResults(page)
  await expectNoPageHScroll(page)
  await expectNoHorizontalOverflow(page)
  await expectNoChromeOverlap(page)
  await expectFolderInputNotClipped(page)
}

for (const w of WIDTHS) {
  test.describe(`width ${w} @100%`, () => {
    test.use({ viewport: { width: w, height: 800 } })
    test('search view with results has no overflow or clipped controls', async ({ page }) => {
      await checkSearchView(page)
    })
  })
}

for (const w of WIDTHS) {
  test.describe(`width ${w} @150%`, () => {
    test.use({ viewport: { width: w, height: 800 }, deviceScaleFactor: 1.5 })
    test('search view with results has no overflow or clipped controls', async ({ page }) => {
      await checkSearchView(page)
    })
  })
}

for (const w of [1024, 1920]) {
  test.describe(`width ${w} @125%`, () => {
    test.use({ viewport: { width: w, height: 800 }, deviceScaleFactor: 1.25 })
    test('search view with results has no overflow or clipped controls', async ({ page }) => {
      await checkSearchView(page)
    })
  })
}

const SURFACES = ['grid', 'settings', 'duplicates'] as const

for (const w of [640, 1280, 2560]) {
  test.describe(`width ${w} other views`, () => {
    test.use({ viewport: { width: w, height: 800 } })
    for (const v of SURFACES) {
      test(`${v} surface has no overflow or clipped controls`, async ({ page }) => {
        await installMock(page, { onboarded: true, indexing: { processed: 5, total: 23 } })
        await page.goto('/')
        await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
        if (v === 'settings') {
          await page.getByRole('button', { name: 'Settings', exact: true }).click()
          await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible()
        } else if (v === 'duplicates') {
          await page.getByRole('button', { name: 'Settings', exact: true }).click()
          await page.getByRole('button', { name: 'Review duplicates' }).click()
          await expect(page.getByRole('dialog', { name: 'Find duplicates' })).toBeVisible()
        } else {
          await page.getByRole('searchbox', { name: 'Search your files' }).fill('photo')
          await expect(page.locator('.grid button.thumb').first()).toBeVisible({ timeout: 20_000 })
        }
        await page.waitForTimeout(400)
        await expectNoPageHScroll(page)
        await expectNoHorizontalOverflow(page)
        await expectNoChromeOverlap(page)
      })
    }
  })
}

test.describe('first-run screen', () => {
  test.use({ viewport: { width: 640, height: 480 } })
  test('setup screen fits at 640px', async ({ page }) => {
    await installMock(page, { onboarded: false })
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toBeVisible()
    await expectNoPageHScroll(page)
    await expectNoHorizontalOverflow(page)
  })
})

test.describe('empty library (onboarded, nothing indexed)', () => {
  test.use({ viewport: { width: 800, height: 600 } })
  test('empty state fits and offers add folder', async ({ page }) => {
    await installMock(page, { onboarded: true, empty: true })
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Index a folder to get started' })).toBeVisible()
    await expectNoPageHScroll(page)
    await expectNoHorizontalOverflow(page)
      })
})


test('a 250-char emoji filename renders without overflow at 640 px and keeps its full accessible name', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 800 })
  await installMock(page, { onboarded: true, weirdName: true })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  await expectNoHorizontalOverflow(page)
  await expectNoPageHScroll(page)
  const weird = page.locator('button.thumb[aria-label*="😀"]')
  await expect(weird).toBeVisible()
  const label = await weird.getAttribute('aria-label')
  expect(label, 'thumb aria-label carries the full weird name').toMatch(/^Open image /)
  // 60 emoji (2 UTF-16 units each) + 'photo.jpg' = 129 chars + 'Open image ' prefix
  expect(label!.length, 'full ~250-byte name, not truncated').toBeGreaterThan(130)
  expect(label).toContain('photo.jpg')
})

test.describe('settings library tab', () => {
  test('folder rows are inset from the section card edges', async ({ page }) => {
    await installMock(page, { onboarded: true })
    await page.goto('/')
    await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByRole('button', { name: 'Library', exact: true }).click()
    const row = page.locator('.library-folder-row').first()
    await expect(row).toBeVisible()
    const rowBox = (await row.boundingBox())!
    const cardBox = (await page.locator('.settings-section').first().boundingBox())!
    expect(rowBox.x - cardBox.x, 'folder row has left inset').toBeGreaterThanOrEqual(12)
    expect(cardBox.x + cardBox.width - (rowBox.x + rowBox.width), 'folder row has right inset').toBeGreaterThanOrEqual(12)
  })
})

test.describe('settings storage tab', () => {
  test.use({ viewport: { width: 800, height: 600 } })
  test('the index-size breakdown wraps inside the card instead of overflowing on one line', async ({ page }) => {
    await installMock(page, { onboarded: true })
    await page.goto('/')
    await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByRole('button', { name: 'Storage & privacy', exact: true }).click()
    const sub = page.locator('.storage-stat-sub')
    await expect(sub).toBeVisible()
    await expect(sub).toContainText(/library data/)
    await expect(sub).toContainText(/models/)
    // the breakdown stays inside the section card and the page never scrolls sideways
    const subBox = (await sub.boundingBox())!
    const cardBox = (await page.locator('.settings-section').first().boundingBox())!
    expect(subBox.x + subBox.width, `breakdown right edge ${subBox.x + subBox.width} inside card right ${cardBox.x + cardBox.width}`).toBeLessThanOrEqual(cardBox.x + cardBox.width + 0.5)
    await expectNoPageHScroll(page)
    await expectNoHorizontalOverflow(page)
  })
})
