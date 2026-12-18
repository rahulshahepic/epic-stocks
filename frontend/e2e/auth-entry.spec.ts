/**
 * E2E for account entry edges: ordinary sign-out, the mid-session 401
 * return route, and the directory reviewer sign-in's negative path.
 * Requires the E2E backend (E2E_TEST=1, ADMIN_EMAIL=admin@e2e.test).
 */
import AxeBuilder from '@axe-core/playwright'
import { test, expect } from '@playwright/test'
import { loginAs, navigateTo } from './helpers'

const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:5173'
const API_BASE = process.env.E2E_API_URL ?? BASE_URL
const USER_EMAIL = 'entry@e2e.test'

test('signing out ends the session and the next protected visit asks with the route kept', async ({ page }) => {
  await loginAs(page, USER_EMAIL, 'Entry User')
  await page.getByRole('button', { name: 'Sign out of your account' }).click()
  await page.waitForURL(url => url.pathname === '/login' || url.pathname === '/')
  // The logout response carries the cookie deletion; the browser can
  // commit it a beat after the navigation lands, so poll the jar.
  await expect.poll(async () => (await page.context().cookies()).find(c => c.name === 'auth_hint'),
    { timeout: 10_000 }).toBeUndefined()
  // The HttpOnly session cookie is gone too, and a protected call with
  // this browser's (now empty) jar is refused — not just the hint.
  await expect.poll(async () => (await page.context().cookies()).find(c => c.name === 'session'),
    { timeout: 10_000 }).toBeUndefined()
  const me = await page.request.get(`${API_BASE}/api/me`)
  expect(me.status()).toBe(401)
  // Let the sign-in page finish booting before navigating away: its
  // own startup navigation can otherwise interrupt the goto below.
  await expect(page.getByText('Connect an AI assistant')).toBeVisible({ timeout: 15_000 })
  await page.goto('/planning')
  await expect(page).toHaveURL(/\/login\?next=%2Fplanning/)
})

test('a mid-session 401 returns to sign-in with the kept destination intact', async ({ browser }) => {
  // Service workers blocked so the 401 stub cannot be bypassed by the
  // app's own worker (its fetches are pass-through but uninterceptable).
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const page = await context.newPage()
  try {
    await loginAs(page, USER_EMAIL, 'Entry User')
    await navigateTo(page, 'Planning')
    await expect(page).toHaveURL(/\/planning$/)
    // Reload with every data call answering 401: the session is gone
    // mid-visit, and the browser is on /planning from the first paint,
    // so the handler must keep exactly that destination. Auth endpoints
    // stay real — they are public, and the sign-in page needs them.
    await page.route('**/api/**', route => route.request().url().includes('/api/auth/')
      ? route.continue()
      : route.fulfill({ status: 401, contentType: 'application/json', body: '{"detail":"Unauthorized"}' }))
    // The 401 handler answers the reload with a full-page redirect to
    // sign-in, which aborts the reload itself — that abort is the pass.
    await page.reload({ waitUntil: 'commit' }).catch(() => {})
    await expect(page).toHaveURL(/\/login\?next=%2Fplanning/)
  } finally {
    await context.close()
  }
})

test('the reviewer sign-in rejects a bogus credential without a session or a hint', async ({ page }) => {
  await page.goto(`${API_BASE}/reviewer-login`)
  await expect(page.getByText('FICTIONAL DATA ONLY')).toBeVisible()
  await page.locator('input[name="login"]').fill('nobody@e2e.test')
  await page.locator('input[name="password"]').fill('not-a-real-password')
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().includes('/reviewer-login') && r.request().method() === 'POST'),
    page.getByRole('button', { name: 'Sign in to fictional account' }).click(),
  ])
  expect(response.status()).toBe(401)
  await expect(page.locator('body')).toContainText('Reviewer credentials are invalid or expired')
  const cookies = await page.context().cookies()
  expect(cookies.find(c => c.name === 'auth_hint')).toBeUndefined()
  // An unknown login and a wrong password get the identical answer:
  // the page must not disclose which half failed.
  await page.goto(`${API_BASE}/reviewer-login`)
  await page.locator('input[name="login"]').fill('nobody@e2e.test')
  await page.locator('input[name="password"]').fill('a-different-guess')
  const [second] = await Promise.all([
    page.waitForResponse(r => r.url().includes('/reviewer-login') && r.request().method() === 'POST'),
    page.getByRole('button', { name: 'Sign in to fictional account' }).click(),
  ])
  expect(second.status()).toBe(401)
  await expect(page.locator('body')).toContainText('Reviewer credentials are invalid or expired')
})

