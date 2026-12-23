import { test, expect } from 'playwright/test'

import type { Page } from 'playwright/test'

import { installMock } from './mockApi'

import type { MockOptions } from './mockApi'

import { bootWithResults } from './helpers'

// Phase 3 focus/a11y audit findings as failing tests: overlays must be truly
// modal, shortcuts must not leak into modals, menus must be keyboard-navigable,
// and the app should open with focus in the search field.

async function boot(page: Page, opts: MockOptions = { onboarded: true }): Promise<void> {
  await installMock(page, opts)
  await page.goto('/')
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
}

test('search field is focused when the app finishes booting', async ({ page }) => {
  await boot(page)
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeFocused()
})

test('search field shows a single focus ring (outline only, border color unchanged)', async ({ page }) => {
  await boot(page)
  const input = page.getByRole('searchbox', { name: 'Search your files' })
  const resting = await input.evaluate((el) => getComputedStyle(el).borderColor)
  await input.click()
  await expect(input).toBeFocused()
  const cs = await input.evaluate((el) => {
    const s = getComputedStyle(el)
    return { outlineStyle: s.outlineStyle, outlineWidth: s.outlineWidth, borderColor: s.borderColor, boxShadow: s.boxShadow }
  })
  expect(cs.outlineStyle, 'the :focus-visible outline is the ring').toBe('solid')
  expect(parseFloat(cs.outlineWidth), 'outline is visible').toBeGreaterThan(0)
  expect(cs.boxShadow, 'no extra box-shadow ring').toBe('none')
  expect(cs.borderColor, 'border must not also turn accent on focus (that was the double ring)').toBe(resting)
})

test('settings overlay is modal: focus moves in, Tab is trapped, Esc closes and returns focus to the gear', async ({ page }) => {
  await boot(page)
  const gear = page.getByRole('button', { name: 'Settings', exact: true })
  await gear.click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible()
  // focus is inside the dialog, not left on the gear behind it
  const inDialogNow = async () => await page.evaluate(() => {
    const d = document.querySelector('.overlay-full')
    return d ? d.contains(document.activeElement) : false
  })
  await expect.poll(inDialogNow).toBe(true)
  // Tab cycles within the dialog and never reaches the background search box
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab')
    expect(await inDialogNow(), 'focus stays inside the settings overlay').toBe(true)
  }
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(gear).toBeFocused()
})

test('duplicates overlay is modal: focus moves in and Esc closes it', async ({ page }) => {
  await boot(page)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Library', exact: true }).click()
  await page.getByRole('button', { name: 'Review duplicates' }).click()
  const dups = page.getByRole('dialog', { name: 'Find duplicates' })
  await expect(dups).toBeVisible()
  const inDups = async () => await page.evaluate(() => {
    const els = document.querySelectorAll('.overlay-full')
    const d = els[els.length - 1]
    return d ? d.contains(document.activeElement) : false
  })
  await expect.poll(inDups).toBe(true)
  await page.keyboard.press('Escape')
  await expect(dups).toHaveCount(0)
})

test('/ and Ctrl+K do not steal focus while the viewer is open', async ({ page }) => {
  await bootWithResults(page)
  await page.locator('.grid button.thumb').first().click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Control+k')
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).not.toBeFocused()
  await page.keyboard.press('/')
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).not.toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})

test('context menu: arrow keys move focus between items and the focus ring is visible', async ({ page }) => {
  await bootWithResults(page)
  const thumb = page.locator('.grid button.thumb').first()
  await thumb.click({ button: 'right' })
  const menu = page.getByRole('menu')
  await expect(menu).toBeVisible()
  const items = menu.getByRole('menuitem')
  await expect(items.first()).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(items.nth(1)).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(items.nth(2)).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(items.nth(1)).toBeFocused()
  await page.keyboard.press('End')
  await expect(items.nth(3)).toBeFocused()
  await page.keyboard.press('Home')
  await expect(items.first()).toBeFocused()
  const style = await page.evaluate(() => {
    const cs = getComputedStyle(document.activeElement as HTMLElement)
    return { outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, boxShadow: cs.boxShadow }
  })
  const visible = (style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0) || style.boxShadow !== 'none'
  expect(visible, `focus ring must be visible, got ${JSON.stringify(style)}`).toBe(true)
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
})

