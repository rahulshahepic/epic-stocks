import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import { loginAs } from './helpers'

async function seedCheckpoint(page: Page) {
  const post = async (path: string, data: object) => {
    const response = await page.request.post(`/api/${path}`, {data})
    await expect(response).toBeOK()
    return response.json()
  }
  await post('grants', {year: 2025, type: 'Purchase', shares: 1000, price: 10,
    exercise_date: '2025-01-01', vest_start: '2026-09-30', periods: 4})
  await post('prices', {effective_date: '2025-01-01', price: 12})
  const loan = await post('loans?generate_payoff_sale=false', {
    grant_year: 2025, grant_type: 'Purchase', loan_type: 'Purchase', loan_year: 2025,
    amount: 10000, interest_rate: .0365, due_date: '2028-12-31', disbursed_on: '2025-01-01',
  })
  await post('loan-interest-checkpoints', {loan_id: loan.id, statement_date: '2025-11-01',
    accrued_through: '2025-11-01', accrued_interest: 350, source: 'Monthly statement'})
}

for (const theme of ['light', 'dark'] as const) {
  for (const width of [375, 1280]) {
    test(`statement cutoff anchors interest without rewriting earlier dates — ${theme} ${width}`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await loginAs(page, `interest-${theme}-${width}-${info.retry}@e2e.test`)
      await seedCheckpoint(page)
      await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
      await page.reload()

      const asOf = page.getByLabel('As of', { exact: true })
      const summary = page.getByText('How these values are calculated', { exact: true })
      const disclosure = summary.locator('..')
      const interest = disclosure.getByText('Accrued interest', { exact: true }).locator('..')
      const audit = async () => {
        await expect(page.locator('html')).toHaveCSS('color-scheme', theme)
        await page.evaluate(() => document.fonts.ready)
        const result = await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
        expect(result.violations).toEqual([])
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      }

      await asOf.fill('2025-11-15')
      await summary.press('Enter')
      await expect(summary).toBeFocused()
      await expect(disclosure.getByText('Interest: Reconciled through 2025-11-01; estimated afterward')).toBeVisible()
      await expect(interest).toContainText('$364')
      await page.keyboard.press('Tab')
      await expect(disclosure.getByRole('link', { name: 'View outstanding loans, $10,000 principal' })).toBeFocused()
      await audit()
      if (theme === 'light' && width === 375) {
        await disclosure.screenshot({
          path: info.outputPath('statement-interest-reconciled-light-mobile.png'),
          style: '[aria-label="Mobile navigation"] { visibility: hidden }',
        })
      }
      await summary.press('Space')
      await expect(summary).toBeFocused()
      await expect(interest).toBeHidden()

      await asOf.fill('2025-10-01')
      await summary.press('Enter')
      await expect(disclosure.getByText('Interest: Calculated estimate')).toBeVisible()
      await expect(interest).toContainText('$273')
      await audit()
    })
  }
}
