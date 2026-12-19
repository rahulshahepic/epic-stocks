/**
 * Package 11 browser coverage: internal test-user lifecycle through
 * the admin UI (reset/revoke/delete with preview and confirm), and
 * the System Health metrics window driving a real refetch.
 * Requires E2E_TEST=1 and ADMIN_EMAIL=admin@e2e.test.
 */
import AxeBuilder from '@axe-core/playwright'
import { test, expect } from '@playwright/test'
import { deleteOwnedFixture, deleteOwnedFixtures, isSyntheticBusy, loginAs, navigateTo, postRetryingBusy, withOwnedFixture, type PostOutcome } from './helpers'

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']

const ADMIN_EMAIL = 'admin@e2e.test'
const API_BASE = process.env.E2E_API_URL ?? process.env.E2E_BASE_URL ?? 'http://localhost:5173'

test.describe('Admin package 11 remainders', () => {
  // API readbacks in this file assert server state; the service
  // worker's cache must not sit between the test and the server.
  test.use({ serviceWorkers: 'block' })

  /** Axe-scan the test-users section, re-tagging through remounts
   * until the analyze lands on a settled node; the gate itself is
   * zero violations on the WCAG 2.1 A/AA tag set. */
  const scanSection = async (page: import('@playwright/test').Page) => {
    await expect.poll(async () => {
      await page.evaluate(() => {
        const heading = [...document.querySelectorAll('h2, h3')].find(h => h.textContent?.includes('Internal test users'))
        heading?.closest('section')?.setAttribute('id', 'test-users-under-test')
      })
      const scan = await new AxeBuilder({ page }).include('#test-users-under-test').withTags(AXE_TAGS).analyze()
      return scan.violations.length
    }, { timeout: 15_000 }).toBe(0)
  }

  test('test-user lifecycle: a saved modification survives cancel, reset removes it, revoke and delete read back', async ({ page, browser }) => {
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    const created = await page.request.post(`${API_BASE}/api/admin/test-users/access`, {
      data: { label: `Pkg11 UI ${Date.now()}`, scenario: 'empty', days: 7 },
    })
    expect(created.ok()).toBeTruthy()
    const { id, login, password } = await created.json() as { id: number, login: string, password: string }
    let userCtx: import('@playwright/test').BrowserContext | undefined
    // Protected teardown: the fixture's own session is disposed
    // first, then the owned account — by the exact id captured from
    // the provisioning response — is deleted with verified absence.
    // A cleanup failure fails this test; a body failure is preserved
    // alongside it (withOwnedFixture).
    const cleanup = async () => {
      await userCtx?.close().catch(() => { /* already closed */ })
      await deleteOwnedFixture(page.request, API_BASE, 'test-users', id)
    }
    await withOwnedFixture(cleanup, async () => {
      const testEmail = `${login}@test-users.example.invalid`

      // The fictional account itself signs in through its own login
      // page and saves a distinct modification: a price row on a
      // run-unique 2043 date that the empty scenario never seeds.
      const stamp = Date.now()
      const modDate = `2043-${String(1 + (stamp % 12)).padStart(2, '0')}-${String(1 + (stamp % 28)).padStart(2, '0')}`
      userCtx = await browser.newContext({ serviceWorkers: 'block' })
      const userPage = await userCtx!.newPage()
      await userPage.goto('/test-user-login')
      await userPage.locator('input[name="login"]').fill(login)
      await userPage.locator('input[name="password"]').fill(password)
      await userPage.getByRole('button', { name: 'Sign in to fictional account' }).click()
      await expect(userPage.getByRole('navigation', { name: 'Mobile navigation' })).toBeVisible({ timeout: 15_000 })
      const meBefore = await userPage.request.get(`${API_BASE}/api/me`)
      expect(meBefore.ok()).toBeTruthy()
      expect((await meBefore.json()).email).toBe(testEmail)
      // The test account is synthetic: its writes take an exclusive
      // per-account lock, and this page's own dashboard reads holding
      // the shared lock earn the busy 409 (SyntheticAccountBusy:
      // Retry-After plus a busy detail). postRetryingBusy retries ONLY
      // that contract — a duplicate-date 409 from the price route
      // carries neither marker and fails on the first attempt. The
      // attempt count is annotated so the branch taken is on record.
      const attemptSave = async (): Promise<PostOutcome> => {
        const res = await userPage.request.post(`${API_BASE}/api/prices`, {
          data: { effective_date: modDate, price: 1000 },
        })
        return { status: res.status(), retryAfter: res.headers()['retry-after'] ?? null, body: await res.text() }
      }
      const { outcome: priceOutcome, attempts: priceAttempts } = await postRetryingBusy(attemptSave)
      test.info().annotations.push({ type: 'price-save-attempts', description: String(priceAttempts) })
      expect(priceOutcome.status, `price save → ${priceOutcome.status}: ${priceOutcome.body}`).toBe(201)
      // Whether the modification row is present, or null while a
      // readback is not a price list at all (the reset can briefly
      // invalidate the session) — polls treat null as "not yet".
      const modPresent = async (): Promise<boolean | null> => {
        const res = await userPage.request.get(`${API_BASE}/api/prices?probe=${Date.now()}`)
        if (!res.ok()) return null
        const body = await res.json() as unknown
        if (!Array.isArray(body)) return null
        return (body as Array<{ effective_date: string }>).some(pr => pr.effective_date === modDate)
      }
      await expect.poll(modPresent, { timeout: 15_000 }).toBe(true)

      let manageCalls = 0
      await page.route('**/api/admin/test-users/*/manage', route => {
        manageCalls += 1
        return route.continue()
      })

      await navigateTo(page, 'Site Admin')
      await page.getByRole('link', { name: /^AI Connections/ }).click()
      // The test-user list loads on demand.
      await page.getByRole('button', { name: 'Load test users' }).click()
      const row = page.locator('li', { hasText: login })
      await expect(row).toBeVisible()

      // Cancel at the confirm step, operated by keyboard: the reset
      // button is focused and activated with Enter, and the
      // confirmation announces itself (the panel is a role="alert").
      // Opening the step fired only the preview call that issues the
      // confirm token — cancelling sends nothing further, the row is
      // untouched, and the saved modification survives.
      await row.getByRole('button', { name: 'reset', exact: true }).focus()
      await page.keyboard.press('Enter')
      await expect(page.getByText(`Confirm reset of ${login}?`)).toBeVisible()
      await expect(page.getByRole('alert').filter({ hasText: `Confirm reset of ${login}?` })).toBeVisible()
      // The open reset confirmation panel passes the axe gate.
      await scanSection(page)
      await page.getByRole('button', { name: 'Cancel' }).focus()
      await page.keyboard.press('Enter')
      await expect(page.getByText(`Confirm reset of ${login}?`)).not.toBeVisible()
      expect(manageCalls).toBe(1)
      await expect(row).toContainText('active')
      await expect.poll(modPresent, { timeout: 15_000 }).toBe(true)

      // Confirm the reset in the UI: the modification is gone on
      // readback, and the same baseline account remains (its own
      // session still resolves to the same fictional identity).
      await row.getByRole('button', { name: 'reset', exact: true }).click()
      await expect(page.getByText(`Confirm reset of ${login}?`)).toBeVisible()
      await page.getByRole('button', { name: 'Confirm reset' }).click()
      await expect.poll(modPresent, { timeout: 15_000 }).toBe(false)
      const me = await userPage.request.get(`${API_BASE}/api/me`)
      expect(me.ok()).toBeTruthy()
      expect((await me.json()).email).toBe(testEmail)
      await expect(row).toContainText('active')

      // Revoke through the confirm: its preview and the confirmed call
      // both fire, and the list reads the revoked status back.
      const callsBeforeRevoke = manageCalls
      await row.getByRole('button', { name: 'revoke', exact: true }).click()
      await expect(page.getByText(`Confirm revoke of ${login}?`)).toBeVisible()
      await expect(page.getByRole('alert').filter({ hasText: `Confirm revoke of ${login}?` })).toBeVisible()
      // The open revoke confirmation passes the axe gate.
      await scanSection(page)
      await page.getByRole('button', { name: 'Confirm revoke' }).click()
      await expect(row).toContainText('revoked')
      expect(manageCalls).toBe(callsBeforeRevoke + 2)
      // The result state (the row now reading revoked) passes too.
      await scanSection(page)

      // The API list reads the same revoked status back (the query
      // parameter bypasses any service-worker cached copy of the list).
      const listAfterRevoke = await page.request.get(`${API_BASE}/api/admin/test-users?probe=${Date.now()}`)
      const rowsAfterRevoke = await listAfterRevoke.json() as Array<{ id: number, status: string }>
      expect(rowsAfterRevoke.find(r => r.id === id)?.status).toBe('revoked')

      // Delete through the confirm: the row leaves the UI list and
      // the API readback no longer carries the account at all.
      await row.getByRole('button', { name: 'delete', exact: true }).click()
      await expect(page.getByText(`Confirm delete of ${login}?`)).toBeVisible()
      await expect(page.getByRole('alert').filter({ hasText: `Confirm delete of ${login}?` })).toBeVisible()
      // The open delete confirmation passes the axe gate.
      await scanSection(page)
      await page.getByRole('button', { name: 'Confirm delete' }).click()
      await expect(page.locator('li', { hasText: login })).toHaveCount(0)
      const listAfterDelete = await page.request.get(`${API_BASE}/api/admin/test-users?probe=${Date.now()}`)
      const rowsAfterDelete = await listAfterDelete.json() as Array<{ id: number }>
      expect(rowsAfterDelete.find(r => r.id === id)).toBeUndefined()

      await userCtx!.close()
    })
  })

  test('the test-user reset confirmation is axe-clean in the dark theme', async ({ browser }) => {
    const context = await browser.newContext({ serviceWorkers: 'block', colorScheme: 'dark' })
    const page = await context.newPage()
    let darkId: number | undefined
    const cleanup = async () => {
      try {
        if (darkId) await deleteOwnedFixture(page.request, API_BASE, 'test-users', darkId)
      } finally {
        await context.close()
      }
    }
    await withOwnedFixture(cleanup, async () => {
      await loginAs(page, ADMIN_EMAIL, 'Admin User')
      const created = await page.request.post(`${API_BASE}/api/admin/test-users/access`, {
        data: { label: `Pkg11 Dark ${Date.now()}`, scenario: 'empty', days: 7 },
      })
      expect(created.ok()).toBeTruthy()
      const createdBody = await created.json() as { id: number, login: string }
      darkId = createdBody.id
      const { login } = createdBody
      await navigateTo(page, 'Site Admin')
      await page.getByRole('link', { name: /^AI Connections/ }).click()
      await page.getByRole('button', { name: 'Load test users' }).click()
      const row = page.locator('li', { hasText: login })
      await expect(row).toBeVisible()
      await row.getByRole('button', { name: 'reset', exact: true }).focus()
      await page.keyboard.press('Enter')
      await expect(page.getByRole('alert').filter({ hasText: `Confirm reset of ${login}?` })).toBeVisible()
      await scanSection(page)
      await page.getByRole('button', { name: 'Cancel' }).click()
      await expect(page.getByText(`Confirm reset of ${login}?`)).not.toBeVisible()
    })
  })

  test('a failure after provisioning still removes only the owned fixture', async ({ page }) => {
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    const provision = async (label: string) => {
      const res = await page.request.post(`${API_BASE}/api/admin/test-users/access`, {
        data: { label, scenario: 'empty', days: 7 },
      })
      expect(res.ok()).toBeTruthy()
      return (await res.json() as { id: number }).id
    }
    const readIds = async () => {
      const res = await page.request.get(`${API_BASE}/api/admin/test-users?probe=${Date.now()}`)
      return (await res.json() as Array<{ id: number }>).map(row => row.id)
    }
    // The bystander witnesses the INNER cleanup's selectivity: it
    // is not in the inner deletion set, so it must survive the inner
    // teardown. But this test provisioned it, so an OUTER teardown
    // owns it and deletes it by exact id even when the inner
    // provisioning, cleanup, readback or assertions fail.
    let bystanderId: number | undefined
    const outerCleanup = async () => {
      if (bystanderId) await deleteOwnedFixture(page.request, API_BASE, 'test-users', bystanderId)
    }
    await withOwnedFixture(outerCleanup, async () => {
      bystanderId = await provision(`Pkg11 Bystander ${Date.now()}`)
      let sentinelId: number | undefined
      let ownedId: number | undefined
      const innerCleanup = async () => {
        const ids = [ownedId, sentinelId].filter((value): value is number => value !== undefined)
        if (ids.length > 0) await deleteOwnedFixtures(page.request, API_BASE, 'test-users', ids)
      }
      let caught: unknown
      try {
        await withOwnedFixture(innerCleanup, async () => {
          sentinelId = await provision(`Pkg11 Sentinel ${Date.now()}`)
          ownedId = await provision(`Pkg11 Owned ${Date.now()}`)
          throw new Error('forced failure after provisioning')
        })
      } catch (error) {
        caught = error
      }
      // The caught error must be EXACTLY the injected failure: the
      // inner cleanup succeeded, so nothing was aggregated into it.
      // An unexpected or aggregate error fails this equality with
      // its full text visible instead of being accepted as the
      // deliberate failure.
      expect(caught).toBeInstanceOf(Error)
      expect((caught as Error).message).toBe('forced failure after provisioning')
      const ids = await readIds()
      expect(ids).not.toContain(ownedId)
      expect(ids).not.toContain(sentinelId)
      expect(ids).toContain(bystanderId)
    })
  })

  test('synthetic-account contention: a busy save retried through the helper lands and reads back', async ({ page, browser }, info) => {
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    const created = await page.request.post(`${API_BASE}/api/admin/test-users/access`, {
      data: { label: `Pkg11 Busy ${Date.now()}`, scenario: 'empty', days: 7 },
    })
    expect(created.ok()).toBeTruthy()
    const { id, login, password } = await created.json() as { id: number, login: string, password: string }
    let userCtx: import('@playwright/test').BrowserContext | undefined
    const cleanup = async () => {
      await userCtx?.close().catch(() => { /* already closed */ })
      await deleteOwnedFixture(page.request, API_BASE, 'test-users', id)
    }
    await withOwnedFixture(cleanup, async () => {
      userCtx = await browser.newContext({ serviceWorkers: 'block' })
      // Form sign-in through the API surface of the context: fetch
      // the login form for its CSRF token, then submit it.
      const loginPage = await userCtx.request.get(`${API_BASE}/test-user-login`)
      const csrf = /name="csrf"\s+value="([^"]+)"/.exec(await loginPage.text())?.[1]
      expect(csrf).toBeTruthy()
      const loginRes = await userCtx.request.post(`${API_BASE}/test-user-login`, {
        form: { login, password, csrf: csrf! },
      })
      expect(loginRes.ok()).toBeTruthy()

      const toOutcome = async (res: import('@playwright/test').APIResponse): Promise<PostOutcome> => ({
        status: res.status(),
        retryAfter: res.headers()['retry-after'] ?? null,
        body: await res.text(),
      })
      // Contention rounds: seven plain saves and one helper-retried
      // save race for the same account's exclusive lock. A round
      // qualifies ONLY when the helper's own save records a busy
      // attempt before its 201 — busy observed on some other request
      // while this save succeeds first try proves nothing about the
      // retry. Rounds repeat with fresh dates (bounded) until the
      // retried save itself has contended; its exact row must then
      // read back.
      let qualified = false
      let savedDate = ''
      let savedStatuses: number[] = []
      for (let round = 0; round < 8 && !qualified; round++) {
        const base = new Date(Date.UTC(2044, round, 10))
        const dates = Array.from({ length: 8 }, (_, i) =>
          new Date(base.getTime() + i * 86_400_000).toISOString().slice(0, 10))
        const attempts: PostOutcome[] = []
        const plain = dates.slice(0, 7).map(date =>
          userCtx!.request.post(`${API_BASE}/api/prices`, { data: { effective_date: date, price: 1000 } }).then(toOutcome))
        const retriedPromise = postRetryingBusy(async () => {
          const outcome = await toOutcome(await userCtx!.request.post(
            `${API_BASE}/api/prices`, { data: { effective_date: dates[7], price: 1000 } }))
          attempts.push(outcome)
          return outcome
        })
        await Promise.all(plain)
        const retried = await retriedPromise
        if (attempts.length > 1
          && attempts.slice(0, -1).every(isSyntheticBusy)
          && retried.outcome.status === 201) {
          qualified = true
          savedDate = dates[7]
          savedStatuses = attempts.map(outcome => outcome.status)
        }
      }
      expect(qualified, "the helper's own save never encountered busy in 8 contention rounds").toBe(true)
      info.annotations.push({ type: 'busy-contention', description: `own save attempts=${savedStatuses.join('>')} for ${savedDate}` })
      const prices = await userCtx.request.get(`${API_BASE}/api/prices`)
      const rows = await prices.json() as Array<{ effective_date: string }>
      expect(rows.some(row => row.effective_date === savedDate)).toBe(true)
    })
  })

  test('the system health window toggle refetches metrics for the new window', async ({ page }) => {
    const seenHours: string[] = []
    await page.route('**/api/admin/metrics**', route => {
      const hours = new URL(route.request().url()).searchParams.get('hours') ?? ''
      seenHours.push(hours)
      const points = hours === '168'
        ? [{ timestamp: '2026-06-15T11:00:00Z', cpu_percent: 42, ram_used_mb: 2048, ram_total_mb: 8192,
          db_size_bytes: 1024, cache_l1_hits: null, cache_l1_misses: null, cache_l2_hits: null, cache_l2_misses: null }]
        : []
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(points) })
    })
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    await page.goto('/admin#health')
    // Default window is 72h and the stub returns no points for it:
    // the sparklines sit in their collecting state.
    await expect(page.getByText('collecting…').first()).toBeVisible()
    expect(seenHours).toContain('72')

    await page.getByRole('button', { name: '7d', exact: true }).click()
    // The new window is fetched with hours=168 and its points
    // replace the collecting state.
    await expect.poll(() => seenHours).toContain('168')
    await expect(page.getByText('collecting…')).toHaveCount(0)
  })
})

