import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { loginAs, navigateTo, resetUserData } from './helpers'

for (const theme of ['light', 'dark'] as const) for (const size of ['mobile', 'desktop'] as const) {
  test(`saved manual sale lot shortfall — ${theme} / ${size}`, async ({ page }, info) => {
    test.setTimeout(60_000)
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
    await loginAs(page, `manual-shortfall-${theme}-${size}-${info.retry}@e2e.test`)
    await resetUserData(page)
    if (size === 'desktop') await page.setViewportSize({ width: 1280, height: 900 })

    await expect(await page.request.post('/api/grants', { data: {
      year: 2022, type: 'Purchase', shares: 100, price: 5, vest_start: '2022-01-01',
      periods: 1, exercise_date: '2022-01-01', dp_shares: 0, election_83b: true,
    } })).toBeOK()
    const manual = await page.request.post('/api/sales', { data: {
      date: '2026-06-01', shares: 40, price_per_share: 10,
      lot_overrides: [{ vest_date: '2022-01-01', grant_year: 2022, grant_type: 'Purchase', basis_price: 5, shares: 40 }],
    } })
    await expect(manual).toBeOK()
    const { id } = await manual.json()
    const tax = async () => (await page.request.get(`/api/sales/${id}/tax`)).json()

    await navigateTo(page, 'Sales')
    await expect(page.locator('html')).toHaveCSS('color-scheme', theme)
    const row = size === 'desktop'
      ? page.getByRole('row').filter({ hasText: 'Jun 1, 2026' })
      : page.locator('.record-list > div').filter({ hasText: 'Jun 1, 2026' })
    const toggle = row.getByRole('button', { name: /tax breakdown/ })
    const breakdown = page.getByRole('region', { name: 'Estimated Tax Breakdown' })
    const openBreakdown = async () => {
      await expect(toggle).toHaveAttribute('aria-expanded', 'false')
      await toggle.focus()
      await expect(toggle).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(toggle).toHaveAttribute('aria-expanded', 'true')
      await expect(toggle).toBeFocused()
      await expect(breakdown).toBeVisible()
    }
    const check = async () => expect((await new AxeBuilder({ page }).include('main')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])

    // The saved selection is valid until an earlier sale consumes 80 of the 100 shares.
    expect(await tax()).toMatchObject({ manual_lot_shortfall: 0, unvested_shares: 0, lt_shares: 40 })
    await openBreakdown()
    await expect(breakdown.getByRole('alert')).toHaveCount(0)
    await check()
    await page.keyboard.press('Space')
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')

    await expect(await page.request.post('/api/sales', { data: {
      date: '2026-01-01', shares: 80, price_per_share: 10, lot_selection_method: 'fifo',
    } })).toBeOK()
    expect(await tax()).toMatchObject({ manual_lot_shortfall: 20, unvested_shares: 20, lt_shares: 20 })
    await page.reload()
    await openBreakdown()
    const warning = breakdown.getByRole('alert')
    await expect(warning).toContainText('20 shares from the manually selected lots are no longer available')
    await expect(warning).toContainText('The estimate treats their sale proceeds as ordinary income.')
    await expect(breakdown.getByText(/may not yet be vested/)).toHaveCount(0)
    await expect(breakdown.getByText('Estimated total tax')).toBeVisible()
    await check()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await breakdown.evaluate(element => element.scrollIntoView({ block: 'center' }))
    await breakdown.screenshot({
      path: info.outputPath(`sale-sizing-manual-shortfall-${theme}-${size}.png`),
      style: '[aria-label="Mobile navigation"]{visibility:hidden!important}',
    })
    await page.keyboard.press('Space')
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(toggle).toBeFocused()
    await expect(breakdown).toBeHidden()
  })
}