test('context menu closes when the grid scrolls', async ({ page }) => {
  await bootWithResults(page)
  const thumb = page.locator('.grid button.thumb').first()
  await thumb.click({ button: 'right' })
  const menu = page.getByRole('menu')
  await expect(menu).toBeVisible()
  await page.locator('main.main').evaluate((el) => { el.scrollTop = 400 })
  await expect(menu).toHaveCount(0)
})

test('context menu re-clamps or closes when the window is resized while open', async ({ page }) => {
  await bootWithResults(page)
  await page.setViewportSize({ width: 1920, height: 1080 })
  const thumb = page.locator('.grid button.thumb').nth(20)
  await thumb.click({ button: 'right', position: { x: 5, y: 5 } })
  const menu = page.getByRole('menu')
  await expect(menu).toBeVisible()
  await page.setViewportSize({ width: 640, height: 480 })
  await page.waitForTimeout(200)
  if (await menu.count()) {
    const box = await menu.boundingBox()
    expect(box!.x + box!.width, 'menu right inside window after resize').toBeLessThanOrEqual(640 + 0.5)
    expect(box!.y + box!.height, 'menu bottom inside window after resize').toBeLessThanOrEqual(480 + 0.5)
  }
})

test('grid arrow keys also work from a thumbnail action button', async ({ page }) => {
  await bootWithResults(page)
  const similar = page.locator('.grid button.thumb').first().locator('..').getByRole('button', { name: 'Find similar images' })
  await similar.focus()
  await page.keyboard.press('ArrowRight')
  await expect(page.locator('.grid button.thumb').nth(1)).toBeFocused()
})

test('filters popover closes when Tab moves focus out of it', async ({ page }) => {
  await boot(page)
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: /Filters/ }).click()
  const pop = page.locator('.filters-pop')
  await expect(pop).toBeVisible()
  // tab through the popover's controls; once focus leaves the popover it closes
  for (let i = 0; i < 8 && await pop.count(); i++) await page.keyboard.press('Tab')
  await expect(pop).toHaveCount(0)
})

test('titlebar status uses the vision wording: "Indexing 5 of 23" and "Paused"', async ({ page }) => {
  await installMock(page, { onboarded: true, indexing: { processed: 5, total: 23, phase: 'Indexing' } })
  await page.goto('/')
  const status = page.locator('.index-status')
  await expect(status).toHaveText('Indexing 5 of 23')
  await status.click()
  await page.getByRole('dialog', { name: 'Indexing status' }).getByRole('button', { name: 'Pause indexing', exact: true }).click()
  await expect(status).toHaveText('Paused')
})

test('the two "Clear search" controls have distinct accessible names', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await page.getByRole('searchbox', { name: 'Search your files' }).fill('zzzz nothing')
  await expect(page.getByRole('heading', { name: /No matches for/ })).toBeVisible({ timeout: 20_000 })
  await expect(page.getByRole('button', { name: 'Clear search', exact: true })).toHaveCount(1)
})


// Round 17: the modal trap must also catch Tab/Shift+Tab pressed while the
// dialog ROOT itself is focused (previously fell through to the page behind).
test('Shift+Tab and Tab from the dialog root stay inside the modal', async ({ page }) => {
  await boot(page)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible()
  const inDialog = () => page.evaluate(() => {
    const d = document.querySelector('.overlay-full')
    return d ? d.contains(document.activeElement) : false
  })
  // focus starts on the dialog root (tabIndex=-1)
  await page.evaluate(() => (document.querySelector('.overlay-full') as HTMLElement).focus())
  await page.keyboard.press('Shift+Tab')
  expect(await inDialog(), 'Shift+Tab from the root must wrap to the last control inside').toBe(true)
  await page.evaluate(() => (document.querySelector('.overlay-full') as HTMLElement).focus())
  await page.keyboard.press('Tab')
  expect(await inDialog(), 'Tab from the root must move to the first control inside').toBe(true)
})
