import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs } from './helpers'

const tags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']

for (const theme of ['light', 'dark'] as const) {
  for (const viewport of [{ width: 375, height: 812 }, { width: 1280, height: 900 }]) {
    test(`report state persists on retry; error logs are keyboard operable — ${theme} ${viewport.width}`, async ({ page }, info) => {
      const marker = `Fictional recovery report ${theme} ${viewport.width} ${info.retry} ${Date.now()}`
      const created = await page.request.post('/api/report', { data: { message: marker, path: '/import', source: 'manual' } })
      await expect(created).toBeOK()
      const { id } = await created.json()
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await loginAs(page, 'admin@e2e.test', 'Admin')
      await page.setViewportSize(viewport)
      // The error list is a controlled fictional response: clear-all must never
      // erase other concurrent E2E workers' server logs. Report writes below
      // use the real backend, including outcome readback.
      let clearAttempts = 0
      let cleared = false
      await page.route('**/api/admin/errors?*', route => route.fulfill({ json: cleared ? [] : [{
        id: 999, method: 'POST', path: '/fictional', error_type: 'FixtureError',
        error_message: 'Fictional recoverable error', traceback: 'Fictional trace', timestamp: '2025-01-01T00:00:00Z', user_id: null,
      }] }))
      await page.route('**/api/admin/errors', route => {
        clearAttempts++
        if (clearAttempts === 1) return route.fulfill({ status: 503, json: { detail: 'Fictional outage' } })
        cleared = true
        return route.fulfill({ status: 204 })
      })
      await page.goto('/admin#support')
      const report = page.getByRole('button', { name: new RegExp(marker) })
      await expect(report).toBeVisible()
      await report.focus()
      await page.keyboard.press('Enter')
      const reportPanel = report.locator('..')
      const statusButton = reportPanel.getByRole('button', { name: 'Mark resolved' })
      let rejected = true
      await page.route(`**/api/admin/reports/${id}`, async route => {
        if (rejected) {
          rejected = false
          await route.fulfill({ status: 503, json: { detail: 'Fictional outage' } })
        } else await route.continue()
      })
      await statusButton.click()
      await expect(reportPanel.getByRole('alert')).toContainText('Could not update report status')
      const readReports = async () => (await (await page.request.get('/api/admin/reports')).json()) as { id: number; status: string }[]
      expect((await readReports()).find(r => r.id === id)?.status).toBe('new')
      const errors = page.getByRole('button', { name: /Fictional recoverable error/ })
      await errors.focus()
      await page.keyboard.press('Enter')
      await expect(errors).toHaveAttribute('aria-expanded', 'true')
      await expect(page.getByText('Fictional trace', { exact: true })).toBeVisible()
      const clear = page.getByRole('button', { name: 'Clear all' })
      await clear.click()
      await expect(page.getByText('Could not clear error logs. Try again.')).toBeVisible()
      await expect(errors).toBeVisible()
      expect((await new AxeBuilder({ page }).withTags(tags).analyze()).violations).toEqual([])
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      if (viewport.width === 375) await page.screenshot({ path: info.outputPath(`admin-report-retry-${theme}.png`), fullPage: true })
      await clear.click()
      await expect(page.getByText('No errors logged.')).toBeVisible()
      await statusButton.click()
      await expect(report).toBeHidden()
      expect((await readReports()).find(r => r.id === id)?.status).toBe('resolved')
      await page.getByRole('button', { name: 'Show resolved' }).click()
      await expect(report).toBeVisible()
      await reportPanel.getByRole('button', { name: 'Reopen' }).click()
      await expect(reportPanel.getByRole('button', { name: 'Mark resolved' })).toBeVisible()
      expect((await readReports()).find(r => r.id === id)?.status).toBe('new')
      rejected = true
      await reportPanel.getByRole('button', { name: 'Delete' }).click()
      await expect(reportPanel.getByRole('alert')).toContainText('Could not delete report')
      expect((await readReports()).some(r => r.id === id)).toBe(true)
      await reportPanel.getByRole('button', { name: 'Delete' }).click()
      await expect(report).toBeHidden()
      expect((await readReports()).some(r => r.id === id)).toBe(false)
    })
  }
}
