/**
 * E2E for the Danger Zone: maintenance mode confirms before it takes
 * financial data offline, a failed enable keeps the prompt for a retry,
 * and the rotation's two-step confirmation is exercised in the browser.
 *
 * This spec mutates GLOBAL state (maintenance mode, the encryption key),
 * so playwright.config.ts isolates it in the "global-admin" project,
 * which runs only after the parallel "main" project completes. Cleanup
 * never depends on what the page happens to show: it drives the admin
 * API directly, checks every response, and reads the result back.
 * Requires the E2E backend (E2E_TEST=1, ADMIN_EMAIL=admin@e2e.test).
 */
import { test, expect, request as playwrightRequest, type Page } from '@playwright/test'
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

async function adminContext() {
  const ctx = await playwrightRequest.newContext()
  const login = await ctx.post(`${API_BASE}/api/auth/test-login`, {
    data: { email: ADMIN_EMAIL, name: 'Admin User' },
  })
  expect(login.ok(), `admin test-login → ${login.status()}`).toBeTruthy()
  return ctx
}

/**
 * Turn maintenance off through the API and prove it: the write must
 * succeed and a financial route must answer 200 again. Used by every
 * finally block so a lost response or a changed page can never leave
 * the shared backend in maintenance for other suites.
 */
async function ensureMaintenanceOff() {
  const ctx = await adminContext()
  try {
    const off = await ctx.post(`${API_BASE}/api/admin/maintenance`, { data: { active: false } })
    expect(off.ok(), `maintenance-off write → ${off.status()}`).toBeTruthy()
  } finally {
    await ctx.dispose()
  }
  await expect.poll(grantsStatus, { timeout: 10_000 }).toBe(200)
}

/** Restore the pre-rotation snapshot if one exists, verifying each step. */
async function ensureRotationRestored() {
  const ctx = await adminContext()
  try {
    const statusResponse = await ctx.get(`${API_BASE}/api/admin/rotation-status`)
    expect(statusResponse.ok(), `rotation-status → ${statusResponse.status()}`).toBeTruthy()
    const status = await statusResponse.json()
    if (status.snapshot_exists) {
      const restore = await ctx.post(`${API_BASE}/api/admin/rotation-restore`, { data: {} })
      expect(restore.ok(), `rotation-restore → ${restore.status()}`).toBeTruthy()
      const after = await (await ctx.get(`${API_BASE}/api/admin/rotation-status`)).json()
      expect(after.snapshot_exists).toBeFalsy()
    }
  } finally {
    await ctx.dispose()
  }
}

async function openDangerZone(page: Page) {
  await loginAs(page, ADMIN_EMAIL, 'Admin User')
  await page.goto('/admin#maintenance')
  const zone = page.locator('section', {
    has: page.getByRole('button', { name: /Maintenance/ }),
  }).filter({ hasText: 'Danger Zone' })
  // A cold dev-server load of the admin chunk can take a while on a
  // loaded machine; the budget covers the settle, not the behaviour.
  // One reload is allowed for that cold load — a genuinely broken page
  // fails both attempts.
  try {
    await expect(zone.getByRole('button', { name: 'Enable Maintenance' })).toBeVisible({ timeout: 30_000 })
  } catch {
    await page.reload()
    await expect(zone.getByRole('button', { name: 'Enable Maintenance' })).toBeVisible({ timeout: 30_000 })
  }
  return zone
}

async function expectZoneAxeClean(page: Page) {
  // Tag the zone section so axe can scope to exactly it (axe includes
  // are plain CSS; the Playwright-only :text-is() cannot be used here).
  await page.evaluate(() => {
    const heading = [...document.querySelectorAll('h3')]
      .find(h => h.textContent?.includes('Danger Zone'))
    heading?.closest('section')?.setAttribute('id', 'danger-zone-under-test')
  })
  const results = await new AxeBuilder({ page })
    .include('#danger-zone-under-test')
    .withTags(AXE_TAGS)
    .analyze()
  expect(results.violations).toEqual([])
}

