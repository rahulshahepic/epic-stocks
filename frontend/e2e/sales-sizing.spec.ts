import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { loginAs, navigateTo, resetUserData } from './helpers'

for (const theme of ['light', 'dark'] as const) for (const size of ['mobile', 'desktop'] as const) {
  test(`sale sizing, anniversary and saved tax agree — ${theme} / ${size}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
    await loginAs(page, `sale-sizing-${theme}-${size}-${info.retry}@e2e.test`)
    await resetUserData(page)
    await expect(await page.request.put('/api/tax-settings', { data: { lot_selection_method: 'epic_lifo', lt_holding_days: 365 } })).toBeOK()
    for (const [year, price, date] of [[2022, 5, '2022-01-01'], [2025, 20, '2025-03-01']]) {
      await expect(await page.request.post('/api/grants', { data: { year, type: 'Purchase', shares: 100, price, vest_start: date, periods: 1, exercise_date: date, dp_shares: 0, election_83b: true } })).toBeOK()
    }
    if (size === 'desktop') await page.setViewportSize({ width: 1280, height: 900 })
    await navigateTo(page, 'Sales')
    for (const [date, lot, basis, tax] of [['2026-03-01', '2022 Purchase', 5, 27.70], ['2026-03-02', '2025 Purchase', 20, 23.33]] as const) {
      await page.getByRole('button', { name: '+ Sale' }).click()
      await page.getByLabel('Sale Date').fill(date)
      await page.getByRole('button', { name: '# Shares' }).click()
      await page.getByLabel('Shares to sell', { exact: true }).fill('1')
      await page.getByLabel('Price per Share').fill('100')
      const allocation = page.getByRole('row', { name: new RegExp(lot) })
      await expect(allocation.getByRole('cell', { name: 'Long-term', exact: true })).toBeVisible()
      await expect(allocation).toContainText(`$${basis.toFixed(2)}`)
      await expect(page.getByText('Est. tax', { exact: true }).locator('..')).toContainText(`$${tax.toFixed(2)}`)
      await expect(page.getByText('Net cash', { exact: true }).locator('..')).toContainText(`$${(100-tax).toFixed(2)}`)
      if (date.endsWith('02')) {
        // Includes the real post-save result and its navigation links.
        await expect(page.getByRole('link', { name: 'See updated position →' })).toBeVisible()
        expect((await new AxeBuilder({ page }).include('main').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
        if (size === 'mobile') await page.getByRole('status').filter({ hasText: 'Sale saved.' }).screenshot({ path: info.outputPath(`sale-outcome-${theme}-mobile.png`) })
        await page.getByRole('button', { name: 'Dismiss saved result' }).click()
        await expect(page.getByRole('link', { name: 'See updated position →' })).toHaveCount(0)
      }
      if (date.endsWith('02') && size === 'mobile') await page.getByRole('main').screenshot({ path: info.outputPath(`sale-sizing-${theme}-mobile.png`), style: '.sticky,[aria-label="Mobile navigation"]{visibility:hidden!important}' })
      const saleResponse = page.waitForResponse(response => response.url().endsWith('/api/sales') && response.request().method() === 'POST')
      await page.getByRole('button', { name: 'Record sale' }).click()
      expect((await saleResponse).ok()).toBe(true)
      const saleList = await page.request.get('/api/sales')
      await expect(saleList).toBeOK()
      const saved = (await saleList.json()).find((s: { date: string }) => s.date === date)
      expect(saved).toEqual(expect.objectContaining({ shares: 1, price_per_share: 100 }))
      const savedTax = await (await page.request.get(`/api/sales/${saved.id}/tax`)).json()
      expect(savedTax).toEqual(expect.objectContaining({ estimated_tax: tax, cost_basis: basis, lt_shares: 1, st_shares: 0 }))
      await expect(page.getByRole('region', { name: 'Estimated Tax Breakdown' }).filter({ hasText: `$${tax.toFixed(2)}` })).toBeVisible()
    }
  })
}

for (const theme of ['light', 'dark'] as const) test(`sale target grosses up ordinary tax when there are no vested lots — ${theme}`, async ({ page }, info) => {
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
  await loginAs(page, `sale-target-${theme}-${info.retry}@e2e.test`)
  await resetUserData(page)
  await navigateTo(page, 'Sales')
  await page.getByRole('button', { name: '+ Sale' }).click()
  await page.getByLabel('Sale Date').fill('2031-01-01')
  await page.getByLabel('Price per Share').fill('100')
  await page.getByLabel('Target net cash (post-tax)').fill('100000')
  await expect(page.getByText('Shares needed', { exact: true }).locator('..')).toContainText('1,807')
  await expect(page.getByText('Est. tax', { exact: true }).locator('..')).toContainText('$80,682.55')
  await expect(page.getByText('Net cash', { exact: true }).locator('..')).toContainText('$100,017.45')
  await expect(page.getByText('No vested shares at this date')).toBeVisible()
  expect((await new AxeBuilder({ page }).include('main').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
  await page.getByRole('main').screenshot({ path: info.outputPath(`sale-target-${theme}-mobile.png`), style: '.sticky,[aria-label="Mobile navigation"]{visibility:hidden!important}' })
})
