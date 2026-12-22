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
  // trash the group (arm, then a deliberate confirm click past the double-click threshold)
  const trash = dups.getByRole('button', { name: /Move duplicates to the recycle bin/i }).first()
  await trash.click()
  await page.waitForTimeout(500)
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
  await expect(page.locator('.gallery-head')).toContainText('Similar photos', { timeout: 20_000 })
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
  await expect(page.locator('.gallery-sub')).toContainText(/Searching/i)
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
  await expect(page.locator('.gallery-head')).toContainText('Similar photos', { timeout: 20_000 })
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

test('a slow earlier search cannot overwrite a newer one', async ({ page }) => {
  await installMock(page, { onboarded: true })
  // first /search is artificially slow; later ones answer immediately
  let n = 0
  await page.route(`${API}/search`, async (route) => {
    n += 1
    if (n === 1) {
      await new Promise((r) => setTimeout(r, 1500))
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{ id: 999, image_path: '/fixtures/photos/stale.jpg', thumb: null, date_taken: '2026-01-01', indexed_at: '2026-01-01', width: 10, height: 10, kind: 'image', pages: null, gps_lat: null, gps_lon: null, score: 0.9, folder: '/fixtures/photos', hash: 'stale' }]),
      })
      return
    }
    await route.continue()
  })
  await page.goto('/')
  const search = page.getByRole('searchbox', { name: 'Search your files' })
  await search.fill('zzz stale')
  await search.fill('photos')
  await expect(page.locator('.gallery-head')).toContainText('Results for', { timeout: 20_000 })
  await page.waitForTimeout(2000) // let the slow first response land (or be aborted)
  await expect(page.locator('.gallery-head')).toContainText('photos')
  await expect(page.locator('.gallery-head')).not.toContainText('zzz')
  await expect(page.locator('.grid')).not.toContainText('stale.jpg')
})

test('dropping an image while the viewer is open does not fire a visual search', async ({ page }) => {
  let imageSearches = 0
  await installMock(page, { onboarded: true })
  await page.route(`${API}/api/search-image**`, async (route) => {
    imageSearches += 1
    await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
  })
  await page.goto('/')
  await page.locator('.grid button.thumb').first().click()
  const viewer = page.getByRole('dialog', { name: /Image viewer/ })
  await expect(viewer).toBeVisible()
  await page.locator('.app, main').first().evaluate((el) => {
    const dt = new DataTransfer()
    dt.items.add(new File(['x'], 'pic.png', { type: 'image/png' }))
    el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
  })
  await page.waitForTimeout(600)
  expect(imageSearches).toBe(0)
  await expect(viewer).toBeVisible()
})

test('clearing the search field returns to the whole library', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  const search = page.getByRole('searchbox', { name: 'Search your files' })
  await search.fill('photo')
  await expect(page.locator('.gallery-head')).toContainText('Results for', { timeout: 20_000 })
  await search.fill('')
  await expect(page.getByRole('heading', { name: 'Your photos' })).toBeVisible({ timeout: 20_000 })
  expect(page.url()).not.toContain('q=')
})

test('wheel over an open settings overlay does not scroll the grid behind it', async ({ page }) => {
  await installMock(page, { onboarded: true, huge: 3000 })
  await page.goto('/')
  await expect(page.locator('.grid button.thumb').first()).toBeVisible({ timeout: 20_000 })
  await page.locator('main.main').evaluate((el) => { el.scrollTop = 2000 })
  await page.waitForTimeout(300)
  const before = await page.locator('main.main').evaluate((el) => el.scrollTop)
  expect(before).toBeGreaterThan(100)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible()
  await page.locator('.overlay-full').hover()
  await page.mouse.wheel(0, 3000)
  await page.waitForTimeout(400)
  const after = await page.locator('main.main').evaluate((el) => el.scrollTop)
  expect(after).toBe(before)
})

test('grid uses roving tabindex: few Tab presses from search to the first photo', async ({ page }) => {
  await installMock(page, { onboarded: true, huge: 3000 })
  await page.goto('/')
  const search = page.getByRole('searchbox', { name: 'Search your files' })
  await expect(page.locator('.grid button.thumb').first()).toBeVisible({ timeout: 20_000 })
  await search.focus()
  let tabs = 0
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press('Tab')
    tabs += 1
    const cls = await page.evaluate(() => (document.activeElement as HTMLElement)?.className ?? '')
    if (String(cls).includes('thumb')) break
  }
  // the toolbar sits between search and grid; what matters is that the grid
  // itself contributes a single tab stop (roving tabindex), not one per cell
  expect(tabs, `reached a photo cell after ${tabs} Tab presses`).toBeLessThanOrEqual(9)
  // only one cell is tabbable at a time
  const tabbable = await page.locator('.grid button.thumb[tabindex="0"]').count()
  expect(tabbable).toBe(1)
})

