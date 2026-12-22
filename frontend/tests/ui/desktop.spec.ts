import { test, expect } from 'playwright/test'
import { installMock } from './mockApi'
import { bootWithResults } from './helpers'

// Phase 1.5: no browser behavior leaks through — no default context menu, no
// page zoom (keys or pinch/wheel), no reload shortcut, no print/view-source,
// no native select/alert/confirm/prompt, no skip link.

async function installDesktopGuards(page: import('playwright/test').Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>
    w.__ctxMenuDefault = true
    w.__keys = [] as { key: string; ctrl: boolean; meta: boolean; defaultPrevented: boolean }[]
    w.__nativeDialogs = [] as string[]
    window.addEventListener('contextmenu', (e) => {
      setTimeout(() => { w.__ctxMenuDefault = !e.defaultPrevented }, 0)
    })
    window.addEventListener('keydown', (e) => {
      const rec = { key: e.key, ctrl: e.ctrlKey, meta: e.metaKey, defaultPrevented: false }
      w.__keys.push(rec)
      setTimeout(() => { rec.defaultPrevented = e.defaultPrevented }, 0)
    })
    window.addEventListener('wheel', (e) => {
      if (e.ctrlKey) {
        const rec = { key: 'wheel-ctrl', ctrl: true, meta: false, defaultPrevented: false }
        ;(w.__keys as typeof rec[]).push(rec)
        setTimeout(() => { rec.defaultPrevented = e.defaultPrevented }, 0)
      }
    }, { passive: false })
    for (const name of ['alert', 'confirm', 'prompt'] as const) {
      const orig = window[name]
      window[name] = ((...args: unknown[]) => { (w.__nativeDialogs as string[]).push(`${name}(${String(args[0]).slice(0, 60)})`); return orig.apply(window, args) }) as never
    }
  })
}

async function lastKey(page: import('playwright/test').Page, key: string, ctrl = false): Promise<{ defaultPrevented: boolean } | undefined> {
  const keys = await page.evaluate(() => (window as unknown as { __keys: { key: string; ctrl: boolean; defaultPrevented: boolean }[] }).__keys)
  return [...keys].reverse().find((k) => k.key === key && k.ctrl === ctrl)
}

test('right-click is intercepted (no default browser context menu)', async ({ page }) => {
  await installDesktopGuards(page)
  await bootWithResults(page)
  const thumb = page.locator('.grid button.thumb').first()
  const box = await thumb.boundingBox()
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2, { button: 'right' })
  await page.waitForTimeout(100)
  expect(await page.evaluate(() => (window as unknown as { __ctxMenuDefault: boolean }).__ctxMenuDefault)).toBe(false)
})

test('reload, zoom, print and view-source shortcuts are prevented', async ({ page }) => {
  await installDesktopGuards(page)
  await bootWithResults(page)
  await page.keyboard.press('F5')
  await page.keyboard.press('Control+r')
  await page.keyboard.press('Control+Equal')
  await page.keyboard.press('Control+Minus')
  await page.keyboard.press('Control+0')
  await page.keyboard.press('Control+p')
  await page.keyboard.press('Control+u')
  await page.waitForTimeout(100)
  for (const [key, ctrl] of [['F5', false], ['r', true], ['=', true], ['-', true], ['0', true], ['p', true], ['u', true]] as const) {
    const rec = await lastKey(page, key, ctrl)
    expect(rec, `key ${key} recorded`).toBeDefined()
    expect(rec!.defaultPrevented, `${ctrl ? 'Ctrl+' : ''}${key} must be preventDefaulted`).toBe(true)
  }
  // undo/redo is banned outside text fields: with focus on a grid cell,
  // Ctrl+Z must not edit the search input behind the scenes
  await page.getByRole('searchbox', { name: 'Search your files' }).fill('photo')
  await expect(page.locator('.gallery-head')).toContainText('Results for', { timeout: 20_000 })
  await page.locator('.grid button.thumb').first().focus()
  await page.keyboard.press('Control+z')
  await page.keyboard.press('Control+Shift+z')
  await page.keyboard.press('Control+y')
  await page.waitForTimeout(150)
  // e.key arrives as 'z' or 'Z' depending on shift — match case-insensitively
  const undoKeys = await page.evaluate(() =>
    (window as unknown as { __keys: { key: string; ctrl: boolean; defaultPrevented: boolean }[] }).__keys
      .filter((k) => k.ctrl && (k.key === 'z' || k.key === 'Z' || k.key === 'y')))
  expect(undoKeys.length, 'Ctrl+Z, Ctrl+Shift+Z and Ctrl+Y all recorded').toBeGreaterThanOrEqual(3)
  for (const rec of undoKeys) {
    expect(rec.defaultPrevented, `Ctrl+${rec.key} must be preventDefaulted outside inputs`).toBe(true)
  }
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toHaveValue('photo')
  await expect(page.locator('.gallery-head')).toContainText('Results for')
  // inside a real input, undo stays available (not prevented)
  await page.getByRole('searchbox', { name: 'Search your files' }).focus()
  await page.keyboard.press('Control+z')
  await page.waitForTimeout(100)
  const inInput = await lastKey(page, 'z', true)
  expect(inInput!.defaultPrevented, 'Ctrl+Z inside the search input must stay available').toBe(false)
})

