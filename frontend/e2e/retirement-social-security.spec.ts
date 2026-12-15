import { expect, test } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs } from './helpers'

test.use({ timezoneId: 'America/Chicago' })

for (const theme of ['light', 'dark'] as const) {
  for (const size of ['mobile', 'desktop'] as const) test(`Social Security uses both birth dates on ${size} in ${theme}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: theme })
    await loginAs(page, `social-security-${info.testId}-${info.retry}@example.test`)
    expect((await page.request.patch('/api/me/profile', { data: { date_of_birth: '1957-06-15' } })).ok()).toBe(true)
    expect((await page.request.put('/api/retirement/params', { data: { params: {
      retirementDate: '2032-01-02', epicExit: 1, epicExitMode: 'manual', endAge: 90, paths: 100,
      includeSpouse: true, spouseDOB: '1960-01-01', claimAge: 67, spouseClaimAge: 67,
      ssMonthly: 1000, spouseSsMonthly: 1000,
    } } })).ok()).toBe(true)
    if (size === 'desktop') await page.setViewportSize({ width: 1280, height: 900 })
    await page.goto('/retirement')
    await page.getByRole('button', { name: 'Edit plan assumptions' }).click()
    await page.getByRole('tab', { name: 'Advanced assumptions' }).click()
    const link = page.getByRole('link', { name: 'Social Security', exact: true })
    await link.focus()
    await page.keyboard.press('Enter')
    await expect(page.getByText('Use the monthly amount shown at your full retirement age in "my Social Security".')).toBeVisible()
    await expect(page.getByText(/Claiming at 67 → you get/)).toContainText('104.0%')
    await expect(page.getByText(/Claiming at 67 → spouse gets/)).toContainText('101.3%')
    const claimAge = page.getByRole('slider', { name: 'When you claim' })
    await claimAge.focus()
    await expect(claimAge).toBeFocused()
    await claimAge.press('ArrowRight')
    await expect(page.getByText(/Claiming at 68 → you get/)).toContainText('112.0%')
    await expect.poll(async () => (await (await page.request.get('/api/retirement/params')).json()).params.claimAge).toBe(68)
    await page.reload()
    await page.getByRole('button', { name: 'Edit plan assumptions' }).click()
    await page.getByRole('tab', { name: 'Advanced assumptions' }).click()
    await page.getByRole('link', { name: 'Social Security', exact: true }).click()
    await expect(page.getByRole('slider', { name: 'When you claim' })).toHaveValue('68')
    await expect(page.getByText(/Claiming at 68 → you get/)).toContainText('112.0%')
    const audit = await new AxeBuilder({ page }).include('#retirement-social-security')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
    expect(audit.violations).toEqual([])
    await page.locator('#retirement-social-security')
      .screenshot({ path: info.outputPath(`retirement-social-security-${theme}-${size}.png`), style: '.sticky,[aria-label="Mobile navigation"]{visibility:hidden!important}' })
  })
}
