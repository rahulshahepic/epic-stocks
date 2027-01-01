/**
 * E2E test for the no-account trial preview (/try).
 *
 * Uploads Epic's own synthetic fixture files with no login at all, and checks
 * the computed timeline renders in the browser. Then checks that choosing to
 * save routes to /login with the computed data stashed for signup to pick up.
 */
import { test, expect } from '@playwright/test'
import { loginAs } from './helpers'
import AxeBuilder from '@axe-core/playwright'

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']
import * as path from 'path'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CSV_PATH = path.resolve(__dirname, '../../test_data/epic_share_summary.csv')
const PDF_PATH = path.resolve(__dirname, '../../test_data/epic_loan_statement.pdf')
const XLSX_PATH = path.resolve(__dirname, '../../test_data/fixture.xlsx')
const API_BASE = process.env.E2E_API_URL ?? process.env.E2E_BASE_URL ?? 'http://localhost:5173'

test.describe('No-account trial (/try)', () => {
  test('reads Epic files and computes a timeline with no sign-in at all', async ({ page }) => {
    await page.goto('/try')

    // No account exists, and none is required to get here.
    await expect(page.getByText('No account needed')).toBeVisible()
    expect(await page.context().cookies()).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ name: 'auth_hint' })])
    )

    await page.locator('#trial-csv').setInputFiles(CSV_PATH)
    await page.locator('#trial-pdf').setInputFiles(PDF_PATH)
    await page.getByRole('button', { name: 'See my numbers' }).click()

    // A dashboard a person recognizes, not a file dump.
    await expect(page.getByText('Stock value before loans and taxes · as of', { exact: false })).toBeVisible({ timeout: 20_000 })
    await expect(page.getByText('Preview · nothing saved')).toBeVisible()
    await expect(page.getByText('Vested shares', { exact: true })).toBeVisible()
    await expect(page.getByText('Loan balance', { exact: true })).toBeVisible()

    // The Events tab holds the full computed timeline.
    await page.getByRole('button', { name: 'Events' }).click()
    await expect(page.getByText('computed events', { exact: false })).toBeVisible()
    await expect(page.getByRole('table')).toBeVisible()

    // Still nobody logged in — the preview itself never required it.
    expect(await page.context().cookies()).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ name: 'auth_hint' })])
    )
  })

  test('saving the preview stashes the computed data and sends you to sign in', async ({ page }) => {
    await page.goto('/try')
    await page.locator('#trial-csv').setInputFiles(CSV_PATH)
    await page.locator('#trial-pdf').setInputFiles(PDF_PATH)
    await page.getByRole('button', { name: 'See my numbers' }).click()

    await expect(page.getByRole('button', { name: 'Save & sign up' })).toBeVisible({ timeout: 20_000 })
    await page.getByRole('button', { name: 'Save & sign up' }).click()

    await expect(page).toHaveURL(/\/login$/)
    const stashed = await page.evaluate(() => sessionStorage.getItem('trial_draft'))
    expect(stashed).not.toBeNull()
    const payload = JSON.parse(stashed as string)
    expect(payload.grants).toHaveLength(8)
    expect(payload.prices).toHaveLength(3)
  })

  test('the as-of date control moves the whole position', async ({ page }) => {
    await page.goto('/try')
    await page.locator('#trial-csv').setInputFiles(CSV_PATH)
    await page.locator('#trial-pdf').setInputFiles(PDF_PATH)
    await page.getByRole('button', { name: 'See my numbers' }).click()
    await expect(page.getByText('Stock value before loans and taxes · as of', { exact: false })).toBeVisible({ timeout: 20_000 })

    const shares = page.getByText('Vested shares', { exact: true }).locator('..')
    const atToday = await shares.textContent()

    // The fixture's schedule runs years past today, so the last event must differ.
    await page.getByRole('button', { name: 'Last event' }).click()
    await expect.poll(async () => shares.textContent()).not.toBe(atToday)
  })

  test('the login page offers the trial as a lower-commitment path in, and back again', async ({ page }) => {
    await page.goto('/login')
    await page.getByRole('link', { name: 'Import my files' }).click()
    await expect(page).toHaveURL(/\/try$/)
    await page.getByRole('link', { name: 'Sign in' }).click()
    await expect(page).toHaveURL(/\/login$/)
  })
})

test.describe('No-account trial — sign-in carryover edges', () => {
  async function stashFromPreview(page: import('@playwright/test').Page) {
    await page.goto('/try')
    await page.locator('#trial-csv').setInputFiles(CSV_PATH)
    await page.locator('#trial-pdf').setInputFiles(PDF_PATH)
    await page.getByRole('button', { name: 'See my numbers' }).click()
    await expect(page.getByRole('button', { name: 'Save & sign up' })).toBeVisible({ timeout: 20_000 })
    await page.getByRole('button', { name: 'Save & sign up' }).click()
    await expect(page).toHaveURL(/\/login$/)
  }

  test('a canceled sign-in keeps the preview waiting on this device', async ({ page }) => {
    await stashFromPreview(page)
    await expect(page.getByRole('heading', { name: 'Sign in to save your numbers' })).toBeVisible()
    await page.getByRole('link', { name: 'Back to my preview' }).click()
    await expect(page).toHaveURL(/\/try$/)
    // The cached preview is restored with no re-upload, and the draft
    // is still stashed for a later sign-in.
    await expect(page.getByRole('button', { name: 'Save & sign up' })).toBeVisible({ timeout: 20_000 })
    await expect(page.getByText('Preview · nothing saved')).toBeVisible()
    expect(await page.evaluate(() => sessionStorage.getItem('trial_draft'))).not.toBeNull()
  })

  test('an expired preview is announced on the sign-in page and the stash is cleared', async ({ page }) => {
    await stashFromPreview(page)
    await page.evaluate(() => sessionStorage.setItem('trial_saved_at', String(Date.now() - 31 * 60_000)))
    await page.reload()
    await expect(page.getByText('Your preview expired after 30 minutes.')).toBeVisible()
    expect(await page.evaluate(() => sessionStorage.getItem('trial_draft'))).toBeNull()
  })
})

