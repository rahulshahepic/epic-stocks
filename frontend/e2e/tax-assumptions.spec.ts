import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { loginAs } from './helpers'

for (const theme of ['light', 'dark'] as const) {
  for (const size of ['mobile', 'desktop'] as const) {
    test(`tax assumptions require confirmation and persist only intended fields — ${theme} / ${size}`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await loginAs(page, `tax-confirm-${theme}-${size}-${info.retry}@e2e.test`)
      if (size === 'desktop') await page.setViewportSize({ width: 1280, height: 900 })
      const read = async () => (await (await page.request.get('/api/tax-settings')).json())
      const before = await read()
      await page.goto('/settings#tax')
      const section = page.locator('#tax')
      await section.getByRole('button', { name: 'Edit', exact: true }).click()
      const rate = section.getByLabel('Federal income rate (%)')
      await rate.fill('33.5')
      await section.getByRole('checkbox', { name: /Estimate investment interest deduction/ }).check()
      await section.getByRole('combobox', { name: 'Investment interest method', exact: true }).selectOption('cash')
      const save = section.getByRole('button', { name: 'Save', exact: true })
      await save.focus()
      await save.press('Enter')
      await expect(section.getByRole('status')).toContainText('Review these changes')
      expect(await read()).toEqual(before)
      // Changing a field invalidates the old confirmation.
      await rate.fill('34')
      await expect(section.getByRole('button', { name: 'Confirm and save assumptions' })).toHaveCount(0)
      await save.press('Enter')
      const audit = await new AxeBuilder({ page }).include('#tax')
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
      expect(audit.violations).toEqual([])
      if (size === 'mobile') await section.screenshot({ path: info.outputPath(`tax-confirm-${theme}.png`), style: '.sticky,[aria-label="Mobile navigation"]{visibility:hidden!important}' })
      await section.getByRole('button', { name: 'Confirm and save assumptions' }).press('Enter')
      await expect(section.getByText('34.00%', { exact: true })).toBeVisible()
      expect(await read()).toEqual({
        ...before, federal_income_rate: 0.34, deduct_investment_interest: true, investment_interest_method: 'cash',
      })
      await page.reload()
      await expect(section.getByText('34.00%', { exact: true })).toBeVisible()
      await expect(section.getByText('Cash', { exact: true })).toBeVisible()
    })
  }
}
