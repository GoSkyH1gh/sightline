import { test, expect } from 'playwright/test'
import type { Page } from 'playwright/test'

import { installMock } from './mockApi'
import type { MockOptions } from './mockApi'
import { bootWithResults } from './helpers'

// Round-12 deep-a11y findings pinned as tests. WCAG references in comments.

async function boot(page: Page, opts: MockOptions = { onboarded: true }): Promise<void> {
  await installMock(page, opts)
  await page.goto('/')
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
}

test('Ctrl+K inside the Settings overlay keeps focus inside the dialog (no shortcut leak)', async ({ page }) => {
  await boot(page)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Control+k')
  const inside = await page.evaluate(() => {
    const d = document.querySelector('.overlay-full')
    return d ? d.contains(document.activeElement) : false
  })
  expect(inside, 'focus must stay inside the modal overlay').toBe(true)
})

test('opening an overlay focuses the dialog root, not the corner close button', async ({ page }) => {
  await boot(page)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible()
  const onRoot = await page.evaluate(() => document.activeElement?.classList.contains('overlay-full') === true)
  expect(onRoot).toBe(true)
})

test('Esc with a Select listbox open inside Settings closes only the listbox', async ({ page }) => {
  await boot(page)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible()
  // go to a section that has a select (default section is Library)
  await page.getByRole('button', { name: 'Search quality', exact: true }).click()
  // open the first select inside the settings panel
  const selBtn = page.locator('.overlay-full .select-btn').first()
  await selBtn.click()
  await expect(page.locator('.select-list')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('.select-list')).toHaveCount(0)
  await expect(dialog, 'the Settings dialog must stay open').toBeVisible()
})

test('thumb action buttons are named per file, not identically', async ({ page }) => {
  await bootWithResults(page)
  const similar = page.getByRole('button', { name: /Find similar images for .+\.\w+/ })
  await expect(similar.first()).toBeVisible()
  const names = await page.getByRole('button', { name: /Find similar images for / }).all()
  const labels = await Promise.all(names.map((n) => n.getAttribute('aria-label')))
  expect(new Set(labels).size, 'each cell\'s similar button names its own file').toBe(labels.length)
})

test('image viewer announces position changes (aria-live on the counter)', async ({ page }) => {
  await bootWithResults(page)
  await page.locator('.grid button.thumb').first().click()
  const dialog = page.getByRole('dialog', { name: /Image viewer/ })
  await expect(dialog).toBeVisible()
  const counter = dialog.locator('.lightbox-meta span').first()
  await expect(counter).toHaveText(/\d+ of \d+/)
  expect(await counter.getAttribute('aria-live')).toBe('polite')
})

test('indexing status button has a meaningful accessible name and controls its popover', async ({ page }) => {
  await boot(page)
  const status = page.getByRole('button', { name: /Indexing status: / })
  await expect(status).toBeVisible()
  await status.click()
  const pop = page.locator('.index-pop')
  await expect(pop).toBeVisible()
  const controls = await status.getAttribute('aria-controls')
  expect(controls).toBeTruthy()
  expect(await pop.getAttribute('id')).toBe(controls)
})

test('every li in the indexing popover sits inside a list (failed jobs included)', async ({ page }) => {
  await boot(page, {
    jobs: [{
      id: 7, type: 'index_folder', payload: { folder_path: '/fixtures/photos' }, status: 'failed',
      phase: 'failed', total: 0, processed: 0, error: 'boom', created_at: '', updated_at: '',
    }],
  })
  await page.getByRole('button', { name: /Indexing status: / }).click()
  await expect(page.locator('.index-pop')).toBeVisible()
  const bad = await page.evaluate(() => {
    const out: string[] = []
    for (const li of Array.from(document.querySelectorAll('.index-pop li'))) {
      if (!li.parentElement || !['UL', 'OL'].includes(li.parentElement.tagName)) out.push(li.className)
    }
    return out
  })
  expect(bad, 'stray li elements without a list parent').toEqual([])
})

