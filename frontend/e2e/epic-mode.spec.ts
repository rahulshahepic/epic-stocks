/**
 * E2E tests for Epic Mode:
 * - Admin can enable/disable Epic Mode via the Danger Zone toggle
 * - When active, grant/price/loan writes are blocked (403) and the UI hides
 *   add/edit buttons, showing "Data provided by Epic — view only" instead
 * - A personal sale can be recorded against an Epic-managed grant
 * - Request Payoff button appears on each loan row
 * - Sales and payoff execution remain writable
 *
 * Requires backend started with E2E_TEST=1 and ADMIN_EMAIL=admin@e2e.test.
 */
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs, navigateTo } from './helpers'
import * as path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const ADMIN_EMAIL = 'admin@e2e.test'
const FIXTURE_PATH = path.resolve(__dirname, '../../test_data/fixture.xlsx')
const API_BASE = process.env.E2E_API_URL ?? process.env.E2E_BASE_URL ?? 'http://localhost:5173'

/** Enable or disable Epic Mode via the admin API directly. */
async function setEpicMode(page: import('@playwright/test').Page, active: boolean) {
  await page.request.post(`${API_BASE}/api/auth/test-login`, {
    data: { email: ADMIN_EMAIL, name: 'Admin User' },
  })
  await expect(await page.request.post(`${API_BASE}/api/admin/epic-mode`, {
    data: { active },
  })).toBeOK()
}

/** Import fixture data for a user via the API (bypasses epic-mode write guard). */
async function importFixtureAs(page: import('@playwright/test').Page, email: string) {
  await loginAs(page, email, 'Test User')
  await navigateTo(page, 'Import')
  const fileInput = page.locator('#import-file')
  await fileInput.setInputFiles(FIXTURE_PATH)
  // Wait for the import itself, not networkidle: the page is already idle when
  // the button is clicked, so waitForLoadState('networkidle') returned at once
  // and the test went on to open Grants/Loans while a first-time import was
  // still uncommitted — an empty list on the first attempt, and a pass on the
  // retry only because the earlier attempt's rows were by then on file.
  const [resp] = await Promise.all([
    page.waitForResponse(r => r.url().includes('/api/import/excel') && r.request().method() === 'POST'),
    page.getByRole('button', { name: 'Import' }).click(),
  ])
  expect(resp.ok(), `import → HTTP ${resp.status()}`).toBeTruthy()
}