test.describe('No-account trial — the signed-out journey completing', () => {
  test('a signed-out preview is saved into the new account at sign-in', async ({ browser }) => {
    // Service workers blocked so the callback stub cannot be bypassed.
    const context = await browser.newContext({ serviceWorkers: 'block' })
    const page = await context.newPage()
    try {
      const email = `journey-${Date.now()}@e2e.test`
      // Build the preview signed out and stash it from the Save button.
      await page.goto('/try')
      await page.locator('#trial-csv').setInputFiles(CSV_PATH)
      await page.locator('#trial-pdf').setInputFiles(PDF_PATH)
      await page.getByRole('button', { name: 'See my numbers' }).click()
      await expect(page.getByRole('button', { name: 'Save & sign up' })).toBeVisible({ timeout: 20_000 })
      await page.getByRole('button', { name: 'Save & sign up' }).click()
      await expect(page).toHaveURL(/\/login$/)
      await expect(page.getByRole('heading', { name: 'Sign in to save your numbers' })).toBeVisible()

      // Replace only the external identity leg, exactly as the
      // invitation flow does — but the fulfilled exchange carries the
      // account_id the real endpoint returns (rework 9/10), which is
      // what lets the callback bind and save the unbound stash. The
      // session itself is a real test-login session on this context.
      await page.route('**/api/auth/providers', route => route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify([{ name: 'fixture', label: 'Fixture' }]),
      }))
      await page.route('**/api/auth/login?*', route => {
        const state = new URL(route.request().url()).searchParams.get('state')
        return route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ authorization_url: `/auth/callback?code=fixture&state=${state}` }),
        })
      })
      await page.route('**/api/auth/callback', async route => {
        const login = await context.request.post(`${API_BASE}/api/auth/test-login`, {
          data: { email, name: 'Journey User' },
        })
        expect(login.ok()).toBeTruthy()
        const me = await context.request.get(`${API_BASE}/api/me`)
        const { id } = await me.json() as { id: number }
        await route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ ok: true, account_id: id }),
        })
      })
      await page.reload()
      await expect(page.getByRole('heading', { name: 'Sign in to save your numbers' })).toBeVisible()
      await page.getByRole('button', { name: 'Sign in with Fixture' }).click()

      // The callback bound the stash to the exchanged account and
      // saved it: the dashboard announces the saved outcome, the
      // records are in the account, and the stash is consumed.
      await expect(page).toHaveURL(/\/$/)
      await expect(page.getByText('Your import is saved.')).toBeVisible({ timeout: 20_000 })
      // The whole synthetic scenario landed — not just a banner:
      // 8 grants, all 9 loans and 3 prices from the fixture pair,
      // with representative values, plus the payoff sales the loans
      // generate. Dropping any group fails here.
      async function persisted() {
        const grants = (await (await page.request.get(`${API_BASE}/api/grants`)).json()) as
          { year: number; type: string; shares: number }[]
        const loans = (await (await page.request.get(`${API_BASE}/api/loans`)).json()) as
          { id: number; number?: string; loan_number?: string; amount: number }[]
        const prices = (await (await page.request.get(`${API_BASE}/api/prices`)).json()) as
          { effective_date: string; price: number }[]
        const sales = (await (await page.request.get(`${API_BASE}/api/sales`)).json()) as
          { is_generated: boolean; loan_id: number | null; shares: number }[]
        const loanNumber = new Map(loans.map(l => [l.id, String(l.number ?? l.loan_number)]))
        return {
          grants: grants.map(g => [g.year, g.type, g.shares]).sort(),
          loans: loans.map(l => [String(l.number ?? l.loan_number), l.amount]).sort(),
          prices: prices.map(pr => [pr.effective_date, pr.price]).sort(),
          sales: sales.filter(x => x.is_generated)
            .map(x => [loanNumber.get(x.loan_id ?? -1), x.shares]).sort(),
        }
      }
      const landed = await persisted()
      expect(landed.grants).toEqual([
        [2020, 'Catch-Up', 20000], [2020, 'Purchase', 100000], [2021, 'Bonus', 8000],
        [2021, 'Purchase', 200000], [2022, 'Bonus', 5000], [2022, 'Purchase', 300000],
        [2023, 'Bonus', 6000], [2023, 'Free', 40000],
      ])
      expect(landed.loans).toEqual([
        ['100001', 500000], ['100002', 5000], ['100003', 30000], ['100004', 10000],
        ['100005', 1200000], ['100006', 18000], ['100007', 2000000], ['100008', 7000],
        ['100009', 25000],
      ])
      expect(landed.prices).toEqual([
        ['2020-01-01', 10], ['2021-01-01', 12], ['2022-01-01', 15],
      ])
      expect(landed.sales).toEqual([
        ['100001', 41007], ['100002', 370], ['100003', 2334], ['100004', 667],
        ['100005', 96702], ['100006', 1275], ['100007', 172935], ['100008', 627],
        ['100009', 2397],
      ])
      expect(await page.evaluate(() => sessionStorage.getItem('trial_draft'))).toBeNull()
      // A revisit does not replay the carryover: the stash is
      // consumed and every group is unchanged.
      await page.reload()
      await expect(page.getByRole('navigation', { name: 'Mobile navigation' })).toBeVisible({ timeout: 15_000 })
      expect(await persisted()).toEqual(landed)
    } finally {
      await context.close()
    }
  })
})

