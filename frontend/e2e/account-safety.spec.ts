import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs } from './helpers'

const tags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']
const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:5173'
for (const theme of ['light', 'dark'] as const) {
  for (const size of ['mobile', 'desktop'] as const) {
    test(`isolated account reset, all-device logout and deletion — ${theme} ${size}`, async ({ page, browser }, info) => {
      test.setTimeout(60_000)
      const email = `account-safety-${theme}-${size}-${info.retry}@e2e.test`
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await loginAs(page, email)
      if (size === 'desktop') await page.setViewportSize({ width: 1280, height: 900 })
      const otherCtx = await browser.newContext({ baseURL, viewport: { width: 375, height: 812 } })
      const secondCtx = await browser.newContext({ baseURL, viewport: { width: 375, height: 812 } })
      try {
        const other = await otherCtx.newPage(), second = await secondCtx.newPage()
        await loginAs(other, `other-${email}`)
        await loginAs(second, email)
        const record = { year: 2023, type: 'Purchase', shares: 1000, price: 20, exercise_date: '2023-01-01', vest_start: '2023-12-31', periods: 2, dp_shares: 0, election_83b: true }
        await expect(await page.request.post('/api/grants', { data: record })).toBeOK()
        await expect(await other.request.post('/api/grants', { data: { ...record, shares: 2000 } })).toBeOK()
        const count = async (p: typeof page) => (await (await p.request.get('/api/grants')).json()).length
        await page.goto('/settings#account')
        await page.getByRole('button', { name: 'Reset All Data' }).click()
        await page.getByRole('button', { name: 'Cancel', exact: true }).click()
        expect(await count(page)).toBe(1)
        await page.getByRole('button', { name: 'Reset All Data' }).click()
        await page.route('**/api/me/reset', route => route.fulfill({ status: 503, json: { detail: 'Fictional outage' } }), { times: 1 })
        await page.getByRole('button', { name: 'Yes, delete all my data' }).click()
        await expect(page.getByRole('alert')).toContainText('Could not reset your data')
        expect(await count(page)).toBe(1)
        expect((await new AxeBuilder({ page }).withTags(tags).analyze()).violations).toEqual([])
        await page.getByRole('button', { name: 'Yes, delete all my data' }).click()
        await expect(page.getByRole('button', { name: 'Reset All Data' })).toBeVisible()
        expect(await count(page)).toBe(0)
        expect(await count(other)).toBe(1)
        await page.getByRole('button', { name: 'Sign Out Everywhere' }).click()
        await page.getByRole('button', { name: 'Cancel', exact: true }).click()
        await expect(await second.request.get('/api/me')).toBeOK()
        await page.getByRole('button', { name: 'Sign Out Everywhere' }).click()
        await page.route('**/api/auth/logout-everywhere', route => route.fulfill({ status: 503, json: { detail: 'Fictional outage' } }), { times: 1 })
        await page.getByRole('button', { name: 'Yes, sign out all devices' }).click()
        await expect(page.getByRole('alert')).toContainText('Could not sign out all devices')
        await expect(await second.request.get('/api/me')).toBeOK()
        await page.getByRole('button', { name: 'Yes, sign out all devices' }).click()
        await expect(page).toHaveURL(/\/login/, { timeout: 15_000 })
        expect((await second.request.get('/api/me')).status()).toBe(401)
        await expect(await other.request.get('/api/me')).toBeOK()
        // New sessions after a real logout can be used to test deletion.
        if (size === 'desktop') await page.setViewportSize({ width: 375, height: 812 })
        await loginAs(page, email)
        await loginAs(second, email)
        if (size === 'desktop') await page.setViewportSize({ width: 1280, height: 900 })
        await page.goto('/settings#account')
        await page.getByRole('button', { name: 'Delete Account', exact: true }).click()
        await page.getByRole('button', { name: 'Cancel', exact: true }).click()
        await expect(await page.request.get('/api/me')).toBeOK()
        await page.getByRole('button', { name: 'Delete Account', exact: true }).click()
        await page.route('**/api/me', route => route.fulfill({ status: 503, json: { detail: 'Fictional outage' } }), { times: 1 })
        await page.getByRole('button', { name: 'Yes, delete my account' }).click()
        await expect(page.getByRole('alert')).toContainText('Could not delete your account')
        expect((await new AxeBuilder({ page }).withTags(tags).analyze()).violations).toEqual([])
        if (size === 'mobile') await page.screenshot({ path: info.outputPath(`account-delete-retry-${theme}.png`), fullPage: true })
        await page.getByRole('button', { name: 'Yes, delete my account' }).click()
        await expect(page).toHaveURL(/\/login/, { timeout: 15_000 })
        expect((await second.request.get('/api/me')).status()).toBe(401)
        await expect(await other.request.get('/api/me')).toBeOK()
        expect(await count(other)).toBe(1)
      } finally { await otherCtx.close(); await secondCtx.close() }
    })
  }
}

test('account erasure completes its local cleanup even when the follow-up sign-out fails', async ({ page }, info) => {
  test.setTimeout(60_000)
  const email = `account-erasure-logout-fails-${info.retry}@e2e.test`
  await loginAs(page, email)
  await page.goto('/settings#account')
  // The deletion itself will succeed; the follow-up sign-out
  // request fails. Erasure is already committed at that point, so
  // the local cleanup must follow it, not the failed request.
  await page.route('**/api/auth/logout', route =>
    route.fulfill({ status: 503, json: { detail: 'Fictional outage' } }))
  await page.getByRole('button', { name: 'Delete Account', exact: true }).click()
  await page.getByRole('button', { name: 'Yes, delete my account' }).click()
  await expect(page).toHaveURL(/\/login/, { timeout: 15_000 })
  expect((await page.request.get('/api/me')).status()).toBe(401)
})
