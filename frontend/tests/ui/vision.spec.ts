import { test, expect } from 'playwright/test'
import { installMock } from './mockApi'

// VISION.md conformance checks that will accumulate as Phase 2 lands.

test('Locations is cut: no nav entry, no page, no GPS display', async ({ page }) => {
  await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
  // no navigation to a locations page anywhere in the chrome
  await expect(page.getByRole('button', { name: 'Locations' })).toHaveCount(0)
  await expect(page.locator('.sidebar .nav-item', { hasText: 'Locations' })).toHaveCount(0)
  // the route no longer renders anything location-related
  await page.goto('/#/locations')
  await page.waitForTimeout(500)
  await expect(page.getByText(/GPS|latitude|longitude|map/i)).toHaveCount(0)
})