test('pasting an image runs a visual search', async ({ page }) => {
  let imageSearches = 0
  await installMock(page, { onboarded: true })
  await page.route(`${API}/api/search-image**`, async (route) => {
    imageSearches += 1
    await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
  })
  await page.goto('/')
  await expect(page.locator('.grid button.thumb').first()).toBeVisible({ timeout: 20_000 })
  await page.evaluate(() => {
    const dt = new DataTransfer()
    dt.items.add(new File(['x'], 'shot.png', { type: 'image/png' }))
    window.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  })
  await page.waitForTimeout(600)
  expect(imageSearches).toBe(1)
})

test('ArrowDown moves focus to a lower visual row in the grid', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  const first = page.locator('.grid button.thumb').first()
  await expect(first).toBeVisible({ timeout: 20_000 })
  await first.focus()
  const topBefore = await first.evaluate((el) => el.getBoundingClientRect().top)
  await page.keyboard.press('ArrowDown')
  const active = page.locator('.grid button.thumb:focus')
  await expect(active).toHaveCount(1)
  const topAfter = await active.evaluate((el) => el.getBoundingClientRect().top)
  expect(topAfter, 'focus moved to a lower row').toBeGreaterThan(topBefore + 2)
})

test('viewer uses the full window width at 2560px (no 860px modal cap)', async ({ page }) => {
  await page.setViewportSize({ width: 2560, height: 1440 })
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await page.locator('.grid button.thumb').first().click()
  const viewer = page.getByRole('dialog', { name: /Image viewer/ })
  await expect(viewer).toBeVisible()
  await page.waitForTimeout(600)
  const stageW = await page.locator('.lightbox-stage').evaluate((el) => el.getBoundingClientRect().width)
  expect(stageW, `stage width ${stageW} should approach the window`).toBeGreaterThan(1400)
})

test('folder filter chip truncates instead of overflowing at 640px', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 480 })
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.locator('.grid button.thumb').first()).toBeVisible({ timeout: 20_000 })
  // pick the folder filter and select a folder with a very long name
  await page.getByRole('button', { name: 'Filters' }).click()
  const folderSelect = page.locator('.filters-pop [role="listbox"]').first()
  // open the Folder select (first combobox in the popover)
  await page.locator('.filters-pop .select-btn').first().click()
  await page.locator('.filters-pop [role="option"]').nth(1).click() // skip 'All folders'
  await page.keyboard.press('Escape')
  const chip = page.locator('.filter-chip').first()
  await expect(chip).toBeVisible()
  const box = await chip.evaluate((el) => el.getBoundingClientRect())
  expect(box.right, `chip right edge ${box.right} within window`).toBeLessThanOrEqual(640)
})


test('double-clicking "Reset everything" only arms the confirm, a later click fires once', async ({ page }) => {
  let resets = 0
  await installMock(page, { onboarded: true })
  await page.route(`${API}/api/factory-reset`, async (route) => {
    resets += 1
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'ok', settings: {} }) })
  })
  await page.goto('/')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Storage & privacy', exact: true }).click()
  const btn = page.getByRole('button', { name: /Reset everything|Confirm: reset everything/i })
  await btn.scrollIntoViewIfNeeded()
  // two clicks ~150ms apart = one double-click gesture: arm only, no request
  await btn.click()
  await page.waitForTimeout(150)
  await btn.click()
  await page.waitForTimeout(500)
  expect(resets, 'a double-click must not fire the factory reset').toBe(0)
  await expect(page.getByRole('button', { name: /click again to confirm/i })).toBeVisible()
  // a deliberate later click confirms
  await page.waitForTimeout(400)
  await btn.click()
  await page.waitForTimeout(500)
  expect(resets).toBe(1)
})

test('double-clicking "Remove from index" in the context menu sends one remove request', async ({ page }) => {
  let removes = 0
  await installMock(page, { onboarded: true })
  await page.route(`${API}/api/remove-file`, async (route) => {
    removes += 1
    await new Promise((r) => setTimeout(r, 400)) // keep the first request in flight
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'ok' }) })
  })
  await page.goto('/')
  const thumb = page.locator('.grid button.thumb').first()
  await thumb.waitFor()
  await thumb.click({ button: 'right' })
  const rm = page.getByRole('menuitem', { name: 'Remove from index' })
  await rm.click()
  await page.keyboard.press('Escape') // close the menu so the second click reopens it
  await thumb.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Remove from index' }).click()
  await page.waitForTimeout(900)
  expect(removes, `remove posted ${removes} times`).toBe(1)
})

test('double-clicking "Find similar" sends one similar-search request', async ({ page }) => {
  let similars = 0
  await installMock(page, { onboarded: true })
  await page.route(`${API}/api/search-similar`, async (route) => {
    similars += 1
    await new Promise((r) => setTimeout(r, 400))
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) })
  })
  await page.goto('/')
  await page.locator('.grid button.thumb').first().waitFor()
  const similar = page.locator('button[aria-label^="Find similar images"]').first()
  await similar.click()
  await page.waitForTimeout(150)
  await similar.click()
  await page.waitForTimeout(900)
  expect(similars, `similar posted ${similars} times`).toBe(1)
})
