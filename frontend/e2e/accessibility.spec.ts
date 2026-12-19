/**
 * Accessibility audit (axe-core) — runs on every major page.
 * Asserts zero WCAG 2.1 A/AA violations.
 */
import { test, expect, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs, navigateTo, resetUserData } from './helpers.ts'

const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:5173'

async function auditPage(page: Page, label: string) {
  await page.evaluate(() => document.fonts.ready)
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze()
  expect(results.violations.map(v => ({
    id: v.id, impact: v.impact, nodes: v.nodes.map(n => ({ target: n.target, details: n.failureSummary })),
  })), label).toEqual([])
}

const emptyFinancialRoutes = [
  ['/', /^Get your stock in$/],
  ['/events', /^0 events/],
  ['/grants', /^No grants yet\./],
  ['/loans', /^No loans yet\./],
  ['/prices', /^No share prices yet\./],
  ['/sales', /^No sales yet\./],
] as const

for (const theme of ['light', 'dark'] as const) {
  for (const size of ['mobile', 'desktop'] as const) {
    test(`empty financial pages — ${theme} ${size}`, async ({ page }, info) => {
      test.setTimeout(90_000)
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await loginAs(page, `axe-empty-${theme}-${size}-${info.retry}@e2e.test`)
      if (size === 'desktop') await page.setViewportSize({ width: 1280, height: 900 })

      for (const [path, content] of emptyFinancialRoutes) {
        await page.goto(path)
        await expect(page.getByText(content), `${path} empty state`).toBeVisible()
        await expect(page.locator('html')).toHaveCSS('color-scheme', theme)
        await auditPage(page, path)
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          `${path} horizontal overflow`).toBe(true)
      }
    })
  }
}

test.describe('Accessibility audit', () => {
  test.beforeEach(async ({ page }) => {
    await loginAs(page, 'axe-user@example.com', 'Axe User')
    await resetUserData(page)
  })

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

  test('Import', async ({ page }) => {
    await navigateTo(page, 'Import')
    await auditPage(page, 'Import')
  })

  test('Settings', async ({ page }) => {
    await navigateTo(page, 'Settings')
    await auditPage(page, 'Settings')
  })
})
