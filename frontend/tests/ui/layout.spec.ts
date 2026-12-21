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

const VIEWS = ['library', 'timeline', 'duplicates', 'activity', 'settings', 'locations'] as const

for (const w of [640, 1280, 2560]) {
  test.describe(`width ${w} other views`, () => {
    test.use({ viewport: { width: w, height: 800 } })
    for (const v of VIEWS) {
      test(`${v} view has no overflow or clipped controls`, async ({ page }) => {
        await installMock(page, { onboarded: true, indexing: { processed: 5, total: 23 } })
        await page.goto(`/#/${v}`)
        await page.waitForTimeout(700)
        await expectNoPageHScroll(page)
        await expectNoHorizontalOverflow(page)
        await expectNoChromeOverlap(page)
        if (v !== 'settings') await expectFolderInputNotClipped(page)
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
    await expectFolderInputNotClipped(page)
  })
})
