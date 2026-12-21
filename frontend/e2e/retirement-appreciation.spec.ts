import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs } from './helpers'

const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:5173'
const WCAG_21 = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']

for (const theme of ['light', 'dark'] as const) {
  test(`hypothetical Epic appreciation is accessible on mobile in ${theme} mode`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: theme })
    await loginAs(page, `appreciation-${info.testId}-${info.retry}@example.test`)
    const api = `${BASE}/api`
    const year = new Date().getFullYear()
    const retirementDate = `${year + 4}-01-01`
    expect((await page.request.post(`${api}/prices`, {
      data: { effective_date: `${year}-01-01`, price: 100, is_estimate: false },
    })).ok()).toBe(true)
    expect((await page.request.post(`${api}/grants`, {
      data: { year: 2020, type: 'Purchase', shares: 100_000, price: 10,
        vest_start: '2021-03-01', periods: 5, exercise_date: '2020-12-31' },
    })).ok()).toBe(true)
    expect((await page.request.put(`${api}/retirement/params`, { data: { params: {
      retirementDate, epicExitMode: 'auto', paths: 100, seed: 1729, currentAge: 45,
      endAge: 85, defaultSpend: 160, minSpend: 100,
    } } })).ok()).toBe(true)
    await page.goto(`${BASE}/retirement`)
    await page.getByRole('button', { name: /Simulate.*retirements/ }).click()

    const audit = async (section: string) => {
      const result = await new AxeBuilder({ page }).include(section).withTags(WCAG_21).analyze()
      expect(result.violations).toEqual([])
    }
    const summary = page.getByText('Compare with hypothetical Epic appreciation', { exact: true })
    const form = page.getByRole('form', { name: 'Hypothetical Epic appreciation' })
    const date = form.getByLabel('Comparison retirement date')
    const rate = form.getByRole('spinbutton', { name: 'Annual Epic appreciation (%)' })
    const submit = form.getByRole('button', { name: 'Run comparison' })
    await expect(summary).toBeVisible()
    await expect(form).toBeHidden()
    await audit('#retirement-appreciation')

    await summary.focus()
    await page.keyboard.press('Enter')
    await expect(form).toBeVisible()
    await page.keyboard.press('Tab')
    await expect(date).toBeFocused()
    await expect(date).toHaveCSS('outline-style', 'solid')
    // Chromium can stop on individual segments of a native date input.
    for (let i = 0; i < 5 && await date.evaluate(el => el === document.activeElement); i++) {
      await page.keyboard.press('Tab')
    }
    await expect(rate).toBeFocused()
    await page.keyboard.type('25')
    await page.keyboard.press('Tab')
    await expect(submit).toBeFocused()
    await audit('#retirement-appreciation')

    await date.fill(`${year - 1}-01-01`)
    await submit.press('Enter')
    const error = page.locator('#retirement-comparison-error')
    await expect(error).toHaveRole('alert')
    await expect(error).toContainText('requires an exit from today through 2100')
    await audit('#retirement-comparison-error')

    await date.fill(retirementDate)
    await submit.press('Enter')
    await expect(page.getByRole('status').filter({ hasText: 'Retirement comparison ready.' })).toBeAttached()
    await expect(error).toBeEmpty()
    const comparison = page.getByRole('table', { name: 'Comparison of retirement dates' })
    await expect(comparison.getByRole('rowheader', { name: 'Epic cash in retirement plan' })).toBeVisible()
    await audit('#retirement-comparison')
    const prices = page.getByText('Scenario share prices', { exact: true })
    await prices.focus()
    await page.keyboard.press('Space')
    await expect(page.getByText(/244\.14 projected/)).toBeVisible()
    await audit('#retirement-comparison')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375)
  })
}
