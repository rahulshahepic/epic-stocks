import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs, resetUserData } from './helpers'

const tags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']
for (const theme of ['light', 'dark'] as const) {
  test(`financial record deletion and price growth recovery — ${theme}`, async ({ page }, info) => {
    test.setTimeout(60_000)
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
    await loginAs(page, `record-recovery-${theme}-${info.retry}@e2e.test`)
    await resetUserData(page)
    const grant = await page.request.post('/api/grants', { data: {
      year: 2023, type: 'Purchase', shares: 1000, price: 20, exercise_date: '2023-01-01',
      vest_start: '2023-12-31', periods: 1, dp_shares: 0, election_83b: true,
    } })
    await expect(grant).toBeOK()
    const grantId = (await grant.json()).id
    const loan = await page.request.post('/api/loans?generate_payoff_sale=false', { data: {
      grant_year: 2023, grant_type: 'Purchase', loan_type: 'Purchase', loan_year: 2023,
      amount: 2000, interest_rate: 0, due_date: '2040-12-31', disbursed_on: '2023-01-01',
    } })
    await expect(loan).toBeOK()
    const loanId = (await loan.json()).id
    const price = await page.request.post('/api/prices', { data: { effective_date: '2023-01-01', price: 20, is_estimate: false } })
    await expect(price).toBeOK()
    const priceId = (await price.json()).id
    const sale = await page.request.post('/api/sales', { data: { date: '2025-01-01', shares: 10, price_per_share: 30 } })
    await expect(sale).toBeOK()
    const saleId = (await sale.json()).id
    const read = async (collection: string) => (await (await page.request.get('/api/' + collection)).json()) as { id: number; price?: number; effective_date?: string; is_estimate?: boolean }[]
    const count = async (collection: string, id: number) => (await read(collection)).filter(r => r.id === id).length
    const confirmDelete = async (label: string, accept: boolean) => {
      page.once('dialog', d => accept ? d.accept() : d.dismiss())
      await page.getByRole('button', { name: label, exact: true }).click()
    }
    await page.goto('/sales')
    await page.getByRole('button', { name: 'Edit sale' }).click()
    await confirmDelete('Delete sale', false)
    expect(await count('sales', saleId)).toBe(1)
    await page.route(`**/api/sales/${saleId}`, route => route.fulfill({ status: 503, json: { detail: 'Fictional delete failure' } }), { times: 1 })
    await confirmDelete('Delete sale', true)
    await expect(page.getByRole('alert').filter({ hasText: 'Fictional delete failure' })).toBeVisible()
    expect(await count('sales', saleId)).toBe(1)
    await confirmDelete('Delete sale', true)
    await expect(page.getByRole('button', { name: '+ Sale' })).toBeVisible()
    expect(await count('sales', saleId)).toBe(0)
    await page.goto('/grants')
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    await confirmDelete('Delete grant', false)
    expect(await count('grants', grantId)).toBe(1)
    await confirmDelete('Delete grant', true)
    await expect(page.getByRole('alert')).toContainText('Remove or reassign')
    expect(await count('grants', grantId)).toBe(1)
    expect(await count('loans', loanId)).toBe(1)
    await expect(await page.request.delete('/api/loans/' + loanId)).toBeOK()
    await confirmDelete('Delete grant', true)
    await expect(page.getByRole('button', { name: '+ Purchase' })).toBeVisible()
    expect(await count('grants', grantId)).toBe(0)
    await page.goto('/prices')
    await page.getByRole('button', { name: '+ Estimate' }).click()
    await page.getByLabel('Annual Growth %').fill('10')
    await page.getByLabel('First Price Date').fill('2027-01-01')
    await page.getByLabel('Through Date').fill('2028-01-01')
    await expect(page.getByText('$22.00', { exact: true })).toBeVisible()
    await expect(page.getByText('$24.20', { exact: true })).toBeVisible()
    await page.route('**/api/flows/growth-price', route => route.fulfill({ status: 503, json: { detail: 'Fictional estimator outage' } }), { times: 1 })
    await page.getByRole('button', { name: 'Apply 2 Estimates' }).click()
    await expect(page.getByRole('alert')).toContainText('Fictional estimator outage')
    expect(await read('prices')).toHaveLength(1)
    expect((await new AxeBuilder({ page }).withTags(tags).analyze()).violations).toEqual([])
    await page.screenshot({ path: info.outputPath(`growth-retry-${theme}.png`), fullPage: true, style: '[aria-label="Mobile navigation"]{visibility:hidden!important}' })
    await page.getByRole('button', { name: 'Apply 2 Estimates' }).click()
    await expect(page.getByRole('button', { name: '+ Price' })).toBeVisible()
    expect((await read('prices')).filter(p => p.is_estimate).map(p => [p.effective_date, p.price])).toEqual([['2027-01-01', 22], ['2028-01-01', 24.2]])
    const base = page.getByRole('row').filter({ hasText: 'Jan 1, 2023' })
    page.once('dialog', d => d.dismiss())
    await base.getByRole('button', { name: 'Del', exact: true }).click()
    expect(await count('prices', priceId)).toBe(1)
    await page.route(`**/api/prices/${priceId}`, route => route.fulfill({ status: 503, json: { detail: 'Fictional delete failure' } }), { times: 1 })
    page.once('dialog', d => d.accept())
    await base.getByRole('button', { name: 'Del', exact: true }).click()
    await expect(page.getByRole('alert')).toContainText('Fictional delete failure')
    expect(await count('prices', priceId)).toBe(1)
    page.once('dialog', d => d.accept())
    await base.getByRole('button', { name: 'Del', exact: true }).click()
    await expect(base).toHaveCount(0)
    expect(await count('prices', priceId)).toBe(0)
  })
}
