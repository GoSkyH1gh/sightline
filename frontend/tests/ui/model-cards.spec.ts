import { test, expect } from 'playwright/test'
import type { Page } from 'playwright/test'
import { installMock, MODEL_OPTIONS } from './mockApi'

// Phase 1.3: model cards must only ever show valid state combinations. The
// five states from VISION.md, exactly one active per card:
//   1. Not downloaded -> size + Download button (no Set active)
//   2. Downloading    -> progress + Cancel button
//   3. Ready          -> Set active (+ Delete)
//   4. Active         -> "Active" label and nothing else
//   5. Failed         -> what went wrong + Retry
// "Active" must never appear together with a Download button.

function modelInfo(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  const o = MODEL_OPTIONS.find((m) => m.id === id)!
  return { id: o.id, repo: o.repo, label: o.label, size_hint: o.size, hint: o.hint, installed: false, bytes: 0, active: false, job: null, ...over }
}

async function openSettingsWithModels(page: Page, models: Record<string, unknown>[], active = 'clip-ViT-L-14'): Promise<void> {
  const mock = await installMock(page, { onboarded: true, models })
  mock.state.models.active = active
  mock.state.settings.model = active
  await page.goto('/')
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Search quality', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
  await expect(page.locator('.model-card').first()).toBeVisible({ timeout: 15_000 })
}

function card(page: Page, id: string) {
  return page.locator(`.model-card[data-model-id="${id}"]`)
}

async function actionNames(page: Page, id: string): Promise<string[]> {
  const c = card(page, id)
  const btns = c.locator('.model-card-actions button')
  const n = await btns.count()
  const names: string[] = []
  for (let i = 0; i < n; i++) names.push((await btns.nth(i).innerText()).trim())
  return names.sort()
}

test('state: not downloaded shows only Download', async ({ page }) => {
  await openSettingsWithModels(page, [
    modelInfo('clip-ViT-B-32'),
    modelInfo('clip-ViT-L-14', { installed: true, bytes: 1_700_000_000, active: true }),
  ])
  const c = card(page, 'clip-ViT-B-32')
  await expect(c.locator('.model-chip')).toHaveText(/Not downloaded/)
  expect(await actionNames(page, 'clip-ViT-B-32')).toEqual(['Download'])
  await expect(c.getByRole('button', { name: 'Set active' })).toHaveCount(0)
})

test('state: downloading shows progress and Cancel, never Download', async ({ page }) => {
  const mock = await installMock(page, {
    onboarded: true,
    models: [modelInfo('clip-ViT-B-32', { job: { id: 5, type: 'download_model', status: 'running', phase: 'downloading', phase_args: JSON.stringify({ label: 'Fast' }), total: 350_000_000, processed: 120_000_000 } })],
    jobs: [{ id: 5, type: 'download_model', payload: { model: 'clip-ViT-B-32' }, status: 'running', phase: 'downloading', phase_args: JSON.stringify({ label: 'Fast' }), total: 350_000_000, processed: 120_000_000, error: null, created_at: '', updated_at: '' }],
  })
  mock.state.models.active = 'clip-ViT-L-14'
  mock.state.settings.model = 'clip-ViT-L-14'
  mock.state.models.models.push(modelInfo('clip-ViT-L-14', { installed: true, bytes: 1_700_000_000, active: true }))
  await page.goto('/')
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Search quality', exact: true }).click()
  await expect(page.locator('.model-card').first()).toBeVisible({ timeout: 15_000 })
  const c = card(page, 'clip-ViT-B-32')
  await expect(c.getByRole('progressbar')).toBeVisible()
  // phase text renders from structured phase_args, not a parsed English string
  await expect(c).toContainText('Downloading Fast')
  expect(await actionNames(page, 'clip-ViT-B-32')).toEqual(['Cancel'])
})

test('state: ready (on disk, not active) shows Set active and Delete, no Download', async ({ page }) => {
  await openSettingsWithModels(page, [
    modelInfo('clip-ViT-B-16', { installed: true, bytes: 630_000_000 }),
    modelInfo('clip-ViT-L-14', { installed: true, bytes: 1_700_000_000, active: true }),
  ])
  const c = card(page, 'clip-ViT-B-16')
  await expect(c.locator('.model-chip')).toHaveText(/Ready [(]630[.]0 MB on disk[)]/)
  expect(await actionNames(page, 'clip-ViT-B-16')).toEqual(['Delete', 'Set active'])
})

