/** Package 11: local/CI fictional accounts only; diagnostic transport failures
 * are injected at the browser boundary, not caused on a deployed service. */
import { test, expect, type Page, type Locator } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs } from './helpers'

const API = process.env.E2E_API_URL ?? process.env.E2E_BASE_URL ?? 'http://localhost:5173'
test.describe.configure({ mode: 'parallel' })
const tags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']
const panel = (page: Page, name: string) => page.locator('section').filter({ has: page.getByRole('heading', { name, exact: true }) })
async function scan(page: Page, target: Locator) {
  await target.evaluate(e => e.setAttribute('data-pkg11-scan', 'true'))
  const report = await new AxeBuilder({ page }).include('[data-pkg11-scan="true"]').withTags(tags).analyze()
  await target.evaluate(e => e.removeAttribute('data-pkg11-scan')).catch(() => {})
  expect(report.violations.map(v => ({ id: v.id, nodes: v.nodes.map(n => n.target) }))).toEqual([])
}
async function enter(locator: Locator, page: Page) {
  await locator.focus()
  await expect(locator).toBeFocused()
  await page.keyboard.press('Enter')
}

for (const theme of ['light', 'dark'] as const) {
  for (const width of [375, 1280]) {
    test.describe(`${theme} / ${width}`, () => {
      test.use({ colorScheme: theme, serviceWorkers: 'block' })

      test('page-level admin data failure and keyboard retry', async ({ page }) => {
        await loginAs(page, 'admin@e2e.test', 'Fictional Admin')
        await page.setViewportSize({ width, height: 812 })
        let failStats = true
        await page.route('**/api/admin/stats', route => failStats
          ? route.fulfill({ status: 503, json: { detail: 'Unavailable' } }) : route.continue())
        await page.goto('/admin')
        const failure = page.getByRole('heading', { name: 'Site Admin', exact: true }).locator('..')
        const categories = page.getByRole('navigation', { name: 'Site Admin categories' })
        await expect(failure.getByRole('alert')).toContainText('Failed to load admin data')
        await expect(categories).toHaveCount(0)
        const retry = failure.getByRole('button', { name: 'Retry admin data' })
        await expect(retry).toBeVisible()
        await scan(page, failure)
        failStats = false
        const read = page.waitForResponse(r => r.url().endsWith('/api/admin/stats') && r.ok())
        await enter(retry, page)
        const stats = await (await read).json()
        expect(typeof stats.total_users).toBe('number')
        await expect(categories).toBeVisible()
        await expect(page.getByRole('button', { name: 'Retry admin data' })).toHaveCount(0)
        await expect(page.getByText(/Failed to load admin data/)).toHaveCount(0)
        await scan(page, categories)
        await enter(categories.getByRole('link', { name: /System Health/ }), page)
        await expect(panel(page, 'System Health')).toBeVisible()
      })

      test('independent health and usage reads, stale windows, outage and retry', async ({ page }) => {
        await loginAs(page, 'admin@e2e.test', 'Fictional Admin')
        await page.setViewportSize({ width, height: 812 })
        // These independent sources have deterministic fixtures for unavailable
        // responses. The catalog's actual DB and ranging are tested by pytest.
        let failMetrics = true
        let failTables = false
        let failFunnel = true
        let failTips = true
        const hoursSeen: string[] = []
        await page.route('**/api/admin/metrics?*', route => {
          hoursSeen.push(new URL(route.request().url()).searchParams.get('hours') ?? '')
          return failMetrics ? route.fulfill({ status: 503, json: { detail: 'Unavailable' } }) : route.continue()
        })
        await page.route('**/api/admin/db-tables', route => failTables
          ? route.fulfill({ status: 503, json: { detail: 'Unavailable' } })
          : route.fulfill({ json: [{ table_name: 'fictional_table', size_bytes: 4096, row_estimate: 12 }] }))
        await page.route('**/api/admin/trial-funnel?*', route => failFunnel
          ? route.fulfill({ status: 503, json: { detail: 'Unavailable' } }) : route.continue())
        await page.route('**/api/admin/tips-report', route => failTips
          ? route.fulfill({ status: 503, json: { detail: 'Unavailable' } }) : route.continue())

        await page.goto('/admin#health')
        const health = panel(page, 'System Health')
        await expect(health.getByRole('alert')).toContainText('Metric history unavailable')
        await expect(page.getByRole('table', { name: 'Database table breakdown' })).toContainText('fictional_table')
        await scan(page, health)
        await scan(page, panel(page, 'Database Tables'))
        await expect(health.getByRole('button', { name: '72h' })).toHaveAttribute('aria-pressed', 'true')
        failMetrics = false
        const read = page.waitForResponse(r => r.url().includes('/api/admin/metrics?hours=168') && r.ok())
        await enter(health.getByRole('button', { name: '7d' }), page)
        const result = await read
        expect(Array.isArray(await result.json())).toBeTruthy()
        await expect(health.getByRole('button', { name: '7d' })).toHaveAttribute('aria-pressed', 'true')
        await expect(health.getByRole('button', { name: '72h' })).toHaveAttribute('aria-pressed', 'false')
        await expect(health.getByRole('alert')).toHaveCount(0)
        await expect(health.getByText('CPU %', { exact: true })).toBeVisible()
        expect(hoursSeen).toContain('168')
        await scan(page, health)

        failTables = true
        await page.reload()
        const tables = panel(page, 'Database Tables')
        await expect(tables.getByRole('alert')).toHaveText('Database Tables unavailable.')
        await expect(tables.getByText(/only available on PostgreSQL/)).toHaveCount(0)
        await scan(page, tables)
        failTables = false
        await enter(tables.getByRole('button', { name: 'Retry database tables' }), page)
        await expect(page.getByRole('table', { name: 'Database table breakdown' })).toContainText('12')

        // A failing usage source does not erase the totals or make Site Admin
        // inaccessible. Restoring it reads the real API through the same UI.
        await page.goto('/admin#usage')
        await expect(panel(page, 'Overview')).toBeVisible()
        const funnel = panel(page, 'Onboarding attempts')
        const tips = panel(page, 'Smart Tips')
        await expect(funnel.getByRole('alert')).toHaveText('Onboarding attempts unavailable.')
        await expect(tips.getByRole('alert')).toHaveText('Smart Tips unavailable.')
        await scan(page, funnel)
        await scan(page, tips)
        failFunnel = false
        failTips = false
        const actualFunnel = page.waitForResponse(r => r.url().includes('/api/admin/trial-funnel?') && r.ok())
        await enter(funnel.getByRole('button', { name: 'Retry onboarding attempts' }), page)
        const body = await (await actualFunnel).json()
        await expect(funnel.getByText('Import attempts', { exact: true })).toBeVisible()
        await expect(funnel.getByText(String(body.activation.totals.starts ?? 0), { exact: true }).first()).toBeVisible()
        const actualTips = page.waitForResponse(r => r.url().endsWith('/api/admin/tips-report') && r.ok())
        await enter(tips.getByRole('button', { name: 'Retry smart tips' }), page)
        const tipBody = await (await actualTips).json()
        await expect(tips.getByRole('alert')).toHaveCount(0)
        if (!tipBody.unique_users_accepted) await expect(tips.getByText('No tips accepted yet.')).toBeVisible()
        else await expect(tips.getByText(String(tipBody.unique_users_accepted), { exact: true }).first()).toBeVisible()
        await scan(page, funnel)
        await scan(page, tips)

        let failLogs = true
        let failReports = true
        await page.route('**/api/admin/errors?*', route => failLogs
          ? route.fulfill({ status: 503, json: { detail: 'Unavailable' } }) : route.continue())
        await page.route('**/api/admin/reports?*', route => failReports
          ? route.fulfill({ status: 503, json: { detail: 'Unavailable' } }) : route.continue())
        await page.goto('/admin#support')
        await page.reload()
        const logs = panel(page, 'Error Logs')
        const reports = panel(page, 'Problem Reports')
        await expect(logs.getByRole('alert')).toHaveText('Error Logs unavailable.')
        await expect(reports.getByRole('alert')).toHaveText('Problem Reports unavailable.')
        await expect(page.getByText('No errors logged.')).toHaveCount(0)
        await scan(page, logs)
        await scan(page, reports)
        failLogs = false
        failReports = false
        const logRead = page.waitForResponse(r => r.url().includes('/api/admin/errors?') && r.ok())
        await enter(logs.getByRole('button', { name: 'Retry error logs' }), page)
        const actualLogs = await (await logRead).json()
        await expect(page.getByRole('heading', { name: `Error Logs (${actualLogs.length})`, exact: true })).toBeVisible()
        const reportsRead = page.waitForResponse(r => r.url().includes('/api/admin/reports?') && r.ok())
        await enter(reports.getByRole('button', { name: 'Retry problem reports' }), page)
        expect(Array.isArray(await (await reportsRead).json())).toBeTruthy()
        await expect(page.getByRole('heading', { name: /^Problem Reports \(/ })).toBeVisible()
      })

      test('Cloudflare edge sample limit and accessible keyboard refresh', async ({ page }, testInfo) => {
        await loginAs(page, 'admin@e2e.test', 'Fictional Admin')
        await page.setViewportSize({ width, height: 812 })
        let sampleCapped = true
        await page.route('**/api/admin/edge-summary', route =>
          route.fulfill({ json: {
            environment: 'staging', state: 'available', reason: null,
            collected_at_utc: '2026-12-19T17:05:00Z',
            window_start_utc: '2026-12-19T16:33:00Z', window_end_utc: '2026-12-19T17:03:00Z',
            records: [{ action: 'block', count: 700 }, { action: 'skip', count: 299 }, { action: 'other', count: 1 }],
            record_limit_reached: sampleCapped,
          } }))

        await page.goto('/admin#health')
        const edge = panel(page, 'Cloudflare edge')
        const warning = edge.getByText('Sample limit reached. More firewall actions may exist.')
        const refresh = edge.getByRole('button', { name: 'Refresh Cloudflare edge summary' })
        await expect(warning).toBeVisible()
        await expect(edge.getByText('Blocked', { exact: true })).toBeVisible()
        await expect(edge.getByText('Other', { exact: true })).toBeVisible()
        await expect(edge.getByText((1000).toLocaleString(), { exact: true })).toBeVisible()
        await scan(page, edge)
        const capture = testInfo.outputPath(`cloudflare-edge-sample-${theme}-${width}.png`)
        await edge.screenshot({ path: capture, animations: 'disabled' })
        await testInfo.attach('Cloudflare edge capped sample', { path: capture, contentType: 'image/png' })

        sampleCapped = false
        const refreshed = page.waitForResponse(response => response.url().endsWith('/api/admin/edge-summary'))
        await enter(refresh, page)
        await refreshed
        await expect(warning).toHaveCount(0)
        await expect(refresh).toBeFocused()
        await expect(edge.getByText('Blocked', { exact: true })).toBeVisible()
        await scan(page, edge)
      })

      test('notification preference readback and accessible send failure/result', async ({ page, browser }) => {
        const email = `pkg11-${width}-${theme}-${Date.now()}@example.invalid`
        const target = await browser.newContext({ serviceWorkers: 'block' })
        try {
          const response = await target.request.post(`${API}/api/auth/test-login`, { data: { email, name: 'Fictional Target' } })
          expect(response.ok()).toBeTruthy()
          expect((await target.request.put(`${API}/api/notifications/email?enabled=false`)).ok()).toBeTruthy()
          await loginAs(page, 'admin@e2e.test', 'Fictional Admin')
          await page.setViewportSize({ width, height: 812 })
          await page.goto('/admin#users')
          // Search avoids dependence on shared CI fixture pagination.
          await page.getByPlaceholder('Search by email or name...').fill(email)
          const opener = page.getByRole('button', { name: new RegExp(email.replaceAll('.', '\\.')) })
          await enter(opener, page)
          const detail = page.getByRole('dialog', { name: email })
          await expect(detail.getByText(/Disabled \(unsubscribed\)/)).toBeVisible()
          const notifyButton = detail.getByRole('button', { name: 'Send Notification' })
          await enter(notifyButton, page)
          const dialog = page.getByRole('dialog', { name: /Notify —/ })
          await expect(dialog).toBeFocused()
          await dialog.getByLabel('Title').fill('Fictional notification')
          await dialog.getByLabel('Body').fill('No real recipient.')
          let fail = true
          await page.route('**/api/admin/test-notify', route => fail
            ? route.fulfill({ status: 503, json: { detail: 'Notification service unavailable' } }) : route.continue())
          await enter(dialog.getByRole('button', { name: 'Send' }), page)
          await expect(dialog.getByRole('alert')).toContainText('Notification service unavailable')
          await scan(page, dialog)
          fail = false
          // Only a fictional target, with no push subscription and its own
          // email preference explicitly disabled. The real API sends nothing.
          const actual = page.waitForResponse(r => r.url().endsWith('/api/admin/test-notify') && r.ok())
          await enter(dialog.getByRole('button', { name: 'Send' }), page)
          expect(await (await actual).json()).toMatchObject({ push_sent: 0, push_failed: 0, email_sent: false })
          await expect(dialog.getByRole('status')).toContainText('user has email notifications disabled')
          await expect(dialog.getByRole('alert')).toHaveCount(0)
          await scan(page, dialog)
          await page.keyboard.press('Escape')
          await expect(notifyButton).toBeFocused()
          await enter(detail.getByRole('button', { name: 're-enable' }), page)
          await expect(detail.getByText('Enabled', { exact: true })).toBeVisible()
          await expect(detail.getByRole('button', { name: 'Close', exact: true })).toBeFocused()
          expect(await (await target.request.get(`${API}/api/notifications/email`)).json()).toMatchObject({ enabled: true })
          await scan(page, detail)
          await page.keyboard.press('Escape')
          await expect(opener).toBeFocused()
        } finally {
          await target.close()
        }
      })
    })
  }
}

for (const theme of ['light', 'dark'] as const) {
  for (const width of [375, 1280]) {
    test.describe(`Railway metrics ${theme} / ${width}`, () => {
      test.use({ colorScheme: theme, serviceWorkers: 'block' })
      test('Railway service metrics, stale readings and accessibility', async ({ page }) => {
        await loginAs(page, 'admin@e2e.test', 'Fictional Admin')
        await page.setViewportSize({ width, height: 812 })
        await page.route('**/api/admin/stats', async route => {
          const res = await route.fetch()
          await route.fulfill({ response: res, json: { ...await res.json(), hosting: 'railway', cpu_percent: 99 } })
        })
        await page.route('**/api/admin/railway-metrics?*', route => route.fulfill({ json: {
          state: route.request().url().includes('hours=168') ? 'stale' : route.request().url().includes('hours=720') ? 'unavailable' : 'available',
          pairing: route.request().url().includes('hours=720') ? { state: 'waiting', code: 'TEST-CODE', expires_at_utc: '2026-12-27T12:05:00Z' } : null, collected_at_utc: '2026-12-27T12:00:00Z',
          window_hours: 72, services: [{ id: 'web', name: 'Fictional web', deployment_status: 'SUCCESS', current: { cpu_cores: 0, memory_bytes: 104857600, volume_bytes: null, reporting_replicas: 2 },
            points: [{ timestamp: '2026-12-27T11:45:00Z', cpu_cores: 0, memory_bytes: 104857600 }] }],
        } }))
        await page.goto('/admin#health')
        const health = panel(page, 'System Health')
        await expect(health.getByText('Fictional web')).toBeVisible()
        await expect(health.locator('p').getByText('0.000', { exact: true })).toBeVisible()
        await expect(health.getByText('Reporting replicas: 2')).toBeVisible()
        await expect(health.getByText('Latest deployment: success')).toBeVisible()
        await scan(page, health)
        const details = health.getByText('CPU cores readings')
        await details.focus()
        await page.keyboard.press('Enter')
        await expect(details.locator('..')).toHaveAttribute('open', '')
        await scan(page, health)
        await enter(health.getByRole('button', { name: '7d' }), page)
        await expect(health.getByRole('alert')).toContainText('stale')
        await expect(health.getByText('Reporting replicas: Not reported')).toBeVisible()
        await scan(page, health)
        await enter(health.getByRole('button', { name: '30d' }), page)
        await expect(health.getByText('Connect Railway monitoring')).toBeVisible()
        await expect(health.getByText('TEST-CODE')).toBeVisible()
        const pairLink = health.getByRole('link', { name: /Open Railway pairing page/ })
        await expect(pairLink).toHaveAttribute('href', 'https://railway.com/activate')
        await pairLink.focus()
        await expect(pairLink).toBeFocused()
        await scan(page, health)
      })
    })
  }
}
