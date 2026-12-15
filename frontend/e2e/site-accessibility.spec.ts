import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import { loginAs, resetUserData } from './helpers'
import type { McpUsageReport } from '../src/api'

test.describe.configure({ mode: 'parallel' })
const tags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']
async function audit(page: Page, pathname: string, theme: 'light' | 'dark', ready?: () => Promise<void>) {
  await page.goto(pathname)
  await page.waitForLoadState('networkidle')
  await expect(page.getByText('Loading...', { exact: true }).first()).toBeHidden({ timeout: 15_000 })
  await expect(page.locator('html')).toHaveCSS('color-scheme', theme)
  await ready?.()
  await checkAccessibility(page, pathname)
}

async function checkAccessibility(page: Page, pathname: string) {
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
    test(`administrator sections — ${theme} ${size}`, async ({ page }, info) => {
      test.setTimeout(120_000)
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      const email = `admin-a11y-${theme}-${size}-${info.retry}@e2e.test`
      await expect(await page.request.post('/api/auth/test-login', { data: { email, name: 'Accessibility fixture' } })).toBeOK()
      await loginAs(page, 'admin@e2e.test', 'Admin')
      if (size === 'desktop') await page.setViewportSize({ width: 1280, height: 900 })

      // These global switches cannot be mutated in the parallel shared CI DB:
      // all users' financial writes would fail. Supply browser-local read
      // snapshots, intentionally reaching each conditional disable/resume control.
      for (const setting of ['maintenance', 'epic-mode', 'flexible-payoff']) {
        await page.route(`**/api/admin/${setting}`, route => {
          expect(route.request().method()).toBe('GET')
          return route.fulfill({ json: { active: true } })
        })
      }
      const usage = {
        users: [{
          user_id: 1, email: 'fictional-accessibility-review-account@example.test',
          connections: 2, clients: ['Fictional review assistant', 'Local test assistant'],
          last_used_at: '2026-01-01T00:00:00Z', calls_7d: 3, calls_30d: 5,
        }],
        tools: [{ tool: 'get_dashboard', calls_7d: 3, calls_30d: 5 }],
        calls_24h: 1, calls_7d: 3, calls_30d: 5, errors_7d: 0, denied_7d: 0, audit_rows: 5,
      } satisfies McpUsageReport
      await page.route('**/api/admin/mcp/usage', route => {
        expect(route.request().method()).toBe('GET')
        return route.fulfill({ json: usage })
      })
      for (const hash of ['health', 'support', 'users', 'email', 'ai-connections', 'usage', 'maintenance']) {
        await audit(page, '/admin#' + hash, theme, async () => {
          if (hash === 'ai-connections') {
            await expect(page.getByRole('cell', { name: usage.users[0].email })).toBeVisible()
            await expect(page.getByRole('table').getByText('30d', { exact: true })).toBeVisible()
          }
          if (hash === 'maintenance') {
            for (const name of ['Disable Maintenance', 'Disable Epic Mode', 'Disable']) {
              await expect(page.getByRole('button', { name, exact: true })).toBeVisible()
            }
          }
        })
        if (hash === 'ai-connections') {
          const region = page.getByRole('region', { name: 'AI connection usage by account' })
          await expect(region).toBeVisible()
          await expect(region.getByRole('columnheader', { name: '30d', exact: true })).toBeVisible()
          await region.focus()
          await page.keyboard.press('Shift+Tab')
          await page.keyboard.press('Tab')
          await expect(region).toBeFocused()
          await expect(region).toHaveCSS('outline-style', 'solid')
          if (size === 'mobile') {
            expect(await region.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true)
            await page.keyboard.press('ArrowRight')
            await expect.poll(() => region.evaluate(el => el.scrollLeft)).toBeGreaterThan(0)
            await page.keyboard.press('ArrowLeft')
            await expect.poll(() => region.evaluate(el => el.scrollLeft)).toBe(0)
          }
          await region.screenshot({ path: info.outputPath(`admin-usage-${theme}-${size}.png`) })
        }
        if (hash === 'maintenance') {
          const maintenance = page.getByRole('button', { name: 'Disable Maintenance', exact: true })
          await maintenance.focus()
          await page.keyboard.press('Shift+Tab')
          for (const name of ['Disable Maintenance', 'Disable Epic Mode', 'Disable']) {
            await page.keyboard.press('Tab')
            const action = page.getByRole('button', { name, exact: true })
            await expect(action).toBeFocused()
            await expect(action).toHaveCSS('outline-style', 'solid')
          }
          await page.locator('section').filter({ has: page.getByRole('heading', { name: /Danger Zone/ }) }).screenshot({
            path: info.outputPath(`admin-active-pauses-${theme}-${size}.png`),
          })
        }
        if (hash === 'users') {
          // Unlike the site-wide switches, the invitation block is scoped to
          // our own disposable user. Exercise its actual server read-back.
          const response = await page.request.get(`/api/admin/users?q=${encodeURIComponent(email)}`)
          await expect(response).toBeOK()
          const account = (await response.json()).users.find((row: { email: string }) => row.email === email)
          expect(account).toBeTruthy()
          const path = `/api/admin/users/${account.id}`
          await expect(await page.request.post(path + '/block-sending', { data: { reason: 'Accessibility fixture' } })).toBeOK()
          try {
            await page.getByPlaceholder('Search by email or name...').fill(email)
            const row = page.getByRole('button', { name: new RegExp(email) })
            await row.press('Enter')
            const unblock = page.getByRole('button', { name: 'Unblock Sending' })
            await expect(unblock).toBeVisible()
            await checkAccessibility(page, '/admin#users (blocked invitation sender)')
            const dialog = page.getByRole('dialog', { name: email })
            await expect(dialog).toBeVisible()
            await expect(dialog).toBeFocused()
            // Move through actual keyboard tab stops rather than making only
            // a programmatic focus assertion about the changed action.
            for (let i = 0; i < 8 && !(await unblock.evaluate(el => document.activeElement === el)); i++) {
              await page.keyboard.press('Tab')
            }
            await expect(unblock).toBeFocused()
            await expect(unblock).toHaveCSS('outline-style', 'solid')
            await dialog.screenshot({ path: info.outputPath(`admin-blocked-sender-${theme}-${size}.png`) })
            await page.keyboard.press('Enter')
            await expect(page.getByRole('button', { name: 'Block Sending', exact: true })).toBeVisible()
            const detail = await page.request.get(path + '/detail')
            await expect(detail).toBeOK()
            expect((await detail.json()).sending_blocked).toBe(false)
            await checkAccessibility(page, '/admin#users (unblocked invitation sender)')
            // The notification dialog opens over this dialog. Do not send
            // anything: verify that its own keyboard scope and close return
            // do not get hijacked by the underlying detail dialog.
            const send = dialog.getByRole('button', { name: 'Send Notification' })
            await send.press('Enter')
            const notification = page.getByRole('dialog', { name: 'Notify — Accessibility fixture' })
            await expect(notification).toBeFocused()
            await expect(notification.getByRole('textbox', { name: 'Title' })).toBeVisible()
            await checkAccessibility(page, '/admin#users (notification dialog)')
            await page.keyboard.press('Tab')
            await expect(notification.getByRole('button', { name: 'Close dialog' })).toBeFocused()
            await page.keyboard.press('Shift+Tab')
            await expect(notification.getByRole('button', { name: 'Close', exact: true })).toBeFocused()
            await page.keyboard.press('Escape')
            await expect(notification).toBeHidden()
            await expect(send).toBeFocused()
            await dialog.getByRole('button', { name: 'Close', exact: true }).press('Escape')
            await expect(dialog).toBeHidden()
            await expect(row).toBeFocused()
          } finally {
            const detail = await page.request.get(path + '/detail')
            if (detail.ok() && (await detail.json()).sending_blocked) {
              await page.request.delete(path + '/block-sending')
            }
          }
        }
      }
      await audit(page, '/content', theme)
      await audit(page, '/content#settings', theme)
      await audit(page, '/import-diagnostics', theme)
    })
  }
}
