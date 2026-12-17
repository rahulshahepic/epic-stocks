/**
 * Package 11 browser coverage: internal test-user lifecycle through
 * the admin UI (reset/revoke/delete with preview and confirm), and
 * the System Health metrics window driving a real refetch.
 * Requires E2E_TEST=1 and ADMIN_EMAIL=admin@e2e.test.
 */
import AxeBuilder from '@axe-core/playwright'
import { test, expect } from '@playwright/test'
import { loginAs, navigateTo, postRetryingBusy, type PostOutcome } from './helpers'

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']

const ADMIN_EMAIL = 'admin@e2e.test'
const API_BASE = process.env.E2E_API_URL ?? process.env.E2E_BASE_URL ?? 'http://localhost:5173'

test.describe('Admin package 11 remainders', () => {
  // API readbacks in this file assert server state; the service
  // worker's cache must not sit between the test and the server.
  test.use({ serviceWorkers: 'block' })

  /** Axe-scan the test-users section, re-tagging through remounts
   * until the analyze lands on a settled node; the gate itself is
   * zero violations on the WCAG 2.1 A/AA tag set. */
  const scanSection = async (page: import('@playwright/test').Page) => {
    await expect.poll(async () => {
      await page.evaluate(() => {
        const heading = [...document.querySelectorAll('h2, h3')].find(h => h.textContent?.includes('Internal test users'))
        heading?.closest('section')?.setAttribute('id', 'test-users-under-test')
      })
      const scan = await new AxeBuilder({ page }).include('#test-users-under-test').withTags(AXE_TAGS).analyze()
      return scan.violations.length
    }, { timeout: 15_000 }).toBe(0)
  }

  test('test-user lifecycle: a saved modification survives cancel, reset removes it, revoke and delete read back', async ({ page, browser }) => {
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    const created = await page.request.post(`${API_BASE}/api/admin/test-users/access`, {
      data: { label: `Pkg11 UI ${Date.now()}`, scenario: 'empty', days: 7 },
    })
    expect(created.ok()).toBeTruthy()
    const { id, login, password } = await created.json() as { id: number, login: string, password: string }
    let userCtx: import('@playwright/test').BrowserContext | undefined
    try {
      const testEmail = `${login}@test-users.example.invalid`

      // The fictional account itself signs in through its own login
      // page and saves a distinct modification: a price row on a
      // run-unique 2043 date that the empty scenario never seeds.
      const stamp = Date.now()
      const modDate = `2043-${String(1 + (stamp % 12)).padStart(2, '0')}-${String(1 + (stamp % 28)).padStart(2, '0')}`
      userCtx = await browser.newContext({ serviceWorkers: 'block' })
      const userPage = await userCtx!.newPage()
      await userPage.goto('/test-user-login')
      await userPage.locator('input[name="login"]').fill(login)
      await userPage.locator('input[name="password"]').fill(password)
      await userPage.getByRole('button', { name: 'Sign in to fictional account' }).click()
      await expect(userPage.getByRole('navigation', { name: 'Mobile navigation' })).toBeVisible({ timeout: 15_000 })
      const meBefore = await userPage.request.get(`${API_BASE}/api/me`)
      expect(meBefore.ok()).toBeTruthy()
      expect((await meBefore.json()).email).toBe(testEmail)
      // The test account is synthetic: its writes take an exclusive
      // per-account lock, and this page's own dashboard reads holding
      // the shared lock earn the busy 409 (SyntheticAccountBusy:
      // Retry-After plus a busy detail). postRetryingBusy retries ONLY
      // that contract — a duplicate-date 409 from the price route
      // carries neither marker and fails on the first attempt. The
      // attempt count is annotated so the branch taken is on record.
      const attemptSave = async (): Promise<PostOutcome> => {
        const res = await userPage.request.post(`${API_BASE}/api/prices`, {
          data: { effective_date: modDate, price: 1000 },
        })
        return { status: res.status(), retryAfter: res.headers()['retry-after'] ?? null, body: await res.text() }
      }
      const { outcome: priceOutcome, attempts: priceAttempts } = await postRetryingBusy(attemptSave)
      test.info().annotations.push({ type: 'price-save-attempts', description: String(priceAttempts) })
      expect(priceOutcome.status, `price save → ${priceOutcome.status}: ${priceOutcome.body}`).toBe(201)
      // Whether the modification row is present, or null while a
      // readback is not a price list at all (the reset can briefly
      // invalidate the session) — polls treat null as "not yet".
      const modPresent = async (): Promise<boolean | null> => {
        const res = await userPage.request.get(`${API_BASE}/api/prices?probe=${Date.now()}`)
        if (!res.ok()) return null
        const body = await res.json() as unknown
        if (!Array.isArray(body)) return null
        return (body as Array<{ effective_date: string }>).some(pr => pr.effective_date === modDate)
      }
      await expect.poll(modPresent, { timeout: 15_000 }).toBe(true)

      let manageCalls = 0
      await page.route('**/api/admin/test-users/*/manage', route => {
        manageCalls += 1
        return route.continue()
      })

      await navigateTo(page, 'Site Admin')
      await page.getByRole('link', { name: /^AI Connections/ }).click()
      // The test-user list loads on demand.
      await page.getByRole('button', { name: 'Load test users' }).click()
      const row = page.locator('li', { hasText: login })
      await expect(row).toBeVisible()

      // Cancel at the confirm step, operated by keyboard: the reset
      // button is focused and activated with Enter, and the
      // confirmation announces itself (the panel is a role="alert").
      // Opening the step fired only the preview call that issues the
      // confirm token — cancelling sends nothing further, the row is
      // untouched, and the saved modification survives.
      await row.getByRole('button', { name: 'reset', exact: true }).focus()
      await page.keyboard.press('Enter')
      await expect(page.getByText(`Confirm reset of ${login}?`)).toBeVisible()
      await expect(page.getByRole('alert').filter({ hasText: `Confirm reset of ${login}?` })).toBeVisible()
      // The open reset confirmation panel passes the axe gate.
      await scanSection(page)
      await page.getByRole('button', { name: 'Cancel' }).focus()
      await page.keyboard.press('Enter')
      await expect(page.getByText(`Confirm reset of ${login}?`)).not.toBeVisible()
      expect(manageCalls).toBe(1)
      await expect(row).toContainText('active')
      await expect.poll(modPresent, { timeout: 15_000 }).toBe(true)

      // Confirm the reset in the UI: the modification is gone on
      // readback, and the same baseline account remains (its own
      // session still resolves to the same fictional identity).
      await row.getByRole('button', { name: 'reset', exact: true }).click()
      await expect(page.getByText(`Confirm reset of ${login}?`)).toBeVisible()
      await page.getByRole('button', { name: 'Confirm reset' }).click()
      await expect.poll(modPresent, { timeout: 15_000 }).toBe(false)
      const me = await userPage.request.get(`${API_BASE}/api/me`)
      expect(me.ok()).toBeTruthy()
      expect((await me.json()).email).toBe(testEmail)
      await expect(row).toContainText('active')

      // Revoke through the confirm: its preview and the confirmed call
      // both fire, and the list reads the revoked status back.
      const callsBeforeRevoke = manageCalls
      await row.getByRole('button', { name: 'revoke', exact: true }).click()
      await expect(page.getByText(`Confirm revoke of ${login}?`)).toBeVisible()
      await expect(page.getByRole('alert').filter({ hasText: `Confirm revoke of ${login}?` })).toBeVisible()
      // The open revoke confirmation passes the axe gate.
      await scanSection(page)
      await page.getByRole('button', { name: 'Confirm revoke' }).click()
      await expect(row).toContainText('revoked')
      expect(manageCalls).toBe(callsBeforeRevoke + 2)
      // The result state (the row now reading revoked) passes too.
      await scanSection(page)

      // The API list reads the same revoked status back (the query
      // parameter bypasses any service-worker cached copy of the list).
      const listAfterRevoke = await page.request.get(`${API_BASE}/api/admin/test-users?probe=${Date.now()}`)
      const rowsAfterRevoke = await listAfterRevoke.json() as Array<{ id: number, status: string }>
      expect(rowsAfterRevoke.find(r => r.id === id)?.status).toBe('revoked')

      // Delete through the confirm: the row leaves the UI list and
      // the API readback no longer carries the account at all.
      await row.getByRole('button', { name: 'delete', exact: true }).click()
      await expect(page.getByText(`Confirm delete of ${login}?`)).toBeVisible()
      await expect(page.getByRole('alert').filter({ hasText: `Confirm delete of ${login}?` })).toBeVisible()
      // The open delete confirmation passes the axe gate.
      await scanSection(page)
      await page.getByRole('button', { name: 'Confirm delete' }).click()
      await expect(page.locator('li', { hasText: login })).toHaveCount(0)
      const listAfterDelete = await page.request.get(`${API_BASE}/api/admin/test-users?probe=${Date.now()}`)
      const rowsAfterDelete = await listAfterDelete.json() as Array<{ id: number }>
      expect(rowsAfterDelete.find(r => r.id === id)).toBeUndefined()

      await userCtx!.close()
    } finally {
      // Isolation: the fixture's own session closes first, then the
      // owned account — and only that account, by its exact id — is
      // deleted through the same preview/confirm manage API and its
      // absence verified, even when an assertion above failed. The
      // in-test delete makes this a no-op on the happy path.
      await userCtx?.close().catch(() => { /* already closed */ })
      try {
        if (id) {
          const listOwned = async () => {
            const res = await page.request.get(`${API_BASE}/api/admin/test-users?probe=${Date.now()}`)
            const rows = await res.json() as Array<{ id: number }>
            return rows.find(r => r.id === id)
          }
          if (await listOwned()) {
            const preview = await page.request.post(`${API_BASE}/api/admin/test-users/${id}/manage`, { data: { action: 'delete' } })
            if (preview.ok()) {
              await page.request.post(`${API_BASE}/api/admin/test-users/${id}/manage`, {
                data: { action: 'delete', confirm: (await preview.json()).confirm },
              })
            }
            await expect.poll(async () => (await listOwned()) === undefined, { timeout: 15_000 }).toBe(true)
          }
        }
      } catch (cleanupError) {
        // A torn-down context (e.g. after a load timeout) makes
        // cleanup impossible; record it rather than masking the
        // test's own result with a protocol error.
        test.info().annotations.push({ type: 'fixture-cleanup-failed', description: String(cleanupError).slice(0, 200) })
      }
    }
  })

  test('the test-user reset confirmation is axe-clean in the dark theme', async ({ browser }) => {
    const context = await browser.newContext({ serviceWorkers: 'block', colorScheme: 'dark' })
    const page = await context.newPage()
    let darkId: number | undefined
    try {
      await loginAs(page, ADMIN_EMAIL, 'Admin User')
      const created = await page.request.post(`${API_BASE}/api/admin/test-users/access`, {
        data: { label: `Pkg11 Dark ${Date.now()}`, scenario: 'empty', days: 7 },
      })
      expect(created.ok()).toBeTruthy()
      const createdBody = await created.json() as { id: number, login: string }
      darkId = createdBody.id
      const { login } = createdBody
      await navigateTo(page, 'Site Admin')
      await page.getByRole('link', { name: /^AI Connections/ }).click()
      await page.getByRole('button', { name: 'Load test users' }).click()
      const row = page.locator('li', { hasText: login })
      await expect(row).toBeVisible()
      await row.getByRole('button', { name: 'reset', exact: true }).focus()
      await page.keyboard.press('Enter')
      await expect(page.getByRole('alert').filter({ hasText: `Confirm reset of ${login}?` })).toBeVisible()
      await scanSection(page)
      await page.getByRole('button', { name: 'Cancel' }).click()
      await expect(page.getByText(`Confirm reset of ${login}?`)).not.toBeVisible()
    } finally {
      // Isolation: delete only this test's own account, by its exact
      // id, through the preview/confirm manage API, and verify its
      // absence — the shared list must not accumulate fixtures.
      try {
        if (darkId) {
          const listOwned = async () => {
            const res = await page.request.get(`${API_BASE}/api/admin/test-users?probe=${Date.now()}`)
            const rows = await res.json() as Array<{ id: number }>
            return rows.find(r => r.id === darkId)
          }
          if (await listOwned()) {
            const preview = await page.request.post(`${API_BASE}/api/admin/test-users/${darkId}/manage`, { data: { action: 'delete' } })
            if (preview.ok()) {
              await page.request.post(`${API_BASE}/api/admin/test-users/${darkId}/manage`, {
                data: { action: 'delete', confirm: (await preview.json()).confirm },
              })
            }
            await expect.poll(async () => (await listOwned()) === undefined, { timeout: 15_000 }).toBe(true)
          }
        }
      } catch (cleanupError) {
        test.info().annotations.push({ type: 'fixture-cleanup-failed', description: String(cleanupError).slice(0, 200) })
      }
      await context.close()
    }
  })

  test('the system health window toggle refetches metrics for the new window', async ({ page }) => {
    const seenHours: string[] = []
    await page.route('**/api/admin/metrics**', route => {
      const hours = new URL(route.request().url()).searchParams.get('hours') ?? ''
      seenHours.push(hours)
      const points = hours === '168'
        ? [{ timestamp: '2026-06-15T11:00:00Z', cpu_percent: 42, ram_used_mb: 2048, ram_total_mb: 8192,
          db_size_bytes: 1024, cache_l1_hits: null, cache_l1_misses: null, cache_l2_hits: null, cache_l2_misses: null }]
        : []
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(points) })
    })
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    await page.goto('/admin#health')
    // Default window is 72h and the stub returns no points for it:
    // the sparklines sit in their collecting state.
    await expect(page.getByText('collecting…').first()).toBeVisible()
    expect(seenHours).toContain('72')

    await page.getByRole('button', { name: '7d', exact: true }).click()
    // The new window is fetched with hours=168 and its points
    // replace the collecting state.
    await expect.poll(() => seenHours).toContain('168')
    await expect(page.getByText('collecting…')).toHaveCount(0)
  })
})
