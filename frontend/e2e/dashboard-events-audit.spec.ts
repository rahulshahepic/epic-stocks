import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import { loginAs } from './helpers'

test.describe.configure({ mode: 'parallel' })

async function seedPosition(page: Page, email: string) {
  await loginAs(page, email)
  const post = async (path: string, data: object) => {
    const response = await page.request.post(path, { data })
    await expect(response).toBeOK()
    return response.json()
  }
  await post('/api/grants', {
    year: 2020, type: 'Purchase', shares: 1000, price: 10,
    exercise_date: '2020-01-01', vest_start: '2021-01-01', periods: 4,
  })
  await post('/api/prices', { effective_date: '2020-01-01', price: 10 })
  await post('/api/prices', { effective_date: '2022-06-01', price: 20 })
  await post('/api/loans?generate_payoff_sale=false', {
    grant_year: 2020, grant_type: 'Purchase', loan_type: 'Interest',
    loan_year: 2021, amount: 3000, interest_rate: 0, due_date: '2027-01-01',
  })
  await expect(await page.request.put('/api/tax-settings', { data: {
    investment_interest_method: 'accrual', deduction_excluded_years: [2023],
    federal_lt_cg_rate: 0.20, state_lt_cg_rate: 0.05, niit_rate: 0,
  } })).toBeOK()
  return post('/api/sales', { date: '2022-07-01', shares: 200, price_per_share: 20 })
}

async function audit(page: Page, selector: string) {
  const results = await new AxeBuilder({ page }).include(selector)
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
  expect(results.violations.map(violation => ({
    rule: violation.id,
    failures: violation.nodes.map(node => [node.target, node.failureSummary]),
  }))).toEqual([])
}