test.describe('Admin package 11 remainders, second pass', () => {
  test.use({ serviceWorkers: 'block' })

  const scanSection = async (page: import('@playwright/test').Page) => {
    await expect.poll(async () => {
      await page.evaluate(() => {
        const heading = [...document.querySelectorAll('h2, h3')].find(h => h.textContent?.includes('Internal test users'))
        heading?.closest('section')?.setAttribute('id', 'test-users-under-test')
      })
      const scan = await new AxeBuilder({ page }).include('#test-users-under-test').withTags(AXE_TAGS).analyze()
      return scan.violations.length
    }, { timeout: 15_000 }).toBe(0)
  }

  /** The focused control must show a visible focus indicator. */
  const expectVisibleFocus = async (locator: import('@playwright/test').Locator) => {
    await expect(locator).toBeFocused()
    const indicator = await locator.evaluate(el => {
      const style = getComputedStyle(el)
      return (style.outlineStyle !== 'none' && style.outlineWidth !== '0px') || style.boxShadow !== 'none'
    })
    expect(indicator, 'focused control shows an outline or focus ring').toBeTruthy()
  }

  /** Tab forward, one real keypress at a time, until the target
   * control holds focus. Bounded so a missing control fails here
   * instead of looping; preceding rows add four stops each. */
  const tabUntilFocused = async (page: import('@playwright/test').Page, locator: import('@playwright/test').Locator, bound = 80) => {
    for (let i = 0; i < bound && !(await locator.evaluate(el => el === document.activeElement).catch(() => false)); i++) {
      await page.keyboard.press('Tab')
    }
    await expectVisibleFocus(locator)
  }

  for (const run of [{ theme: 'light', width: 375 }, { theme: 'dark', width: 375 }, { theme: 'light', width: 1280 }, { theme: 'dark', width: 1280 }] as const) {
    test(`test-user confirmations move focus in on open and back out on close — ${run.theme}, ${run.width}px`, async ({ page }) => {
      await page.setViewportSize({ width: run.width, height: 800 })
      await page.emulateMedia({ colorScheme: run.theme })
      // API login: loginAs waits for the mobile navigation landmark,
      // which the 1280px run never renders.
      const adminLogin = await page.request.post(`${API_BASE}/api/auth/test-login`, {
        data: { email: ADMIN_EMAIL, name: 'Admin User' },
      })
      expect(adminLogin.ok(), `admin test-login → ${adminLogin.status()}`).toBeTruthy()
      await page.goto('/')
      const created = await page.request.post(`${API_BASE}/api/admin/test-users/access`, {
        data: { label: `Pkg11 focus ${run.theme} ${Date.now()}`, scenario: 'empty', days: 7 },
      })
      expect(created.ok()).toBeTruthy()
      const { id, login } = await created.json() as { id: number, login: string }
      const cleanup = async () => { await deleteOwnedFixture(page.request, API_BASE, 'test-users', id) }
      await withOwnedFixture(cleanup, async () => {
        await navigateTo(page, 'Site Admin')
        await page.getByRole('link', { name: /^AI Connections/ }).click()
        const loadButton = page.getByRole('button', { name: 'Load test users' })
        await loadButton.click()
        const row = page.locator('li', { hasText: login })
        await expect(row).toBeVisible()
        const resetButton = row.getByRole('button', { name: 'reset' })
        const revokeButton = row.getByRole('button', { name: 'revoke' })
        const deleteButton = row.getByRole('button', { name: 'delete' })

        // Keyboard only from here. Seed focus on the section's Load
        // control (the panel's natural entry), then traverse forward
        // by real Tab presses to this row's reset action.
        await loadButton.focus()
        await tabUntilFocused(page, resetButton)
        await page.keyboard.press('Enter')
        const confirmReset = page.getByRole('button', { name: 'Confirm reset' })
        const cancel = page.getByRole('button', { name: 'Cancel' })
        await expect(confirmReset).toBeVisible()
        await expectVisibleFocus(confirmReset)
        // Traversal inside the panel reaches Cancel and comes back.
        await page.keyboard.press('Tab')
        await expectVisibleFocus(cancel)
        await page.keyboard.press('Shift+Tab')
        await expectVisibleFocus(confirmReset)
        await scanSection(page)
        await page.screenshot({ path: `${process.env.EVIDENCE_DIR ?? 'test-results'}/test-user-confirm-focus-${run.theme}-${run.width}.png` })

        // Cancel by keyboard returns focus to the row action, and
        // the restored focus is live: Enter reopens the panel, and a
        // second Enter confirms the reset and restores focus again.
        await page.keyboard.press('Tab')
        await expectVisibleFocus(cancel)
        await page.keyboard.press('Enter')
        await expect(confirmReset).not.toBeVisible()
        await expectVisibleFocus(resetButton)
        await page.screenshot({ path: `${process.env.EVIDENCE_DIR ?? 'test-results'}/test-user-restored-focus-${run.theme}-${run.width}.png` })
        await page.keyboard.press('Enter')
        await expect(confirmReset).toBeVisible()
        await expectVisibleFocus(confirmReset)
        await page.keyboard.press('Enter')
        await expect(confirmReset).not.toBeVisible()
        await expectVisibleFocus(resetButton)

        // Revoke: one Tab forward from reset, confirm by keyboard,
        // focus restores to the revoke action.
        await tabUntilFocused(page, revokeButton)
        await page.keyboard.press('Enter')
        const confirmRevoke = page.getByRole('button', { name: 'Confirm revoke' })
        await expectVisibleFocus(confirmRevoke)
        await page.keyboard.press('Enter')
        await expect(confirmRevoke).not.toBeVisible()
        await expectVisibleFocus(revokeButton)
        await expect(row).toContainText('revoked')

        // Delete: one more Tab forward; the Confirm takes focus on
        // open and is activated by keyboard. The row is gone after,
        // so focus falls back to the Load control.
        await tabUntilFocused(page, deleteButton)
        await page.keyboard.press('Enter')
        const confirmDelete = page.getByRole('button', { name: 'Confirm delete' })
        await expectVisibleFocus(confirmDelete)
        await page.keyboard.press('Enter')
        await expect(page.locator('li', { hasText: login })).toHaveCount(0)
        await expectVisibleFocus(loadButton)
        await page.screenshot({ path: `${process.env.EVIDENCE_DIR ?? 'test-results'}/test-user-fallback-focus-${run.theme}-${run.width}.png` })
      })
    })
  }

  test('email lookup shows the no-account and blocked-address shapes', async ({ page }) => {
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    const ghost = `pkg11-ghost-${Date.now()}@e2e.test`
    const blocked = `pkg11-blocked-${Date.now()}@e2e.test`
    const blockResp = await page.request.post(`${API_BASE}/api/admin/blocked`, {
      data: { email: blocked, reason: 'Pkg11 shape check' },
    })
    expect(blockResp.ok()).toBeTruthy()
    const blockedId = (await blockResp.json() as { id: number }).id
    try {
      await navigateTo(page, 'Site Admin')
      await page.getByRole('link', { name: /^Users & Access/ }).click()
      const lookupFor = async (email: string) => {
        await page.getByPlaceholder('Search by exact email...').fill(email)
        await page.getByRole('button', { name: 'Lookup' }).click()
      }
      // No account: the account line says so, notifications read N/A,
      // and the account-only block (sending state, invitation counts)
      // is absent.
      await lookupFor(ghost)
      await expect(page.getByText('Account:')).toBeVisible()
      await expect(page.getByText('No account')).toBeVisible()
      await expect(page.getByText('Email notifications:')).toContainText('N/A')
      await expect(page.getByText('Sending blocked:')).toHaveCount(0)
      await expect(page.getByText(/Invitations sent:/)).toHaveCount(0)
      // Blocked address, still no account: the block reads back with
      // its reason, and the account-only block stays absent.
      await lookupFor(blocked)
      await expect(page.getByText('No account')).toBeVisible()
      await expect(page.getByText('Blocked from receiving:')).toContainText('Yes — Pkg11 shape check')
      await expect(page.getByText('Sending blocked:')).toHaveCount(0)
    } finally {
      await page.request.delete(`${API_BASE}/api/admin/blocked/${blockedId}`)
    }
  })

  test('content admin can be granted and removed from the user modal, read back both ways', async ({ page, browser }) => {
    const target = `pkg11-role-${Date.now()}@e2e.test`
    const targetCtx = await browser.newContext({ serviceWorkers: 'block' })
    const targetPage = await targetCtx.newPage()
    try {
      await loginAs(targetPage, target, 'Role Target')
      await loginAs(page, ADMIN_EMAIL, 'Admin User')
      await navigateTo(page, 'Site Admin')
      await page.getByRole('link', { name: /^Users & Access/ }).click()
      await page.getByPlaceholder('Search by email or name...').fill(target)
      await expect(page.getByText(target).first()).toBeVisible()
      await page.getByText(target).first().click()
      await expect(page.getByText('Actions')).toBeVisible()

      // Grant: the modal flips to the revoke form and the target's own
      // /api/me picks the role up.
      await page.getByRole('button', { name: 'Make Content Admin' }).click()
      await expect(page.getByRole('button', { name: 'Revoke Content Admin' })).toBeVisible()
      const granted = await targetPage.request.get(`${API_BASE}/api/me`)
      expect((await granted.json()).is_content_admin).toBe(true)

      // Remove: the modal flips back and the role is gone on readback.
      await page.getByRole('button', { name: 'Revoke Content Admin' }).click()
      await expect(page.getByRole('button', { name: 'Make Content Admin' })).toBeVisible()
      const removed = await targetPage.request.get(`${API_BASE}/api/me`)
      expect((await removed.json()).is_content_admin).toBe(false)
    } finally {
      await targetCtx.close()
    }
  })
})