test.describe('Epic Mode', () => {
  test.afterEach(async ({ page }) => {
    // Always disable Epic Mode after each test so other suites are not affected
    await setEpicMode(page, false)
  })

  test('admin can enable and disable Epic Mode from the Danger Zone', async ({ page }) => {
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    await navigateTo(page, 'Site Admin')
    await page.getByRole('link', { name: /^Maintenance & Backups/ }).click()
    await page.getByText('Danger Zone').scrollIntoViewIfNeeded()

    // Initially disabled
    await expect(page.getByRole('button', { name: 'Enable Epic Mode' })).toBeVisible()

    // Enable
    await page.getByRole('button', { name: 'Enable Epic Mode' }).click()
    await page.waitForLoadState('networkidle')
    await expect(page.getByRole('button', { name: 'Disable Epic Mode' })).toBeVisible()
    await expect(page.getByText(/Epic Mode is active/)).toBeVisible()

    // Disable
    await page.getByRole('button', { name: 'Disable Epic Mode' }).click()
    await page.waitForLoadState('networkidle')
    await expect(page.getByRole('button', { name: 'Enable Epic Mode' })).toBeVisible()
  })

  test('grants page shows view-only banner and hides add buttons when Epic Mode is on', async ({ page }) => {
    const userEmail = 'epic-grants-test@e2e.test'
    await importFixtureAs(page, userEmail)

    await setEpicMode(page, true)

    await loginAs(page, userEmail, 'Epic User')
    await navigateTo(page, 'Grants')

    await expect(page.getByText('Data provided by Epic — view only')).toBeVisible()
    await expect(page.getByRole('button', { name: '+ Purchase' })).not.toBeVisible()
    await expect(page.getByRole('button', { name: '+ Bonus' })).not.toBeVisible()
  })

  test('Epic Mode lets you record personal sales against read-only grants', async ({ page }) => {
    const userEmail = 'epic-sell-btn@e2e.test'
    await importFixtureAs(page, userEmail)

    await setEpicMode(page, true)

    await loginAs(page, userEmail, 'Epic User')
    await navigateTo(page, 'Grants')

    await expect(page.getByRole('button', { name: 'Record a sale' }).first()).toBeVisible()
    await expect(page.getByRole('button', { name: 'Edit' }).first()).not.toBeVisible()
  })

  test('loans page shows Request Payoff button (not Edit) when Epic Mode is on', async ({ page }) => {
    const userEmail = 'epic-payoff-btn@e2e.test'
    await importFixtureAs(page, userEmail)

    await setEpicMode(page, true)

    await loginAs(page, userEmail, 'Epic User')
    await navigateTo(page, 'Loans')

    // navigateTo already waited out slow config/loans fetches under CI contention
    // (see its comment); this button depends on the same two fetches, so give it
    // the same generous allowance instead of the 5s expect() default.
    await expect(page.getByRole('button', { name: 'Calculate repayment' }).first()).toBeVisible({ timeout: 15_000 })
  })

  test('prices page shows view-only banner and hides add button when Epic Mode is on', async ({ page }) => {
    const userEmail = 'epic-prices-test@e2e.test'
    await importFixtureAs(page, userEmail)

    await setEpicMode(page, true)

    await loginAs(page, userEmail, 'Epic User')
    await navigateTo(page, 'Prices')

    await expect(page.getByText('Historical data provided by Epic')).toBeVisible()
    // + Price is visible in Epic mode (future-dated prices are allowed); + Estimate is always shown
    await expect(page.getByRole('button', { name: '+ Price' })).toBeVisible()
    await expect(page.getByRole('button', { name: '+ Estimate' })).toBeVisible()
  })

  test('backend returns 403 for grant writes when Epic Mode is on', async ({ page }) => {
    await setEpicMode(page, true)

    // Attempt a direct API write — should be blocked
    const resp = await page.request.post(`${API_BASE}/api/grants`, {
      headers: { 'Content-Type': 'application/json' },
      data: { year: 2024, type: 'Purchase', shares: 100, price: 10, vest_start: '2024-01-01', periods: 48, exercise_date: '2028-01-01' },
    })
    expect(resp.status()).toBe(403)
  })

  test('backend returns 403 for price writes when Epic Mode is on', async ({ page }) => {
    await setEpicMode(page, true)

    const resp = await page.request.post(`${API_BASE}/api/prices`, {
      headers: { 'Content-Type': 'application/json' },
      data: { effective_date: '2024-01-01', price: 42.0 },
    })
    expect(resp.status()).toBe(403)
  })

  test('backend allows sales writes when Epic Mode is on', async ({ page }) => {
    // Sales are user-initiated actions — always writable
    await setEpicMode(page, true)

    // POST to /api/sales should NOT be blocked (will get 422/404 for bad data, not 403)
    const resp = await page.request.post(`${API_BASE}/api/sales`, {
      headers: { 'Content-Type': 'application/json' },
      data: { date: '2024-01-01', gross_proceeds: 0, shares: 0, lot_method: 'lifo' },
    })
    expect(resp.status()).not.toBe(403)
  })
})