for (const [theme, width] of [['light', 375], ['dark', 375], ['light', 1280], ['dark', 1280]] as const) {
  test(`deduction preview, cancel and retry — ${theme} / ${width}`, async ({ page }, info) => {
    test.setTimeout(65_000)
    await page.emulateMedia({ colorScheme: theme })
    await seedPosition(page, `deduction-${theme}-${width}-${info.retry}@example.test`)
    await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
    await page.reload()
    await page.getByLabel('As of', { exact: true }).fill('2022-12-31')
    await page.getByText('Earnings and borrowing costs', { exact: true }).press('Enter')
    const toggle = page.getByRole('switch', { name: 'Investment interest deduction' })
    const control = page.getByRole('group', { name: 'Investment interest deduction' })
    const apply = control.getByRole('button', { name: 'Apply', exact: true })
    const read = async () => {
      const response = await page.request.get('/api/tax-settings')
      await expect(response).toBeOK()
      return response.json()
    }
    const position = async () => {
      const response = await page.request.get('/api/dashboard?as_of=2022-12-31')
      await expect(response).toBeOK()
      return response.json()
    }
    expect(await position()).toMatchObject({
      cards: { cash_received: 3500, total_tax_paid: 500, interest_deduction_total: 0, tax_savings_from_deduction: 0 },
      breakdowns: { interest: { booked: 3000 }, cash: { totals: { proceeds: 4000, tax: 500, net: 3500 } } },
    })
    await page.route('**/api/preview-deduction?*', route => route.fulfill({ status: 503, json: { detail: 'Temporary preview failure' } }))
    await toggle.press('Space')
    await expect(page.getByText('Could not preview the deduction.', { exact: true })).toBeVisible()
    await expect(apply).toBeDisabled()
    expect((await read()).deduct_investment_interest).toBe(false)
    await audit(page, '[aria-label="Investment interest deduction"][role="group"]')
    await page.unroute('**/api/preview-deduction?*')
    const preview = page.waitForResponse(response => response.url().includes('/api/preview-deduction?') && response.ok())
    await control.getByRole('button', { name: 'Retry preview' }).press('Enter')
    expect(await (await preview).json()).toEqual({ interest_deduction_total: 2000, tax_savings_from_deduction: 500 })
    await expect(control).toContainText('+$500')
    await expect(toggle).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(apply).toBeFocused()
    await control.screenshot({ path: info.outputPath(`deduction-preview-${theme}-${width}.png`) })
    await control.getByRole('button', { name: 'Cancel deduction change' }).press('Enter')
    await expect(toggle).toHaveAttribute('aria-checked', 'false')
    await expect(toggle).toBeFocused()
    expect((await read()).deduct_investment_interest).toBe(false)
    await toggle.press('Space')
    await expect(apply).toBeEnabled()
    await page.route('**/api/tax-settings', route => route.request().method() === 'PUT'
      ? route.fulfill({ status: 503, json: { detail: 'Temporary save failure' } }) : route.fallback())
    await apply.press('Enter')
    await expect(control.getByRole('alert')).toContainText('Could not save the deduction.')
    await expect(control).toContainText('+$500')
    expect((await read()).deduct_investment_interest).toBe(false)
    await page.unroute('**/api/tax-settings')
    await apply.press('Enter')
    await expect(control).toContainText('Customize years')
    await expect(toggle).toBeFocused()
    expect(await read()).toMatchObject({ deduct_investment_interest: true, deduction_excluded_years: [2023] })
    expect(await position()).toMatchObject({
      cards: { cash_received: 3500, total_tax_paid: 0, interest_deduction_total: 2000, tax_savings_from_deduction: 500 },
      breakdowns: { interest: { booked: 3000 }, cash: { totals: { proceeds: 4000, tax: 500, net: 3500 } } },
    })
    await audit(page, '[aria-label="Investment interest deduction"][role="group"]')
    await control.screenshot({ path: info.outputPath(`deduction-saved-${theme}-${width}.png`) })
  })

  test(`Events timeline and sale-detail recovery — ${theme} / ${width}`, async ({ page }, info) => {
    test.setTimeout(65_000)
    await page.emulateMedia({ colorScheme: theme })
    const sale = await seedPosition(page, `events-${theme}-${width}-${info.retry}@example.test`)
    await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
    await page.route('**/api/events', route => route.fulfill({ status: 503, json: { detail: 'Temporary timeline failure' } }))
    await page.goto('/events?types=Sale')
    await expect(page.getByRole('alert').filter({ hasText: 'Failed to load events' })).toBeVisible()
    await page.unroute('**/api/events')
    await page.getByRole('button', { name: 'Retry loading events' }).press('Enter')
    await expect(page.getByRole('heading', { name: 'Events Timeline' })).toBeFocused()
    const tax = page.getByRole('button', { name: 'Show tax breakdown' })
    const path = `**/api/sales/${sale.id}/tax`
    await page.route(path, route => route.fulfill({ status: 503, json: { detail: 'Temporary detail failure' } }))
    await tax.press('Enter')
    await expect(page.getByRole('alert').filter({ hasText: 'Could not load the sale tax breakdown.' })).toBeVisible()
    await expect(tax).toBeFocused()
    await page.unroute(path)
    await tax.press('Enter')
    await expect(page.getByRole('button', { name: 'Hide tax breakdown' })).toBeFocused()
    const breakdown = page.getByRole('region', { name: 'Estimated Tax Breakdown' })
    await expect(breakdown).toBeVisible()
    const detail = await page.request.get(`/api/sales/${sale.id}/tax`)
    await expect(detail).toBeOK()
    expect(await detail.json()).toMatchObject({ gross_proceeds: 4000, net_gain: 2000, estimated_tax: 500, net_proceeds: 3500 })
    await audit(page, '.record-list')

    // Reopen the same persisted record after reload for the guide capture,
    // so the deliberately induced error toast cannot cover the tax totals.
    await page.reload()
    await page.getByRole('button', { name: 'Show tax breakdown' }).press('Enter')
    await expect(breakdown).toContainText('$3,500')
    await breakdown.screenshot({
      path: info.outputPath(`events-sale-tax-${theme}-${width}.png`),
      style: '[aria-label="Mobile navigation"] { visibility: hidden }',
    })
  })
}

