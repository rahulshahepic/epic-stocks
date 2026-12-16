import {test, expect} from '@playwright/test'
import {loginAs, navigateTo, resetUserData} from './helpers'

test('backdated estimate stays tentative until announced, without another increase', async ({page}) => {
  await loginAs(page, `price-announcements-${test.info().testId}@test.com`, 'Price Announcements')
  await resetUserData(page)
  await navigateTo(page, 'Prices')
  await page.getByRole('button', {name: '+ Price', exact: true}).click()
  await page.getByLabel('Applicable Date').fill('2020-01-01')
  await page.getByLabel('Price per Share').fill('110')
  await page.getByLabel('Tentative estimate').check()
  await expect(page.getByLabel('Expected Announcement Date')).toHaveValue('2020-03-01')
  await page.getByRole('button', {name: 'Save', exact: true}).click()
  await expect(page.getByText('1 price entry (1 estimated)')).toBeVisible()
  await expect(page.getByText('Announcement expected 2020-03-01')).toBeVisible()
  await page.getByRole('button', {name: 'Edit', exact: true}).click()
  await page.getByLabel('Tentative estimate').uncheck()
  await page.getByLabel('Actual Announcement Date').fill('2020-02-27')
  await page.getByLabel('Price per Share').fill('112')
  await page.getByRole('button', {name: 'Save', exact: true}).click()
  await expect(page.getByText('1 price entry', {exact: true})).toBeVisible()
  await expect(page.getByText('Announced 2020-02-27')).toBeVisible()
  await expect(page.getByText('$112.00')).toBeVisible()
  await expect(page.getByText('Jan 1, 2020', {exact: true})).toBeVisible()
})

test('announced-price link focuses the price form after it loads', async ({ page }) => {
  await loginAs(page, 'announced-price-anchor@example.test')
  await page.goto('/prices#announced-price')
  await expect(page.getByRole('region', { name: 'Record announced price' })).toBeFocused()
})

test('correcting an announced price date replaces only the matching estimate', async ({page}) => {
  await loginAs(page, 'correct-price-date@example.test')
  await resetUserData(page)
  await navigateTo(page, 'Prices')
  for (const row of [
    {date: '2024-01-02', amount: '120', tentative: false},
    {date: '2024-01-01', amount: '110', tentative: true},
  ]) {
    await page.getByRole('button', {name: '+ Price', exact: true}).click()
    await page.getByLabel('Applicable Date').fill(row.date)
    await page.getByLabel('Price per Share').fill(row.amount)
    await page.getByLabel('Tentative estimate').setChecked(row.tentative)
    if (!row.tentative) await page.getByLabel('Actual Announcement Date').fill('2024-02-28')
    await page.getByRole('button', {name: 'Save', exact: true}).click()
    await expect(page.getByText('$' + row.amount + '.00', {exact: true})).toBeVisible()
  }
  await page.getByRole('row').filter({hasText: '$120.00'}).getByRole('button', {name: 'Edit'}).click()
  await page.getByLabel('Applicable Date').fill('2024-01-01')
  await page.getByRole('button', {name: 'Save', exact: true}).click()
  await expect(page.getByText('1 price entry', {exact: true})).toBeVisible()
  await page.reload()
  const saved = page.getByRole('row').filter({hasText: '$120.00'})
  await expect(saved).toContainText('Jan 1, 2024')
  await expect(saved).toContainText('Announced 2024-02-28')
  await expect(page.getByText('$110.00')).toHaveCount(0)
})
