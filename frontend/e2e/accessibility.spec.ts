/**
 * Accessibility audit (axe-core) — runs on every major page.
 * Asserts zero WCAG 2.1 A/AA violations.
 */
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs, navigateTo, resetUserData } from './helpers.ts'

const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:5173'

test.describe('Accessibility audit', () => {
  test.beforeEach(async ({ page }) => {
    await loginAs(page, 'axe-user@example.com', 'Axe User')
    await resetUserData(page)
  })

  async function auditPage(page: Parameters<typeof AxeBuilder>[0]['page'], label: string) {
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze()
    expect(results.violations.map(v => ({
      id: v.id, impact: v.impact, nodes: v.nodes.map(n => ({ target: n.target, details: n.failureSummary })),
    })), label).toEqual([])

  }

  test('Login page', async ({ page }) => {
    // Leave the app before logging out. beforeEach leaves the dashboard open
    // with its fetches in flight; once the cookie is gone they come back 401,
    // the app sets window.location to /login, and that navigation aborts the
    // goto below (net::ERR_ABORTED / "interrupted by another navigation").
    await page.goto('about:blank')
    await page.request.post(`${BASE_URL}/api/auth/logout`).catch(() => {})
    await page.goto(`${BASE_URL}/login`)
    await page.waitForLoadState('networkidle')
    await auditPage(page, 'Login')
  })

  test('Dashboard', async ({ page }) => {
    await page.goto(BASE_URL)
    await page.waitForLoadState('networkidle')
    await auditPage(page, 'Dashboard')
  })

  test('Events', async ({ page }) => {
    await navigateTo(page, 'Events')
    await auditPage(page, 'Events')
  })

  test('Grants', async ({ page }) => {
    await navigateTo(page, 'Grants')
    await auditPage(page, 'Grants')
  })

  test('Loans', async ({ page }) => {
    await navigateTo(page, 'Loans')
    await auditPage(page, 'Loans')
  })

  test('Prices', async ({ page }) => {
    await navigateTo(page, 'Prices')
    await auditPage(page, 'Prices')
  })

  test('Sales', async ({ page }) => {
    await navigateTo(page, 'Sales')
    await auditPage(page, 'Sales')
  })

  test('Import', async ({ page }) => {
    await navigateTo(page, 'Import')
    await auditPage(page, 'Import')
  })

  test('Settings', async ({ page }) => {
    await navigateTo(page, 'Settings')
    await auditPage(page, 'Settings')
  })
})
