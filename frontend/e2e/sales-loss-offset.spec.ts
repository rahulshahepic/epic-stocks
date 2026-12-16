import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs, navigateTo, resetUserData } from './helpers'

for (const theme of ['light', 'dark'] as const) {
  for (const viewport of ['mobile', 'desktop'] as const) {
    test(`sales loss offset — ${theme} / ${viewport}`, async ({ page }, testInfo) => {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await loginAs(page, `sales-offset-${theme}-${viewport}@e2e.test`)
      await resetUserData(page)

      for (const [year, price] of [[2022, 60], [2023, 130]]) {
        const date = `${year}-01-01`
        const response = await page.request.post('/api/grants', {
          data: {
            year, type: 'Purchase', shares: 10, price, vest_start: date,
            periods: 1, exercise_date: date, dp_shares: 0, election_83b: true,
          },
        })
        expect(response.ok(), await response.text()).toBeTruthy()
      }
      const sale = await page.request.post('/api/sales', {
        data: { date: '2023-06-01', shares: 20, price_per_share: 100 },
      })
      expect(sale.ok(), await sale.text()).toBeTruthy()

      await navigateTo(page, 'Sales')
      if (viewport === 'desktop') await page.setViewportSize({ width: 1280, height: 900 })
      await expect(page.locator('html')).toHaveCSS('color-scheme', theme)

      const toggle = page.getByRole('button', { name: 'Show tax breakdown' })
      await expect(toggle).toHaveAttribute('aria-expanded', 'false')
      await toggle.focus()
      await expect(toggle).toBeFocused()
      await page.keyboard.press('Enter')

      const openToggle = page.getByRole('button', { name: 'Hide tax breakdown' })
      await expect(openToggle).toHaveAttribute('aria-expanded', 'true')
      await expect(openToggle).toBeFocused()
      const breakdown = page.getByRole('region', { name: 'Estimated Tax Breakdown' })
      await expect(breakdown.getByText('Long-term gain before offset').locator('..')).toHaveText(/\$400\.00/)
      await expect(breakdown.getByText('Short-term loss').locator('..')).toHaveText(/-\$300\.00/)
      await expect(breakdown.getByText('Long-term gain after offset × 25.36%').locator('..'))
        .toHaveText(/\$100\.00 → \$25\.36/)
      await expect(breakdown.getByText('NIIT (3.80%) on $100.00').locator('..'))
        .toHaveText(/\$3\.80/)

      const audit = await new AxeBuilder({ page })
        .include('section[aria-label="Estimated Tax Breakdown"]')
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .analyze()
      expect(audit.violations).toEqual([])
      await breakdown.evaluate(element => element.scrollIntoView({ block: 'center' }))
      await breakdown.screenshot({ path: testInfo.outputPath(`sales-loss-offset-${theme}-${viewport}.png`) })
      await page.keyboard.press('Space')
      await expect(toggle).toHaveAttribute('aria-expanded', 'false')
      await expect(toggle).toBeFocused()
      await expect(breakdown).toBeHidden()
    })
  }
}
