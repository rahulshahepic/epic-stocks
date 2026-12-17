import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs, resetUserData } from './helpers'

for (const theme of ['light', 'dark'] as const) for (const size of ['mobile', 'desktop'] as const) {
  test(`grant creation, schedule edit and rejected-write recovery — ${theme} / ${size}`, async ({ page }, info) => {
    test.setTimeout(90_000)
    page.setDefaultTimeout(10_000)
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
    await loginAs(page, `grant-workflow-${theme}-${size}-${info.retry}@e2e.test`)
    await resetUserData(page)
    if (size === 'desktop') await page.setViewportSize({ width: 1280, height: 900 })
    await expect(await page.request.post('/api/prices', { data: { effective_date: '2021-01-01', price: 10, is_estimate: false } })).toBeOK()
    await page.goto('/grants')
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const fill = async (name: string, value: string) => await page.getByLabel(name, { exact: true }).fill(value)
    const read = async () => {
      const response = await page.request.get('/api/grants')
      await expect(response).toBeOK()
      return await response.json()
    }
    const audit = async () => {
      const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
      expect(violations.map(v => [v.id, v.nodes.map(n => n.target)])).toEqual([])
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width)
    }
    const save = async () => {
      await button('Save').press('Enter')
      await expect(button('+ Purchase')).toBeVisible()
    }
    const basics = async (year: string, shares: string, dates: number) => {
      await fill('Year', year)
      await fill('Shares', shares)
      await fill('Vest Start', `${year}-09-30`)
      await fill('Vest Periods', String(dates))
      await fill('Exercise Date', `${year}-01-01`)
    }
    await button('+ Purchase').press('Enter')
    await basics('2022', '100', 2)
    await fill('Price per share at grant', '10')
    await page.getByLabel(/Includes Catch-Up shares/).check()
    await fill('Catch-Up Shares', '20')
    await fill('Loan Amount', '400')
    await fill('Due Date', '2040-12-31')
    await audit()
    await page.getByRole('heading', { name: 'New Purchase Grant' }).locator('xpath=../..').screenshot({ path: info.outputPath(`grant-create-${theme}-${size}.png`), style: 'header,[aria-label="Mobile navigation"]{visibility:hidden!important}' })
    await save()
    await button('+ Bonus').press('Enter')
    await basics('2023', '100', 3)
    await fill('Price per share at grant (optional)', '0')
    await page.getByLabel(/Filed an 83\(b\) election/).check()
    await save()
    await button('+ Bonus').press('Enter')
    await button('Developer Bonus').press('Enter')
    await basics('2021', '50', 5)
    await save()
    const start = await read()
    const ledger = async (name: 'loans' | 'sales') => {
      const response = await page.request.get('/api/' + name)
      await expect(response).toBeOK()
      return await response.json()
    }
    const originalLoans = await ledger('loans')
    const originalSales = await ledger('sales')
    expect(originalLoans).toEqual([expect.objectContaining({ grant_year: 2022, grant_type: 'Purchase', amount: 400, due_date: '2040-12-31' })])
    expect(originalSales).toEqual([expect.objectContaining({ loan_id: originalLoans[0].id, is_generated: true, date: '2040-12-31', shares: 40, price_per_share: 10 })])
    await page.getByLabel('Filter grants').fill('2022 purchase')
    await expect(button('Loan and sale details')).toBeVisible()
    await button('Loan and sale details').press('Enter')
    await expect(page.getByText(/(Repayment|Payoff) sale/)).toBeVisible()
    await audit()
    await button('Edit').press('Enter')
    page.once('dialog', d => d.accept())
    await button('Delete grant').press('Enter')
    await expect(page.getByRole('alert')).toContainText('Remove or reassign')
    expect(await read()).toEqual(start)
    expect(await ledger('loans')).toEqual(originalLoans)
    expect(await ledger('sales')).toEqual(originalSales)
    await button('Cancel').press('Enter')
    expect(start).toHaveLength(4)
    expect(start).toEqual(expect.arrayContaining([
      expect.objectContaining({ year: 2022, type: 'Purchase', shares: 100, price: 10 }),
      expect.objectContaining({ year: 2022, type: 'Catch-Up', shares: 20, price: 0 }),
      expect.objectContaining({ year: 2023, type: 'Bonus', shares: 100, price: 0, election_83b: true }),
      expect.objectContaining({ year: 2021, type: 'Developer Bonus Shares', shares: 50, price: 0 }),
    ]))
    await page.getByLabel('Filter grants').fill('2023 bonus')
    await expect(button('Edit')).toHaveCount(1)
    await button('Edit').press('Enter')
    const original = start.find((g: { type: string }) => g.type === 'Bonus')
    await fill('Shares', '110')
    await fill('Vesting date 2', '2025-02-01')
    await fill('Shares on vesting date 3', '43')
    // Invalid schedule: a rejected save must leave the stored values untouched.
    await fill('Shares on vesting date 3', '42')
    await button('Save').press('Enter')
    await expect(page.getByRole('alert')).toContainText('110')
    expect(await read()).toEqual(start)
    await fill('Shares on vesting date 3', '43')
    await fill('Vesting date 2', '2023-09-30')
    await button('Save').press('Enter')
    await expect(page.getByRole('alert')).toContainText('same day')
    expect(await read()).toEqual(start)
    await fill('Vesting date 2', '2025-02-01')
    await page.route(`**/api/grants/${original.id}`, route => route.fulfill({ status: 503, json: { detail: 'Fictional edit rejection' } }), { times: 1 })
    await button('Save').press('Enter')
    await expect(page.getByRole('alert')).toContainText('Fictional edit rejection')
    expect(await read()).toEqual(start)
    await audit()
    await page.getByRole('heading', { name: 'Edit Grant' }).locator('xpath=../..').screenshot({ path: info.outputPath(`grant-edit-retry-${theme}-${size}.png`), style: 'header,[aria-label="Mobile navigation"]{visibility:hidden!important}' })
    await save()
    const edited = (await read()).find((g: { id: number }) => g.id === original.id)
    expect(edited).toEqual(expect.objectContaining({ shares: 110, vesting: [
      { date: '2023-09-30', shares: 34 },
      { date: '2025-02-01', shares: 33 },
      { date: '2025-09-30', shares: 43 },
    ] }))
    expect(edited.version).toBeGreaterThan(original.version)
    const events = await page.request.get('/api/events')
    await expect(events).toBeOK()
    const vests = (await events.json()).filter((e: { event_type: string, grant_year: number, grant_type: string }) =>
      e.event_type === 'Vesting' && e.grant_year === 2023 && e.grant_type === 'Bonus')
    expect(vests.map((e: { date: string, vested_shares: number, income: number, election_83b: boolean }) =>
      [e.date, e.vested_shares, e.income, e.election_83b])).toEqual([
      ['2023-09-30', 34, 0, true], ['2025-02-01', 33, 0, true], ['2025-09-30', 43, 0, true],
    ])
    await page.getByLabel('Filter grants').fill('2023 bonus')
    await button('Edit').press('Enter')
    await fill('Vesting date 2', '2024-12-15')
    const update = await page.request.put(`/api/grants/${edited.id}`, { data: { version: edited.version, vesting: [
      { date: '2023-09-30', shares: 34 }, { date: '2024-11-15', shares: 33 }, { date: '2025-09-30', shares: 43 },
    ] } })
    await expect(update).toBeOK()
    const latest = await update.json()
    await button('Save').press('Enter')
    await expect(page.getByText(/This record was changed on another device/)).toBeVisible()
    expect(await page.getByLabel('Vesting date 2', { exact: true }).inputValue()).toBe('2024-12-15')
    expect((await read()).find((g: { id: number }) => g.id === latest.id)).toEqual(latest)
    await audit()
    await button('Reload latest').press('Enter')
    await expect(button('+ Purchase')).toBeVisible()
    await page.getByLabel('Filter grants').fill('2023 bonus')
    await button('Edit').press('Enter')
    await expect(page.getByLabel('Vesting date 2', { exact: true })).toHaveValue('2024-11-15')
    await button('Cancel').press('Enter')
    await page.getByLabel('Filter grants').fill('')
    await page.getByLabel('Sort grants').selectOption('Smallest first')
    await expect(button('Edit')).toHaveCount(4)
    const rows = page.locator(size === 'desktop' ? '.record-list tbody tr' : '.record-list > div')
    await expect(rows.first().getByText('Catch-Up', { exact: true })).toBeVisible()
    await page.getByLabel('Filter grants').fill('no matching grant')
    await expect(button('Edit')).toHaveCount(0)
  })
}