test('state: active shows the Active label and no action buttons', async ({ page }) => {
  await openSettingsWithModels(page, [
    modelInfo('clip-ViT-B-32'),
    modelInfo('clip-ViT-L-14', { installed: true, bytes: 1_700_000_000, active: true }),
  ])
  const c = card(page, 'clip-ViT-L-14')
  await expect(c.locator('.model-chip.active')).toHaveText('Active')
  expect(await actionNames(page, 'clip-ViT-L-14')).toEqual([])
})

test('state: failed download says what went wrong and offers Retry', async ({ page }) => {
  const mock = await installMock(page, {
    onboarded: true,
    models: [modelInfo('clip-ViT-B-32', { job: { id: 7, type: 'download_model', status: 'failed', phase: 'Downloading', total: 0, processed: 0, error: 'network unreachable' } })],
  })
  mock.state.models.active = 'clip-ViT-L-14'
  mock.state.settings.model = 'clip-ViT-L-14'
  mock.state.models.models.push(modelInfo('clip-ViT-L-14', { installed: true, bytes: 1_700_000_000, active: true }))
  await page.goto('/')
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Search quality', exact: true }).click()
  await expect(page.locator('.model-card').first()).toBeVisible({ timeout: 15_000 })
  const c = card(page, 'clip-ViT-B-32')
  await expect(c.locator('.model-card-error, [role="alert"]')).toContainText(/network unreachable/)
  expect(await actionNames(page, 'clip-ViT-B-32')).toEqual(['Retry download'])
})

test('no card ever shows Active together with Download', async ({ page }) => {
  // hostile combination: active but flagged not-installed, plus a download job
  await openSettingsWithModels(page, [
    modelInfo('clip-ViT-B-32', { installed: false, active: true, job: { id: 9, type: 'download_model', status: 'running', phase: 'Downloading', total: 1, processed: 0 } }),
  ], 'clip-ViT-B-32')
  const c = card(page, 'clip-ViT-B-32')
  await expect(c.locator('.model-chip.active')).toHaveCount(0)
  await expect(c.getByRole('button', { name: 'Download' })).toHaveCount(0)
})

test('each card names its model with the short repo name as a detail line, and the section says downloads come from Hugging Face', async ({ page }) => {
  await openSettingsWithModels(page, [
    modelInfo('clip-ViT-B-32'),
    modelInfo('clip-ViT-L-14', { installed: true, bytes: 1_700_000_000, active: true }),
  ])
  const c = card(page, 'clip-ViT-B-32')
  // the detail line is the short model name (clip-ViT-B-32), not the full repo
  const repo = c.locator('.model-card-repo')
  await expect(repo).toHaveText('clip-ViT-B-32')
  // the full repo id + hint live in the info icon's tooltip, which must not
  // cover the icon
  const info = c.locator('.model-info')
  await info.hover()
  const tip = page.locator('.tooltip[role="tooltip"]')
  await expect(tip).toBeVisible({ timeout: 5_000 })
  await expect(tip).toContainText('sentence-transformers/clip-ViT-B-32')
  await expect(tip).toContainText('Good quality and quick on any machine')
  await expect(info).toHaveAttribute('aria-describedby', (await tip.getAttribute('id'))!)
  const ib = await info.boundingBox()
  const tb = await tip.boundingBox()
  const overlap = ib!.x < tb!.x + tb!.width && tb!.x < ib!.x + ib!.width && ib!.y < tb!.y + tb!.height && tb!.y < ib!.y + ib!.height
  expect(overlap, 'info tooltip must not cover the info icon').toBe(false)
  await page.mouse.move(5, 5)
  await expect(tip).toHaveCount(0)
  const section = page.locator('.settings-section', { hasText: 'Search quality' }).first()
  await expect(section).toContainText(/Hugging Face/)
  // cards sit in a grid panel, not stretched edge to edge across the section
  const mgr = page.locator('.model-manager')
  const cardBox = (await c.boundingBox())!
  const mgrBox = (await mgr.boundingBox())!
  expect(cardBox.width, 'card is narrower than the full section width').toBeLessThan(mgrBox.width - 8)
})
