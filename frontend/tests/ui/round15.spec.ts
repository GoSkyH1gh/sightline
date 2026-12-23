import { test, expect } from 'playwright/test'
import fs from 'node:fs'
import path from 'node:path'

import { installMock } from './mockApi'

// Round 15: proven UI races (stale browse grid, resurrected tile), corrupt-date
// rendering, and copy source-scans (jargon, toast punctuation).

test('grid refreshes when the first batch of an index lands (no manual reload)', async ({ page }) => {
  const backend = await installMock(page, { onboarded: true, empty: true, indexing: { phase: 'Indexing', processed: 3, total: 12 } })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: /Indexing your first folder/i })).toBeVisible({ timeout: 20_000 })
  const before = backend.state.requests.filter((r) => r.startsWith('GET /api/files')).length
  // first batch lands and the folder counts as indexed
  for (let i = 0; i < 12; i++) {
    backend.state.rows.push({
      id: 500 + i, image_path: `/fixtures/new/n${i}.jpg`, thumb: `/fixtures/new/n${i}.jpg`,
      date_taken: '2026-12-01T10:00:00', indexed_at: '2026-12-21T10:00:00',
      width: 96, height: 72, kind: 'image', pages: null, gps_lat: null, gps_lon: null,
      folder: '/fixtures/new', hash: `new${i}`, mtime: 1760000000, size_bytes: 2000, ocr_text: null,
    } as never)
  }
  backend.setStatus({ num_images: 12, indexed: true })
  await expect.poll(
    () => backend.state.requests.filter((r) => r.startsWith('GET /api/files')).length,
    'library refetched after the index grew',
  ).toBeGreaterThan(before)
  await expect(page.locator('.grid button.thumb').first()).toBeVisible({ timeout: 20_000 })
})

test('a search response landing after remove-from-index does not resurrect the tile', async ({ page }) => {
  const backend = await installMock(page, { onboarded: true, searchDelay: 1500 })
  await page.goto('/')
  await expect(page.locator('.grid button.thumb').first()).toBeVisible({ timeout: 20_000 })
  const box = page.getByRole('searchbox', { name: 'Search your files' })
  await box.fill('photo')
  // first response lands (grid shows results)
  const target = page.locator('.grid button.thumb[aria-label^="Open image photo"]').first()
  await expect(target).toBeVisible({ timeout: 20_000 })
  const label = (await target.getAttribute('aria-label'))!
  // second search goes in flight; the previous results stay visible meanwhile
  await box.fill('pho')
  await target.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Remove from index' }).click()
  await expect.poll(() => backend.state.requests.some((r) => r.startsWith('POST /api/remove-file')), 'remove posted mid-flight').toBe(true)
  await page.waitForTimeout(2500) // the second (slow) response lands
  await expect(page.locator(`.grid button.thumb[aria-label="${label}"]`)).toHaveCount(0)
})

test('monthLabel never renders NaN/undefined for a corrupt ym', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  const out = await page.evaluate(async () => {
    const { monthLabel } = await import('/src/format.ts')
    return [monthLabel('not-a-d'), monthLabel('2026-13'), monthLabel('2026-01')]
  })
  expect(out[0]).toBe('No date')
  expect(out[1]).toBe('No date')
  expect(out[2]).toContain('2026')
})

test('no DirectML jargon in user-facing strings (frontend src + backend)', () => {
  const walk = (dir: string, exts: RegExp): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(path.join(dir, e.name), exts) : (exts.test(e.name) ? [path.join(dir, e.name)] : []))
  const root = path.resolve(process.cwd(), '..')
  // frontend/src recursively; backend top-level modules only (skip .venv etc.)
  const files = [
    ...walk(path.join(root, 'frontend', 'src'), /\.(ts|tsx)$/),
    ...fs.readdirSync(path.join(root, 'backend')).filter((f) => f.endsWith('.py')).map((f) => path.join(root, 'backend', f)),
  ]
  const DQ = String.fromCharCode(34, 34, 34) // triple double-quote
  for (const f of files) {
    // strip docstrings and # comments: jargon in code comments is fine, in
    // user-facing strings it is not
    const code = fs.readFileSync(f, 'utf-8')
      .split(DQ).filter((_, i) => i % 2 === 0).join('') // crude docstring stripper
      .replace(/#.*/g, '')
    expect(code, f).not.toMatch(/DirectML/)
  }
})

test('static toasts in App.tsx end with sentence punctuation', () => {
  const src = fs.readFileSync(path.resolve(process.cwd(), 'src', 'App.tsx'), 'utf-8')
  const re = /toast\.(?:success|error|info)\((`[^`]*`|"[^"]*"|'[^']*')\)/g
  let m: RegExpExecArray | null
  let n = 0
  while ((m = re.exec(src)) !== null) {
    const lit = m[1]
    if (lit.includes('${')) continue // ends in an interpolated message
    const inner = lit.slice(1, -1)
    n += 1
    expect(/[.!?…]$/.test(inner), `toast ends with punctuation: ${inner}`).toBe(true)
  }
  expect(n).toBeGreaterThan(10)
})
