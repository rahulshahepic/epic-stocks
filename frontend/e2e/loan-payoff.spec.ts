import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs, resetUserData } from './helpers'

const tags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']
for (const theme of ['light', 'dark'] as const) {
  for (const size of ['mobile', 'desktop'] as const) {
    test(`refinance a loan and move its repayment — ${theme} ${size}`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await loginAs(page, `refi-${theme}-${size}-${info.retry}@e2e.test`)
      await resetUserData(page)
      if (size === 'desktop') await page.setViewportSize({ width: 1280, height: 900 })
      await expect(await page.request.post('/api/grants', { data: {
        year: 2023, type: 'Purchase', shares: 1000, price: 20, exercise_date: '2023-01-01',
        vest_start: '2023-12-31', periods: 1, dp_shares: 0, election_83b: true,
      } })).toBeOK()
      await expect(await page.request.post('/api/prices', { data: { effective_date: '2023-01-01', price: 20, is_estimate: false } })).toBeOK()
      const original = await page.request.post('/api/loans', { data: {
        grant_year: 2023, grant_type: 'Purchase', loan_type: 'Purchase', loan_year: 2023,
        amount: 2000, interest_rate: 0, due_date: '2040-12-31', loan_number: 'OLD',
      } })
      await expect(original).toBeOK()
      const { id } = await original.json()
      const sales = async () => (await page.request.get('/api/sales')).json()
      expect(await sales()).toMatchObject([{ loan_id: id, is_generated: true, date: '2040-12-31' }])

      await page.goto('/loans')
      await page.getByRole('button', { name: '+ Loan', exact: true }).click()
      await page.getByLabel('Grant Year').fill('2023')
      await page.getByLabel('Loan Type').selectOption('Purchase')
      await page.getByLabel('Loan Year').fill('2025')
      await page.getByLabel('Loan Number').fill('NEW')
      await page.getByLabel('Amount', { exact: true }).fill('2100')
      await page.getByLabel('Interest Rate (%)').fill('0')
      await page.getByLabel('Due Date').fill('2045-12-31')
      const selector = page.getByRole('combobox', { name: /Refinances loan/ })
      const warning = page.getByText(/The old loan will be marked/)
      await expect(selector).toHaveValue('')
      await expect(selector.getByRole('option', { name: /OLD/ })).toHaveAttribute('value', String(id))
      await page.getByLabel('Sell shares to repay this loan').focus()
      await page.keyboard.press('Shift+Tab')
      await expect(selector).toBeFocused()
      await selector.press('ArrowDown')
      await expect(warning).toBeVisible()
      await selector.press('ArrowUp')
      await expect(warning).toBeHidden()
      await selector.press('ArrowDown')
      await expect(selector).toHaveValue(String(id))
      await page.getByLabel('Sell shares to repay this loan').check()
      expect((await new AxeBuilder({ page }).withTags(tags).analyze()).violations).toEqual([])
      await page.getByRole('button', { name: 'Save', exact: true }).click()
      await expect(page.getByText('2 loans', { exact: true })).toBeVisible()
      await page.reload()
      const rows = page.locator(size === 'desktop' ? 'tbody tr:visible' : 'div.shadow-card:visible')
      const old = rows.filter({ hasText: '2040' })
      const replacement = rows.filter({ hasText: '2045' })
      await expect(old.getByText('Refinanced', { exact: true })).toBeVisible()
      await expect(old.getByRole('button', { name: 'Calculate repayment' })).toHaveCount(0)
      await expect(replacement.getByRole('button', { name: 'Calculate repayment' })).toBeVisible()
      const loans = await (await page.request.get('/api/loans')).json()
      const saved = loans.find((loan: { loan_number: string }) => loan.loan_number === 'NEW')
      expect(saved).toMatchObject({ refinances_loan_id: id, amount: 2100 })
      expect(await sales()).toMatchObject([{ loan_id: saved.id, is_generated: true, date: '2045-12-31' }])
      expect((await new AxeBuilder({ page }).withTags(tags).analyze()).violations).toEqual([])
      await page.screenshot({ path: info.outputPath(`loan-payoff-refinanced-${theme}-${size}.png`), fullPage: true })
      await replacement.getByRole('button', { name: 'Edit', exact: true }).click()
      await expect(selector).toHaveValue(String(id))
      await expect(selector.getByRole('option', { name: /OLD.*refinanced/ })).toHaveCount(1)
      await expect(selector.getByRole('option', { name: /NEW/ })).toHaveCount(0)
    })

    test(`confirm and protect a real loan payoff — ${theme} ${size}`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await loginAs(page, `payoff-${theme}-${size}-${info.retry}@e2e.test`)
      await resetUserData(page)
      if (size === 'desktop') await page.setViewportSize({ width: 1280, height: 900 })
      await expect(await page.request.post('/api/grants', { data: {
        year: 2023, type: 'Purchase', shares: 1000, price: 20, exercise_date: '2023-01-01',
        vest_start: '2023-12-31', periods: 1, dp_shares: 0, election_83b: true,
      } })).toBeOK()
      await expect(await page.request.post('/api/prices', { data: { effective_date: '2023-01-01', price: 20, is_estimate: false } })).toBeOK()
      const loanResult = await page.request.post('/api/loans?generate_payoff_sale=false', { data: {
        grant_year: 2023, grant_type: 'Purchase', loan_type: 'Purchase', loan_year: 2023,
        amount: 2000, interest_rate: 0, due_date: '2024-12-31', disbursed_on: '2023-01-01',
      } })
      await expect(loanResult).toBeOK()
      const { id } = await loanResult.json()
      const sales = async () => (await (await page.request.get('/api/sales')).json()) as { loan_id: number; id: number; date: string; price_per_share: number; shares: number; is_generated: boolean; version: number }[]
      await page.goto('/loans')
      const calc = page.getByRole('button', { name: 'Calculate repayment' })
      await expect(calc).toBeVisible()
      await calc.focus()
      await page.keyboard.press('Enter')
      const dialog = page.getByRole('dialog', { name: "Record this loan's payoff" })
      await expect(dialog).toBeVisible()
      await expect(dialog.getByLabel(/Paid on/)).toHaveValue('2024-12-31')
      await expect(dialog.getByRole('button', { name: 'Confirm Payoff' })).toBeEnabled()
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
      await expect(calc).toBeFocused()
      expect(await sales()).toHaveLength(0)
      await calc.click()
      await dialog.getByLabel(/Paid on/).fill('2025-01-31')
      await expect(dialog.getByRole('button', { name: 'Confirm Payoff' })).toBeEnabled()
      await expect(dialog.getByText('Jan 31, 2025')).toBeVisible()
      await expect(dialog.getByText('$2,000.00', { exact: true }).first()).toBeVisible()
      await expect(dialog.getByText('100', { exact: true }).first()).toBeVisible()
      expect((await new AxeBuilder({ page }).withTags(tags).analyze()).violations).toEqual([])
      if (size === 'mobile') await page.screenshot({ path: info.outputPath(`loan-payoff-preview-${theme}.png`), fullPage: true })
      await page.route(`**/api/loans/${id}/execute-payoff?*`, route => route.fulfill({ status: 503, json: { detail: 'Temporary fictional outage' } }), { times: 1 })
      await dialog.getByRole('button', { name: 'Confirm Payoff' }).click()
      await expect(dialog.getByRole('alert')).toContainText('Temporary fictional outage')
      expect(await sales()).toHaveLength(0)
      await dialog.getByRole('button', { name: 'Confirm Payoff' }).click()
      await expect(dialog).toBeHidden()
      const recorded = (await sales()).find(s => s.loan_id === id)!
      expect(recorded).toMatchObject({ date: '2025-01-31', shares: 100, price_per_share: 20, is_generated: true })
      await page.reload()
      await expect(page.getByText('Manage repayment in Sales')).toBeVisible()
      await expect(page.getByRole('button', { name: 'Calculate repayment' })).toHaveCount(0)
      await page.getByRole('button', { name: 'Recorded repayment sale' }).click()
      await expect(page.getByText('Jan 31, 2025')).toBeVisible()
      expect((await new AxeBuilder({ page }).withTags(tags).analyze()).violations).toEqual([])
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      if (size === 'mobile') await page.screenshot({ path: info.outputPath(`loan-payoff-recorded-${theme}.png`), fullPage: true })
      const future = await page.request.post('/api/loans', { data: {
        grant_year: 2023, grant_type: 'Purchase', loan_type: 'Purchase', loan_year: 2023,
        amount: 2000, interest_rate: 0.02, due_date: '2040-12-31', disbursed_on: '2023-01-01',
      } })
      await expect(future).toBeOK()
      const futureId = (await future.json()).id
      const planned = (await sales()).find(s => s.loan_id === futureId)!
      expect(planned.is_generated).toBe(true)
      await page.reload()
      await expect(calc).toBeVisible()
      await calc.click()
      const early = page.getByRole('dialog', { name: 'Repay this loan early' })
      await expect(early.getByRole('button', { name: 'Confirm Payoff' })).toBeEnabled()
      await page.keyboard.press('Escape')
      await expect(calc).toBeFocused()
      expect((await sales()).find(s => s.loan_id === futureId)).toEqual(planned)
      await calc.click()
      await page.route(`**/api/loans/${futureId}/execute-payoff*`, route =>
        route.fulfill({ status: 503, json: { detail: 'Early repayment unavailable' } }), { times: 1 })
      await early.getByRole('button', { name: 'Confirm Payoff' }).click()
      await expect(early.getByRole('alert')).toContainText('Early repayment unavailable')
      expect((await sales()).find(s => s.loan_id === futureId)).toEqual(planned)
      await early.getByRole('button', { name: 'Confirm Payoff' }).click()
      await expect(early).toBeHidden()
      const moved = (await sales()).find(s => s.loan_id === futureId)!
      expect(moved).toMatchObject({ id: planned.id, price_per_share: 20, is_generated: true })
      expect(moved.date).not.toBe('2040-12-31')
      expect(moved.shares).toBeGreaterThan(100)
      const dashboard = await (await page.request.get(`/api/dashboard?as_of=${moved.date}`)).json()
      expect(dashboard.accrued_unbooked_interest).toBe(0)
      expect(dashboard.outstanding_loan_balance).toBe(0)
      expect(dashboard.cash_received).toBeGreaterThanOrEqual(0)
      expect(dashboard.cash_received).toBeLessThan(20) // only whole-share rounding remains
    })
  }
}