test('model manager is a named group and settings hints are wired via aria-describedby', async ({ page }) => {
  await boot(page)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Search quality', exact: true }).click()
  await expect(page.getByRole('group', { name: 'Available models' })).toBeVisible()
  // find a hint-associated control: the batch-size input in Indexing
  await page.getByRole('button', { name: 'Indexing', exact: true }).click()
  const input = page.getByRole('spinbutton', { name: 'Files per batch' })
  await expect(input).toBeVisible()
  const describedBy = await input.getAttribute('aria-describedby')
  expect(describedBy, 'control must reference its hint').toBeTruthy()
  const hintText = await page.evaluate((id) => document.getElementById(id!)?.textContent ?? '', describedBy)
  expect(hintText.length).toBeGreaterThan(3)
})

test('border and tertiary-text contrast meet WCAG 1.4.11 / 4.5:1 in both themes', async ({ page }) => {
  await boot(page)
  const check = () => {
    const lum = (hex: string): number => {
      const m = hex.match(/^#([0-9a-f]{6})$/i)!
      const c = [1, 3, 5].map((i) => parseInt(m[1].slice(i - 1, i + 1), 16) / 255)
        .map((v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)))
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
    }
    const ratio = (a: string, b: string): number => {
      const l1 = lum(a); const l2 = lum(b)
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
    }
    const cs = getComputedStyle(document.documentElement)
    const g = (k: string) => cs.getPropertyValue(k).trim()
    return {
      borderOnBg: ratio(g('--border'), g('--bg')),
      borderOnPanel: ratio(g('--border'), g('--bg-panel')),
      borderStrongOnBg: ratio(g('--border-strong'), g('--bg')),
      text3OnActive: ratio(g('--text-3'), g('--bg-active')),
    }
  }
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
  const dark = await page.evaluate(check)
  expect(dark.borderOnBg, `dark border on bg ${dark.borderOnBg.toFixed(2)}`).toBeGreaterThanOrEqual(3)
  expect(dark.borderOnPanel, `dark border on panel ${dark.borderOnPanel.toFixed(2)}`).toBeGreaterThanOrEqual(3)
  expect(dark.borderStrongOnBg, `dark border-strong on bg ${dark.borderStrongOnBg.toFixed(2)}`).toBeGreaterThanOrEqual(3)
  expect(dark.text3OnActive, `dark text-3 on active ${dark.text3OnActive.toFixed(2)}`).toBeGreaterThanOrEqual(4.5)
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
  const light = await page.evaluate(check)
  expect(light.borderOnBg, `light border on bg ${light.borderOnBg.toFixed(2)}`).toBeGreaterThanOrEqual(3)
  expect(light.borderOnPanel, `light border on panel ${light.borderOnPanel.toFixed(2)}`).toBeGreaterThanOrEqual(3)
  expect(light.borderStrongOnBg, `light border-strong on bg ${light.borderStrongOnBg.toFixed(2)}`).toBeGreaterThanOrEqual(3)
  expect(light.text3OnActive, `light text-3 on active ${light.text3OnActive.toFixed(2)}`).toBeGreaterThanOrEqual(4.5)
})

test('forced-colors mode keeps badges visibly bounded', async ({ page }) => {
  await bootWithResults(page)
  // similar-search results carry a "% match" badge on each tile
  await page.locator('.grid button.thumb').first().locator('..').getByRole('button', { name: /Find similar images for / }).click()
  const badge = page.locator('.grid .thumb-badge', { hasText: /match/ }).first()
  await expect(badge).toBeVisible({ timeout: 20_000 })
  await page.emulateMedia({ forcedColors: 'active' })
  const bw = await badge.evaluate((el) => parseFloat(getComputedStyle(el).borderTopWidth))
  expect(bw, 'badge must keep a visible border under forced colors').toBeGreaterThanOrEqual(1)
  await page.emulateMedia({ forcedColors: 'none' })
})

test('loading grid announces itself to screen readers', async ({ page }) => {
  await installMock(page, { onboarded: true, searchDelay: 1500 })
  await page.goto('/')
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
  await page.getByRole('searchbox', { name: 'Search your files' }).fill('photo')
  const status = page.locator('.grid [role="status"]')
  await expect(status).toHaveText(/Loading/i, { timeout: 10_000 })
})