test.describe('Signed-in trial carryover', () => {
  async function preview(page: import('@playwright/test').Page) {
    await page.goto('/try')
    await page.locator('#trial-csv').setInputFiles(CSV_PATH)
    await page.locator('#trial-pdf').setInputFiles(PDF_PATH)
    await page.getByRole('button', { name: 'See my numbers' }).click()
    await expect(page.getByRole('button', { name: 'Save & sign up' })).toBeVisible({ timeout: 20_000 })
  }

  async function grantCount(page: import('@playwright/test').Page): Promise<number> {
    const resp = await page.request.get(`${API_BASE}/api/grants`)
    expect(resp.ok()).toBeTruthy()
    return (await resp.json() as unknown[]).length
  }

  test('a signed-in save lands the preview in the account, read back over the API', async ({ page }) => {
    await loginAs(page, 'carry@e2e.test', 'Carry User')
    await preview(page)
    await page.getByRole('button', { name: 'Save & sign up' }).click()
    await expect(page).toHaveURL(/\/$|\/#/)
    expect(await grantCount(page)).toBe(8)
    const prices = await page.request.get(`${API_BASE}/api/prices`)
    expect((await prices.json() as unknown[]).length).toBe(3)
    // The stash is cleared only because the save landed.
    expect(await page.evaluate(() => sessionStorage.getItem('trial_draft'))).toBeNull()
  })

  test('a failed signed-in save keeps the draft, and the dashboard retry lands it exactly once', async ({ browser }, info) => {
    // Service workers blocked so the failure stub cannot be bypassed.
    const context = await browser.newContext({ serviceWorkers: 'block' })
    const page = await context.newPage()
    const email = `carry-retry-${info.retry}@e2e.test`
    try {
      await loginAs(page, email, 'Carry Retry')
      const bound = String(((await (await page.request.get('/api/me')).json()) as { id: number }).id)
      await page.route('**/api/changes/apply', route => route.fulfill({
        status: 500, contentType: 'application/json', body: '{"detail":"apply exploded"}',
      }))
      await preview(page)
      await page.getByRole('button', { name: 'Save & sign up' }).click()
      // Wait for the failure to fully land: the attempt binds the
      // retained draft to this account for dashboard recovery.
      await expect.poll(
        () => page.evaluate(() => sessionStorage.getItem('trial_carryover_account')),
        { timeout: 20_000 },
      ).toBe(bound)
      expect(await page.evaluate(() => sessionStorage.getItem('trial_draft'))).not.toBeNull()
      expect(await grantCount(page)).toBe(0)

      await page.unroute('**/api/changes/apply')
      await page.goto('/')
      await page.getByRole('button', { name: 'Retry saving my preview' }).click()
      await expect.poll(() => grantCount(page)).toBe(8)
      expect(await page.evaluate(() => sessionStorage.getItem('trial_draft'))).toBeNull()
      // No duplicate replay: a fresh dashboard visit offers nothing and
      // the count stays at one copy of the preview.
      await page.goto('/')
      await expect(page.getByRole('navigation', { name: 'Mobile navigation' })).toBeVisible({ timeout: 15_000 })
      await expect(page.getByRole('button', { name: 'Retry saving my preview' })).toHaveCount(0, { timeout: 10_000 })
      expect(await grantCount(page)).toBe(8)
    } finally {
      await context.close()
    }
  })

  test('an apply that lands but reports failure reconciles on retry, without duplicating', async ({ browser }, info) => {
    // The ambiguous case: the server applies the changes, but the
    // client is told the apply failed (the response is rewritten to a
    // 500 after the real request completes). The draft is retained as
    // failed; the explicit retry re-derives the change list against
    // the account's real state, finds everything already present, and
    // reports 'matched' instead of applying a second copy.
    const context = await browser.newContext({ serviceWorkers: 'block' })
    const page = await context.newPage()
    const email = `carry-ambig-${info.retry}@e2e.test`
    try {
      await loginAs(page, email, 'Carry Ambig')
      await page.route('**/api/changes/apply', async route => {
        const real = await route.fetch()
        await route.fulfill({ response: real, status: 500, body: '{"detail":"response lost (test)"}' })
      })
      await preview(page)
      await page.getByRole('button', { name: 'Save & sign up' }).click()
      await expect.poll(
        () => page.evaluate(() => sessionStorage.getItem('trial_carryover_failed')),
        { timeout: 20_000 },
      ).toBe('1')
      // The write DID land server-side, despite the reported failure.
      expect(await grantCount(page)).toBe(8)
      expect(await page.evaluate(() => sessionStorage.getItem('trial_draft'))).not.toBeNull()

      await page.unroute('**/api/changes/apply')
      await page.goto('/')
      await page.getByRole('button', { name: 'Retry saving my preview' }).click()
      const matched = page.getByText('Your preview already matches your saved records.')
      await expect(matched).toBeVisible({ timeout: 15_000 })
      // The matched outcome is a status like any other: it takes focus
      // when it replaces the controls and passes the axe gate.
      await expect(matched).toBeFocused()
      await matched.evaluate(el => el.setAttribute('id', 'carryover-matched-under-test'))
      const results = await new AxeBuilder({ page }).include('#carryover-matched-under-test').withTags(AXE_TAGS).analyze()
      expect(results.violations).toEqual([])
      expect(await grantCount(page)).toBe(8)
      expect(await page.evaluate(() => sessionStorage.getItem('trial_draft'))).toBeNull()
    } finally {
      await context.close()
    }
  })

  test('a renewed session does not replay a failed save; the explicit retry still lands it', async ({ browser }, info) => {
    const context = await browser.newContext({ serviceWorkers: 'block' })
    const page = await context.newPage()
    const email = `carry-noreplay-${info.retry}@e2e.test`
    try {
      await loginAs(page, email, 'Carry Noreplay')
      await page.route('**/api/changes/apply', route => route.fulfill({
        status: 500, contentType: 'application/json', body: '{"detail":"apply exploded"}',
      }))
      await preview(page)
      await page.getByRole('button', { name: 'Save & sign up' }).click()
      await expect.poll(
        () => page.evaluate(() => sessionStorage.getItem('trial_carryover_failed')),
        { timeout: 20_000 },
      ).toBe('1')
      await page.unroute('**/api/changes/apply')

      // A fresh sign-in for the SAME account (new session, same tab
      // storage) must not replay the failed draft behind the scenes:
      // nothing is applied, and the recovery is still on offer.
      await loginAs(page, email, 'Carry Noreplay')
      await page.goto('/')
      // Generous budget: on a cold dev server the dashboard chunk
      // graph can take well over 15s to transform and load.
      await expect(page.getByRole('button', { name: 'Retry saving my preview' })).toBeVisible({ timeout: 30_000 })
      expect(await grantCount(page)).toBe(0)
      await page.getByRole('button', { name: 'Retry saving my preview' }).click()
      await expect.poll(() => grantCount(page)).toBe(8)
    } finally {
      await context.close()
    }
  })

  test('repricing a failed preview keeps its owner through the signed-out detour; another account gets nothing and the owner recovers it', async ({ browser }, info) => {
    const context = await browser.newContext({ serviceWorkers: 'block' })
    const page = await context.newPage()
    const emailA = `carry-reprice-a-${info.retry}-${Date.now()}@e2e.test`
    const emailB = `carry-reprice-b-${info.retry}-${Date.now()}@e2e.test`
    try {
      await loginAs(page, emailA, 'Carry Reprice A')
      const idA = String(((await (await page.request.get('/api/me')).json()) as { id: number }).id)
      // Fail A's save at draft derivation.
      await page.route('**/api/epic-import/changes', route => route.fulfill({
        status: 500, contentType: 'application/json', body: '{"detail":"derive exploded"}',
      }))
      await preview(page)
      await page.getByRole('button', { name: 'Save & sign up' }).click()
      await expect.poll(
        () => page.evaluate(() => sessionStorage.getItem('trial_carryover_failed')),
        { timeout: 20_000 },
      ).toBe('1')
      expect(await page.evaluate(() => sessionStorage.getItem('trial_carryover_account'))).toBe(idA)
      expect(await page.evaluate(() => sessionStorage.getItem('trial_carryover_attempted'))).toBe('1')
      await page.unroute('**/api/epic-import/changes')

      // Reprice the still-open preview through its own control: the
      // draft is re-derived with an appended current-year price.
      await page.getByLabel('Current share price').fill('20')
      await page.getByRole('button', { name: 'Use this price' }).click()
      await expect(page.getByText(/Added .* as this year’s announced price/)).toBeVisible({ timeout: 20_000 })

      // Sign out in another tab (cookies gone), then press Save again
      // in the original tab: the signed-out detour re-stashes the
      // repriced draft on its way to the sign-in page.
      await context.clearCookies()
      await page.getByRole('button', { name: 'Save & sign up' }).click()
      await expect(page).toHaveURL(/\/login$/, { timeout: 20_000 })
      // The regression: ownership and both stamps survive the reprice.
      expect(await page.evaluate(() => sessionStorage.getItem('trial_carryover_account'))).toBe(idA)
      expect(await page.evaluate(() => sessionStorage.getItem('trial_carryover_attempted'))).toBe('1')
      expect(await page.evaluate(() => sessionStorage.getItem('trial_carryover_failed'))).toBe('1')
      const currentPrice = { effective_date: `${new Date().getFullYear()}-01-01`, price: 20 }
      const stashed = await page.evaluate(() => JSON.parse(sessionStorage.getItem('trial_draft')!))
      expect(stashed.prices).toContainEqual(currentPrice)

      // B signs in on this device: nothing is offered, nothing is
      // submitted, and A's copy is untouched.
      await loginAs(page, emailB, 'Carry Reprice B')
      await page.goto('/')
      await expect(page.getByRole('button', { name: 'Retry saving my preview' })).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Discard the preview' })).toHaveCount(0)
      expect(await grantCount(page)).toBe(0)
      expect(await page.evaluate(() => sessionStorage.getItem('trial_draft'))).not.toBeNull()
      expect(await page.evaluate(() => sessionStorage.getItem('trial_carryover_account'))).toBe(idA)

      // A returns and recovers the repriced preview exactly once:
      // the eight grants and all four prices, the appended one too.
      await loginAs(page, emailA, 'Carry Reprice A')
      await page.goto('/')
      await page.getByRole('button', { name: 'Retry saving my preview' }).click()
      await expect.poll(() => grantCount(page), { timeout: 20_000 }).toBe(8)
      const prices = await page.request.get(`${API_BASE}/api/prices`)
      const saved = await prices.json()
      expect(saved).toHaveLength(4)
      expect(saved).toContainEqual(expect.objectContaining(currentPrice))
      expect(await page.evaluate(() => sessionStorage.getItem('trial_draft'))).toBeNull()
    } finally {
      await context.close()
    }
  })

  test('a preview bound to one account is not offered to another account on the same tab', async ({ page }) => {
    await loginAs(page, 'owner-a@e2e.test', 'Owner A')
    const bound = String(((await (await page.request.get('/api/me')).json()) as { id: number }).id)
    await page.evaluate((bound) => {
      sessionStorage.setItem('trial_draft', JSON.stringify({ grants: [{ year: 2022, type: 'Bonus', shares: 100 }], prices: [] }))
      sessionStorage.setItem('trial_saved_at', String(Date.now()))
      sessionStorage.setItem('trial_carryover_account', bound)
    }, bound)
    await loginAs(page, 'owner-b@e2e.test', 'Owner B')
    // Positive readiness first: B's dashboard data has actually loaded,
    // so the absence assertions below are about the loaded page, not
    // about a page that has not rendered yet.
    const dashData = page.waitForResponse(r => r.url().includes('/api/dashboard') && r.ok(), { timeout: 30_000 })
    await page.goto('/')
    await dashData
    await expect(page.getByText('Connect an AI assistant')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Retry saving my preview' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Discard the preview' })).toHaveCount(0)
    expect(await grantCount(page)).toBe(0)
    // Owner A's recovery copy is untouched.
    expect(await page.evaluate(() => sessionStorage.getItem('trial_draft'))).not.toBeNull()
  })

  test('a landed manual import supersedes a retained preview', async ({ page }) => {
    await loginAs(page, 'supersede@e2e.test', 'Supersede User')
    const bound = String(((await (await page.request.get('/api/me')).json()) as { id: number }).id)
    await page.evaluate((bound) => {
      sessionStorage.setItem('trial_draft', JSON.stringify({ grants: [{ year: 2022, type: 'Bonus', shares: 100 }], prices: [] }))
      sessionStorage.setItem('trial_saved_at', String(Date.now()))
      sessionStorage.setItem('trial_carryover_account', bound)
    }, bound)
    await page.goto('/import')
    await page.locator('#import-file').setInputFiles(XLSX_PATH)
    await page.getByRole('button', { name: 'Import', exact: true }).click()
    await expect(page.getByText(/^Imported /)).toBeVisible({ timeout: 20_000 })
    expect(await page.evaluate(() => sessionStorage.getItem('trial_draft'))).toBeNull()
    expect(await page.evaluate(() => sessionStorage.getItem('trial_carryover_account'))).toBeNull()
  })

  test("a different account's manual import leaves the owner's retained preview untouched; the owner's own import clears it", async ({ page }) => {
    await loginAs(page, 'switch-a@e2e.test', 'Switch A')
    const bound = String(((await (await page.request.get('/api/me')).json()) as { id: number }).id)
    await page.evaluate((bound) => {
      sessionStorage.setItem('trial_draft', JSON.stringify({ grants: [{ year: 2022, type: 'Bonus', shares: 100 }], prices: [] }))
      sessionStorage.setItem('trial_saved_at', String(Date.now()))
      sessionStorage.setItem('trial_carryover_account', bound)
      sessionStorage.setItem('trial_carryover_attempted', '1')
    }, bound)
    // B signs in on the same browser and lands a manual import. The
    // cleanup is bound to the account that performed the write, so
    // A's retained preview — A's only copy — survives intact.
    await loginAs(page, 'switch-b@e2e.test', 'Switch B')
    await page.goto('/import')
    await page.locator('#import-file').setInputFiles(XLSX_PATH)
    await page.getByRole('button', { name: 'Import', exact: true }).click()
    await expect(page.getByText(/^Imported /)).toBeVisible({ timeout: 20_000 })
    expect(await page.evaluate(() => sessionStorage.getItem('trial_draft'))).not.toBeNull()
    expect(await page.evaluate(() => sessionStorage.getItem('trial_carryover_account'))).toBe(bound)
    // A's own landed import still supersedes it.
    await loginAs(page, 'switch-a@e2e.test', 'Switch A')
    await page.goto('/import')
    await page.locator('#import-file').setInputFiles(XLSX_PATH)
    await page.getByRole('button', { name: 'Import', exact: true }).click()
    await expect(page.getByText(/^Imported /)).toBeVisible({ timeout: 20_000 })
    expect(await page.evaluate(() => sessionStorage.getItem('trial_draft'))).toBeNull()
    expect(await page.evaluate(() => sessionStorage.getItem('trial_carryover_account'))).toBeNull()
  })

  test('a session swap between the identity check and the workbook upload refuses the import and preserves the owner preview', async ({ page }) => {
    // Two DISTINCT accounts whose addresses differ only by case.
    await loginAs(page, 'CaseSwap@e2e.test', 'Case Swap')
    const idA = String(((await (await page.request.get('/api/me')).json()) as { id: number }).id)
    await loginAs(page, 'caseswap@e2e.test', 'Case Swap Lower')
    const idB = String(((await (await page.request.get('/api/me')).json()) as { id: number }).id)
    expect(idB).not.toBe(idA)
    // The real session is the case-variant account's, but the
    // identity endpoint still answers as the first account — the
    // exact state a shared-browser tab swap leaves behind between
    // the /api/me capture and the upload dispatch. An email-based
    // binding would accept this (the addresses match once
    // lowercased); the account-ID binding must refuse it.
    await page.route('**/api/me', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ id: Number(idA), email: 'CaseSwap@e2e.test', name: 'Case Swap' }),
    }))
    await page.goto('/import')
    await page.evaluate((bound) => {
      sessionStorage.setItem('trial_draft', JSON.stringify({ grants: [{ year: 2022, type: 'Bonus', shares: 100 }], prices: [] }))
      sessionStorage.setItem('trial_saved_at', String(Date.now()))
      sessionStorage.setItem('trial_carryover_account', bound)
    }, idA)
    await page.locator('#import-file').setInputFiles(XLSX_PATH)
    await page.getByRole('button', { name: 'Import', exact: true }).click()
    // The server refuses the mismatched upload before any write:
    // the error names the account problem, the case-variant
    // account stays empty, and the owner's retained preview is
    // untouched.
    await expect(page.getByText(/prepared for a different account/)).toBeVisible({ timeout: 20_000 })
    const grants = await page.request.get('/api/grants')
    expect(await grants.json()).toHaveLength(0)
    expect(await page.evaluate(() => sessionStorage.getItem('trial_draft'))).not.toBeNull()
    expect(await page.evaluate(() => sessionStorage.getItem('trial_carryover_account'))).toBe(idA)
    await page.unroute('**/api/me')
    // Positive control: the owner itself imports with its own
    // binding established, and its retained preview is superseded.
    await loginAs(page, 'CaseSwap@e2e.test', 'Case Swap')
    await page.goto('/import')
    await page.locator('#import-file').setInputFiles(XLSX_PATH)
    await page.getByRole('button', { name: 'Import', exact: true }).click()
    await expect(page.getByText(/^Imported /)).toBeVisible({ timeout: 20_000 })
    expect(await page.evaluate(() => sessionStorage.getItem('trial_draft'))).toBeNull()
    expect(await page.evaluate(() => sessionStorage.getItem('trial_carryover_account'))).toBeNull()
  })
})

