import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { compensationHost } from './compensation-card-fixture'

for (const theme of ['light', 'dark'] as const) {
  test(`compensation identifies the fictional account after recalculation in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 })
    const card = await compensationHost(page, theme, true)
    const notice = card.getByRole('note')
    await expect(notice).toHaveText('Fictional test account · established · fixture v2')
    const offer = card.getByRole('spinbutton', { name: 'Annual offer ($)' })
    await offer.fill('230000')
    await offer.press('Tab')
    const calculate = card.getByRole('button', { name: 'Recalculate' })
    await expect(calculate).toBeFocused()
    await calculate.press('Enter')
    await expect(card.getByText('Offer is $10,000 above this year’s pretax equivalent.')).toBeVisible()
    await expect(notice).toBeVisible()
    const audit = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
    expect(audit.violations).toEqual([])
  })
}

test('compensation without fictional account metadata hides the notice', async ({ page }) => {
  const card = await compensationHost(page, 'light')
  await expect(card.getByRole('region', { name: 'Compensation results' })).toBeVisible()
  await expect(card.getByRole('note')).toHaveCount(0)
})