test('two-step confirm buttons announce their armed state', async ({ page }) => {
  await boot(page)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Storage & privacy', exact: true }).click()
  const clear = page.getByRole('button', { name: /Clear the index/ })
  await expect(clear).toBeVisible()
  expect(await clear.getAttribute('aria-live')).toBe('polite')
})

test('windowed grid (>600 rows) keeps keyboard access after scrolling deep', async ({ page }) => {
  await installMock(page, { onboarded: true, huge: 3000 })
  await page.goto('/')
  const first = page.locator('.grid button.thumb').first()
  await expect(first).toBeVisible({ timeout: 30_000 })
  await first.focus()
  await expect(first).toBeFocused()
  // scroll deep into the list: the focused cell unmounts with the old window
  await page.evaluate(() => { const m = document.querySelector('.main') as HTMLElement; m.scrollTop = m.scrollHeight / 2 })
  await page.waitForTimeout(400)
  // exactly one mounted cell holds the tab stop, and focus was reclaimed into the grid
  await expect(page.locator('.grid button.thumb[tabindex="0"]')).toHaveCount(1)
  await expect.poll(() => page.evaluate(() => document.activeElement?.classList.contains('thumb') ?? false),
    'focus reclaimed onto a mounted thumb after the window slid').toBe(true)
  // arrow navigation still works from there
  await page.keyboard.press('ArrowRight')
  await expect.poll(() => page.evaluate(() => (document.activeElement as HTMLElement | null)?.getAttribute('tabindex')),
    'arrow moved focus onto the new tab-stop cell').toBe('0')
  // and Tab from the search box can reach the grid again
  await page.getByRole('searchbox', { name: 'Search your files' }).focus()
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab')
    const inGrid = await page.evaluate(() => document.activeElement?.closest('.grid') !== null)
    if (inGrid) break
  }
  await expect.poll(() => page.evaluate(() => document.activeElement?.closest('.grid') !== null)).toBe(true)
})

test('Settings toggles expose their visible label in the accessible name and are described by their hint', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  for (const section of ['Indexing', 'Search'] as const) {
    await dialog.getByRole('button', { name: section, exact: true }).click()
    const toggles = dialog.locator('.settings-content input[type="checkbox"]')
    const n = await toggles.count()
    expect(n).toBeGreaterThan(0)
    for (let i = 0; i < n; i++) {
      const t = toggles.nth(i)
      const name = await t.getAttribute('aria-label')
      expect(name && name.length > 0, 'toggle has an accessible name').toBe(true)
      // label-in-name: the row label text must appear inside the aria-label
      const rowLabel = await t.locator('xpath=ancestor::div[contains(@class,"setting-row")][1]//span[contains(@class,"setting-label")]').innerText()
      expect(name!.toLowerCase()).toContain(rowLabel.trim().toLowerCase())
      // hint wiring: aria-describedby must resolve to the hint element
      const desc = await t.getAttribute('aria-describedby')
      expect(desc, 'toggle has aria-describedby').toBeTruthy()
      const hintText = await page.evaluate((id) => document.getElementById(id)?.textContent ?? '', desc!)
      expect(hintText.trim().length).toBeGreaterThan(0)
    }
  }
})


// ---------------------------------------------------------------- round 17 pins

test('document viewer: extracted-text panel is keyboard-focusable and scrollable', async ({ page }) => {
  await installMock(page, { onboarded: true, docs: 4 })
  await page.goto('/')
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
  await page.getByRole('button', { name: 'Open document doc1.txt' }).click()
  const dialog = page.getByRole('dialog', { name: /Document viewer/ })
  await expect(dialog).toBeVisible()
  const panel = dialog.locator('.doc-text')
  await expect(panel).toHaveAttribute('tabindex', '0')
  await expect(panel).toHaveAttribute('role', 'region')
  // make the panel actually overflow, then scroll it with the keyboard only
  await page.evaluate(() => {
    const p = document.querySelector('.doc-text') as HTMLElement
    p.style.height = '80px'
    p.innerHTML = Array.from({ length: 300 }, (_, i) => `<div>line ${i}</div>`).join('')
  })
  const overflows = await panel.evaluate((el) => el.scrollHeight > el.clientHeight)
  expect(overflows, 'test setup: panel must overflow').toBe(true)
  await panel.focus()
  await expect(panel).toBeFocused()
  await page.keyboard.press('PageDown')
  const scrollTop = await panel.evaluate((el) => el.scrollTop)
  expect(scrollTop, 'keyboard-only user must be able to scroll the OCR text').toBeGreaterThan(0)
})