test.describe('Carryover accessibility', () => {
  async function stashFromPreview(page: import('@playwright/test').Page) {
    await page.goto('/try')
    await page.locator('#trial-csv').setInputFiles(CSV_PATH)
    await page.locator('#trial-pdf').setInputFiles(PDF_PATH)
    await page.getByRole('button', { name: 'See my numbers' }).click()
    await expect(page.getByRole('button', { name: 'Save & sign up' })).toBeVisible({ timeout: 20_000 })
    await page.getByRole('button', { name: 'Save & sign up' }).click()
    await expect(page).toHaveURL(/\/login$/)
    await expect(page.getByRole('heading', { name: 'Sign in to save your numbers' })).toBeVisible()
  }

  for (const theme of ['light', 'dark'] as const) {
    test(`the sign-in waiting state is axe-clean and keyboard-reachable — ${theme}`, async ({ browser }, info) => {
      const context = await browser.newContext({ colorScheme: theme, viewport: { width: 375, height: 812 } })
      const page = await context.newPage()
      try {
        await stashFromPreview(page)
        const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
        expect(results.violations).toEqual([])
        // Keyboard: the way back to the preview is reachable and visible.
        let focused = ''
        for (let i = 0; i < 12 && focused !== 'Back to my preview'; i++) {
          await page.keyboard.press('Tab')
          focused = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? '')
        }
        expect(focused).toBe('Back to my preview')
        await page.screenshot({ path: info.outputPath(`sign-in-waiting-${theme}.png`), fullPage: true })
      } finally {
        await context.close()
      }
    })

    test(`the expired-preview sign-in state is axe-clean — ${theme}`, async ({ browser }, info) => {
      const context = await browser.newContext({ colorScheme: theme, viewport: { width: 375, height: 812 } })
      const page = await context.newPage()
      try {
        await stashFromPreview(page)
        await page.evaluate(() => sessionStorage.setItem('trial_saved_at', String(Date.now() - 31 * 60_000)))
        await page.reload()
        await expect(page.getByText('Your preview expired after 30 minutes.')).toBeVisible()
        const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
        expect(results.violations).toEqual([])
        await page.screenshot({ path: info.outputPath(`sign-in-expired-${theme}.png`), fullPage: true })
      } finally {
        await context.close()
      }
    })

    test(`the dashboard recovery is axe-clean and keyboard-operable — ${theme}`, async ({ browser }, info) => {
      const context = await browser.newContext({ colorScheme: theme, viewport: { width: 375, height: 812 } })
      const page = await context.newPage()
      try {
        const email = `carry-a11y-${theme}@e2e.test`
        await loginAs(page, email, 'Carry A11y')
        const bound = String(((await (await page.request.get('/api/me')).json()) as { id: number }).id)
        await page.evaluate((bound) => {
          sessionStorage.setItem('trial_draft', JSON.stringify({ grants: [{ year: 2022, type: 'Bonus', shares: 100 }], prices: [] }))
          sessionStorage.setItem('trial_saved_at', String(Date.now()))
          sessionStorage.setItem('trial_carryover_account', bound)
        }, bound)
        await page.goto('/')
        const alert = page.getByRole('alert').filter({ has: page.getByRole('button', { name: 'Retry saving my preview' }) })
        await expect(alert).toBeVisible({ timeout: 15_000 })
        await alert.evaluate(el => el.setAttribute('id', 'carryover-recovery-under-test'))
        const results = await new AxeBuilder({ page }).include('#carryover-recovery-under-test').withTags(AXE_TAGS).analyze()
        expect(results.violations).toEqual([])
        await alert.screenshot({ path: info.outputPath(`dashboard-recovery-${theme}.png`) })
        // Keyboard: Tab reaches Discard and Enter activates it.
        let focused = ''
        for (let i = 0; i < 60 && focused !== 'Discard the preview'; i++) {
          await page.keyboard.press('Tab')
          focused = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? '')
        }
        expect(focused).toBe('Discard the preview')
        await page.keyboard.press('Enter')
        await expect.poll(() => page.evaluate(() => sessionStorage.getItem('trial_draft'))).toBeNull()
      } finally {
        await context.close()
      }
    })
  }

  for (const theme of ['light', 'dark'] as const) {
    test(`the recovery retry failure and success states are axe-clean, with focus on the outcome — ${theme}`, async ({ browser }, info) => {
      const context = await browser.newContext({ serviceWorkers: 'block', colorScheme: theme, viewport: { width: 375, height: 812 } })
      const page = await context.newPage()
      try {
        const email = `carry-a11y-retry-${theme}-${info.retry}-${Date.now()}@e2e.test`
        await loginAs(page, email, 'Carry A11y Retry')
        // Build a REAL failed carryover: the /try save's apply is
        // stubbed to fail, so the draft is retained, bound and stamped.
        await page.route('**/api/changes/apply', route => route.fulfill({
          status: 500, contentType: 'application/json', body: '{"detail":"apply exploded"}',
        }))
        await page.goto('/try')
        await page.locator('#trial-csv').setInputFiles(CSV_PATH)
        await page.locator('#trial-pdf').setInputFiles(PDF_PATH)
        await page.getByRole('button', { name: 'See my numbers' }).click()
        await expect(page.getByRole('button', { name: 'Save & sign up' })).toBeVisible({ timeout: 20_000 })
        await page.getByRole('button', { name: 'Save & sign up' }).click()
        await expect.poll(
          () => page.evaluate(() => sessionStorage.getItem('trial_carryover_failed')),
          { timeout: 20_000 },
        ).toBe('1')
        await page.goto('/')
        const alert = page.getByRole('alert').filter({ has: page.getByRole('button', { name: 'Retry saving my preview' }) })
        await expect(alert).toBeVisible({ timeout: 15_000 })
        await alert.evaluate(el => el.setAttribute('id', 'carryover-recovery-under-test'))
        // The retry itself fails (the stub is still on): the error joins
        // the notice, the controls stay, and the failed state passes
        // the axe gate.
        await page.getByRole('button', { name: 'Retry saving my preview' }).click()
        await expect(alert.getByText(/That still didn’t save/)).toBeVisible({ timeout: 15_000 })
        // The dashboard can remount the alert as its data loads, which
        // detaches the tagged node mid-scan ("No elements found for
        // include in page Context"); re-tag and retry the scan until
        // it lands on a settled node. The gate itself is unchanged:
        // the scan must complete with zero violations.
        await expect.poll(async () => {
          await alert.evaluate(el => el.setAttribute('id', 'carryover-recovery-under-test')).catch(() => {})
          try {
            const r = await new AxeBuilder({ page }).include('#carryover-recovery-under-test').withTags(AXE_TAGS).analyze()
            return r.violations.length
          } catch { return -1 }
        }, { timeout: 15_000 }).toBe(0)
        await alert.screenshot({ path: info.outputPath(`dashboard-recovery-retry-failed-${theme}.png`) })
        // The retry lands: the outcome status replaces the controls and
        // takes focus, and the success state passes the axe gate too.
        // This activation is by keyboard: focus the button and press
        // Enter, as a keyboard user would.
        await page.unroute('**/api/changes/apply')
        const retryButton = page.getByRole('button', { name: 'Retry saving my preview' })
        await retryButton.focus()
        await expect(retryButton).toBeFocused()
        await page.keyboard.press('Enter')
        const status = page.getByRole('status').filter({ hasText: 'Your import is saved' })
        await expect(status).toBeVisible({ timeout: 15_000 })
        await expect(status).toBeFocused()
        await expect.poll(async () => {
          await status.evaluate(el => el.setAttribute('id', 'carryover-outcome-under-test')).catch(() => {})
          try {
            const r = await new AxeBuilder({ page }).include('#carryover-outcome-under-test').withTags(AXE_TAGS).analyze()
            return r.violations.length
          } catch { return -1 }
        }, { timeout: 15_000 }).toBe(0)
        await status.screenshot({ path: info.outputPath(`dashboard-recovery-retry-saved-${theme}.png`) })
      } finally {
        await context.close()
      }
    })
  }

  for (const theme of ['light', 'dark'] as const) {
    test(`the matched outcome is axe-clean and focused — ${theme}`, async ({ browser }, info) => {
      const context = await browser.newContext({ serviceWorkers: 'block', colorScheme: theme, viewport: { width: 375, height: 812 } })
      const page = await context.newPage()
      try {
        const email = `carry-a11y-matched-${theme}-${info.retry}-${Date.now()}@e2e.test`
        await loginAs(page, email, 'Carry A11y Matched')
        const bound = String(((await (await page.request.get('/api/me')).json()) as { id: number }).id)
        // Save the whole fixture draft through the API first: the
        // retained carryover below then matches the account exactly,
        // and its retry must report 'matched' and write nothing.
        const analyze = await page.request.post(`${API_BASE}/api/trial/analyze`, {
          multipart: {
            share_csv: { name: 'epic_share_summary.csv', mimeType: 'text/csv', buffer: readFileSync(CSV_PATH) },
            statement_pdf: { name: 'epic_loan_statement.pdf', mimeType: 'application/pdf', buffer: readFileSync(PDF_PATH) },
          },
        })
        expect(analyze.ok()).toBeTruthy()
        const { draft } = await analyze.json() as { draft: Record<string, unknown> }
        const derived = await page.request.post(`${API_BASE}/api/epic-import/changes`, { data: { draft } })
        const { changes } = await derived.json() as { changes: unknown[] }
        const previewed = await page.request.post(`${API_BASE}/api/changes/preview`, { data: { changes } })
        const { confirm } = await previewed.json() as { confirm: string }
        const applied = await page.request.post(`${API_BASE}/api/changes/apply`, { data: { changes, confirm } })
        expect(applied.ok()).toBeTruthy()
        await page.evaluate(({ d, bound }) => {
          sessionStorage.setItem('trial_draft', JSON.stringify(d))
          sessionStorage.setItem('trial_saved_at', String(Date.now()))
          sessionStorage.setItem('trial_carryover_account', bound)
          sessionStorage.setItem('trial_carryover_failed', '1')
        }, { d: draft, bound })
        await page.goto('/')
        await page.getByRole('button', { name: 'Retry saving my preview' }).click()
        const status = page.getByRole('status').filter({ hasText: 'already matches your saved records' })
        await expect(status).toBeVisible({ timeout: 15_000 })
        await expect(status).toBeFocused()
        await status.evaluate(el => el.setAttribute('id', 'carryover-matched-under-test'))
        const results = await new AxeBuilder({ page }).include('#carryover-matched-under-test').withTags(AXE_TAGS).analyze()
        expect(results.violations).toEqual([])
        await status.screenshot({ path: info.outputPath(`dashboard-recovery-matched-${theme}.png`) })
        const grants = await page.request.get(`${API_BASE}/api/grants`)
        expect((await grants.json() as unknown[]).length).toBe(8)
      } finally {
        await context.close()
      }
    })

    test(`the partial outcome is axe-clean and focused — ${theme}`, async ({ browser }, info) => {
      const context = await browser.newContext({ serviceWorkers: 'block', colorScheme: theme, viewport: { width: 375, height: 812 } })
      const page = await context.newPage()
      try {
        const email = `carry-a11y-partial-${theme}-${info.retry}-${Date.now()}@e2e.test`
        await loginAs(page, email, 'Carry A11y Partial')
        const bound = String(((await (await page.request.get('/api/me')).json()) as { id: number }).id)
        // Pre-apply ONLY the draft's prices, then move one in the
        // account: the retry below finds new grants to save alongside
        // a correction it must leave for review — the 'partial'
        // outcome (new records saved, corrections preserved).
        const analyze = await page.request.post(`${API_BASE}/api/trial/analyze`, {
          multipart: {
            share_csv: { name: 'epic_share_summary.csv', mimeType: 'text/csv', buffer: readFileSync(CSV_PATH) },
            statement_pdf: { name: 'epic_loan_statement.pdf', mimeType: 'application/pdf', buffer: readFileSync(PDF_PATH) },
          },
        })
        expect(analyze.ok()).toBeTruthy()
        const { draft } = await analyze.json() as { draft: Record<string, unknown> }
        const pricesOnly = { ...draft, grants: [], loans: [] }
        const derived = await page.request.post(`${API_BASE}/api/epic-import/changes`, { data: { draft: pricesOnly } })
        expect(derived.ok()).toBeTruthy()
        const { changes } = await derived.json() as { changes: Array<{ action: string }> }
        const priceCreates = changes.filter(c => c.action === 'create')
        expect(priceCreates.length).toBe(3)
        const previewed = await page.request.post(`${API_BASE}/api/changes/preview`, { data: { changes: priceCreates } })
        expect(previewed.ok()).toBeTruthy()
        const { confirm } = await previewed.json() as { confirm: string }
        const applied = await page.request.post(`${API_BASE}/api/changes/apply`, { data: { changes: priceCreates, confirm } })
        expect(applied.ok()).toBeTruthy()
        const seeded = await page.request.get(`${API_BASE}/api/prices`)
        const seededPrices = await seeded.json() as Array<{ id: number, effective_date: string, price: number }>
        expect(seededPrices.length).toBe(3)
        const changed = await page.request.put(`${API_BASE}/api/prices/${seededPrices[0].id}`, {
          data: { effective_date: seededPrices[0].effective_date, price: seededPrices[0].price + 1 },
        })
        expect(changed.ok()).toBeTruthy()

        // Retain the full draft as this account's failed carryover.
        await page.evaluate(({ d, bound }) => {
          sessionStorage.setItem('trial_draft', JSON.stringify(d))
          sessionStorage.setItem('trial_saved_at', String(Date.now()))
          sessionStorage.setItem('trial_carryover_account', bound)
          sessionStorage.setItem('trial_carryover_failed', '1')
        }, { d: draft, bound })
        await page.goto('/')
        await page.getByRole('button', { name: 'Retry saving my preview' }).click()
        const status = page.getByRole('status').filter({ hasText: 'New records from your preview were saved.' })
        await expect(status).toBeVisible({ timeout: 15_000 })
        await expect(status).toBeFocused()
        await status.evaluate(el => el.setAttribute('id', 'carryover-partial-under-test'))
        const scan = await new AxeBuilder({ page }).include('#carryover-partial-under-test').withTags(AXE_TAGS).analyze()
        expect(scan.violations).toEqual([])
        await status.screenshot({ path: info.outputPath(`dashboard-recovery-partial-${theme}.png`) })
        const grants = await page.request.get(`${API_BASE}/api/grants`)
        expect((await grants.json() as unknown[]).length).toBe(8)
        const prices = await page.request.get(`${API_BASE}/api/prices`)
        expect((await prices.json() as unknown[]).length).toBe(3)
        expect(await page.evaluate(() => sessionStorage.getItem('trial_draft'))).toBeNull()
      } finally {
        await context.close()
      }
    })

    test(`the review-only outcome is axe-clean, writes nothing, and its Import link works — ${theme}`, async ({ browser }, info) => {
      const context = await browser.newContext({ serviceWorkers: 'block', colorScheme: theme, viewport: { width: 375, height: 812 } })
      const page = await context.newPage()
      try {
        const email = `carry-a11y-review-${theme}-${info.retry}-${Date.now()}@e2e.test`
        await loginAs(page, email, 'Carry A11y Review')
        const bound = String(((await (await page.request.get('/api/me')).json()) as { id: number }).id)
        // Save the whole draft, then move one price in the account:
        // the retained draft now implies only a correction, so its
        // retry is the review-only outcome — nothing is written, the
        // account's value is preserved, and the status offers the
        // Import page for the correction.
        const analyze = await page.request.post(`${API_BASE}/api/trial/analyze`, {
          multipart: {
            share_csv: { name: 'epic_share_summary.csv', mimeType: 'text/csv', buffer: readFileSync(CSV_PATH) },
            statement_pdf: { name: 'epic_loan_statement.pdf', mimeType: 'application/pdf', buffer: readFileSync(PDF_PATH) },
          },
        })
        expect(analyze.ok()).toBeTruthy()
        const { draft } = await analyze.json() as { draft: Record<string, unknown> }
        const derived = await page.request.post(`${API_BASE}/api/epic-import/changes`, { data: { draft } })
        const { changes } = await derived.json() as { changes: unknown[] }
        const previewed = await page.request.post(`${API_BASE}/api/changes/preview`, { data: { changes } })
        const { confirm } = await previewed.json() as { confirm: string }
        expect((await page.request.post(`${API_BASE}/api/changes/apply`, { data: { changes, confirm } })).ok()).toBeTruthy()
        const pricesResp = await page.request.get(`${API_BASE}/api/prices`)
        const prices = await pricesResp.json() as Array<{ id: number, effective_date: string, price: number }>
        expect(prices.length).toBe(3)
        const moved = await page.request.put(`${API_BASE}/api/prices/${prices[0].id}`, {
          data: { effective_date: prices[0].effective_date, price: prices[0].price + 7 },
        })
        expect(moved.ok()).toBeTruthy()
        await page.evaluate(({ d, bound }) => {
          sessionStorage.setItem('trial_draft', JSON.stringify(d))
          sessionStorage.setItem('trial_saved_at', String(Date.now()))
          sessionStorage.setItem('trial_carryover_account', bound)
          sessionStorage.setItem('trial_carryover_failed', '1')
        }, { d: draft, bound })
        await page.goto('/')
        await page.getByRole('button', { name: 'Retry saving my preview' }).click()
        const status = page.getByRole('status').filter({ hasText: 'corrections that were not saved automatically' })
        await expect(status).toBeVisible({ timeout: 15_000 })
        await expect(status).toBeFocused()
        await status.evaluate(el => el.setAttribute('id', 'carryover-review-under-test'))
        const results = await new AxeBuilder({ page }).include('#carryover-review-under-test').withTags(AXE_TAGS).analyze()
        expect(results.violations).toEqual([])
        await status.screenshot({ path: info.outputPath(`dashboard-recovery-review-${theme}.png`) })
        // Nothing was written: the account keeps its own moved price.
        const after = await (await page.request.get(`${API_BASE}/api/prices`)).json() as Array<{ effective_date: string, price: number }>
        expect(after.length).toBe(3)
        expect(after.find(p => p.effective_date === prices[0].effective_date)?.price).toBe(prices[0].price + 7)
        // The status's Import link is the offered next step: it takes
        // keyboard focus and Enter follows it, like a keyboard user.
        const importLink = status.getByRole('link', { name: /Import/i })
        await importLink.focus()
        await expect(importLink).toBeFocused()
        await page.keyboard.press('Enter')
        await expect(page).toHaveURL(/\/import$/)
      } finally {
        await context.close()
      }
    })
  }

  test('the dashboard recovery is axe-clean on desktop', async ({ browser }, info) => {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 } })
    const page = await context.newPage()
    try {
      const email = `carry-a11y-desktop-${info.retry}@e2e.test`
      // Log in at mobile size first (the shared helper asserts the
      // mobile navigation), then widen: the desktop dashboard layout
      // is what this state check is about.
      await loginAs(page, email, 'Carry A11y Desktop')
      const bound = String(((await (await page.request.get('/api/me')).json()) as { id: number }).id)
      await page.setViewportSize({ width: 1280, height: 800 })
      await page.evaluate((bound) => {
        sessionStorage.setItem('trial_draft', JSON.stringify({ grants: [{ year: 2022, type: 'Bonus', shares: 100 }], prices: [] }))
        sessionStorage.setItem('trial_saved_at', String(Date.now()))
        sessionStorage.setItem('trial_carryover_account', bound)
        sessionStorage.setItem('trial_carryover_failed', '1')
      }, bound)
      await page.goto('/')
      const alert = page.getByRole('alert').filter({ has: page.getByRole('button', { name: 'Retry saving my preview' }) })
      await expect(alert).toBeVisible({ timeout: 15_000 })
      await alert.evaluate(el => el.setAttribute('id', 'carryover-recovery-desktop'))
      const results = await new AxeBuilder({ page }).include('#carryover-recovery-desktop').withTags(AXE_TAGS).analyze()
      expect(results.violations).toEqual([])
      await alert.screenshot({ path: info.outputPath('dashboard-recovery-desktop.png') })
    } finally {
      await context.close()
    }
  })

  test('the sign-in waiting state is axe-clean on desktop', async ({ browser }, info) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const page = await context.newPage()
    try {
      await stashFromPreview(page)
      const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
      expect(results.violations).toEqual([])
      await page.screenshot({ path: info.outputPath('sign-in-waiting-desktop.png'), fullPage: true })
    } finally {
      await context.close()
    }
  })
})
