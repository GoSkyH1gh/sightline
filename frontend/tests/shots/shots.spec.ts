import { test, expect } from 'playwright/test'
import { installMock, API } from '../ui/mockApi'
import { bootWithResults } from '../ui/helpers'
import fs from 'node:fs'
import path from 'node:path'

const OUT = path.resolve(process.cwd(), 'tests/artifacts/screenshots')

async function shot(page: import('playwright/test').Page, name: string): Promise<void> {
  await page.screenshot({ path: path.join(OUT, `${name}.png`) })
  console.log('shot', name)
}

test('screenshots', async ({ page }) => {
  test.setTimeout(120_000)
  await page.setViewportSize({ width: 1440, height: 900 })

  // 1. onboarding (first run): the three accordion states
  await installMock(page, { onboarded: false, noModel: true })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toBeVisible()
  await page.waitForTimeout(400)
  await shot(page, '01-onboarding-model')
  // model chosen + Next -> ocr section opens, with the measured per-image cost
  await page.locator('input[type="radio"][value="clip-ViT-B-16"]').check()
  await page.locator('.setup-section.open .setup-next .btn').click()
  await expect(page.getByText(/measured on this machine/i)).toBeVisible()
  await page.waitForTimeout(450) // let the accordion animation settle
  await shot(page, '01b-onboarding-ocr')
  // ocr answered + Next -> folders section; finish enables once a folder is added
  await page.locator('.setup-ocr-head').click()
  await page.locator('.setup-section.open .setup-next .btn').click()
  await page.waitForTimeout(450)
  await page.getByLabel('Folder path').fill('/fixtures/photos')
  await page.getByRole('button', { name: 'Add folder', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Finish setup' })).toBeEnabled()
  await page.waitForTimeout(200)
  await shot(page, '01c-onboarding-folders')

  // 1d. same screen in a short window: actions stay visible, sections scroll
  await page.setViewportSize({ width: 1280, height: 640 })
  await installMock(page, { onboarded: false, noModel: true })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Skip setup' })).toBeVisible()
  await page.waitForTimeout(450)
  await shot(page, '01d-onboarding-short-window')
  await page.setViewportSize({ width: 1440, height: 900 })

  // 2. library date view
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  await page.waitForTimeout(600)
  await shot(page, '02-library-date')

  // 3. search results relevance
  await bootWithResults(page)
  await page.waitForTimeout(600)
  await shot(page, '03-search-relevance')

  // 4. viewer
  await page.locator('.grid button.thumb').first().click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.waitForTimeout(500)
  await shot(page, '04-viewer')
  await page.keyboard.press('Escape')

  // 5. context menu
  await page.locator('.grid button.thumb').first().click({ button: 'right' })
  await expect(page.getByRole('menu')).toBeVisible()
  await page.waitForTimeout(200)
  await shot(page, '05-context-menu')
  await page.keyboard.press('Escape')

  // 6. index status popover
  await installMock(page, { onboarded: true, indexing: { processed: 5, total: 23 } })
  await page.goto('/')
  await expect(page.locator('.index-status')).toHaveText('Indexing 5 of 23')
  await page.locator('.index-status').click()
  await expect(page.getByRole('dialog', { name: 'Indexing status' })).toBeVisible()
  await page.waitForTimeout(300)
  await shot(page, '06-index-popover')
  await page.keyboard.press('Escape')

  // 7. settings library
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible()
  await page.waitForTimeout(500)
  await shot(page, '07-settings-library')

  // 8. settings search quality
  await page.getByRole('button', { name: 'Search quality', exact: true }).click()
  await page.waitForTimeout(400)
  await shot(page, '08-settings-model')

  // 9. duplicates
  await page.getByRole('button', { name: 'Library', exact: true }).click()
  await page.getByRole('button', { name: 'Review duplicates' }).click()
  await expect(page.getByRole('dialog', { name: 'Find duplicates' })).toBeVisible()
  await page.waitForTimeout(700)
  await shot(page, '09-duplicates')
  await page.keyboard.press('Escape')

  // 10. empty library
  await installMock(page, { onboarded: true, empty: true })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Index a folder to get started' })).toBeVisible()
  await shot(page, '10-empty-library')

  // 10b. empty library after skipping setup (no model installed)
  await installMock(page, { onboarded: true, empty: true, noModel: true })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'No search model yet' })).toBeVisible()
  await shot(page, '10b-no-model-empty')

  // 11. no results
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await page.getByRole('searchbox', { name: 'Search your files' }).fill('zzzz nothing matches this')
  await expect(page.getByRole('heading', { name: /No matches for/ })).toBeVisible({ timeout: 20_000 })
  await shot(page, '11-no-results')

  // 12. narrow 640x480 library
  await page.setViewportSize({ width: 640, height: 480 })
  await page.locator('.empty-state .btn').click()
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  await page.waitForTimeout(400)
  await shot(page, '12-narrow-640')

  // 13. wide 2560
  await page.setViewportSize({ width: 2560, height: 1440 })
  await page.waitForTimeout(400)
  await shot(page, '13-wide-2560')

  // 14. filters popover open
  await page.getByRole('button', { name: /Filters/ }).click()
  await expect(page.locator('.filters-pop')).toBeVisible()
  await shot(page, '14-filters-pop')

  // 15. desktop shell (last: the Tauri init script sticks to this page for good):
  // the folders step is a single Browse button, no path input
  await installMock(page, { onboarded: false, noModel: true, tauri: true, tauriBaseDelay: 200, bootDelay: 100, pickFoldersResult: ['C:\\Users\\You\\Pictures'] })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Set up Sightline' })).toBeVisible({ timeout: 15_000 })
  await page.locator('input[type="radio"][value="clip-ViT-B-16"]').check()
  await page.locator('.setup-section.open .setup-next .btn').click()
  await page.locator('.setup-section.open .setup-next .btn').click()
  await page.waitForTimeout(450)
  await shot(page, '01e-onboarding-folders-shell')

  console.log('done', fs.readdirSync(OUT).length, 'shots')
})