test('primary button text contrast is >= 4.5:1 in both themes, including hover (light theme)', async ({ page }) => {
  await installMock(page, { onboarded: false })
  await page.goto('/')
  // the setup screen's primary button is enabled once a folder is added
  await page.locator('#setup-folders-header').click()
  await page.getByLabel('Folder path').fill('/photos/x')
  await page.getByRole('button', { name: 'Add folder', exact: true }).click()
  const btn = page.getByRole('button', { name: 'Finish setup' })
  await expect(btn).toBeEnabled()
  const ratio = () => btn.evaluate((el) => {
    const cs = getComputedStyle(el)
    const parse = (v: string) => v.match(/[\d.]+/g)!.slice(0, 3).map(Number)
    const [r1, g1, b1] = parse(cs.color)
    const [r2, g2, b2] = parse(cs.backgroundColor)
    const lum = (r: number, g: number, b: number) => {
      const f = (v: number) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4) }
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
    }
    const l1 = lum(r1, g1, b1); const l2 = lum(r2, g2, b2)
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
  })
  const settle = () => page.waitForTimeout(300)  // let background transitions finish
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
  await page.mouse.move(0, 0)
  await settle()
  expect(await ratio(), 'light base').toBeGreaterThanOrEqual(4.5)
  await btn.hover()
  await settle()
  expect(await ratio(), 'light hover (was 3.63:1 on #b07d00)').toBeGreaterThanOrEqual(4.5)
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
  await page.mouse.move(0, 0)
  await settle()
  expect(await ratio(), 'dark base').toBeGreaterThanOrEqual(4.5)
  await btn.hover()
  await settle()
  expect(await ratio(), 'dark hover').toBeGreaterThanOrEqual(4.5)
})

test('indexing status is announced: live region in the status button + progressbar valuetext', async ({ page }) => {
  await installMock(page, { onboarded: true, indexing: { processed: 5, total: 23, phase: 'Indexing' } })
  await page.goto('/')
  const status = page.locator('.index-status')
  await expect(status).toBeVisible()
  await expect(page.locator('.index-status-wrap span[role="status"]')).toHaveText('Indexing 5 of 23')
  await status.click()
  const bar = page.getByRole('dialog', { name: 'Indexing status' }).getByRole('progressbar').first()
  await expect(bar).toHaveAttribute('aria-valuetext', /5 of 23 files/)
})

test('re-index folder buttons have per-folder accessible names', async ({ page }) => {
  await bootWithResults(page)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('button', { name: 'Library', exact: true }).click()
  await expect(dialog.getByRole('button', { name: /Re-index folder: photos/ })).toBeVisible()
})

test('fullscreen boot and onboarding screens expose a single h1', async ({ page }) => {
  await installMock(page, { onboarded: false, bootDelay: 4000 })
  await page.goto('/')
  // boot screen while the backend starts
  await expect(page.getByRole('heading', { name: 'Setting things up', level: 1 })).toBeVisible()
  expect(await page.locator('h1').count()).toBe(1)
  // then the onboarding flow
  await expect(page.getByRole('heading', { name: 'Set up Sightline', level: 1 })).toBeVisible({ timeout: 20_000 })
  expect(await page.locator('h1').count()).toBe(1)
})

test('switch controls have a >= 24px pointer target height', async ({ page }) => {
  await boot(page)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('button', { name: 'Indexing', exact: true }).click()
  const sw = dialog.locator('.switch').first()
  await expect(sw).toBeVisible()
  const h = await sw.evaluate((el) => el.getBoundingClientRect().height)
  expect(h, `switch hit area ${h}px`).toBeGreaterThanOrEqual(24)
})