test('a session revoked elsewhere lands on a stable sign-in with the destination kept', async ({ browser }) => {
  const contextA = await browser.newContext()
  const contextB = await browser.newContext()
  const pageA = await contextA.newPage()
  const pageB = await contextB.newPage()
  try {
    await loginAs(pageA, 'revoked@e2e.test', 'Revoked User')
    await loginAs(pageB, 'revoked@e2e.test', 'Revoked User')
    await navigateTo(pageA, 'Planning')
    await expect(pageA).toHaveURL(/\/planning$/)

    // Sign out everywhere from the other browser: this browser's token
    // is now revoked, but its cookies still claim a session.
    const revoke = await pageB.request.post(`${API_BASE}/api/auth/logout-everywhere`)
    expect(revoke.ok()).toBeTruthy()

    await pageA.reload()
    await expect(pageA).toHaveURL(/\/login\?next=%2Fplanning/)
    // The sign-in page renders and STAYS: no bounce back to /planning.
    await expect(pageA.getByText('Connect an AI assistant')).toBeVisible({ timeout: 15_000 })
    await pageA.waitForTimeout(1_500)
    await expect(pageA).toHaveURL(/\/login\?next=%2Fplanning/)
    // The rejection cleared both cookies on this browser.
    const cookies = await contextA.cookies()
    expect(cookies.find(c => c.name === 'auth_hint')).toBeUndefined()
    expect(cookies.find(c => c.name === 'session')).toBeUndefined()

    // A renewed sign-in returns to the kept destination: once a fresh
    // session exists, the sign-in page itself sends the browser to
    // the destination its URL kept — this test never navigates to
    // /planning directly. (The session is established through the
    // harness test-login door; a full OIDC click-through needs a
    // controlled provider and is tracked separately on #955.)
    await pageA.request.post(`${API_BASE}/api/auth/test-login`, { data: { email: 'revoked@e2e.test', name: 'Revoked User' } })
    await pageA.reload()
    await expect(pageA).toHaveURL(/\/planning$/)
    await expect(pageA.getByRole('button', { name: 'Sign out of your account' })).toBeVisible({ timeout: 15_000 })
  } finally {
    await contextA.close()
    await contextB.close()
  }
})

test('the reviewer sign-in answers a real login with a wrong password exactly like an unknown login', async ({ browser }) => {
  const adminContext = await browser.newContext()
  const adminPage = await adminContext.newPage()
  const attemptContext = await browser.newContext()
  try {
    await loginAs(adminPage, 'admin@e2e.test', 'Admin User')
    const provision = await adminPage.request.post(`${API_BASE}/api/admin/reviewers/access`, {
      data: { platform: 'anthropic', scenario: 'established', days: 7 },
    })
    expect(provision.ok(), `provision → ${provision.status()}`).toBeTruthy()
    const issued = await provision.json() as { login: string; password: string }
    expect(issued.login).toBeTruthy()
    expect(issued.password).toBeTruthy()

    async function attempt(login: string, password: string) {
      const form = await attemptContext.request.get(`${API_BASE}/reviewer-login`)
      const html = await form.text()
      const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1]
      expect(csrf).toBeTruthy()
      return attemptContext.request.post(`${API_BASE}/reviewer-login`, {
        form: { login, password, csrf: csrf!, next: '/' },
        maxRedirects: 0,
      })
    }

    const wrongPassword = await attempt(issued.login, 'definitely-wrong-password')
    const unknownLogin = await attempt('no-such-reviewer@e2e.test', 'definitely-wrong-password')
    expect(wrongPassword.status()).toBe(401)
    expect(unknownLogin.status()).toBe(401)
    // Byte-identical answers: the response must not disclose which
    // half of a real credential failed.
    expect(await unknownLogin.text()).toBe(await wrongPassword.text())
    const jar = await attemptContext.cookies()
    expect(jar.find(c => c.name === 'session')).toBeUndefined()
    expect(jar.find(c => c.name === 'auth_hint')).toBeUndefined()

    // Positive control: the real password signs in and sets a session.
    const good = await attempt(issued.login, issued.password)
    expect(good.status()).toBe(303)
    const jarAfter = await attemptContext.cookies()
    expect(jarAfter.find(c => c.name === 'session')).toBeTruthy()
  } finally {
    await adminContext.close()
    await attemptContext.close()
  }
})

