import AxeBuilder from '@axe-core/playwright'
import { test, expect } from '@playwright/test'

// The controlled-provider OIDC journeys: the app's own stub IdP
// (backend/scaffold/routers/test_idp.py, E2E_TEST only) is configured
// as the "stub" provider in the E2E environment, so the browser runs
// the real flow — login page, provider authorize page, AuthCallback,
// session — with no external identity provider and no personal IdP.
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:5173'
const API = process.env.E2E_API_URL ?? BASE

/** The provider half of the journey, starting from the app's login
 *  page already on screen: choose the stub provider, complete its
 *  authorize form, and submit. */
async function providerSignIn(
  page: import('@playwright/test').Page,
  email: string,
  options: { fault?: string } = {},
) {
  await page.getByRole('button', { name: 'Sign in with Stub IdP' }).click()
  // The browser leaves the app for the stub's authorize page.
  await expect(page.getByRole('heading', { name: 'Stub identity provider' })).toBeVisible({ timeout: 15_000 })
  await page.getByLabel(/Email/).fill(email)
  if (options.fault) await page.getByLabel(/Fault/).selectOption(options.fault)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
}

async function startStubSignIn(
  page: import('@playwright/test').Page,
  email: string,
  options: { startPath?: string, fault?: string } = {},
) {
  await page.goto(`${BASE}${options.startPath ?? '/login'}`)
  await providerSignIn(page, email, options)
}

async function signInThroughStub(
  page: import('@playwright/test').Page,
  email: string,
  options: { startPath?: string } = {},
) {
  await startStubSignIn(page, email, options)
  // Back through the app's callback, landing signed in.
  await expect(page).not.toHaveURL(/auth\/callback/, { timeout: 15_000 })
  const me = await page.request.get(`${API}/api/me`)
  expect(me.ok(), `GET /api/me → ${me.status()}`).toBeTruthy()
  return me.json() as Promise<{ id: number, email: string }>
}

