/**
 * E2E for the Danger Zone: maintenance mode confirms before it takes
 * financial data offline, a failed enable keeps the prompt for a retry,
 * and the rotation's two-step confirmation is exercised in the browser.
 *
 * This spec mutates GLOBAL state (maintenance mode, the encryption key),
 * so playwright.config.ts isolates it in the "global-admin" project,
 * chained after "epic-mode", which runs after "main": the two
 * global-state projects can never overlap. Cleanup never depends on
 * what the page happens to show: it drives the admin API directly,
 * checks every response, reads the result back, and attempts every
 * step even when an earlier one failed.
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
      const afterResponse = await ctx.get(`${API_BASE}/api/admin/rotation-status`)
      expect(afterResponse.ok(), `rotation-status read-back → ${afterResponse.status()}`).toBeTruthy()
      const after = await afterResponse.json()
      expect(after.snapshot_exists).toBeFalsy()
    }
  } finally {
    await ctx.dispose()
  }
}

/**
 * Attempt every cleanup step even when one fails, then surface the
 * first failure: a failed rotation restore must not skip the
 * maintenance-off step that other suites depend on.
 */
async function cleanupAll(steps: Array<() => Promise<void>>) {
  let firstError: unknown = null
  for (const step of steps) {
    try {
      await step()
    } catch (error) {
      firstError ??= error
    }
  }
  if (firstError) throw firstError
}

/** The focused control must show a visible focus indicator. */
async function expectVisibleFocus(locator: ReturnType<Page['getByRole']>) {
  await expect(locator).toBeFocused()
  const indicator = await locator.evaluate(el => {
    const style = getComputedStyle(el)
    return (style.outlineStyle !== 'none' && style.outlineWidth !== '0px') || style.boxShadow !== 'none'
  })
  expect(indicator, 'focused control shows an outline or focus ring').toBeTruthy()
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
      // One persistent live region reports the state in every phase;
      // its content (not a newly inserted element) is what changes.
      const status = zone.getByRole('status')
      await expect(status).toHaveText('Maintenance mode is off. The site is serving normally.')
      // The populated idle zone is axe-clean before anything opens.
      await expectZoneAxeClean(page)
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
      // The in-maintenance note is a live status region, so the outcome
      // is announced to assistive technology, not just painted.
      await expect(zone.getByRole('status').filter({ hasText: 'Site is currently in maintenance mode.' })).toBeVisible()
      await expectZoneAxeClean(page)
      await zone.screenshot({ path: info.outputPath(`admin-maintenance-active-${theme}-mobile.png`) })
      await expect.poll(grantsStatus, { timeout: 10_000 }).toBe(503)
      // Disabling is the recovery path: one click, no prompt, and the
      // financial route recovers.
      await zone.getByRole('button', { name: 'Disable Maintenance' }).click()
      await expect(zone.getByRole('button', { name: 'Enable Maintenance' })).toBeVisible()
      await expect(status).toHaveText('Maintenance mode is off. The site is serving normally.')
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
    // Confirming by keyboard: reopen, then walk the prompt with real
    // sequential navigation. The prompt's DOM order is Confirm, then
    // Cancel, so from the entry focus on Cancel, Shift+Tab reaches
    // Confirm enable and Tab returns to Cancel — asserted at each stop,
    // with a visible focus indicator.
    await page.keyboard.press('Enter')
    await expect(prompt).toContainText('Enable maintenance mode?')
    const confirm = zone.getByRole('button', { name: 'Confirm enable' })
    const cancel = zone.getByRole('button', { name: 'Cancel' })
    await expectVisibleFocus(cancel)
    await page.keyboard.press('Shift+Tab')
    await expectVisibleFocus(confirm)
    await page.keyboard.press('Tab')
    await expectVisibleFocus(cancel)
    await page.keyboard.press('Shift+Tab')
    await expectVisibleFocus(confirm)
    await page.keyboard.press('Enter')
    // Success restores focus to the toggle, which now reads Disable.
    const disable = zone.getByRole('button', { name: 'Disable Maintenance' })
    await expect(disable).toBeVisible()
    await expectVisibleFocus(disable)
    await expect.poll(grantsStatus, { timeout: 10_000 }).toBe(503)
    await page.keyboard.press('Enter')
    await expect(zone.getByRole('button', { name: 'Enable Maintenance' })).toBeVisible()
    await expectVisibleFocus(toggle)
    await expect.poll(grantsStatus, { timeout: 10_000 }).toBe(200)
  } finally {
    await ensureMaintenanceOff()
  }
})

