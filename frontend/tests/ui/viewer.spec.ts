import { test, expect } from 'playwright/test'
import type { Page } from 'playwright/test'
import { installMock } from './mockApi'
import { bootWithResults, openViewerFromSearch, expectSameBox } from './helpers'

// Phase 1.1: the photo viewer must fit the image inside the window at every
// size, never scroll the page behind it, never shift the grid, and Esc must
// close it and return focus to the thumbnail that opened it.

const SIZES: [number, number][] = [[640, 480], [800, 600], [1024, 768], [1280, 800], [1920, 1080], [2560, 1440]]

async function boot(page: Page): Promise<void> {
  await bootWithResults(page)
}

for (const [w, h] of SIZES) {
  test.describe(`viewport ${w}x${h}`, () => {
    test.use({ viewport: { width: w, height: h } })

    test('very wide image (6000x400) fits the window', async ({ page }) => {
      await installMock(page, { onboarded: true })
      await page.goto('/')
      const dialog = await openViewerFromSearch(page, 'panorama')
      const img = dialog.locator('img')
      await expect(img).toBeVisible()
      await expect.poll(async () => await img.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(6000)
      const box = await img.boundingBox()
      expect(box, 'image should have a box').not.toBeNull()
      expect(box!.x, 'image left inside window').toBeGreaterThanOrEqual(-0.5)
      expect(box!.y, 'image top inside window').toBeGreaterThanOrEqual(-0.5)
      expect(box!.x + box!.width, `image right ${box!.x + box!.width} <= ${w}`).toBeLessThanOrEqual(w + 0.5)
      expect(box!.y + box!.height, `image bottom ${box!.y + box!.height} <= ${h}`).toBeLessThanOrEqual(h + 0.5)
    })

    test('very tall image (400x6000) fits the window', async ({ page }) => {
      await installMock(page, { onboarded: true })
      await page.goto('/')
      const dialog = await openViewerFromSearch(page, 'scroll')
      const img = dialog.locator('img')
      await expect(img).toBeVisible()
      await expect.poll(async () => await img.evaluate((el) => (el as HTMLImageElement).naturalHeight)).toBe(6000)
      const box = await img.boundingBox()
      expect(box, 'image should have a box').not.toBeNull()
      expect(box!.x, 'image left inside window').toBeGreaterThanOrEqual(-0.5)
      expect(box!.y, 'image top inside window').toBeGreaterThanOrEqual(-0.5)
      expect(box!.x + box!.width, `image right ${box!.x + box!.width} <= ${w}`).toBeLessThanOrEqual(w + 0.5)
      expect(box!.y + box!.height, `image bottom ${box!.y + box!.height} <= ${h}`).toBeLessThanOrEqual(h + 0.5)
    })

    test('opening the viewer shifts nothing and locks background scroll; Esc closes and restores focus', async ({ page }) => {
      await boot(page)
      const firstThumb = page.locator('.grid button.thumb').first()
      const thumbBoxBefore = await firstThumb.boundingBox()
      const searchBoxBefore = await page.getByRole('searchbox', { name: 'Search your files' }).boundingBox()
      const mainScrollBefore = await page.locator('main.main').evaluate((el) => el.scrollTop)
      const pageScrollBefore = await page.evaluate(() => window.scrollY)

      await firstThumb.click()
      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible()

      // nothing behind moved
      expectSameBox(await firstThumb.boundingBox(), thumbBoxBefore, 'first thumbnail')
      expectSameBox(await page.getByRole('searchbox', { name: 'Search your files' }).boundingBox(), searchBoxBefore, 'search box')

      // background locked: wheel over the backdrop must not scroll the page
      expect(await page.evaluate(() => document.body.style.overflow)).toBe('hidden')
      await page.mouse.move(w / 2, h / 2)
      await page.mouse.wheel(0, 400)
      await page.mouse.wheel(0, -400)
      expect(await page.locator('main.main').evaluate((el) => el.scrollTop)).toBe(mainScrollBefore)
      expect(await page.evaluate(() => window.scrollY)).toBe(pageScrollBefore)

      // Esc closes and focus returns to the thumbnail that opened it
      await page.keyboard.press('Escape')
      await expect(dialog).toHaveCount(0)
      await expect(firstThumb).toBeFocused()
    })
  })
}

test.describe('viewer at 150% display scaling', () => {
  test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1.5 })
  test('wide and tall images still fit', async ({ page }) => {
    await installMock(page, { onboarded: true })
    await page.goto('/')
    for (const q of ['panorama', 'scroll']) {
      const dialog = await openViewerFromSearch(page, q)
      const img = dialog.locator('img')
      await expect(img).toBeVisible()
      const box = await img.boundingBox()
      expect(box!.x + box!.width).toBeLessThanOrEqual(1280 + 0.5)
      expect(box!.y + box!.height).toBeLessThanOrEqual(800 + 0.5)
      await page.keyboard.press('Escape')
    }
  })
})