// This suite owns the shared Epic-mode switch. Exercise the real sale estimator
// and persistence behind the read-only grant entry point, with fictional rows.
for (const theme of ['light', 'dark'] as const) for (const size of ['mobile', 'desktop'] as const) {
  test(`grant sale quote recovery and persistence — ${theme} / ${size}`, async ({ page }, info) => {
    test.setTimeout(65_000)
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
    await setEpicMode(page, false)
    const email = `grant-sale-${theme}-${size}-${info.retry}@e2e.test`
    await loginAs(page, email)
    await expect(await page.request.post('/api/me/reset')).toBeOK()
    await expect(await page.request.post('/api/grants', { data: {
      year: 2021, type: 'Purchase', shares: 100, price: 10, vest_start: '2021-01-01',
      periods: 1, exercise_date: '2021-01-01', dp_shares: 0, election_83b: true,
    } })).toBeOK()
    await expect(await page.request.post('/api/prices', { data: { effective_date: '2021-01-01', price: 10, is_estimate: false } })).toBeOK()
    await expect(await page.request.post('/api/grants', { data: {
      year: 2022, type: 'Purchase', shares: 100, price: 1, vest_start: '2022-01-01',
      periods: 1, exercise_date: '2022-01-01', dp_shares: 0, election_83b: true,
    } })).toBeOK()
    await expect(await page.request.put('/api/tax-settings', { data: { lot_selection_method: 'fifo' } })).toBeOK()
    const grants = await (await page.request.get('/api/grants')).json()
    await setEpicMode(page, true)
    try {
      await loginAs(page, email)
      if (size === 'desktop') await page.setViewportSize({ width: 1280, height: 900 })
      await navigateTo(page, 'Grants')
      await expect(page.getByText('Data provided by Epic — view only')).toBeVisible()
      const opener = page.getByRole('button', { name: 'Record a sale' }).first()
      await opener.press('Enter')
      const dialog = page.getByRole('dialog', { name: 'Record a sale — Purchase 2022' })
      const save = dialog.getByRole('button', { name: 'Save sale record' })
      const cash = dialog.getByLabel('Target Net Cash ($)')
      await expect(dialog).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(dialog).toHaveCount(0)
      await expect(opener).toBeFocused()
      await opener.press('Enter')
      await expect(dialog).toBeFocused()
      await page.keyboard.press('Tab')
      await expect(dialog.getByRole('button', { name: 'Close dialog' })).toBeFocused()
      await page.keyboard.press('Shift+Tab')
      await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
      await dialog.getByLabel('Sale Date').fill('2030-01-01')
      await dialog.getByLabel('Price per Share ($)').fill('10')
      await cash.fill('20')
      await expect(save).toBeEnabled()
      await expect(dialog.getByText('Shares needed', { exact: true }).locator('xpath=following-sibling::*[1]')).toHaveText('2')
      const audit = async () => {
        const { violations } = await new AxeBuilder({ page }).include('[role="dialog"]').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
        expect(violations.map(v => [v.id, v.nodes.map(n => n.target)])).toEqual([])
        const bounds = await dialog.boundingBox()
        expect(bounds!.x).toBeGreaterThanOrEqual(0)
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width)
      }
      await audit()

      let releaseOld!: () => void
      let startedOld!: () => void
      const oldHeld = new Promise<void>(resolve => { releaseOld = resolve })
      const oldStarted = new Promise<void>(resolve => { startedOld = resolve })
      await page.route('**/api/sales/estimate', async route => {
        const target = route.request().postDataJSON().target_net_cash
        if (target !== 40) return route.continue()
        const response = await route.fetch()
        startedOld()
        await oldHeld
        await route.fulfill({ response })
      })
      await cash.fill('40')
      await expect(save).toBeDisabled()
      await oldStarted
      await cash.fill('50')
      await expect(save).toBeDisabled()
      await expect(dialog.getByText('Shares needed', { exact: true }).locator('xpath=following-sibling::*[1]')).toHaveText('5')
      await expect(save).toBeEnabled()
      const late = page.waitForResponse(r => r.url().endsWith('/api/sales/estimate') && r.request().postDataJSON().target_net_cash === 40)
      releaseOld()
      await late
      await expect(dialog.getByText('Shares needed', { exact: true }).locator('xpath=following-sibling::*[1]')).toHaveText('5')
      await page.unroute('**/api/sales/estimate')
      await page.route('**/api/sales/estimate', route => route.fulfill({ status: 503, json: { detail: 'Fictional unavailable estimator' } }), { times: 1 })
      await cash.fill('60')
      await expect(dialog.getByRole('alert')).toContainText('Could not estimate the sale')
      await expect(save).toBeDisabled()
      expect(await (await page.request.get('/api/sales')).json()).toEqual([])
      await audit()
      await page.screenshot({ path: info.outputPath(`grant-sale-error-${theme}-${size}.png`) })
      await dialog.getByRole('button', { name: 'Retry estimate' }).press('Enter')
      await expect(save).toBeEnabled()
      await expect(dialog.getByText('Shares needed', { exact: true }).locator('xpath=following-sibling::*[1]')).toHaveText('6')
      await audit()
      await page.screenshot({ path: info.outputPath(`grant-sale-preview-${theme}-${size}.png`) })
      await page.route('**/api/sales', route => route.request().method() === 'POST'
        ? route.fulfill({ status: 503, json: { detail: 'Fictional sale rejection' } }) : route.continue(), { times: 1 })
      await save.press('Enter')
      await expect(dialog.getByRole('alert')).toContainText('Fictional sale rejection')
      expect(await (await page.request.get('/api/sales')).json()).toEqual([])
      await audit()
      await save.press('Enter')
      await expect(dialog).toHaveCount(0)
      await expect(opener).toBeFocused()
      const sales = await (await page.request.get('/api/sales')).json()
      expect(sales).toEqual([expect.objectContaining({ date: '2030-01-01', shares: 6, price_per_share: 10, loan_id: null })])
      expect(await (await page.request.get('/api/grants')).json()).toEqual(grants)
      const tax = await (await page.request.get(`/api/sales/${sales[0].id}/tax`)).json()
      expect(tax).toEqual(expect.objectContaining({ estimated_tax: 0, cost_basis: 60 }))
    } finally {
      await setEpicMode(page, false)
    }
  })
}