for (const theme of ['light', 'dark'] as const) {
  test(`a failed enable keeps the prompt, surfaces the error, and the retry lands — ${theme}`, async ({ browser }, info) => {
    test.setTimeout(120_000)
    // Service workers blocked so the failure stub cannot be bypassed.
    const context = await browser.newContext({ serviceWorkers: 'block' })
    const page = await context.newPage()
    try {
      await page.emulateMedia({ colorScheme: theme })
      const zone = await openDangerZone(page)
      await page.route('**/api/admin/maintenance', route => route.fulfill({
        status: 500, contentType: 'application/json', body: '{"detail":"boom"}',
      }))
      await zone.getByRole('button', { name: 'Enable Maintenance' }).click()
      const confirm = zone.getByRole('button', { name: 'Confirm enable' })
      // Activate by keyboard (focus enters on Cancel; Shift+Tab reaches
      // Confirm enable), so the focus assertions below exercise the
      // keyboard modality and its visible indicator.
      await page.keyboard.press('Shift+Tab')
      await expectVisibleFocus(confirm)
      await page.keyboard.press('Enter')
      // The failure is announced at the page level and the prompt stays
      // open for a retry; nothing was enabled behind the error. Focus
      // returns to Confirm enable, inside the still-open prompt.
      const pageError = page.getByRole('alert').filter({ hasText: 'Failed to toggle maintenance mode' })
      await expect(pageError).toBeVisible()
      await expect(zone.getByRole('alert')).toContainText('Enable maintenance mode?')
      await expectVisibleFocus(confirm)
      // Scan the zone and the visible page error together.
      await pageError.evaluate(el => el.setAttribute('id', 'page-error-under-test'))
      await page.evaluate(() => {
        const heading = [...document.querySelectorAll('h3')]
          .find(h => h.textContent?.includes('Danger Zone'))
        heading?.closest('section')?.setAttribute('id', 'danger-zone-under-test')
      })
      const results = await new AxeBuilder({ page })
        .include('#danger-zone-under-test')
        .include('#page-error-under-test')
        .withTags(AXE_TAGS)
        .analyze()
      expect(results.violations).toEqual([])
      await zone.screenshot({ path: info.outputPath(`admin-maintenance-failed-${theme}-mobile.png`) })
      // The published failure view is the page, not the zone alone: the
      // page-level alert is the thing the administrator actually reads.
      await page.screenshot({ path: info.outputPath(`admin-maintenance-failed-page-${theme}-mobile.png`), fullPage: true })
      expect(await grantsStatus()).toBe(200)
      await page.unroute('**/api/admin/maintenance')
      await confirm.click()
      const disable = zone.getByRole('button', { name: 'Disable Maintenance' })
      await expect(disable).toBeVisible()
      // The successful retry restores focus to the toggle.
      await expect(disable).toBeFocused()
      // ...and it clears the failure it reported: no stale assertive
      // alert may outlive the success it contradicts. The live status
      // region reports the outcome instead.
      await expect(pageError).toHaveCount(0)
      await expect(zone.getByRole('status')).toHaveText('Site is currently in maintenance mode. Users see a 503 page.')
      await page.screenshot({ path: info.outputPath(`admin-maintenance-recovered-page-${theme}-mobile.png`), fullPage: true })
      await expect.poll(grantsStatus, { timeout: 10_000 }).toBe(503)
    } finally {
      await cleanupAll([ensureMaintenanceOff, () => context.close()])
    }
  })
}

test('the maintenance confirmation on a desktop viewport', async ({ page }) => {
  // loginAs asserts the mobile nav, so sign in small, then widen.
  const zone = await openDangerZone(page)
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/admin#maintenance')
  const toggle = zone.getByRole('button', { name: 'Enable Maintenance' })
  try {
    await expectZoneAxeClean(page)
    await toggle.click()
    await expect(zone.getByRole('alert')).toContainText('Enable maintenance mode?')
    await expect(zone.getByRole('button', { name: 'Cancel' })).toBeFocused()
    await expectZoneAxeClean(page)
    await zone.getByRole('button', { name: 'Cancel' }).click()
    await expect(zone.getByRole('alert')).toHaveCount(0)
    await expect(toggle).toBeFocused()
    expect(await grantsStatus()).toBe(200)
    // The active state is scanned on the desktop layout as well.
    await toggle.click()
    await zone.getByRole('button', { name: 'Confirm enable' }).click()
    await expect(zone.getByRole('button', { name: 'Disable Maintenance' })).toBeVisible()
    await expect(zone.getByRole('status').filter({ hasText: 'Site is currently in maintenance mode.' })).toBeVisible()
    await expectZoneAxeClean(page)
    await expect.poll(grantsStatus, { timeout: 10_000 }).toBe(503)
    await zone.getByRole('button', { name: 'Disable Maintenance' }).click()
    await expect(zone.getByRole('button', { name: 'Enable Maintenance' })).toBeVisible()
    await expect.poll(grantsStatus, { timeout: 10_000 }).toBe(200)
  } finally {
    await ensureMaintenanceOff()
  }
})