// Phase 3 viewer upgrade (VISION.md): full details (name, date, folder, size),
// the four actions, and Z / click to toggle 100% zoom with panning contained.

test('viewer shows folder and file size in the details and offers copy picture + remove from index', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await installMock(page, { onboarded: true })
  await page.goto('/')
  const dialog = await openViewerFromSearch(page, 'photo')
  await expect(dialog.locator('img')).toBeVisible()
  // the viewer copies the image itself, not the path (path stays in the
  // right-click menu on the grid and in the visible path bar)
  await expect(dialog.getByRole('button', { name: 'Copy picture' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Copy path' })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Copy picture' }).click()
  await expect.poll(async () => await page.evaluate(async () => {
    const items = await navigator.clipboard.read()
    return items.some((i) => i.types.includes('image/png'))
  }), 'clipboard holds a PNG image').toBe(true)
  await expect(dialog.getByRole('button', { name: 'Remove from index' })).toBeVisible()
  // meta bar carries date, dimensions, folder and size (from /api/file)
  const meta = dialog.locator('.lightbox-meta')
  await expect(meta).toContainText('photos')
  await expect(meta).toContainText(/\d+\s?(B|KB|MB)/)
  // remove from index drops the file from the index (and the viewer closes)
  const before = await page.locator('.grid button.thumb').count()
  await dialog.getByRole('button', { name: 'Remove from index' }).click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(async () => await page.locator('.grid button.thumb').count()).toBe(before - 1)
  // the trigger thumb is gone from the grid — focus must land on #main, not <body>
  await expect.poll(() => page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName)).toBe('main')
})

test('in Tauri mode Copy picture uses the native clipboard command', async ({ page }) => {
  await installMock(page, { onboarded: true, tauri: true })
  await page.goto('/')
  const dialog = await openViewerFromSearch(page, 'photo')
  await expect(dialog.locator('img')).toBeVisible()
  await dialog.getByRole('button', { name: 'Copy picture' }).click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __sightlineInvokes: string[] }).__sightlineInvokes ?? []))
    .toContain('copy_image_to_clipboard')
  await expect(page.getByText('Picture copied to the clipboard.')).toBeVisible()
})

test('Z and clicking the image toggle 100% zoom; panning stays inside the viewer', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  const dialog = await openViewerFromSearch(page, 'panorama')
  const img = dialog.locator('img')
  await expect(img).toBeVisible()
  await expect.poll(async () => await img.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(6000)
  const fitBox = await img.boundingBox()
  expect(fitBox!.width, 'fits the window when not zoomed').toBeLessThanOrEqual(1280 + 0.5)

  await page.keyboard.press('z')
  await expect.poll(async () => (await img.boundingBox())!.width).toBe(6000)
  const stage = dialog.locator('.lightbox-stage')
  expect(await stage.evaluate((el) => el.scrollWidth > el.clientWidth), 'stage scrolls horizontally when zoomed').toBe(true)
  // wheel over the zoomed image pans the stage, never the page behind
  const mainScrollBefore = await page.locator('main.main').evaluate((el) => el.scrollTop)
  await page.mouse.move(640, 400)
  await page.mouse.wheel(300, 0) // horizontal pan — the panorama overflows sideways
  await page.waitForTimeout(250)
  const stageScroll = await stage.evaluate((el) => el.scrollTop + el.scrollLeft)
  expect(stageScroll, 'stage panned').toBeGreaterThan(0)
  expect(await page.locator('main.main').evaluate((el) => el.scrollTop), 'page behind did not scroll').toBe(mainScrollBefore)

  // Z again (or clicking the image) returns to fit
  await page.keyboard.press('z')
  await expect.poll(async () => (await img.boundingBox())!.width).toBeLessThanOrEqual(1280 + 0.5)
  await page.keyboard.press('z')
  await expect.poll(async () => (await img.boundingBox())!.width).toBe(6000)
  await img.click()
  await expect.poll(async () => (await img.boundingBox())!.width).toBeLessThanOrEqual(1280 + 0.5)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})