test('Ctrl+wheel and Ctrl+plus do not zoom the page', async ({ page }) => {
  await installDesktopGuards(page)
  await bootWithResults(page)
  const scaleBefore = await page.evaluate(() => window.visualViewport?.scale ?? 1)
  await page.keyboard.down('Control')
  await page.mouse.wheel(0, -240)
  await page.keyboard.press('Equal')
  await page.keyboard.up('Control')
  await page.waitForTimeout(150)
  const scaleAfter = await page.evaluate(() => window.visualViewport?.scale ?? 1)
  expect(scaleAfter).toBeCloseTo(scaleBefore, 2)
  const wheelRec = await lastKey(page, 'wheel-ctrl', true)
  expect(wheelRec?.defaultPrevented, 'ctrl+wheel must be preventDefaulted').toBe(true)
})

test('no native <select> elements anywhere; no alert/confirm/prompt during a walkthrough', async ({ page }) => {
  await installDesktopGuards(page)
  await installMock(page, { onboarded: true, indexing: { processed: 3, total: 23 } })
  await page.goto('/')
  await page.getByRole('searchbox', { name: 'Search your files' }).fill('photo')
  await expect(page.locator('.grid button.thumb').first()).toBeVisible({ timeout: 20_000 })

  // open viewer, navigate, close
  await page.locator('.grid button.thumb').first().click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Escape')

  // open the settings overlay and its sections, plus the duplicates review
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible()
  for (const sec of ['Search quality', 'Indexing', 'Search', 'Appearance', 'Storage & privacy', 'About']) {
    await page.getByRole('button', { name: sec, exact: true }).click()
    await page.waitForTimeout(150)
    expect(await page.locator('select').count(), `no <select> in settings/${sec}`).toBe(0)
  }
  await page.getByRole('button', { name: 'Library', exact: true }).click()
  await page.getByRole('button', { name: 'Review duplicates' }).click()
  await expect(page.getByRole('dialog', { name: 'Find duplicates' })).toBeVisible()
  await page.waitForTimeout(400)
  expect(await page.locator('select').count(), 'no <select> in duplicates').toBe(0)
  await page.keyboard.press('Escape')
  // poke a destructive-looking button (armed delete on a model card); the
  // settings overlay stays open underneath the duplicates overlay
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible()
  await page.getByRole('button', { name: 'Search quality', exact: true }).click()
  await page.waitForTimeout(500)
  const del = page.locator('.model-card .btn-danger').first()
  if (await del.count()) await del.click()

  const dialogs = await page.evaluate(() => (window as unknown as { __nativeDialogs: string[] }).__nativeDialogs)
  expect(dialogs, `native dialogs called: ${dialogs.join(', ')}`).toEqual([])
})

test('no skip link in the app chrome', async ({ page }) => {
  await bootWithResults(page)
  await expect(page.locator('a.skip-link')).toHaveCount(0)
  await expect(page.getByRole('link', { name: /skip to content/i })).toHaveCount(0)
})

test('"/" focuses the search field', async ({ page }) => {
  await bootWithResults(page)
  await page.locator('main.main').click({ position: { x: 40, y: 40 } })
  await page.keyboard.press('/')
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeFocused()
})

// Round 14 desktop-behavior additions: no target=_blank (shell opener instead),
// chrome not selectable, no native drag ghosts.

import fs from 'node:fs'
import path from 'node:path'

test('no target="_blank" anchors anywhere in src (links go through the shell opener)', () => {
  const srcDir = path.resolve(process.cwd(), 'src') // playwright runs with cwd=frontend
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)])
  const files = walk(srcDir).filter((f) => /\.(ts|tsx)$/.test(f))
  for (const f of files) {
    expect(fs.readFileSync(f, 'utf-8'), f).not.toContain('target="_blank"')
  }
})

test('UI chrome is not selectable; double-clicking a button leaves no selection', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  for (const sel of ['.brand', '.titlebar', '.search-wrap', '.gallery-head', '.month-head', '.index-status']) {
    const us = await page.evaluate((s) => {
      const el = document.querySelector(s)
      return el ? getComputedStyle(el).userSelect : 'missing'
    }, sel)
    expect(us, `${sel} user-select`).toBe('none')
  }
  await page.getByRole('button', { name: 'Filters' }).dblclick()
  await page.waitForTimeout(100)
  expect(await page.evaluate(() => String(window.getSelection()))).toBe('')
})

test('dragstart on chrome is prevented (no native drag ghost)', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  const prevented = await page.evaluate(() => {
    const el = document.querySelector('.brand') as HTMLElement
    const ev = new DragEvent('dragstart', { bubbles: true, cancelable: true })
    el.dispatchEvent(ev)
    return ev.defaultPrevented
  })
  expect(prevented).toBe(true)
})

test('About lists the keyboard shortcuts with the keys that are actually wired up', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'About', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  const card = dialog.getByRole('heading', { name: 'Keyboard shortcuts' })
  await expect(card).toBeVisible()
  const list = dialog.locator('.shortcuts-list')
  await expect(list).toContainText('Focus the search field')
  await expect(list).toContainText('Open the focused photo')
  await expect(list).toContainText('Close the viewer, menu, or panel')
  await expect(list.locator('kbd').first()).toHaveText('/')
})

test('in Tauri mode a license link opens via the opener plugin and the webview never navigates', async ({ page }) => {
  await installMock(page, { onboarded: true, tauri: true })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'About', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  // license groups are collapsed <details>; open them so the links are in the a11y tree
  await dialog.locator('details').evaluateAll((els) => { for (const e of els as HTMLDetailsElement[]) e.open = true })
  const link = dialog.getByRole('link').first()
  await expect(link).toBeVisible({ timeout: 15_000 })
  await link.click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __sightlineInvokes: string[] }).__sightlineInvokes ?? []))
    .toContain('plugin:opener|open_url')
  expect(page.url()).toContain('localhost:5199')
})