test('a failed enable on desktop surfaces the error with the zone, and the retry clears it', async ({ browser }, info) => {
  test.setTimeout(120_000)
  // Service workers blocked so the failure stub cannot be bypassed.
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const page = await context.newPage()
  try {
    // loginAs asserts the mobile nav, so sign in small, then widen.
    const zone = await openDangerZone(page)
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto('/admin#maintenance')
    await page.route('**/api/admin/maintenance', route => route.fulfill({
      status: 500, contentType: 'application/json', body: '{"detail":"boom"}',
    }))
    await zone.getByRole('button', { name: 'Enable Maintenance' }).click()
    const confirm = zone.getByRole('button', { name: 'Confirm enable' })
    await confirm.click()
    const pageError = page.getByRole('alert').filter({ hasText: 'Failed to toggle maintenance mode' })
    await expect(pageError).toBeVisible()
    await expect(zone.getByRole('alert')).toContainText('Enable maintenance mode?')
    // The desktop header/layout differs from mobile: scan the zone and
    // the visible page error together in this state too.
    await pageError.evaluate(el => el.setAttribute('id', 'page-error-under-test'))
    await page.evaluate(() => {
      const heading = [...document.querySelectorAll('h3')]
        .find(h => h.textContent?.includes('Danger Zone'))
      heading?.closest('section')?.setAttribute('id', 'danger-zone-under-test')
    })
    const results = await new AxeBuilder({ page })
      .include('#danger-zone-under-test')
      .include('#page-error-under-test')
      .withTags(AXE_TAGS)
      .analyze()
    expect(results.violations).toEqual([])
    await page.screenshot({ path: info.outputPath('admin-maintenance-failed-page-desktop.png'), fullPage: true })
    expect(await grantsStatus()).toBe(200)
    await page.unroute('**/api/admin/maintenance')
    await confirm.click()
    await expect(zone.getByRole('button', { name: 'Disable Maintenance' })).toBeVisible()
    await expect(pageError).toHaveCount(0)
    await expect(zone.getByRole('status')).toHaveText('Site is currently in maintenance mode. Users see a 503 page.')
    await page.screenshot({ path: info.outputPath('admin-maintenance-recovered-page-desktop.png'), fullPage: true })
    await expect.poll(grantsStatus, { timeout: 10_000 }).toBe(503)
    await zone.getByRole('button', { name: 'Disable Maintenance' }).click()
    await expect(zone.getByRole('button', { name: 'Enable Maintenance' })).toBeVisible()
    await expect.poll(grantsStatus, { timeout: 10_000 }).toBe(200)
  } finally {
    await cleanupAll([ensureMaintenanceOff, () => context.close()])
  }
})