for (const theme of ['light', 'dark'] as const) {
  test(`normal loan entry, rejected edit and safe deletion — ${theme}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
    await loginAs(page, `loan-crud-${theme}-${info.retry}@e2e.test`)
    await resetUserData(page)
    await expect(await page.request.post('/api/grants', { data: {
      year: 2023, type: 'Purchase', shares: 1000, price: 20, exercise_date: '2023-01-01',
      vest_start: '2023-12-31', periods: 1, dp_shares: 0, election_83b: true,
    } })).toBeOK()
    await expect(await page.request.post('/api/prices', { data: { effective_date: '2023-01-01', price: 20, is_estimate: false } })).toBeOK()
    await page.goto('/loans')
    await page.getByRole('button', { name: '+ Loan', exact: true }).click()
    await page.getByLabel('Grant Year').fill('2023')
    await page.getByLabel('Loan Type').selectOption('Purchase')
    await page.getByLabel('Loan Year').fill('2023')
    await page.getByLabel('Amount', { exact: true }).fill('2000')
    await page.getByLabel('Interest Rate (%)').fill('0')
    await page.getByLabel('Due Date').fill('2040-12-31')
    await page.getByLabel('Disbursed On (optional)').fill('2023-01-01')
    expect((await new AxeBuilder({ page }).withTags(tags).analyze()).violations).toEqual([])
    await page.screenshot({ path: info.outputPath(`loan-entry-${theme}.png`), fullPage: true, style: '[aria-label="Mobile navigation"]{visibility:hidden!important}' })
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText('1 loans', { exact: true })).toBeVisible()
    const read = async () => (await (await page.request.get('/api/loans')).json()) as { id: number; amount: number; version: number }[]
    const first = (await read())[0]
    expect(first.amount).toBe(2000)
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    await page.getByLabel('Amount', { exact: true }).fill('3000')
    await page.route(`**/api/loans/${first.id}/with-payoff`, route => route.fulfill({ status: 503, json: { detail: 'Fictional unavailable' } }), { times: 1 })
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByRole('alert')).toContainText('Fictional unavailable')
    expect((await read())[0].amount).toBe(2000)
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText('1 loans', { exact: true })).toBeVisible()
    expect((await read())[0].amount).toBe(3000)
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    page.once('dialog', dialog => dialog.dismiss())
    await page.getByRole('button', { name: 'Delete loan' }).click()
    expect(await read()).toHaveLength(1)
    page.once('dialog', dialog => dialog.accept())
    await page.route(`**/api/loans/${first.id}`, route => route.fulfill({ status: 503, json: { detail: 'Fictional unavailable' } }), { times: 1 })
    await page.getByRole('button', { name: 'Delete loan' }).click()
    await expect(page.getByRole('alert')).toContainText('Fictional unavailable')
    expect(await read()).toHaveLength(1)
    page.once('dialog', dialog => dialog.accept())
    await page.getByRole('button', { name: 'Delete loan' }).click()
    await expect(page.getByText('No loans yet.')).toBeVisible()
    expect(await read()).toHaveLength(0)
    expect(await (await page.request.get('/api/sales')).json()).toEqual([])
  })
}
