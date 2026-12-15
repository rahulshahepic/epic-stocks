import { test, expect } from '@playwright/test'
import { loginAs } from './helpers'

test('retirement simulation taxes Treasury coupons and carried losses in the browser', async ({ page }, info) => {
  await loginAs(page, `retirement-tax-${info.testId}-${info.retry}@example.test`)
  expect((await page.request.patch('/api/me/profile', { data: { date_of_birth: '1988-01-01' } })).ok()).toBe(true)
  expect((await page.request.put('/api/retirement/params', { data: { params: {
    retirementDate: '2032-01-01', epicExitMode: 'manual', epicExit: 0, advanced: true,
    taxableAdditional: 1, additionalBasis: 1, traditional: 0, roth: 0,
    stockPct: 0, bondPct: 1, endAge: 65, defaultSpend: 40, minSpend: 40,
    includeSpouse: false, healthInsurance: 0, ssMonthly: 0, paths: 1000,
    seed: 891, plannedEvents: [], rebalance: 'none', scenario: 'historical',
    stateLTCGRate: 0.0536,
  } } })).ok()).toBe(true)
  await page.goto('/retirement')
  await page.getByRole('button', { name: /Simulate.*retirements/ }).click()
  // Real seeded worker, 21 years, 1000 paths. Before the fix: $281K.
  const result = page.getByText('Typical ending wealth', { exact: true }).locator('..')
  await expect(result).toContainText('$270K')
})