test.describe('OIDC sign-in through the stub provider (browser)', () => {
  test('the full flow signs in with the identity chosen at the provider', async ({ page }) => {
    const me = await signInThroughStub(page, 'stub-journey@example.test')
    expect(me.email).toBe('stub-journey@example.test')
    // The signed-in shell is up: an empty account opens on the import
    // invitation, not the login page.
    await expect(page.getByRole('heading', { name: 'Get your stock in' })).toBeVisible({ timeout: 15_000 })
    const cookies = await page.context().cookies()
    expect(cookies.some(c => c.name === 'session' && c.httpOnly)).toBe(true)
  })

  test('signing out and back in returns the same account for the same identity', async ({ page }) => {
    const first = await signInThroughStub(page, 'stub-return@example.test')
    // The normal sign-out control, not an API logout: the criterion
    // is the UI flow a user actually takes.
    await page.getByRole('button', { name: 'Sign out of your account' }).click()
    await expect(page).toHaveURL(/\/login/, { timeout: 15_000 })
    await expect.poll(async () => (await page.context().cookies()).find(c => c.name === 'session'),
      { timeout: 10_000 }).toBeUndefined()
    expect((await page.request.get(`${API}/api/me`)).status()).toBe(401)
    await providerSignIn(page, 'stub-return@example.test')
    await expect(page).not.toHaveURL(/auth\/callback/, { timeout: 15_000 })
    const secondResponse = await page.request.get(`${API}/api/me`)
    expect(secondResponse.ok(), `GET /api/me → ${secondResponse.status()}`).toBeTruthy()
    const second = await secondResponse.json() as { id: number }
    expect(second.id).toBe(first.id)
  })

  test('a refresh in flight when the user signs out cannot restore the session', async ({ browser }) => {
    // The race, controlled deterministically: the mount refresh's
    // REAL server response (fetched through the route, Set-Cookie
    // and all) is held back from the page while the user signs out
    // through the normal control. Sign-out must order itself after
    // the in-flight refresh; a logout that completes first is undone
    // when the held response is finally delivered, because it
    // re-issues the session cookie.
    const context = await browser.newContext({ serviceWorkers: 'block' })
    const page = await context.newPage()
    try {
      const first = await signInThroughStub(page, 'stub-race@example.test')

      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      let refreshInFlight!: () => void
      const inFlight = new Promise<void>((resolve) => { refreshInFlight = resolve })
      const order: string[] = []
      await page.route('**/api/auth/refresh', async (route) => {
        const response = await route.fetch()
        refreshInFlight()
        await gate
        order.push('refresh-delivered')
        await route.fulfill({ response })
      })
      page.on('response', (response) => {
        if (response.url().includes('/api/auth/logout')) order.push('logout-answered')
      })

      // A fresh mount fires a fresh refresh; it is now provably in
      // flight, its real response held at the gate.
      await page.reload()
      await inFlight

      await page.getByRole('button', { name: 'Sign out of your account' }).click()
      // Give an unordered logout its chance to answer while the
      // refresh is still held, then deliver the refresh response.
      await page.waitForTimeout(1_500)
      release()

      await expect(page).toHaveURL(/\/login/, { timeout: 15_000 })
      // The refresh was delivered before the logout was answered:
      // the clearing is the last word.
      expect(order.indexOf('refresh-delivered')).toBeGreaterThanOrEqual(0)
      expect(order.indexOf('logout-answered')).toBeGreaterThan(order.indexOf('refresh-delivered'))
      await expect.poll(async () => (await context.cookies()).find(c => c.name === 'session'),
        { timeout: 10_000 }).toBeUndefined()
      await expect.poll(async () => (await context.cookies()).find(c => c.name === 'auth_hint'),
        { timeout: 10_000 }).toBeUndefined()
      expect((await page.request.get(`${API}/api/me`)).status()).toBe(401)
      await expect(page.getByRole('button', { name: 'Sign in with Stub IdP' })).toBeVisible({ timeout: 15_000 })

      await providerSignIn(page, 'stub-race@example.test')
      await expect(page).not.toHaveURL(/auth\/callback/, { timeout: 15_000 })
      const secondResponse = await page.request.get(`${API}/api/me`)
      expect(secondResponse.ok(), `GET /api/me → ${secondResponse.status()}`).toBeTruthy()
      expect((await secondResponse.json() as { id: number }).id).toBe(first.id)
    } finally {
      await context.close()
    }
  })

  test('a signed-out visit to a returnable route lands back there after sign-in', async ({ page }) => {
    const me = await signInThroughStub(page, 'stub-return@example.test', { startPath: '/planning' })
    expect(me.email).toBe('stub-return@example.test')
    await expect(page).toHaveURL(`${BASE}/planning`, { timeout: 15_000 })
  })

  for (const fault of ['expired', 'wrong-key', 'no-email']) {
    test(`the ${fault} provider fault lands on the callback error screen, with no session`, async ({ page }) => {
      await startStubSignIn(page, `stub-${fault}@example.test`, { fault })
      await expect(page).toHaveURL(/auth\/callback/, { timeout: 15_000 })
      await expect(page.getByRole('alert')).toContainText('Unauthorized', { timeout: 15_000 })
      expect((await page.request.get(`${API}/api/me`)).status()).toBe(401)
      const cookies = await page.context().cookies()
      expect(cookies.some(c => c.name === 'session')).toBe(false)
    })
  }

  test('the exchange-failure error screen is axe-clean in both themes', async ({ page }) => {
    await startStubSignIn(page, 'stub-axe@example.test', { fault: 'wrong-key' })
    await expect(page).toHaveURL(/auth\/callback/, { timeout: 15_000 })
    await expect(page.getByRole('alert')).toContainText('Unauthorized', { timeout: 15_000 })
    const axe = async () => (await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations
    expect(await axe()).toEqual([])
    // No reload for the dark scan: the first exchange consumed the
    // code and cleared the stashed state, so a reload would land on
    // the invalid-state variant instead. Emulating the scheme flips
    // the rendered theme in place.
    await page.emulateMedia({ colorScheme: 'dark' })
    await expect(page.getByRole('alert')).toContainText('Unauthorized', { timeout: 15_000 })
    expect(await axe()).toEqual([])
  })

  test('cancelling at the provider lands on the callback error screen, with no session', async ({ page }) => {
    await page.goto(`${BASE}/login`)
    await page.getByRole('button', { name: 'Sign in with Stub IdP' }).click()
    await expect(page.getByRole('heading', { name: 'Stub identity provider' })).toBeVisible({ timeout: 15_000 })
    await page.getByRole('button', { name: 'Cancel' }).click()
    await expect(page).toHaveURL(/auth\/callback/, { timeout: 15_000 })
    await expect(page.getByText('Sign-in was cancelled at the provider')).toBeVisible({ timeout: 15_000 })
    expect((await page.request.get(`${API}/api/me`)).status()).toBe(401)
    const cookies = await page.context().cookies()
    expect(cookies.some(c => c.name === 'session')).toBe(false)
  })
})