test('the session refresh posts on mount, reissues the session cookie, throttles visibility returns, and fails silently', async ({ browser }) => {
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const page = await context.newPage()
  try {
    const methods: string[] = []
    let failRefresh = false
    let releaseRefresh: () => void = () => {}
    const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve })
    let holdRefresh = true
    await page.route('**/api/auth/refresh', async route => {
      methods.push(route.request().method())
      if (failRefresh) {
        return route.fulfill({ status: 401, contentType: 'application/json', body: '{"detail":"Unauthorized"}' })
      }
      if (holdRefresh) await refreshGate
      return route.continue()
    })
    // The mount refresh is a real POST to the real endpoint. Hold it
    // at the gate so the login session cookie can be read first; the
    // refresh must then reissue that cookie with a later expiry.
    const mountRefresh = page.waitForResponse(
      r => r.url().includes('/api/auth/refresh') && r.request().method() === 'POST',
      { timeout: 15_000 })
    await loginAs(page, `entry-refresh-${Date.now()}@e2e.test`, 'Refresh User')
    const sessionCookie = async () =>
      (await context.cookies()).find(c => c.name === 'session')
    const loginCookie = await sessionCookie()
    expect(loginCookie).toBeTruthy()
    releaseRefresh()
    holdRefresh = false
    const mountResponse = await mountRefresh
    expect(mountResponse.status()).toBe(200)
    const refreshedCookie = await sessionCookie()
    expect(refreshedCookie).toBeTruthy()
    expect(refreshedCookie!.expires).toBeGreaterThan(loginCookie!.expires)
    await expect.poll(() => methods.filter(m => m === 'POST').length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1)
    expect(methods.every(m => m === 'POST')).toBe(true)
    const afterMount = methods.length
    // Visibility returns inside the hour are throttled away.
    await page.evaluate(() => {
      document.dispatchEvent(new Event('visibilitychange'))
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await page.waitForTimeout(500)
    expect(methods.length).toBe(afterMount)
    // A failing refresh is silent — and this leg WAITS for the 401
    // response itself before judging the page, so a refresh that was
    // never processed cannot pass: the session and the page stay put.
    failRefresh = true
    const failedRefresh = page.waitForResponse(
      r => r.url().includes('/api/auth/refresh') && r.request().method() === 'POST',
      { timeout: 15_000 })
    await page.reload()
    const failedResponse = await failedRefresh
    expect(failedResponse.status()).toBe(401)
    await expect(page.getByRole('navigation', { name: 'Mobile navigation' })).toBeVisible({ timeout: 15_000 })
    expect(new URL(page.url()).pathname).toBe('/')
    const me = await page.request.get(`${API_BASE}/api/me`)
    expect(me.ok()).toBeTruthy()
  } finally {
    await context.close()
  }
})

test('a provider sign-in that fails to start is announced and the button recovers', async ({ page }) => {
  await page.route('**/api/auth/providers', route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify([{ name: 'google', label: 'Google' }]),
  }))
  await page.route('**/api/auth/login?*', route => route.fulfill({
    status: 500, contentType: 'application/json', body: '{"detail":"provider unavailable"}',
  }))
  await page.goto('/login')
  const button = page.getByRole('button', { name: 'Sign in with Google' })
  await expect(button).toBeVisible({ timeout: 15_000 })
  await button.click()
  const alert = page.getByRole('alert').first()
  await expect(alert).toBeVisible({ timeout: 15_000 })
  await expect(alert).toContainText(/provider unavailable|sign-in failed/i)
  // The button leaves its loading state and can be tried again.
  await expect(button).toBeEnabled()
  await expect(button).toHaveText(/Sign in with Google/)
})

test('the auth callback error screens are announced, axe-clean and link back to sign-in', async ({ page }) => {
  const axe = async () => (await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations

  // An IdP error is shown verbatim, without any exchange attempt.
  await page.goto('/auth/callback?error=access_denied&error_description=The%20user%20denied%20access')
  await expect(page.getByRole('alert')).toContainText('The user denied access')
  await expect(page.getByRole('link', { name: 'Back to sign-in' })).toBeVisible()
  expect(await axe()).toEqual([])
  // The same screen in the dark theme.
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.reload()
  await expect(page.getByRole('alert')).toContainText('The user denied access')
  expect(await axe()).toEqual([])
  await page.emulateMedia({ colorScheme: 'light' })

  // A callback with no code at all names the missing code.
  await page.goto('/auth/callback')
  await expect(page.getByRole('alert')).toContainText('No authorization code received.')
  await expect(page.getByRole('link', { name: 'Back to sign-in' })).toBeVisible()
  expect(await axe()).toEqual([])

  // A code whose state matches nothing stashed is refused as a
  // possible CSRF attempt, and no session is established.
  await page.goto('/auth/callback?code=fixture&state=not-the-stashed-state')
  await expect(page.getByRole('alert')).toContainText('Invalid state')
  await expect(page.getByRole('link', { name: 'Back to sign-in' })).toBeVisible()
  expect(await axe()).toEqual([])
  const me = await page.request.get(`${API_BASE}/api/me`)
  expect(me.status()).toBe(401)
})
