import { test, expect } from '@playwright/test'
import { loginAs } from './helpers'
import AxeBuilder from '@axe-core/playwright'

for (const theme of ['light', 'dark'] as const) {
  for (const device of ['mobile', 'desktop'] as const) {
    test(`anonymous demo ${theme} ${device}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: theme })
      await page.setViewportSize(
        device === 'mobile'
          ? { width: 375, height: 812 }
          : { width: 1280, height: 900 }
      )
      const mutations: string[] = []
      const publicEvents: unknown[] = []
      page.on('request', (r) => {
        if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/product-usage/public') {
          publicEvents.push(r.postDataJSON())
          return
        }
        if (
          r.method() !== 'GET' &&
          r.url().includes('/api/') &&
          !r.url().includes('/api/demo/')
        )
          mutations.push(r.url())
      })
      await page.goto('/login')
      expect((await new AxeBuilder({page}).analyze()).violations.filter(v => v.impact === 'critical' || v.impact === 'serious')).toEqual([])
      await page
        .getByRole('link', { name: 'Try the demo' })
        .click()
      await expect(
        page.getByText('Estimated cash if leaving', { exact: false })
      ).toBeVisible()
      await expect(page.getByText('Loading fictional profile…')).toHaveCount(0)
      await expect(
        page.getByRole('button', { name: /Established/ })
      ).toHaveAttribute('aria-pressed', 'true')
      const overflow = () =>
        page.evaluate(
          () => document.documentElement.scrollWidth > window.innerWidth
        )
      expect(await overflow()).toBe(false)
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
      await page.screenshot({
        path: `../screenshots/demo-overview-${theme}-${device}.png`,
        fullPage: true
      })
      await page.getByRole('button', { name: 'Sale what-if' }).click()
      await page.getByLabel('Shares to sell').fill('100')
      await page.getByRole('button', { name: 'Estimate sale' }).click()
      await expect(page.getByLabel('Sale estimate')).toBeVisible()
      await page.screenshot({
        path: `../screenshots/demo-sale-${theme}-${device}.png`,
        fullPage: true
      })
      await page.getByRole('button', { name: 'Events', exact: true }).click()
      await expect(
        page.getByRole('heading', { name: 'Fictional stock timeline' })
      ).toBeVisible()
      expect(await overflow()).toBe(false)
      await page.getByRole('button', { name: /Planning an exit/ }).click()
      await expect(page.getByText('Loading fictional profile…')).toHaveCount(0)
      await page
        .getByRole('button', { name: 'Retirement', exact: true })
        .click()
      const spending = page.getByLabel('Annual spending ($)')
      await expect(spending).toHaveValue('90000')
      await expect(page.getByText('$90,000 per year', { exact: true })).toBeVisible()
      await page.getByRole('button', { name: 'Run simulation' }).click()
      await expect(page.getByLabel('Retirement results')).toBeVisible({
        timeout: 25000
      })
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
      expect(await overflow()).toBe(false)
      await page.screenshot({
        path: `../screenshots/demo-retirement-${theme}-${device}.png`,
        fullPage: true
      })
      await page.getByRole('button', { name: 'Reset demo' }).click()
      await expect(
        page.getByRole('button', { name: /Established/ })
      ).toHaveAttribute('aria-pressed', 'true')
      await expect(
        page.getByText('Estimated cash if leaving', { exact: false })
      ).toBeVisible()
      await page.getByRole('button', { name: /Early career/ }).click()
      await expect(page.getByText('Loading fictional profile…')).toHaveCount(0)
      await expect(
        page.getByText('Estimated cash if leaving', { exact: false })
      ).toBeVisible()
      const storageBefore = await page.evaluate(() => ({
        session: Object.keys(sessionStorage),
        local: Object.keys(localStorage)
      }))
      expect(storageBefore.session.some((k) => /trial|draft/i.test(k))).toBe(
        false
      )
      expect(mutations).toEqual([])
      expect(publicEvents).toEqual([{ event: 'demo_opened' }, { event: 'demo_explored' }])
      await page.getByRole('link', { name: /Use my own files/ }).click()
      await expect(page).toHaveURL(/\/try$/)
      await expect.poll(() => publicEvents).toEqual([
        { event: 'demo_opened' },
        { event: 'demo_explored' },
        { event: 'demo_import_clicked' },
        { event: 'preview_load' },
      ])
      expect(mutations).toEqual([])
    })
  }
}

test('demo recovers from busy response', async ({ page }) => {
  await page.route('**/api/demo/preview', (route) =>
    route.fulfill({
      status: 503,
      json: { detail: 'Demo calculations are busy; please retry shortly' }
    })
  )
  await page.goto('/demo')
  await expect(page.getByRole('alert')).toContainText('busy')
  await page.unroute('**/api/demo/preview')
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(
    page.getByText('Estimated cash if leaving', { exact: false })
  ).toBeVisible()
})


test('early career can quote every vested share', async ({ page }) => {
  await page.goto('/demo')
  await expect(page.getByText('Loading fictional profile…')).toHaveCount(0)
  await page.getByRole('button', { name: /Early career/ }).click()
  await expect(page.getByText('Loading fictional profile…')).toHaveCount(0)
  const response = await page.request.post('/api/demo/preview', { data: { profile: 'early' } })
  const data = await response.json()
  const vested = data.dashboard.held_vested_shares
  expect(vested).toBeGreaterThan(0)
  expect(vested).toBeLessThan(data.dashboard.cards.unvested_shares)
  await page.getByRole('button', { name: 'Sale what-if' }).click()
  await expect(page.getByLabel('Shares to sell')).toHaveAttribute('max', String(vested))
  await page.getByLabel('Shares to sell').fill(String(vested))
  await page.getByRole('button', { name: 'Estimate sale' }).click()
  await expect(page.getByLabel('Sale estimate')).toBeVisible()
})

const API_BASE = process.env.E2E_API_URL ?? process.env.E2E_BASE_URL ?? 'http://localhost:5173'

test('demo exits by the brand link to an own account with nothing carried over', async ({ page }) => {
  const email = `demo-exit-${Date.now()}@e2e.test`
  await page.goto('/demo')
  await expect(page.getByText('Loading fictional profile…')).toHaveCount(0)
  await page.getByRole('button', { name: /Early career/ }).click()
  await expect(page.getByText('Estimated cash if leaving', { exact: false })).toBeVisible()
  // The brand link is the demo's sign-in door.
  await page.getByRole('link', { name: 'Epic Stocks Unofficial' }).click()
  await expect(page).toHaveURL(/\/login$/)
  // Complete the sign-in (harness door); the sign-in page's
  // authenticated branch sends the browser home on its own.
  const login = await page.request.post(`${API_BASE}/api/auth/test-login`, {
    data: { email, name: 'Demo Exit' },
  })
  expect(login.ok()).toBeTruthy()
  await page.reload()
  await expect(page).toHaveURL(/\/$/)
  // The account is brand new and untouched by the demo session:
  // every persisted group is empty — grants, prices, loans and
  // sales — and no saved-outcome banner leaked from the demo.
  for (const group of ['grants', 'prices', 'loans', 'sales']) {
    const rows = await page.request.get(`${API_BASE}/api/${group}`)
    expect(await rows.json(), group).toEqual([])
  }
  const me = await page.request.get(`${API_BASE}/api/me`)
  expect((await me.json() as { email: string }).email).toBe(email)
  await expect(page.getByText('Your import is saved.')).toHaveCount(0)
})

test('a signed-in user can look at the demo and come back to their own numbers', async ({ page }) => {
  const email = `demo-return-${Date.now()}@e2e.test`
  await loginAs(page, email, 'Demo Return')
  const grant = await page.request.post(`${API_BASE}/api/grants`, {
    data: {
      year: 2024, type: 'Purchase', shares: 1000, price: 10,
      exercise_date: '2024-12-31', vest_start: '2025-09-30', periods: 5,
    },
  })
  expect(grant.ok(), `grant → ${grant.status()}`).toBeTruthy()
  const price = await page.request.post(`${API_BASE}/api/prices`, {
    data: { effective_date: '2024-01-01', price: 10 },
  })
  expect(price.ok(), `price → ${price.status()}`).toBeTruthy()
  // Snapshot every persisted group and the account identity before
  // the demo visit, so the return leg proves nothing moved.
  async function snapshot() {
    const groups: Record<string, unknown> = {}
    for (const group of ['grants', 'prices', 'loans', 'sales']) {
      const rows = await page.request.get(`${API_BASE}/api/${group}`)
      groups[group] = (await rows.json() as Record<string, unknown>[]).map(row => {
        const { id, version, ...rest } = row
        void id; void version
        return rest
      })
    }
    const me = await page.request.get(`${API_BASE}/api/me`)
    groups.account = (await me.json() as { id: number }).id
    return groups
  }
  const before = await snapshot()
  expect(before.grants as unknown[]).toHaveLength(1)
  expect(before.prices as unknown[]).toHaveLength(1)
  // The demo route is public: a signed-in user can open it, explore,
  // and leave by the brand link — which lands back on their own
  // dashboard through the sign-in page's authenticated branch.
  await page.goto('/demo')
  await expect(page.getByText('Loading fictional profile…')).toHaveCount(0)
  await page.getByRole('button', { name: 'Sale what-if' }).click()
  await page.getByLabel('Shares to sell').fill('100')
  await page.getByRole('button', { name: 'Estimate sale' }).click()
  await expect(page.getByLabel('Sale estimate')).toBeVisible()
  await page.getByRole('link', { name: 'Epic Stocks Unofficial' }).click()
  await expect(page).toHaveURL(/\/$/)
  await expect(page.getByRole('heading', { name: 'Your stock at a glance' })).toBeVisible({ timeout: 15_000 })
  // The returned account is the original one, with every group —
  // the seeded grant's values included — exactly as it was: the
  // demo session wrote nothing into it.
  expect(await snapshot()).toEqual(before)
})
