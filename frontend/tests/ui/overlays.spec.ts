import { test, expect } from 'playwright/test'
import type { Page } from 'playwright/test'
import { installMock } from './mockApi'
import { bootWithResults, expectSameBox, expectNoPageHScroll } from './helpers'

// Phase 1.2: opening any select, popover or menu must not shift anything else
// and must stay inside the window.

async function expectInsideWindow(page: Page, locator: ReturnType<Page['locator']>, what: string): Promise<void> {
  const box = await locator.boundingBox()
  expect(box, `${what} should have a box`).not.toBeNull()
  const vw = await page.evaluate(() => window.innerWidth)
  const vh = await page.evaluate(() => window.innerHeight)
  expect(box!.x, `${what} left ${box!.x} >= 0`).toBeGreaterThanOrEqual(-0.5)
  expect(box!.y, `${what} top ${box!.y} >= 0`).toBeGreaterThanOrEqual(-0.5)
  expect(box!.x + box!.width, `${what} right ${box!.x + box!.width} <= ${vw}`).toBeLessThanOrEqual(vw + 0.5)
  expect(box!.y + box!.height, `${what} bottom ${box!.y + box!.height} <= ${vh}`).toBeLessThanOrEqual(vh + 0.5)
}

const SIZES: [number, number][] = [[640, 480], [800, 600], [1280, 800], [2560, 1440]]

for (const [w, h] of SIZES) {
  test.describe(`viewport ${w}x${h}`, () => {
    test.use({ viewport: { width: w, height: h } })

    test('filters popover stays inside the window and shifts nothing', async ({ page }) => {
      await bootWithResults(page)
      const searchBefore = await page.getByRole('searchbox', { name: 'Search your files' }).boundingBox()
      const navBefore = await page.locator('.titlebar .brand').boundingBox()
      const scrollWBefore = await page.evaluate(() => document.documentElement.scrollWidth)

      await page.getByRole('button', { name: /Filters/ }).evaluate((el) => (el as HTMLElement).click())
      const pop = page.locator('.filters-pop')
      await expect(pop).toBeVisible()
      await expectInsideWindow(page, pop, 'filters popover')

      expectSameBox(await page.getByRole('searchbox', { name: 'Search your files' }).boundingBox(), searchBefore, 'search box')
      expectSameBox(await page.locator('.titlebar .brand').boundingBox(), navBefore, 'titlebar brand')
      expect(await page.evaluate(() => document.documentElement.scrollWidth), 'no scrollbar toggled').toBe(scrollWBefore)
      await expectNoPageHScroll(page)

      // nested select inside the popover also stays inside the window
      await page.getByRole('button', { name: 'Folder', exact: true }).evaluate((el) => (el as HTMLElement).click())
      const listbox = page.getByRole('listbox', { name: 'Folder', exact: true })
      await expect(listbox).toBeVisible()
      await expectInsideWindow(page, listbox, 'folder listbox')
      await page.keyboard.press('Escape')
      await page.keyboard.press('Escape')
      await expect(pop).toHaveCount(0)
    })

    test('settings device select stays inside the window and shifts nothing', async ({ page }) => {
      await installMock(page, { onboarded: true })
      await page.goto('/')
      await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
      await page.getByRole('button', { name: 'Settings', exact: true }).click()
      const heading = page.getByRole('heading', { name: 'Settings', exact: true })
      await expect(heading).toBeVisible()
      await expect(page.locator('.settings-view')).toBeVisible()
      await page.getByRole('button', { name: 'Search quality', exact: true }).click()
      const deviceBtn = page.getByRole('button', { name: 'Device', exact: true })
      await deviceBtn.scrollIntoViewIfNeeded() // a user scrolls to reach the control first
      await page.waitForTimeout(100)
      const titleBefore = await heading.boundingBox()
      // el.click() so Playwright's own scroll-into-view before a real click
      // can't move the page; we are testing that the overlay itself shifts nothing
      await deviceBtn.evaluate((el) => (el as HTMLElement).click())
      const listbox = page.getByRole('listbox', { name: 'Device', exact: true })
      await expect(listbox).toBeVisible()
      await expectInsideWindow(page, listbox, 'device listbox')
      expectSameBox(await heading.boundingBox(), titleBefore, 'settings heading')
      await page.keyboard.press('Escape')
    })
  })
}

test('opening the viewer does not shift the grid or toggle a scrollbar', async ({ page }) => {
  await bootWithResults(page)
  const scrollWBefore = await page.evaluate(() => document.documentElement.scrollWidth)
  const thumbBefore = await page.locator('.grid button.thumb').first().boundingBox()
  await page.locator('.grid button.thumb').first().click()
  await expect(page.getByRole('dialog')).toBeVisible()
  expectSameBox(await page.locator('.grid button.thumb').first().boundingBox(), thumbBefore, 'grid cell')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(scrollWBefore)
})
