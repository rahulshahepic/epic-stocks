/**
 * E2E for the Danger Zone: maintenance mode now confirms before it
 * takes financial data offline, and the rotation's existing two-step
 * confirmation is exercised in the browser.
 * Requires the E2E backend (E2E_TEST=1, ADMIN_EMAIL=admin@e2e.test).
 */
import { test, expect, request as playwrightRequest } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs } from './helpers'

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']
const API_BASE = process.env.E2E_API_URL ?? process.env.E2E_BASE_URL ?? 'http://localhost:5173'
const ADMIN_EMAIL = 'admin@e2e.test'

/** A financial route's status for a fresh fictional user session. */
async function grantsStatus(): Promise<number> {
  const ctx = await playwrightRequest.newContext()
  try {
    await ctx.post(`${API_BASE}/api/auth/test-login`, {
      data: { email: `maint-probe-${Date.now()}@e2e.test`, name: 'Maintenance Probe' },
    })
    const response = await ctx.get(`${API_BASE}/api/grants`)
    return response.status()
  } finally {
    await ctx.dispose()
  }
}

async function openDangerZone(page: import('@playwright/test').Page) {
  await loginAs(page, ADMIN_EMAIL, 'Admin User')
  await page.goto('/admin#maintenance')
  const zone = page.locator('section', {
    has: page.getByRole('button', { name: /Maintenance/ }),
  }).filter({ hasText: 'Danger Zone' })
  await expect(zone.getByRole('button', { name: 'Enable Maintenance' })).toBeVisible()
  return zone
}

for (const theme of ['light', 'dark'] as const) {
  test(`maintenance mode confirms first, takes financial routes to 503, and exits in one click — ${theme}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: theme })
    const zone = await openDangerZone(page)
    const toggle = zone.getByRole('button', { name: 'Enable Maintenance' })
    try {
      expect(await grantsStatus()).toBe(200)
      // Opening the prompt changes nothing and is axe-clean; cancelling
      // returns focus to the toggle and still changes nothing.
      await toggle.click()
      const prompt = zone.getByRole('alert')
      await expect(prompt).toContainText('Enable maintenance mode?')
      await expect(zone.getByRole('button', { name: 'Confirm enable' })).toBeFocused()
      expect((await new AxeBuilder({ page }).include('[role="alert"]').withTags(AXE_TAGS).analyze()).violations).toEqual([])
      await zone.screenshot({ path: info.outputPath(`admin-maintenance-confirm-${theme}-mobile.png`) })
      await zone.getByRole('button', { name: 'Cancel' }).click()
      await expect(prompt).toHaveCount(0)
      await expect(toggle).toBeFocused()
      expect(await grantsStatus()).toBe(200)
      // Confirming enables: the toggle flips, the in-maintenance note
      // shows, and a financial route answers 503 (the middleware caches
      // for a second, so poll briefly).
      await toggle.click()
      await zone.getByRole('button', { name: 'Confirm enable' }).click()
      await expect(zone.getByRole('button', { name: 'Disable Maintenance' })).toBeVisible()
      await expect(zone.getByText('Site is currently in maintenance mode.')).toBeVisible()
      await expect.poll(grantsStatus, { timeout: 10000 }).toBe(503)
      // Disabling is the recovery path: one click, no prompt, and the
      // financial route recovers.
      await zone.getByRole('button', { name: 'Disable Maintenance' }).click()
      await expect(zone.getByRole('button', { name: 'Enable Maintenance' })).toBeVisible()
      await expect.poll(grantsStatus, { timeout: 10000 }).toBe(200)
    } finally {
      // Never leave the shared backend in maintenance for other tests.
      const disable = zone.getByRole('button', { name: 'Disable Maintenance' })
      if (await disable.isVisible().catch(() => false)) {
        await disable.click()
        await expect(zone.getByRole('button', { name: 'Enable Maintenance' })).toBeVisible()
      }
    }
  })
}

test('the key rotation asks first and cancelling issues no rotation request', async ({ page }, info) => {
  const zone = await openDangerZone(page)
  let rotatePosts = 0
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().includes('/api/admin/rotate-key')) rotatePosts++
  })
  await zone.getByRole('button', { name: 'Rotate Encryption Master Key' }).click()
  await zone.getByRole('button', { name: 'Rotate Master Key' }).click()
  await expect(zone.getByText('Are you sure?')).toBeVisible()
  expect(rotatePosts).toBe(0)
  expect((await new AxeBuilder({ page }).include('section').withTags(AXE_TAGS).analyze()).violations
    .filter(v => v.impact === 'critical' || v.impact === 'serious')).toEqual([])
  await zone.screenshot({ path: info.outputPath('admin-rotation-confirm-light-mobile.png') })
  await zone.getByRole('button', { name: 'Cancel' }).click()
  await expect(zone.getByText('Are you sure?')).toHaveCount(0)
  expect(rotatePosts).toBe(0)
  await expect(zone.getByRole('button', { name: 'Rotate Master Key' })).toBeVisible()
})

test('confirming the key rotation runs it to a terminal state, exactly one request', async ({ page }) => {
  const zone = await openDangerZone(page)
  let rotatePosts = 0
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().includes('/api/admin/rotate-key')) rotatePosts++
  })
  try {
    await zone.getByRole('button', { name: 'Rotate Encryption Master Key' }).click()
    await zone.getByRole('button', { name: 'Rotate Master Key' }).click()
    await expect(zone.getByText('Are you sure?')).toBeVisible()
    await zone.getByRole('button', { name: 'Yes, Rotate' }).click()
    expect(rotatePosts).toBe(1)
    // The stream ends in exactly one terminal state: complete, or a
    // clean rollback with the failure shown (the disposable E2E backend
    // may have no key file to persist to — either outcome proves the
    // confirmed request ran and the UI reported where it landed).
    await expect(zone.getByText('Rotation complete. New key is live — no deploy needed.')
      .or(zone.getByText('Rotation failed — all changes were rolled back, no data was modified.')))
      .toBeVisible({ timeout: 60000 })
  } finally {
    // Leave the shared backend as found: restore the pre-rotation
    // snapshot if the run created one (which also clears the banner
    // other admin tests would otherwise see), and maintenance off
    // whatever the rotation's internal window did.
    const ctx = await playwrightRequest.newContext()
    try {
      await ctx.post(`${API_BASE}/api/auth/test-login`, {
        data: { email: ADMIN_EMAIL, name: 'Admin User' },
      })
      const status = await (await ctx.get(`${API_BASE}/api/admin/rotation-status`)).json()
      if (status.snapshot_exists) {
        await ctx.post(`${API_BASE}/api/admin/rotation-restore`, { data: {} })
      }
      await ctx.post(`${API_BASE}/api/admin/maintenance`, { data: { active: false } })
    } finally {
      await ctx.dispose()
    }
  }
})
