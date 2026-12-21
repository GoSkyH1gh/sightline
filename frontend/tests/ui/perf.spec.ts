import { test, expect } from 'playwright/test'

import { installMock } from './mockApi'

// Phase 3 perf findings as failing tests: a huge library must not grow the DOM
// without bound, and the 2.5 s status poll while indexing must not freeze the
// UI (no long task > 500 ms while a big grid is loaded).

test('huge library: loaded pages stay windowed and status polls cause no long tasks', async ({ page }) => {
  test.setTimeout(120_000)
  await installMock(page, { onboarded: true, huge: 20_000, indexing: { processed: 3, total: 23 } })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 30_000 })
  // load ten more pages (2,000 extra rows)
  for (let i = 0; i < 10; i++) {
    const btn = page.getByRole('button', { name: /Load more/ })
    if (!(await btn.count())) break
    await btn.click()
    await page.waitForTimeout(120)
  }
  // data really grew (the Load more button reports the loaded count)...
  await expect(page.getByRole('button', { name: /Load more/ })).toContainText('2200/20,080')
  // ...but mounted cells stay windowed around the scroll position
  const loaded = await page.locator('.grid button.thumb').count()
  expect(loaded, `mounted thumbs stay windowed (got ${loaded})`).toBeLessThanOrEqual(600)
  expect(loaded, 'a window of cells is mounted').toBeGreaterThan(4)
  // scrolling to the bottom keeps the window bounded and shows late months
  await page.locator('main.main').evaluate((el) => { el.scrollTop = el.scrollHeight })
  await page.waitForTimeout(500)
  const afterScroll = await page.locator('.grid button.thumb').count()
  expect(afterScroll, `still windowed after jumping to the bottom (got ${afterScroll})`).toBeLessThanOrEqual(600)

  // sample rAF gaps for 8 s while the 2.5 s status poll runs against the big grid
  const maxGap = await page.evaluate(() => new Promise<number>((resolve) => {
    let max = 0
    let last = performance.now()
    const t0 = last
    const loop = () => {
      const now = performance.now()
      max = Math.max(max, now - last)
      last = now
      if (now - t0 < 8000) requestAnimationFrame(loop)
      else resolve(max)
    }
    requestAnimationFrame(loop)
  }))
  expect(maxGap, `no long task while polling a loaded grid (max rAF gap ${maxGap.toFixed(0)} ms)`).toBeLessThan(500)
})


test('load more uses the keyset cursor (before param) instead of deep offsets', async ({ page }) => {
  await installMock(page, { onboarded: true, huge: 500 })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 30_000 })
  const requests: string[] = []
  page.on('request', (r) => { if (r.url().includes('/api/files')) requests.push(r.url()) })
  const btn = page.getByRole('button', { name: /Load more/ })
  await expect(btn).toBeVisible()
  await btn.click()
  await page.waitForTimeout(300)
  await btn.click()
  await page.waitForTimeout(300)
  const beforeReqs = requests.filter((u) => u.includes('before='))
  expect(beforeReqs.length, 'pages after the first must send the before cursor').toBeGreaterThanOrEqual(2)
  expect(requests.some((u) => /offset=[1-9]/.test(u)), 'no deep offset pagination').toBe(false)
  // no duplicate tiles after paging
  const ids = await page.evaluate(() => Array.from(document.querySelectorAll('.grid button.thumb')).map((b) => b.getAttribute('aria-label')))
  expect(new Set(ids).size).toBe(ids.length)
})
