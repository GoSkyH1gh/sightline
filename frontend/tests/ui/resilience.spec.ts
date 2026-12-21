import { test, expect } from 'playwright/test'

import { installMock } from './mockApi'

// Mid-session resilience: 401 token rotation and backend death/recovery.

test('a 401 mid-session refreshes the token once and the app recovers without a fatal screen', async ({ page }) => {
  const backend = await installMock(page, { onboarded: true, failOnce401: '/api/status' })
  await page.goto('/')
  await expect(page.getByRole('searchbox', { name: 'Search your files' })).toBeVisible()
  // boot already fetched /dev/token once; the first /status poll 401s, which must
  // trigger exactly one refresh + retry, not a storm and not a fatal screen
  await expect.poll(() => backend.tokenFetches(), 'token refreshed after the 401').toBeGreaterThanOrEqual(2)
  await page.waitForTimeout(6000) // several more status polls
  await expect(page.locator('.month-head').first()).toBeVisible()
  expect(await page.locator('.boot-screen').count()).toBe(0)
  expect(backend.tokenFetches(), 'no refresh storm (5s cooldown)').toBeLessThanOrEqual(3)
})

test('backend dying mid-session shows the not-responding banner; Try again recovers', async ({ page }) => {
  const backend = await installMock(page, { onboarded: true })
  await page.goto('/')
  await expect(page.locator('.month-head').first()).toBeVisible({ timeout: 20_000 })
  backend.setDown(true)
  // idle polls run every 15 s, so two failures (banner threshold) can take ~20 s
  await expect(page.getByText(/isn't responding right now/i)).toBeVisible({ timeout: 35_000 })
  backend.setDown(false)
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByText(/isn't responding right now/i)).toHaveCount(0)
  await expect(page.locator('.month-head').first()).toBeVisible()
})