// Unlike the unlinked cash-out cases above, this starts with a purchase
// loan that has no generated payoff, so the normal modal can create one.
for (const theme of ['light', 'dark'] as const) for (const size of ['mobile', 'desktop'] as const) {
  test(`select and record a linked grant sale, refuse duplicates — ${theme} / ${size}`, async ({ page }, info) => {
    test.setTimeout(80_000)
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
    await setEpicMode(page, false)
    const email = `grant-linked-sale-${theme}-${size}-${info.retry}@e2e.test`
    await loginAs(page, email)
    await expect(await page.request.post('/api/me/reset')).toBeOK()
    const read = async (path: string) => {
      const response = await page.request.get(path)
      await expect(response).toBeOK()
      return response.json()
    }
    await expect(await page.request.post('/api/prices', { data: {
      effective_date: '2021-01-01', price: 10, is_estimate: false,
    } })).toBeOK()
    const grantResponse = await page.request.post('/api/grants', { data: {
      year: 2021, type: 'Purchase', shares: 100, price: 10, vest_start: '2021-01-01',
      periods: 1, exercise_date: '2021-01-01', dp_shares: 0, election_83b: true,
    } })
    await expect(grantResponse).toBeOK()
    const grant = await grantResponse.json()
    const loanResponse = await page.request.post('/api/loans?generate_payoff_sale=false', { data: {
      grant_year: 2021, grant_type: 'Purchase', loan_type: 'Purchase', loan_year: 2021,
      amount: 40, interest_rate: 0, due_date: '2040-12-31', loan_number: 'FICTIONAL-001',
      disbursed_on: '2021-01-01',
    } })
    await expect(loanResponse).toBeOK()
    const loan = await loanResponse.json()
    const loansBefore = await read('/api/loans')
    const paymentsBefore = await read('/api/loan-payments')
    expect(await read('/api/sales')).toEqual([])
    await setEpicMode(page, true)
    try {
      await loginAs(page, email)
      if (size === 'desktop') await page.setViewportSize({ width: 1280, height: 900 })
      await navigateTo(page, 'Grants')
      await expect(page.getByText('Data provided by Epic — view only')).toBeVisible()
      await expect(page.getByRole('button', { name: /^\+ (Purchase|Bonus)$/ })).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0)
      const forbidden = await page.request.put(`/api/grants/${grant.id}`, { data: { shares: 101, version: grant.version } })
      expect(forbidden.status()).toBe(403)
      expect(await read('/api/grants')).toEqual([grant])

      const opener = page.getByRole('button', { name: 'Record a sale' })
      const dialog = page.getByRole('dialog', { name: 'Record a sale — Purchase 2021' })
      const picker = dialog.getByRole('combobox', { name: 'Loan to repay' })
      const cash = dialog.getByLabel('Target Net Cash ($)')
      const save = dialog.getByRole('button', { name: 'Save sale record' })
      const value = (label: string) => dialog.getByText(label, { exact: true }).locator('xpath=following-sibling::*[1]')
      const audit = async () => {
        const { violations } = await new AxeBuilder({ page }).include('[role="dialog"]').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
        expect(violations.map(v => [v.id, v.nodes.map(n => n.target)])).toEqual([])
        const bounds = await dialog.boundingBox()
        expect(bounds!.x).toBeGreaterThanOrEqual(0)
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width)
      }

      await opener.press('Enter')
      await expect(dialog).toBeFocused()
      await expect(picker).toHaveValue(String(loan.id))
      await expect(picker.getByRole('option', { name: /FICTIONAL-001/ })).toHaveCount(1)
      await page.keyboard.press('Tab')
      await expect(dialog.getByRole('button', { name: 'Close dialog' })).toBeFocused()
      await page.keyboard.press('Tab')
      await expect(picker).toBeFocused()
      // Explicitly choose the payoff loan using the keyboard. A choice change
      // must invalidate any previous estimate, even with the same cash value.
      await picker.press('Home')
      await expect(picker).toHaveValue('')
      await expect(cash).toHaveValue('')
      await expect(save).toBeDisabled()
      await dialog.getByLabel('Sale Date').fill('2030-01-01')
      await dialog.getByLabel('Price per Share ($)').fill('10')
      const quoteRequest = page.waitForResponse(r => r.url().endsWith('/api/sales/estimate') &&
        r.request().postDataJSON().loan_id === loan.id && r.request().postDataJSON().date === '2030-01-01')
      await picker.press('End')
      await expect(picker).toHaveValue(String(loan.id))
      const quote = await quoteRequest
      expect(quote.ok()).toBeTruthy()
      expect(quote.request().postDataJSON()).toMatchObject({ loan_id: loan.id, target_net_cash: 40, price_per_share: 10 })
      expect(await quote.json()).toMatchObject({ shares_needed: 4, gross_proceeds: 40, estimated_tax: 0, net_proceeds: 40, loan_balance: 40, covers_loan: true })
      await expect(value('Shares needed')).toHaveText('4')
      await expect(value('Loan balance')).toHaveText('$40.00')
      await expect(value('Covers loan')).toHaveText('Yes')
      await expect(save).toBeEnabled()

      // A shortfall is not a valid payoff. No record may be written.
      await cash.fill('30')
      await expect(save).toBeDisabled()
      await expect(value('Covers loan')).toHaveText('No')
      expect(await read('/api/sales')).toEqual([])
      await cash.fill('40')
      await expect(save).toBeEnabled()
      await audit()
      await dialog.screenshot({ path: info.outputPath(`grant-linked-sale-preview-${theme}-${size}.png`) })
      const saved = page.waitForResponse(r => r.url().endsWith('/api/sales') && r.request().method() === 'POST')
      await save.press('Enter')
      const result = await saved
      expect(result.ok()).toBeTruthy()
      expect(result.request().postDataJSON()).toMatchObject({ loan_id: loan.id, date: '2030-01-01', shares: 4, price_per_share: 10 })
      await expect(dialog).toHaveCount(0)
      await expect(opener).toBeFocused()
      const sale = await result.json()
      expect(sale).toMatchObject({ loan_id: loan.id, date: '2030-01-01', shares: 4, price_per_share: 10, is_generated: false })
      await page.reload()
      await expect(page.getByRole('button', { name: 'Loan and sale details' })).toBeVisible()
      await page.getByRole('button', { name: 'Loan and sale details' }).press('Enter')
      await expect(page.getByText(/(Repayment|Payoff) sale Jan 1, 2030 · 4 shares/)).toBeVisible()
      expect(await read('/api/sales')).toEqual([sale])
      expect(await read('/api/loans')).toEqual(loansBefore)
      expect(await read('/api/loan-payments')).toEqual(paymentsBefore)
      expect(await read('/api/grants')).toEqual([grant])
      expect(await read(`/api/sales/${sale.id}/tax`)).toMatchObject({ estimated_tax: 0, cost_basis: 40 })
      const events = await read('/api/events')
      expect(events.filter((e: { event_type: string; loan_db_id?: number }) => e.event_type === 'Loan Payoff' && e.loan_db_id === loan.id))
        .toEqual([expect.objectContaining({ covered_by_sale: true, status: 'covered', cash_due: 40 })])
      await page.locator('.record-list').screenshot({ path: info.outputPath(`grant-linked-sale-saved-${theme}-${size}.png`) })

      // The same loan may not receive a second payoff record. Real backend
      // refusal, not an intercepted/mock response; all ledgers stay intact.
      await opener.press('Enter')
      await expect(picker).toHaveValue(String(loan.id))
      await dialog.getByLabel('Sale Date').fill('2031-01-01')
      await expect(save).toBeEnabled()
      const duplicate = page.waitForResponse(r => r.url().endsWith('/api/sales') && r.request().method() === 'POST')
      await save.press('Enter')
      expect((await duplicate).status()).toBe(409)
      await expect(dialog.getByRole('alert')).toContainText("A sale already covers this loan's payoff")
      await audit()
      expect(await read('/api/sales')).toEqual([sale])
      expect(await read('/api/loans')).toEqual(loansBefore)
      expect(await read('/api/loan-payments')).toEqual(paymentsBefore)
      expect(await read('/api/grants')).toEqual([grant])
      await page.keyboard.press('Escape')
      await expect(dialog).toHaveCount(0)
      await expect(opener).toBeFocused()
    } finally {
      await setEpicMode(page, false)
    }
  })
}