for (const theme of ['light', 'dark'] as const) {
  test(`shared Events fails closed after access is revoked — ${theme}`, async ({ page, browser, baseURL }, info) => {
    test.setTimeout(65_000)
    const owner = `ledger-owner-${theme}-${info.retry}@example.test`
    const recipient = `ledger-viewer-${theme}-${info.retry}@example.com`
    const sale = await seedPosition(page, owner)
    const invited = await page.request.post('/api/sharing/invite', { data: { email: recipient } })
    await expect(invited).toBeOK()
    const invitation = await invited.json()
    const context = await browser.newContext({ baseURL, colorScheme: theme, viewport: { width: 375, height: 812 } })
    try {
      const reader = await context.newPage()
      await loginAs(reader, recipient)
      await reader.goto(`/invite?code=${encodeURIComponent(invitation.short_code)}`)
      await expect(reader).toHaveURL(/\/$/)
      const picker = reader.getByRole('combobox', { name: 'Switch between your data and shared accounts' })
      await picker.selectOption(String(invitation.id))
      await reader.goto('/events?types=Sale&date=2022-07-01')
      await expect(reader.getByText(/data \(read-only\)/)).toBeVisible()
      await reader.getByRole('button', { name: 'Show tax breakdown' }).press('Enter')
      const detail = reader.getByRole('region', { name: 'Estimated Tax Breakdown' })
      await expect(detail).toContainText('$3,500')
      const shared = `/api/sharing/view/${invitation.id}`
      const result = await reader.request.get(`${shared}/sales/${sale.id}/tax`)
      await expect(result).toBeOK()
      expect(await result.json()).toMatchObject({ net_proceeds: 3500 })
      expect(await (await reader.request.get('/api/sales')).json()).toEqual([])
      await audit(reader, '.record-list')
      await reader.getByRole('button', { name: 'Back to my data', exact: true }).press('Enter')
      await expect(reader.getByRole('heading', { name: 'Events Timeline' })).toBeVisible()
      await expect(detail).toHaveCount(0)

      await expect(await page.request.delete(`/api/sharing/invite/${invitation.id}`)).toBeOK()
      await picker.selectOption(String(invitation.id))
      await expect(reader.getByRole('alert').filter({ hasText: 'Failed to load events' })).toBeVisible()
      await expect(detail).toHaveCount(0)
      expect((await reader.request.get(`${shared}/events`)).status()).toBe(404)
      await reader.reload()
      await expect(reader.getByRole('heading', { name: 'Events Timeline' })).toBeVisible()
      await expect(picker).toHaveCount(0)
    } finally {
      await context.close()
    }
  })
}

for (const [theme, width] of [['light', 375], ['dark', 375], ['light', 1280], ['dark', 1280]] as const) {
  test(`deduction loan eligibility and applied-year labels — ${theme} / ${width}`, async ({ page }, info) => {
    test.setTimeout(65_000)
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
    await seedPosition(page, `deduction-eligibility-${theme}-${width}-${info.retry}@example.test`)
    await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
    const read = async (path: string) => {
      const response = await page.request.get(path)
      await expect(response).toBeOK()
      return response.json()
    }
    const loans = await read('/api/loans')
    expect(loans.map((loan: { loan_type: string }) => loan.loan_type)).toEqual(['Interest'])
    await expect(await page.request.delete(`/api/loans/${loans[0].id}`)).toBeOK()
    const control = page.getByRole('group', { name: 'Investment interest deduction' })
    const openEarnings = async () => {
      await page.reload()
      await page.getByLabel('As of', { exact: true }).fill('2022-12-31')
      const summary = page.getByText('Earnings and borrowing costs', { exact: true })
      await summary.press('Enter')
      await expect(summary.locator('..')).toHaveAttribute('open', '')
    }
    expect(await read('/api/loans')).toEqual([])
    await openEarnings()
    await expect(control).toHaveCount(0)
    const addLoan = async (kind: string) => {
      const response = await page.request.post('/api/loans?generate_payoff_sale=false', { data: {
        grant_year: 2020, grant_type: 'Purchase', loan_type: kind, loan_year: 2021,
        amount: 3000, interest_rate: 0, due_date: '2027-01-01',
      } })
      await expect(response).toBeOK()
      return response.json()
    }
    const tax = await addLoan('Tax')
    expect((await read('/api/loans')).map((loan: { loan_type: string }) => loan.loan_type)).toEqual(['Tax'])
    await openEarnings()
    await expect(control).toHaveCount(0)
    await expect(await page.request.delete(`/api/loans/${tax.id}`)).toBeOK()
    const purchase = await addLoan('Purchase')
    await openEarnings()
    const toggle = control.getByRole('switch', { name: 'Investment interest deduction' })
    await expect(toggle).toBeVisible()
    await expect(toggle).not.toBeChecked()
    await audit(page, '[aria-label="Investment interest deduction"][role="group"]')
    await expect(await page.request.delete(`/api/loans/${purchase.id}`)).toBeOK()
    await addLoan('Interest')
    const settings = await read('/api/tax-settings')
    expect(settings.taxable_years).toContain(2022)
    await expect(await page.request.put('/api/tax-settings', { data: {
      deduct_investment_interest: true, deduction_excluded_years: [],
    } })).toBeOK()
    await openEarnings()
    await expect(toggle).toBeChecked()
    await expect(control).toContainText('Applied to all years')
    expect((await read('/api/dashboard?as_of=2022-12-31')).cards).toMatchObject({
      interest_deduction_total: 2000, tax_savings_from_deduction: 500, cash_received: 3500,
    })
    await expect(await page.request.put('/api/tax-settings', { data: {
      deduction_excluded_years: settings.taxable_years,
    } })).toBeOK()
    await openEarnings()
    await expect(control).toContainText('No years applied.')
    expect((await read('/api/dashboard?as_of=2022-12-31')).cards).toMatchObject({
      interest_deduction_total: 0, tax_savings_from_deduction: 0, cash_received: 3500,
    })
    await audit(page, '[aria-label="Investment interest deduction"][role="group"]')
  })
}