for (const theme of ['light', 'dark'] as const) {
  test(`maintenance mode confirms first, takes financial routes to 503, and exits in one click — ${theme}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: theme })
    const zone = await openDangerZone(page)
    const toggle = zone.getByRole('button', { name: 'Enable Maintenance' })
    try {
      expect(await grantsStatus()).toBe(200)
      // Opening the prompt changes nothing: the opener disables, focus
      // lands on the safe action, and the populated zone is axe-clean.
      await toggle.click()
      const prompt = zone.getByRole('alert')
      await expect(prompt).toContainText('Enable maintenance mode?')
      await expect(toggle).toBeDisabled()
      await expect(zone.getByRole('button', { name: 'Cancel' })).toBeFocused()
      await expectZoneAxeClean(page)
      await zone.screenshot({ path: info.outputPath(`admin-maintenance-confirm-${theme}-mobile.png`) })
      await zone.getByRole('button', { name: 'Cancel' }).click()
      await expect(prompt).toHaveCount(0)
      await expect(toggle).toBeFocused()
      await expect(toggle).toBeEnabled()
      expect(await grantsStatus()).toBe(200)
      // Confirming enables: the toggle flips, the in-maintenance note
      // (a status region) shows, and a financial route answers 503
      // (the middleware caches for a second, so poll briefly).
      await toggle.click()
      await zone.getByRole('button', { name: 'Confirm enable' }).click()
      await expect(zone.getByRole('button', { name: 'Disable Maintenance' })).toBeVisible()
      await expect(zone.getByText('Site is currently in maintenance mode.')).toBeVisible()
      await expectZoneAxeClean(page)
      await expect.poll(grantsStatus, { timeout: 10_000 }).toBe(503)
      // Disabling is the recovery path: one click, no prompt, and the
      // financial route recovers.
      await zone.getByRole('button', { name: 'Disable Maintenance' }).click()
      await expect(zone.getByRole('button', { name: 'Enable Maintenance' })).toBeVisible()
      await expect.poll(grantsStatus, { timeout: 10_000 }).toBe(200)
    } finally {
      await ensureMaintenanceOff()
    }
  })
}

test('the maintenance confirmation is fully keyboard operable, with safe focus throughout', async ({ page }) => {
  const zone = await openDangerZone(page)
  const toggle = zone.getByRole('button', { name: 'Enable Maintenance' })
  try {
    await toggle.focus()
    await page.keyboard.press('Enter')
    const prompt = zone.getByRole('alert')
    await expect(prompt).toContainText('Enable maintenance mode?')
    // Focus entered on Cancel, the safe action — pressing Enter again
    // (a held or repeated key) closes the prompt and enables nothing.
    await expect(zone.getByRole('button', { name: 'Cancel' })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(prompt).toHaveCount(0)
    await expect(toggle).toBeFocused()
    expect(await grantsStatus()).toBe(200)
    // Confirming by keyboard: reopen, move to Confirm enable, activate.
    await page.keyboard.press('Enter')
    await expect(prompt).toContainText('Enable maintenance mode?')
    await zone.getByRole('button', { name: 'Confirm enable' }).focus()
    await page.keyboard.press('Enter')
    await expect(zone.getByRole('button', { name: 'Disable Maintenance' })).toBeVisible()
    await expect.poll(grantsStatus, { timeout: 10_000 }).toBe(503)
    await zone.getByRole('button', { name: 'Disable Maintenance' }).focus()
    await page.keyboard.press('Enter')
    await expect(zone.getByRole('button', { name: 'Enable Maintenance' })).toBeVisible()
    await expect.poll(grantsStatus, { timeout: 10_000 }).toBe(200)
  } finally {
    await ensureMaintenanceOff()
  }
})

test('a failed enable keeps the prompt, surfaces the error, and the retry lands', async ({ browser }) => {
  test.setTimeout(120_000)
  // Service workers blocked so the failure stub cannot be bypassed.
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const page = await context.newPage()
  try {
    await page.emulateMedia({ colorScheme: 'dark' })
    const zone = await openDangerZone(page)
    await page.route('**/api/admin/maintenance', route => route.fulfill({
      status: 500, contentType: 'application/json', body: '{"detail":"boom"}',
    }))
    await zone.getByRole('button', { name: 'Enable Maintenance' }).click()
    await zone.getByRole('button', { name: 'Confirm enable' }).click()
    // The failure is announced at the page level and the prompt stays
    // open for a retry; nothing was enabled behind the error.
    await expect(page.getByRole('alert').filter({ hasText: 'Failed to toggle maintenance mode' })).toBeVisible()
    await expect(zone.getByRole('alert')).toContainText('Enable maintenance mode?')
    await expectZoneAxeClean(page)
    expect(await grantsStatus()).toBe(200)
    await page.unroute('**/api/admin/maintenance')
    await zone.getByRole('button', { name: 'Confirm enable' }).click()
    await expect(zone.getByRole('button', { name: 'Disable Maintenance' })).toBeVisible()
    await expect.poll(grantsStatus, { timeout: 10_000 }).toBe(503)
  } finally {
    await ensureMaintenanceOff()
    await context.close()
  }
})

test('the maintenance confirmation on a desktop viewport', async ({ page }) => {
  // loginAs asserts the mobile nav, so sign in small, then widen.
  const zone = await openDangerZone(page)
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/admin#maintenance')
  const toggle = zone.getByRole('button', { name: 'Enable Maintenance' })
  try {
    await toggle.click()
    await expect(zone.getByRole('alert')).toContainText('Enable maintenance mode?')
    await expect(zone.getByRole('button', { name: 'Cancel' })).toBeFocused()
    await expectZoneAxeClean(page)
    await zone.getByRole('button', { name: 'Cancel' }).click()
    await expect(zone.getByRole('alert')).toHaveCount(0)
    await expect(toggle).toBeFocused()
    expect(await grantsStatus()).toBe(200)
  } finally {
    await ensureMaintenanceOff()
  }
})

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
  // Full four-tag scan of the populated zone with the prompt open —
  // no impact filtering.
  await expectZoneAxeClean(page)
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
      .toBeVisible({ timeout: 60_000 })
  } finally {
    await ensureRotationRestored()
    await ensureMaintenanceOff()
  }
})
