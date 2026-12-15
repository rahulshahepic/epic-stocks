import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { loginAs, resetUserData } from './helpers'

for (const theme of ['light', 'dark'] as const) {
  for (const size of ['mobile', 'desktop'] as const) {
    test(`compensation pay entries persist and affect results — ${theme} / ${size}`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await loginAs(page, `comp-pay-${theme}-${size}-${info.retry}@e2e.test`)
      await resetUserData(page)
      await expect(await page.request.put('/api/retirement/comp-entries', { data: { entries: [] } })).toBeOK()
      for (const [date, price] of [['2024-12-31', 100], ['2025-12-31', 120]]) {
        await expect(await page.request.post('/api/prices', {
          data: { effective_date: date, price, is_estimate: false },
        })).toBeOK()
      }
      if (size === 'desktop') await page.setViewportSize({ width: 1280, height: 900 })
      await page.goto('/comp-calculator')
      await page.getByRole('tab', { name: /^Pay/ }).click()
      const editor = page.getByRole('button', { name: /Salary & bonus/ })
      await editor.focus()
      await editor.press('Enter')
      await expect(editor).toHaveAttribute('aria-expanded', 'true')
      await page.getByRole('button', { name: '+ Add salary change' }).press('Enter')
      const effectiveDate = page.getByLabel('Effective date', { exact: true })
      await expect(effectiveDate).toBeFocused()
      await effectiveDate.fill('2025-01-01')
      await page.getByLabel('Annual salary').fill('120000')
      await page.getByRole('button', { name: 'Add', exact: true }).click()
      await page.getByRole('button', { name: '+ Add bonus' }).click()
      await page.getByLabel('Date', { exact: true }).fill('2025-12-01')
      await page.getByLabel('Amount', { exact: true }).fill('5000')
      await page.getByLabel('Note (optional)').fill('Fictional bonus')
      await page.getByRole('button', { name: 'Add', exact: true }).click()
      const savedEntries = async () => (await (await page.request.get('/api/retirement/comp-entries')).json()).entries
      await expect.poll(savedEntries).toEqual([
        expect.objectContaining({ type: 'salary', effective_date: '2025-01-01', amount: 120000 }),
        expect.objectContaining({ type: 'bonus', date: '2025-12-01', amount: 5000, note: 'Fictional bonus' }),
      ])
      await page.reload()
      await page.getByRole('button', { name: /Salary & bonus/ }).click()
      await expect(page.getByText('$120,000/yr', { exact: true })).toBeVisible()
      await expect(page.getByText('· Fictional bonus', { exact: true })).toBeVisible()
      const audit = await new AxeBuilder({ page })
        .include('main').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
      expect(audit.violations).toEqual([])
      if (size === 'mobile') await page.screenshot({ path: info.outputPath(`compensation-pay-${theme}.png`), fullPage: true, style: '[aria-label="Mobile navigation"]{visibility:hidden!important}' })
      await page.getByRole('tab', { name: /^Results/ }).click()
      await page.getByRole('combobox', { name: /^Year/ }).selectOption('2025')
      await page.getByRole('button', { name: 'Incl. salary', exact: true }).click()
      await expect(page.getByRole('region', { name: 'Selected year compensation' })).toContainText('$125,000')
      await page.getByRole('tab', { name: /^Pay/ }).click()
      await page.getByRole('button', { name: 'Edit', exact: true }).last().click()
      await page.getByLabel('Amount', { exact: true }).fill('7000')
      await page.getByRole('button', { name: 'Save', exact: true }).click()
      await expect.poll(savedEntries).toEqual([
        expect.objectContaining({ type: 'salary', amount: 120000 }),
        expect.objectContaining({ type: 'bonus', amount: 7000 }),
      ])
      await page.getByRole('button', { name: 'Delete', exact: true }).last().click()
      await expect.poll(savedEntries).toEqual([expect.objectContaining({ type: 'salary', amount: 120000 })])
      await page.getByRole('tab', { name: /^Results/ }).click()
      await expect(page.getByRole('region', { name: 'Selected year compensation' })).toContainText('$120,000')
    })
  }
}