test('the first deduction preview and save exclude preceding years', async ({ page }, info) => {
  await seedPosition(page, `deduction-default-${info.retry}@example.test`)
  const settingsUrl = '/api/tax-settings'
  await expect(await page.request.put(settingsUrl, { data: { deduction_excluded_years: [] } })).toBeOK()
  const settings = await (await page.request.get(settingsUrl)).json()
  await page.reload()
  await page.getByLabel('As of', { exact: true }).fill('2022-12-31')
  await page.getByText('Earnings and borrowing costs', { exact: true }).press('Enter')
  const deduction = page.getByRole('group', { name: 'Investment interest deduction' })
  const expectedYear = await page.evaluate(() => new Date().getFullYear())
  const preview = page.waitForResponse(response => response.url().includes('/api/preview-deduction?') && response.ok())
  await deduction.getByRole('switch').press('Space')
  const response = await preview
  expect(new URL(response.url()).searchParams.get('past_year_cutoff')).toBe(String(expectedYear))
  expect(await response.json()).toEqual({ interest_deduction_total: 0, tax_savings_from_deduction: 0 })
  await deduction.getByRole('button', { name: 'Apply', exact: true }).press('Enter')
  await expect(deduction.getByText('Customize years')).toBeVisible()
  expect(await (await page.request.get(settingsUrl)).json()).toMatchObject({
    deduct_investment_interest: true,
    deduction_excluded_years: settings.taxable_years.filter((year: number) => year < expectedYear),
  })
})

