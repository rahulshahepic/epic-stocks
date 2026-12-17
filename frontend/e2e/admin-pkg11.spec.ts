/**
 * Package 11 browser coverage: internal test-user lifecycle through
 * the admin UI (reset/revoke/delete with preview and confirm), and
 * the System Health metrics window driving a real refetch.
 * Requires E2E_TEST=1 and ADMIN_EMAIL=admin@e2e.test.
 */
import { test, expect } from '@playwright/test'
import { loginAs, navigateTo } from './helpers'

const ADMIN_EMAIL = 'admin@e2e.test'
const API_BASE = process.env.E2E_API_URL ?? process.env.E2E_BASE_URL ?? 'http://localhost:5173'

test.describe('Admin package 11 remainders', () => {
  test('test-user reset cancels clean, revoke and delete land through the UI', async ({ page }) => {
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    const created = await page.request.post(`${API_BASE}/api/admin/test-users/access`, {
      data: { label: `Pkg11 UI ${Date.now()}`, scenario: 'empty', days: 7 },
    })
    expect(created.ok()).toBeTruthy()
    const { id, login } = await created.json() as { id: number, login: string }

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

    // Cancel at the confirm step: opening the step fired only the
    // preview call that issues the confirm token — cancelling sends
    // nothing further, and the row is untouched.
    await row.getByRole('button', { name: 'reset', exact: true }).click()
    await expect(page.getByText(`Confirm reset of ${login}?`)).toBeVisible()
    await page.getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByText(`Confirm reset of ${login}?`)).not.toBeVisible()
    expect(manageCalls).toBe(1)
    await expect(row).toContainText('active')

    // Revoke through the confirm: its preview and the confirmed call
    // both fire, and the list reads the revoked status back.
    await row.getByRole('button', { name: 'revoke', exact: true }).click()
    await expect(page.getByText(`Confirm revoke of ${login}?`)).toBeVisible()
    await page.getByRole('button', { name: 'Confirm revoke' }).click()
    await expect(row).toContainText('revoked')
    expect(manageCalls).toBe(3)

    // The API list reads the same revoked status back (the query
    // parameter bypasses any service-worker cached copy of the list).
    const list = await page.request.get(`${API_BASE}/api/admin/test-users?probe=${Date.now()}`)
    const rows = await list.json() as Array<{ id: number, status: string }>
    expect(rows.find(r => r.id === id)?.status).toBe('revoked')

    // Delete through the confirm: the row leaves the list.
    await row.getByRole('button', { name: 'delete', exact: true }).click()
    await expect(page.getByText(`Confirm delete of ${login}?`)).toBeVisible()
    await page.getByRole('button', { name: 'Confirm delete' }).click()
    await expect(page.locator('li', { hasText: login })).toHaveCount(0)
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
