import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import { loginAs, resetUserData } from './helpers'

test.describe.configure({ mode: 'parallel' })
const tags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']
async function audit(page: Page, pathname: string, theme: 'light' | 'dark') {
  await page.goto(pathname)
  await page.waitForLoadState('networkidle')
  await expect(page.getByText('Loading...', { exact: true }).first()).toBeHidden({ timeout: 15_000 })
  await expect(page.locator('html')).toHaveCSS('color-scheme', theme)
  await page.evaluate(() => document.fonts.ready)
  const result = await new AxeBuilder({ page }).withTags(tags).analyze()
  expect.soft(result.violations.map(v => ({
    rule: v.id, nodes: v.nodes.map(n => ({ target: n.target, detail: n.failureSummary })),
  })), pathname).toEqual([])
  expect.soft(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), pathname + ' horizontal overflow').toBe(true)
}

for (const theme of ['light', 'dark'] as const) {
  for (const size of ['mobile', 'desktop'] as const) {
    test(`populated primary workflows — ${theme} ${size}`, async ({ page }, info) => {
      test.setTimeout(120_000)
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await loginAs(page, `site-a11y-${theme}-${size}-${info.retry}@e2e.test`)
      await resetUserData(page)
      if (size === 'desktop') await page.setViewportSize({ width: 1280, height: 900 })
      await expect(await page.request.post('/api/grants', { data: {
        year: 2023, type: 'Purchase', shares: 1000, price: 20, exercise_date: '2023-01-01',
        vest_start: '2023-12-31', periods: 2, dp_shares: 0, election_83b: true,
      } })).toBeOK()
      await expect(await page.request.post('/api/prices', { data: { effective_date: '2023-01-01', price: 20, is_estimate: false } })).toBeOK()
      await expect(await page.request.post('/api/loans', { data: {
        grant_year: 2023, grant_type: 'Purchase', loan_type: 'Purchase', loan_year: 2023,
        amount: 2000, interest_rate: 0, due_date: '2040-12-31',
      } })).toBeOK()
      for (const path of ['/grants', '/loans', '/sales', '/prices', '/events', '/import', '/settings', '/connect-ai']) {
        await audit(page, path, theme)
      }
    })
    test(`public and employee-facing entry pages — ${theme} ${size}`, async ({ page }) => {
      test.setTimeout(90_000)
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      if (size === 'desktop') await page.setViewportSize({ width: 1280, height: 900 })
      for (const path of ['/login', '/try', '/demo', '/privacy', '/invite', '/unsubscribe']) await audit(page, path, theme)
      // These HTML documents are served by the backend, not the React theme
      // provider. Assert their real route headings and audit system themes.
      for (const [path, heading] of [
        ['/privacy-policy', 'Privacy Policy'], ['/terms', 'Epic Stocks Terms of Use'],
        ['/support', 'Epic Stocks support'], ['/mcp-setup', 'Connect an AI assistant'],
      ]) {
        await page.goto(path)
        await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible()
        const result = await new AxeBuilder({ page }).withTags(tags).analyze()
        expect.soft(result.violations.map(v => ({ rule: v.id, nodes: v.nodes.map(n => n.target) })), path).toEqual([])
        expect.soft(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), path).toBe(true)
      }
    })
    test(`administrator sections — ${theme} ${size}`, async ({ page }) => {
      test.setTimeout(120_000)
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await loginAs(page, 'admin@e2e.test', 'Admin')
      if (size === 'desktop') await page.setViewportSize({ width: 1280, height: 900 })
      for (const hash of ['health', 'support', 'users', 'email', 'ai-connections', 'usage', 'maintenance']) {
        await audit(page, '/admin#' + hash, theme)
      }
      await audit(page, '/content', theme)
      await audit(page, '/content#settings', theme)
      await audit(page, '/import-diagnostics', theme)
    })
  }
}