for (const [theme, width] of [['light', 375], ['dark', 375], ['light', 1280], ['dark', 1280]] as const) {
  test(`custom deduction years persist and change the estimate — ${theme} / ${width}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: theme })
    await seedPosition(page, `deduction-custom-${theme}-${width}-${info.retry}@example.test`)
    await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
    const settingsUrl = '/api/tax-settings'
    await expect(await page.request.put(settingsUrl, { data: { deduct_investment_interest: true } })).toBeOK()

    const read = async (url: string) => {
      const response = await page.request.get(url)
      await expect(response).toBeOK()
      return response.json()
    }
    const dashboardUrl = '/api/dashboard?as_of=2022-12-31'
    expect(await read(dashboardUrl)).toMatchObject({ cards: {
      interest_deduction_total: 2000, tax_savings_from_deduction: 500, total_tax_paid: 0, cash_received: 3500,
    } })

    await page.goto('/settings#tax')
    const section = page.locator('#tax')
    const openYears = async () => {
      await section.getByRole('button', { name: 'Edit', exact: true }).press('Enter')
      await section.getByText('Customize by year', { exact: true }).press('Enter')
    }
    await openYears()
    const year = section.getByRole('checkbox', { name: '2022', exact: true })
    await expect(year).toBeChecked()
    await year.press('Space')
    await expect(year).not.toBeChecked()
    await section.getByRole('button', { name: 'Save', exact: true }).press('Enter')
    await expect(section.getByRole('status')).toContainText('Review these changes')
    expect(await read(settingsUrl)).toMatchObject({ deduction_excluded_years: [2023] })
    await audit(page, '#tax')
    await section.getByRole('button', { name: 'Confirm and save assumptions' }).press('Enter')
    await expect(section.getByText('Enabled (excl. 2022, 2023)', { exact: true })).toBeVisible()
    expect(await read(settingsUrl)).toMatchObject({ deduct_investment_interest: true, deduction_excluded_years: [2022, 2023] })
    expect(await read(dashboardUrl)).toMatchObject({ cards: {
      interest_deduction_total: 0, tax_savings_from_deduction: 0, total_tax_paid: 500, cash_received: 3500,
    } })
    await page.reload()
    await openYears()
    await expect(year).not.toBeChecked()
    await expect(section.getByRole('checkbox', { name: '2023', exact: true })).not.toBeChecked()
    await expect(section.getByRole('checkbox', { name: '2024', exact: true })).toBeChecked()
  })
}

for (const theme of ['light', 'dark'] as const) {
  for (const width of [375, 1280]) {
    test(`completed annual summary recovers and reports saved ledger totals — ${theme} ${width}`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await seedPosition(page, `events-annual-${theme}-${width}-${info.retry}@e2e.test`)
      await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
      await page.route('**/api/annual-stock-summary', route => route.fulfill({ status: 503 }))
      await page.goto('/events#annual-summary')
      const summary = page.locator('#annual-summary')
      const disclosure = summary.locator('summary')
      const retry = summary.getByRole('button', { name: 'Retry summary' })
      await expect(summary.getByRole('alert')).toContainText('Could not load the annual summary.')
      await expect(page.locator('html')).toHaveCSS('color-scheme', theme)
      await audit(page, '#annual-summary')
      await page.unroute('**/api/annual-stock-summary')
      await disclosure.focus()
      await page.keyboard.press('Tab')
      await expect(retry).toBeFocused()
      await page.keyboard.press('Enter')
      const changes = summary.getByRole('region', { name: 'Annual stock changes' })
      const table = changes.getByRole('table')
      await expect(table.getByRole('row', { name: /Vested holdings/ })).toContainText('800')
      await expect(table.getByRole('row', { name: /Cumulative cash received/ })).toContainText('$3,500')
      await expect(disclosure).toBeFocused()
      await page.keyboard.press('Tab')
      await expect(changes).toBeFocused()
      await expect(table.getByRole('columnheader', { name: 'Net change' })).toBeVisible()
      await expect(table.getByRole('rowheader', { name: 'Vested holdings' })).toBeVisible()
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      await audit(page, '#annual-summary')

      const completed = await page.request.get('/api/annual-stock-summary')
      await expect(completed).toBeOK()
      const { year } = await completed.json()
      await expect(disclosure).toHaveText(`Your ${year} stock summary`)
      const current = await page.request.get(`/api/annual-stock-summary?year=${year + 1}`)
      expect(current.status()).toBe(400)
      expect(await current.json()).toEqual({ detail: 'Choose a completed calendar year from 1901 onward' })
      if (theme === 'light' && width === 375) {
        await summary.screenshot({
          path: info.outputPath('annual-stock-summary-light-mobile.png'),
          style: '[aria-label="Mobile navigation"] { visibility: hidden }',
        })
      }
    })
  }
}

for (const [theme, width] of [['light', 375], ['dark', 1280]] as const) {
  test(`Events distinguishes vesting tax from 83(b) and loan payoff — ${theme} / ${width}`, async ({ page }, info) => {
    test.setTimeout(65_000)
    await page.emulateMedia({ colorScheme: theme })
    await seedPosition(page, `ledger-vesting-${theme}-${width}-${info.retry}@example.test`)
    const post = async (route: string, data: object) => {
      await expect(await page.request.post(route, { data })).toBeOK()
    }
    for (const [type, vestDate, election] of [['Free', '2022-08-01', false], ['Bonus', '2022-09-01', true]] as const) {
      await post('/api/grants', {
        type, year: 2022, shares: 40, price: 0, election_83b: election,
        exercise_date: '2022-06-02', vesting: [{ date: vestDate, shares: 40 }],
      })
    }
    await post('/api/loans?generate_payoff_sale=false', {
      grant_year: 2020, grant_type: 'Purchase', loan_type: 'Purchase', loan_year: 2020,
      amount: 1000, interest_rate: 0, disbursed_on: '2020-01-01', due_date: '2030-01-01',
    })
    await expect(await page.request.put('/api/tax-settings', { data: {
      federal_income_rate: 0.25, state_income_rate: 0.05,
    } })).toBeOK()

    await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
    await page.goto('/events?types=Vesting,Loan%20Payoff')
    await page.getByLabel('Go to date').fill('2022-08-01')
    await page.getByRole('button', { name: 'Show vesting tax' }).press('Enter')
    const shown = page.getByRole('button', { name: 'Hide vesting tax' })
    await expect(shown).toBeFocused()
    await expect(shown).toHaveAttribute('aria-expanded', 'true')
    const taxHeading = page.getByRole('heading', { name: 'Estimated Tax', exact: true })
    await expect(taxHeading).toBeVisible()
    await expect(taxHeading.locator('..')).toContainText('$240')
    await audit(page, '.record-list')
    await taxHeading.locator('..').screenshot({ path: info.outputPath(`events-vesting-tax-${theme}-${width}.png`) })
    await shown.press('Enter')
    await expect(taxHeading).toHaveCount(0)

    const events = await (await page.request.get('/api/events')).json()
    expect(events).toContainEqual(expect.objectContaining({ event_type: 'Vesting', date: '2022-08-01', income: 800 }))
    expect(events).toContainEqual(expect.objectContaining({ event_type: 'Exercise', grant_type: 'Bonus', date: '2022-06-02', income: 800 }))
    expect(events).toContainEqual(expect.objectContaining({ event_type: 'Vesting', grant_type: 'Bonus', date: '2022-09-01', income: 0 }))
    expect(events).toContainEqual(expect.objectContaining({ event_type: 'Loan Payoff', date: '2030-01-01', cash_due: 1000 }))
    if (width === 375) {
      const payoff = page.getByRole('button', { name: 'Event details: Loan Payoff on Jan 1, 2030' })
      await payoff.press('Enter')
      await expect(payoff).toHaveAttribute('aria-expanded', 'true')
      await expect(payoff.locator('..')).toContainText('$1,000')
    } else {
      await expect(page.getByRole('row').filter({ hasText: /Jan 1, 2030.*Loan Payoff/ })).toContainText('$1,000')
    }
  })
}

test('a lot-selection tip can be dismissed or applied after a failed save', async ({ page }, info) => {
  test.setTimeout(65_000)
  await seedPosition(page, `lot-tip-${info.retry}@example.test`)
  await expect(await page.request.put('/api/tax-settings', { data: { lot_selection_method: 'lifo' } })).toBeOK()
  const readMethod = async () => (await (await page.request.get('/api/tax-settings')).json()).lot_selection_method
  // Control the recommendation so both browser actions are exercised without
  // changing the server's thresholds or rewriting any saved sale's lot order.
  await page.route('**/api/tips', route => route.fulfill({ json: [{
    type: 'method', title: 'Switch lot selection to FIFO', description: 'Compare lots',
    savings: 2000, apply: { lot_selection_method: 'fifo' },
  }] }))
  await page.reload()
  const tip = page.locator('#dashboard-stock-tip')
  const title = tip.getByText('Switch lot selection to FIFO', { exact: true })
  await expect(title).toBeVisible()
  await tip.getByRole('button', { name: 'Dismiss', exact: true }).press('Enter')
  await expect(title).toHaveCount(0)
  expect(await readMethod()).toBe('lifo')

  await page.reload()
  await expect(title).toBeVisible()
  await page.route('**/api/tax-settings', route => route.request().method() === 'PUT'
    ? route.fulfill({ status: 503, json: { detail: 'Temporary save failure' } }) : route.fallback())
  const apply = tip.getByRole('button', { name: 'Apply', exact: true })
  await apply.press('Enter')
  const alert = tip.getByRole('alert').filter({ hasText: 'Could not apply the tip. Try again.' })
  await expect(alert).toBeVisible()
  expect(await readMethod()).toBe('lifo')
  await audit(page, '#dashboard-stock-tip')
  await tip.screenshot({ path: info.outputPath('lot-tip-save-retry-light-375.png') })
  await page.unroute('**/api/tax-settings')
  await apply.press('Enter')
  await expect(title).toHaveCount(0)
  expect(await readMethod()).toBe('fifo')
})
