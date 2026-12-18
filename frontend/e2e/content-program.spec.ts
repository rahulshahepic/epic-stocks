import { test, expect, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs, navigateTo, resetUserData } from './helpers'

const tags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']
const settingsEndpoint = '/api/content/grant-program-settings'
const rateEndpoint = '/api/content/loan-rates'
const apiContent = async (page: Page) => {
  const r = await page.request.get('/api/content')
  expect(r.ok()).toBeTruthy()
  return r.json()
}
const axe = async (page: Page) => {
  expect((await new AxeBuilder({ page }).withTags(tags).analyze()).violations).toEqual([])
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    await page.evaluate(() => document.documentElement.clientWidth),
  )
}

for (const theme of ['light', 'dark'] as const) {
  for (const size of ['mobile', 'desktop'] as const) {
    test(`remaining content editors and downstream purchase — ${theme} ${size}`, async ({ page, browser }, info) => {
      test.setTimeout(120_000)
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await loginAs(page, 'admin@e2e.test', 'Admin')
      if (size === 'desktop') await page.setViewportSize({ width: 1280, height: 900 })
      const originalContent = await apiContent(page)
      const originalSettings = originalContent.grant_program_settings
      const year = 2070 + (theme === 'dark' ? 4 : 0) + (size === 'desktop' ? 2 : 0) + info.retry
      let rateId: number | undefined
      const context = await browser.newContext({
        viewport: size === 'desktop' ? { width: 1280, height: 900 } : { width: 375, height: 812 },
        colorScheme: theme, reducedMotion: 'reduce',
      })
      const buyer = await context.newPage()
      // loginAs waits on mobile navigation; sign in on the default mobile viewport first.
      if (size === 'desktop') await buyer.setViewportSize({ width: 375, height: 812 })
      await loginAs(buyer, `content-buyer-${year}@e2e.test`, 'Fictional Buyer')
      await resetUserData(buyer)
      if (size === 'desktop') await buyer.setViewportSize({ width: 1280, height: 900 })
      try {
        await page.goto('/content#rates')
        const tax = page.getByRole('button', { name: 'Tax', exact: true })
        await tax.focus()
        await page.keyboard.press('Enter')
        const add = page.getByRole('button', { name: /Add rate/ })
        await add.focus()
        await page.keyboard.press('Enter')
        const dialog = page.getByRole('dialog')
        await expect(dialog).toBeFocused()
        await dialog.getByLabel('Grant type').selectOption('Free')
        await dialog.getByLabel('Year').fill(String(year))
        await dialog.getByLabel('Rate (%)').fill('-1')
        await dialog.getByRole('button', { name: 'Save', exact: true }).click()
        await expect(dialog.getByRole('alert')).toContainText('negative')
        await axe(page)
        await dialog.getByLabel('Rate (%)').fill('2.5')
        const [created] = await Promise.all([
          page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(rateEndpoint)),
          dialog.getByRole('button', { name: 'Save', exact: true }).click(),
        ])
        expect(created.status()).toBe(201)
        rateId = (await created.json()).id
        await expect(dialog).toBeHidden()
        await expect(add).toBeFocused()
        expect((await apiContent(page)).loan_rates.tax.Free[String(year)]).toBe(0.025)

        // A real duplicate is refused, the unsaved values are retained, and
        // Escape restores focus without changing the previously saved rate.
        await page.keyboard.press('Enter')
        await expect(dialog).toBeFocused()
        await dialog.getByLabel('Grant type').selectOption('Free')
        await dialog.getByLabel('Year').fill(String(year))
        await dialog.getByLabel('Rate (%)').fill('3.5')
        const [duplicate] = await Promise.all([
          page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(rateEndpoint)),
          dialog.getByRole('button', { name: 'Save', exact: true }).click(),
        ])
        expect(duplicate.status()).toBe(409)
        await expect(dialog.getByRole('alert')).toContainText('already exists')
        await expect(dialog.getByLabel('Rate (%)')).toHaveValue('3.5')
        await axe(page)
        if (size === 'mobile') await page.screenshot({ path: info.outputPath(`content-tax-duplicate-${theme}.png`), fullPage: true })
        await page.keyboard.press('Escape')
        await expect(dialog).toBeHidden()
        await expect(add).toBeFocused()
        expect((await apiContent(page)).loan_rates.tax.Free[String(year)]).toBe(0.025)
        const editor = page.getByRole('button', { name: `Edit ${year} tax rate for Free` })
        await editor.click()
        await dialog.getByLabel('Rate (%)').fill('3.5')
        await dialog.getByRole('button', { name: 'Save', exact: true }).click()
        await expect(dialog).toBeHidden()
        await expect(editor).toBeFocused()
        expect((await apiContent(page)).loan_rates.tax.Free[String(year)]).toBeCloseTo(0.035)

        // Test cancellation + delete after the saved update, not a mocked request.
        await editor.click()
        page.once('dialog', d => d.dismiss())
        await dialog.getByRole('button', { name: 'Delete' }).click()
        await expect(dialog).toBeVisible()
        page.once('dialog', d => d.accept())
        await dialog.getByRole('button', { name: 'Delete' }).click()
        await expect(dialog).toBeHidden()
        expect((await apiContent(page)).loan_rates_all.some((r: { id: number }) => r.id === rateId)).toBe(false)
        rateId = undefined

        // Settings use percentage units in the form, fractions in persisted content.
        await page.goto('/content#settings')
        const federal = page.getByLabel('Federal tax fallback (%)')
        const state = page.getByLabel('State tax fallback (%)')
        const pct = page.getByLabel('Min DP (% of purchase)')
        const cap = page.getByLabel('Min DP cap ($)')
        const save = page.getByRole('button', { name: 'Save settings' })
        await expect(federal).toBeVisible()
        await axe(page)
        await federal.fill('')
        await state.fill('101')
        await pct.fill('5')
        await cap.fill('-1')
        await save.focus()
        await page.keyboard.press('Enter')
        await expect(federal).toBeFocused()
        await expect(federal).toHaveAccessibleDescription('Enter a percentage from 0 to 100.')
        await expect(cap).toHaveAccessibleDescription('Enter a non-negative dollar amount.')
        await axe(page)
        expect((await apiContent(page)).grant_program_settings).toEqual(originalSettings)
        await federal.fill('22')
        await state.fill('5')
        await cap.fill('150')
        await page.getByLabel(/Flexible loan-payoff methods/).check()
        // Deliberately rejected transport request, followed by the real save.
        await page.route(`**${settingsEndpoint}`, route => route.fulfill({ status: 503, json: { detail: 'Fictional retry required' } }), { times: 1 })
        await save.click()
        await expect(page.getByRole('alert')).toContainText('Fictional retry required')
        await expect(pct).toHaveValue('5')
        await expect(cap).toHaveValue('150')
        await axe(page)
        expect((await apiContent(page)).grant_program_settings).toEqual(originalSettings)
        await save.click()
        await expect(page.getByRole('status')).toContainText('Program settings saved')
        const desired = { ...originalSettings, tax_fallback_federal: 0.22, tax_fallback_state: 0.05,
          dp_min_percent: 0.05, dp_min_cap: 150, flexible_payoff_enabled: true }
        expect((await apiContent(page)).grant_program_settings).toEqual(desired)
        await page.reload()
        await expect(pct).toHaveValue('5')
        await expect(cap).toHaveValue('150')
        await axe(page)
        if (size === 'mobile') await page.screenshot({ path: info.outputPath(`content-program-saved-${theme}.png`), fullPage: true })

        // Independent ordinary account sees the saved policy and actually
        // creates a grant/loan using it. $1,000 * 5% = $50, below $150 cap.
        // $950 is permitted now; the old hard-coded 10% UI clipped it to $900.
        const [loaded] = await Promise.all([
          buyer.waitForResponse(r => r.url().endsWith('/api/content') && r.ok()),
          buyer.goto('/grants'),
        ])
        expect((await loaded.json()).grant_program_settings).toEqual(desired)
        await buyer.getByRole('button', { name: '+ Purchase' }).click()
        await buyer.getByLabel('Year', { exact: true }).fill(String(year))
        await buyer.getByLabel('Shares', { exact: true }).fill('100')
        await buyer.getByLabel('Price per share at grant', { exact: true }).fill('10')
        await buyer.getByLabel('Vest Start').fill(`${year + 1}-01-01`)
        await buyer.getByLabel('Vest Periods').fill('4')
        await buyer.getByLabel('Exercise Date').fill(`${year}-01-01`)
        const amount = buyer.getByLabel('Loan Amount')
        await amount.fill('951')
        await expect(amount).toHaveValue('950')
        await buyer.getByLabel('Interest Rate (%)').fill('2.5')
        await buyer.getByLabel('Due Date').fill(`${year + 4}-01-01`)
        await buyer.getByLabel('Loan Number').fill('FICTIONAL-13')
        await buyer.getByLabel('Sell shares to repay this loan').uncheck()
        await axe(buyer)
        const [purchase] = await Promise.all([
          buyer.waitForResponse(r => r.url().endsWith('/api/flows/new-purchase')),
          buyer.getByRole('button', { name: 'Save', exact: true }).click(),
        ])
        expect(purchase.status()).toBe(201)
        await expect(buyer.getByText('1 grants')).toBeVisible()
        const records = await (await buyer.request.get('/api/grants')).json()
        const loans = await (await buyer.request.get('/api/loans')).json()
        expect(records).toHaveLength(1)
        expect(records[0]).toMatchObject({ year, shares: 100, price: 10, periods: 4 })
        expect(loans).toHaveLength(1)
        expect(loans[0]).toMatchObject({ grant_year: year, amount: 950, interest_rate: 0.025, loan_number: 'FICTIONAL-13' })
        await navigateTo(buyer, 'Loans')
        await expect(buyer.getByText('1 loans')).toBeVisible()
        await axe(buyer)
        if (size === 'mobile') await buyer.screenshot({ path: info.outputPath(`content-downstream-loan-${theme}.png`), fullPage: true })
      } finally {
        // No test runs against shared staging/production. The global-content
        // project is chained after all other projects, and restores the complete
        // writable program settings before the next case even after a failure.
        try {
          if (rateId != null) expect((await page.request.delete(`${rateEndpoint}/${rateId}`)).status()).toBe(204)
          const r = await page.request.put(settingsEndpoint, { data: originalSettings })
          expect(r.ok()).toBeTruthy()
          expect((await apiContent(page)).grant_program_settings).toEqual(originalSettings)
        } finally {
          await resetUserData(buyer)
          await context.close()
        }
      }
    })
  }
}
