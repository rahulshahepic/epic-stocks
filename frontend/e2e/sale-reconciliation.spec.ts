import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { loginAs, navigateTo, resetUserData } from './helpers'

for (const theme of ['light', 'dark'] as const) for (const size of ['mobile', 'desktop'] as const) {
  test(`recorded sale reconciles — ${theme} / ${size}`, async ({ page }, info) => {
    test.setTimeout(60_000)
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
    await loginAs(page, `sale-lots-${theme}-${size}-${info.retry}@e2e.test`)
    await resetUserData(page)
    if (size === 'desktop') await page.setViewportSize({ width: 1280, height: 900 })
    const defaults = async (method: string) => expect(await page.request.put('/api/tax-settings', {
      data: { lot_selection_method: method, lt_holding_days: 365 },
    })).toBeOK()
    await defaults('fifo')
    for (const [year, price] of [[2022, 5], [2025, 20]]) {
      const date = `${year}-01-01`
      await expect(await page.request.post('/api/grants', { data: { year, type: 'Purchase', shares: 100, price,
        vest_start: date, periods: 1, exercise_date: date, dp_shares: 0, election_83b: true } })).toBeOK()
    }
    await navigateTo(page, 'Sales')
    const check = async () => expect((await new AxeBuilder({ page }).include('main')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
    const capture = async (name: string) => page.getByRole('main').screenshot({
      path: info.outputPath(`sale-sizing-${name}-${theme}-${size}.png`),
      style: '.sticky,[aria-label="Mobile navigation"]{visibility:hidden!important}',
    })
    await page.getByRole('button', { name: '+ Sale' }).click()
    await page.getByLabel('Sale Date').fill('2025-08-01')
    await page.getByLabel('Price per Share').fill('100')
    await page.getByLabel('Target net cash').fill('200')
    const method = page.getByLabel('Which shares to sell first')
    const tax = page.getByText('Est. tax', { exact: true }).locator('..')
    await expect(tax).toContainText('$83.11')
    await method.selectOption('lifo')
    await expect(tax).toContainText('$155.04')
    await page.getByRole('button', { name: '# Shares' }).click()
    await page.getByLabel('Shares to sell', { exact: true }).fill('1')
    await method.selectOption('epic_lifo')
    await expect(tax).toContainText('$27.70')
    await method.selectOption('manual_tranche')
    const old = page.getByRole('spinbutton', { name: /2022 Purchase/ })
    await old.focus()
    await expect(old).toBeFocused()
    await old.fill('0')
    await expect(page.getByRole('alert').filter({ hasText: /allocate/i })).toBeVisible()
    await page.keyboard.press('Tab')
    const recent = page.getByRole('spinbutton', { name: /2025 Purchase/ })
    await expect(recent).toBeFocused()
    await recent.fill('1')
    await expect(tax).toContainText('$38.76')
    const actual = page.getByLabel(/Actual tax paid/)
    await actual.fill('-1')
    const record = page.getByRole('button', { name: 'Record sale' })
    await expect(record).toBeDisabled()
    await check()
    await actual.fill('0')
    await expect(page.getByText('Net cash', { exact: true }).locator('..')).toContainText('$100.00')
    await check()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await capture('manual')
    await record.focus()
    await page.keyboard.press('Enter')
    const readback = async (paid: number | null, net: number) => {
      const [row] = await (await page.request.get('/api/sales')).json()
      expect(row.actual_tax_paid).toBe(paid)
      const result = await (await page.request.get(`/api/sales/${row.id}/tax`)).json()
      expect(result).toMatchObject({ cost_basis: 20, estimated_tax: 38.76, net_proceeds: net })
    }
    const card = page.getByRole('region', { name: 'Estimated Tax Breakdown' })
    await expect(card).toContainText('Actual tax paid')
    await readback(0, 100)
    await capture('recorded')
    await check()
    for (const [input, paid, net] of [['12', 12, 88], ['', null, 61.24]] as const) {
      await page.reload({ waitUntil: 'networkidle' })
      await page.getByRole('button', { name: 'Edit sale' }).first().click()
      await expect(recent).toHaveValue('1')
      await expect(old).toHaveValue('0')
      await actual.fill(input)
      await expect(page.getByText('Net cash', { exact: true }).locator('..')).toContainText('$' + net.toFixed(2))
      await page.getByRole('button', { name: 'Save', exact: true }).click()
      await expect(card).toBeVisible()
      await readback(paid, net)
    }
  })
}