for (const theme of ['light', 'dark'] as const) {
  test(`the key rotation asks first and cancelling issues no rotation request — ${theme}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: theme })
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
    // no impact filtering, in both themes.
    await expectZoneAxeClean(page)
    await zone.screenshot({ path: info.outputPath(`admin-rotation-confirm-${theme}-mobile.png`) })
    await zone.getByRole('button', { name: 'Cancel' }).click()
    await expect(zone.getByText('Are you sure?')).toHaveCount(0)
    expect(rotatePosts).toBe(0)
    await expect(zone.getByRole('button', { name: 'Rotate Master Key' })).toBeVisible()
  })
}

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
    await cleanupAll([ensureRotationRestored, ensureMaintenanceOff])
  }
})

test('the key rotation confirmation is keyboard operable and cancelling sends nothing', async ({ browser }) => {
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const page = await context.newPage()
  try {
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    await page.goto('/admin#maintenance')
    const zone = page.locator('section', {
      has: page.getByRole('button', { name: /Maintenance/ }),
    }).filter({ hasText: 'Danger Zone' })
    await expect(zone.getByRole('button', { name: 'Enable Maintenance' })).toBeVisible({ timeout: 30_000 })
    let rotatePosts = 0
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().includes('/api/admin/rotate-key')) rotatePosts++
    })
    // Keyboard only from here: open the rotation section, open the
    // confirmation, and cancel it. The prompt manages focus like the
    // maintenance one: entry lands on the safe action (Cancel) by
    // itself, and cancelling returns focus to the opener.
    const toggle = zone.getByRole('button', { name: 'Rotate Encryption Master Key' })
    await toggle.focus()
    await page.keyboard.press('Enter')
    const start = zone.getByRole('button', { name: 'Rotate Master Key' })
    await start.focus()
    await page.keyboard.press('Enter')
    await expect(zone.getByText('Are you sure?')).toBeVisible()
    const cancel = zone.getByRole('button', { name: 'Cancel' })
    await expect(cancel).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(zone.getByText('Are you sure?')).toHaveCount(0)
    await expect(start).toBeVisible()
    await expect(start).toBeFocused()
    expect(rotatePosts).toBe(0)
  } finally {
    await context.close()
  }
})

test('a failed rotation rolls back in the browser and Try Again can succeed', async ({ browser }) => {
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const page = await context.newPage()
  try {
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    let attempt = 0
    await page.route('**/api/admin/rotate-key', route => {
      attempt += 1
      const events = attempt === 1
        ? [{ step: 'snapshot', msg: 'Snapshot written' }, { step: 'error', msg: 'A user key could not be re-wrapped' }]
        : [{ step: 'snapshot', msg: 'Snapshot written' }, { step: 'rotating', msg: 'Re-wrapping user keys' },
          { step: 'persist', msg: 'New key saved' }, { step: 'done', msg: 'New master key is live' }]
      return route.fulfill({
        status: 200, contentType: 'text/event-stream',
        body: events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''),
      })
    })
    await page.goto('/admin#maintenance')
    const zone = page.locator('section', {
      has: page.getByRole('button', { name: /Maintenance/ }),
    }).filter({ hasText: 'Danger Zone' })
    await expect(zone.getByRole('button', { name: 'Enable Maintenance' })).toBeVisible({ timeout: 30_000 })
    await zone.getByRole('button', { name: 'Rotate Encryption Master Key' }).click()
    await zone.getByRole('button', { name: 'Rotate Master Key' }).click()
    await zone.getByRole('button', { name: 'Yes, Rotate' }).click()
    await expect(zone.getByText('Rotation failed — all changes were rolled back, no data was modified.')).toBeVisible()
    expect(attempt).toBe(1)
    // The settled failure hands focus to its recovery action.
    await expect(zone.getByRole('button', { name: 'Try Again' })).toBeFocused()
    await zone.getByRole('button', { name: 'Try Again' }).click()
    await expect(zone.getByRole('button', { name: 'Rotate Master Key' })).toBeVisible()
    await zone.getByRole('button', { name: 'Rotate Master Key' }).click()
    await zone.getByRole('button', { name: 'Yes, Rotate' }).click()
    await expect(zone.getByText('Rotation complete. New key is live — no deploy needed.')).toBeVisible()
    // Success leaves no action in the section; focus lands on the
    // section toggle.
    await expect(zone.getByRole('button', { name: 'Hide' })).toBeFocused()
    await expect(zone.getByText(/Re-wrapping user keys/)).toBeVisible()
    expect(attempt).toBe(2)
  } finally {
    await context.close()
  }
})

for (const run of [
  { theme: 'light', width: 1280 },
  { theme: 'dark', width: 1280 },
  { theme: 'light', width: 375 },
  { theme: 'dark', width: 375 },
] as const) {
  test(`rotation retry and recovery are fully keyboard driven, axe-clean in the failure and success states — ${run.theme}, ${run.width}px`, async ({ browser }) => {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: run.width, height: 800 } })
    const page = await context.newPage()
    try {
      await page.emulateMedia({ colorScheme: run.theme })
      if (run.width > 600) {
        // Desktop-width login without loginAs: its post-login
        // landmark is the mobile navigation, which a wide viewport
        // never renders. The API login plants the same cookie.
        const login = await context.request.post(`${API_BASE}/api/auth/test-login`, {
          data: { email: ADMIN_EMAIL, name: 'Admin User' },
        })
        expect(login.ok(), `admin test-login → ${login.status()}`).toBeTruthy()
      } else {
        await loginAs(page, ADMIN_EMAIL, 'Admin User')
      }
      let attempt = 0
      await page.route('**/api/admin/rotate-key', route => {
        attempt += 1
        const events = attempt === 1
          ? [{ step: 'snapshot', msg: 'Snapshot written' }, { step: 'error', msg: 'A user key could not be re-wrapped' }]
          : [{ step: 'snapshot', msg: 'Snapshot written' }, { step: 'rotating', msg: 'Re-wrapping user keys' },
            { step: 'persist', msg: 'New key saved' }, { step: 'done', msg: 'New master key is live' }]
        return route.fulfill({
          status: 200, contentType: 'text/event-stream',
          body: events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''),
        })
      })
      await page.goto('/admin#maintenance')
      const zone = page.locator('section', {
        has: page.getByRole('button', { name: /Maintenance/ }),
      }).filter({ hasText: 'Danger Zone' })
      await expect(zone.getByRole('button', { name: 'Enable Maintenance' })).toBeVisible({ timeout: 30_000 })
      await zone.evaluate(el => el.setAttribute('id', 'danger-zone-under-test'))
      const scanZone = async () => {
        const scan = await new AxeBuilder({ page }).include('#danger-zone-under-test').withTags(AXE_TAGS).analyze()
        expect(scan.violations, scan.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target).join(', ')}`).join('; ')).toEqual([])
      }
      const toggle = zone.getByRole('button', { name: 'Rotate Encryption Master Key' })
      const start = zone.getByRole('button', { name: 'Rotate Master Key' })
      const cancel = zone.getByRole('button', { name: 'Cancel' })
      const yes = zone.getByRole('button', { name: 'Yes, Rotate' })

      // Keyboard only from here. Open the section, then traverse
      // forward by Tab until the opener takes focus (bounded: the
      // zone's own controls are the only stops in between).
      await toggle.focus()
      await page.keyboard.press('Enter')
      await expect(start).toBeVisible()
      for (let i = 0; i < 12 && !(await start.evaluate(el => el === document.activeElement)); i++) {
        await page.keyboard.press('Tab')
      }
      await expectVisibleFocus(start)
      await page.keyboard.press('Enter')
      // Entry lands on the safe action by itself, with a visible
      // indicator; traversal inside the prompt reaches the
      // destructive action and comes back.
      await expectVisibleFocus(cancel)
      await page.keyboard.press('Shift+Tab')
      await expectVisibleFocus(yes)
      await page.keyboard.press('Tab')
      await expectVisibleFocus(cancel)
      // Cancel restores focus to the opener, indicator visible.
      await page.keyboard.press('Enter')
      await expect(zone.getByText('Are you sure?')).toHaveCount(0)
      await expectVisibleFocus(start)

      // Drive the failure entirely by keyboard.
      await page.keyboard.press('Enter')
      await expectVisibleFocus(cancel)
      await page.keyboard.press('Shift+Tab')
      await expectVisibleFocus(yes)
      await page.keyboard.press('Enter')
      // The terminal failure is a status region, not just paint.
      await expect(zone.getByRole('status').filter({ hasText: 'Rotation failed' })).toBeVisible()
      const tryAgain = zone.getByRole('button', { name: 'Try Again' })
      await expectVisibleFocus(tryAgain)
      await scanZone()
      await page.screenshot({ path: `${process.env.EVIDENCE_DIR ?? 'test-results'}/rotation-failure-focus-${run.theme}-${run.width}.png` })
      // Retry by keyboard: focus hands off to the opener, not the body.
      await page.keyboard.press('Enter')
      await expect(start).toBeVisible()
      await expectVisibleFocus(start)
      // Recover by keyboard; success is a status region too, and
      // focus lands on the toggle.
      await page.keyboard.press('Enter')
      await expectVisibleFocus(cancel)
      await page.keyboard.press('Shift+Tab')
      await page.keyboard.press('Enter')
      await expect(zone.getByRole('status').filter({ hasText: 'Rotation complete' })).toBeVisible()
      await expectVisibleFocus(zone.getByRole('button', { name: 'Hide' }))
      await scanZone()
      await page.screenshot({ path: `${process.env.EVIDENCE_DIR ?? 'test-results'}/rotation-success-focus-${run.theme}-${run.width}.png` })
      expect(attempt).toBe(2)
    } finally {
      await context.close()
    }
  })
}
