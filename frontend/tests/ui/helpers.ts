import { expect } from 'playwright/test'
import type { Locator, Page } from 'playwright/test'
import { installMock } from './mockApi'
import type { MockOptions } from './mockApi'

/** Compare two bounding boxes with sub-pixel tolerance. */
export function expectSameBox(actual: { x: number; y: number; width: number; height: number } | null, expected: { x: number; y: number; width: number; height: number } | null, what: string): void {
  expect(actual, `${what} should exist`).not.toBeNull()
  expect(expected, `${what} (expected) should exist`).not.toBeNull()
  const a = actual!
  const b = expected!
  expect(Math.abs(a.x - b.x), `${what} x moved: ${a.x} vs ${b.x}`).toBeLessThan(0.5)
  expect(Math.abs(a.y - b.y), `${what} y moved: ${a.y} vs ${b.y}`).toBeLessThan(0.5)
  expect(Math.abs(a.width - b.width), `${what} width changed: ${a.width} vs ${b.width}`).toBeLessThan(0.5)
  expect(Math.abs(a.height - b.height), `${what} height changed: ${a.height} vs ${b.height}`).toBeLessThan(0.5)
}

/** Every visible interactive element must sit inside the window horizontally. */
export async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const bad = await page.evaluate(() => {
    const vw = window.innerWidth
    const out: string[] = []
    const els = document.querySelectorAll('button, input, textarea, select, a[href], [role="button"], [role="listbox"], [role="option"], [role="dialog"]')
    for (const el of els) {
      const r = el.getBoundingClientRect()
      if (r.width === 0 || r.height === 0) continue
      const style = getComputedStyle(el)
      if (style.visibility === 'hidden' || style.display === 'none') continue
      if (el.closest('.visually-hidden') || el.getAttribute('aria-hidden') === 'true') continue // intentionally offscreen helpers
      if (r.width > vw + 1) continue // full-width container, not a control
      if (r.left < -0.5 || r.right > vw + 0.5) {
        out.push(`${el.tagName.toLowerCase()}.${(el as HTMLElement).className} "${(el.textContent || '').trim().slice(0, 40)}" left=${r.left.toFixed(1)} right=${r.right.toFixed(1)} vw=${vw}`)
      }
    }
    return out
  })
  expect(bad, `elements overflowing the window horizontally:\n${bad.join('\n')}`).toEqual([])
}

/** The page itself must not scroll horizontally. */
export async function expectNoPageHScroll(page: Page): Promise<void> {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }))
  expect(scrollWidth, `horizontal page scroll: scrollWidth=${scrollWidth} innerWidth=${innerWidth}`).toBeLessThanOrEqual(innerWidth + 1)
}

/** Visible controls in chrome (topbar/sidebar) must not overlap each other. */
export async function expectNoChromeOverlap(page: Page): Promise<void> {
  const overlaps = await page.evaluate(() => {
    const els = Array.from(document.querySelectorAll<HTMLElement>('.titlebar button, .titlebar input, .searchrow button, .searchrow input, .searchrow a'))
    const vis = els.filter((el) => {
      const r = el.getBoundingClientRect()
      const s = getComputedStyle(el)
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'
    })
    const out: string[] = []
    // controls that live inside the same widget (e.g. the clear button inside
    // the search form) intentionally sit on top of each other's box
    const WIDGET = '.search-form,.thumb-wrap,.select,.filters-wrap,.folder-row,.ocr-toggle,.switch,.job-head,.model-card,.lightbox-top,.filters-pop,.library-folder-row'
    for (let i = 0; i < vis.length; i++) {
      for (let j = i + 1; j < vis.length; j++) {
        const wa = vis[i].closest(WIDGET)
        const wb = vis[j].closest(WIDGET)
        if (wa && wa === wb) continue
        if (vis[i].contains(vis[j]) || vis[j].contains(vis[i])) continue
        const a = vis[i].getBoundingClientRect()
        const b = vis[j].getBoundingClientRect()
        const ix = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left))
        const iy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))
        if (ix * iy > 4) {
          out.push(`"${(vis[i].textContent || vis[i].getAttribute('aria-label') || '').trim().slice(0, 30)}" overlaps "${(vis[j].textContent || vis[j].getAttribute('aria-label') || '').trim().slice(0, 30)}" (${(ix * iy).toFixed(0)}px²)`)
        }
      }
    }
    return out
  })
  expect(overlaps, `overlapping chrome controls:\n${overlaps.join('\n')}`).toEqual([])
}

/** The folder path input (in Settings > Library) must be fully visible, not clipped. */
export async function expectFolderInputNotClipped(page: Page): Promise<void> {
  // the input lives in the Settings overlay
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const input = page.getByLabel('Folder path')
  await expect(input).toBeVisible()
  const info = await page.evaluate(() => {
    const el = document.querySelector<HTMLInputElement>('input[aria-label="Folder path"]')
    if (!el) return null
    const r = el.getBoundingClientRect()
    const row = el.closest('.folder-add-row')?.getBoundingClientRect()
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, vw: window.innerWidth, vh: window.innerHeight, rowLeft: row?.left ?? null, rowRight: row?.right ?? null }
  })
  expect(info, 'folder path input should exist').not.toBeNull()
  const i = info!
  expect(i.left, 'folder input left inside window').toBeGreaterThanOrEqual(-0.5)
  expect(i.right, 'folder input right inside window').toBeLessThanOrEqual(i.vw + 0.5)
  expect(i.bottom, 'folder input bottom inside window').toBeLessThanOrEqual(i.vh + 0.5)
  expect(i.right, 'folder input not clipped by its row').toBeLessThanOrEqual((i.rowRight ?? i.right) + 0.5)
  await page.keyboard.press('Escape')
}

/** Boot the app against the mock, onboarded, and run a search with results. */
export async function bootWithResults(page: Page, opts: MockOptions = {}): Promise<void> {
  await installMock(page, { onboarded: true, ...opts })
  await page.goto('/')
  await page.getByRole('searchbox', { name: 'Search your files' }).fill('photo')
  // empty query now browses the library, so wait for the results header to
  // make sure the search (not the library grid) is what rendered
  await expect(page.locator('.gallery-head')).toContainText('Results for', { timeout: 20_000 })
  await expect(page.locator('.grid button.thumb').first()).toBeVisible({ timeout: 20_000 })
}

export async function openViewerFromSearch(page: Page, query: string, thumbIndex = 0): Promise<Locator> {
  await page.getByRole('searchbox', { name: 'Search your files' }).fill(query)
  await expect(page.locator('.gallery-head')).toContainText('Results for', { timeout: 20_000 })
  const thumbs = page.locator('.grid button.thumb')
  await expect(thumbs.nth(thumbIndex)).toBeVisible({ timeout: 20_000 })
  await thumbs.nth(thumbIndex).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  return dialog
}
