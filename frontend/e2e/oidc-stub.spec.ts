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
    // Park the page off-app before signing out. A live shell races
    // the logout two ways: an in-flight request carrying the old
    // cookie can land after the logout response and re-issue a
    // session cookie into the shared jar (the host CI flake that
    // read /api/me as 200 right after a successful logout), and the
    // shell's own dead-session redirect can abort the test's
    // navigation to /login (the Compose failure). Parked, neither
    // race exists: no page request is in flight and nothing
    // self-navigates.
    await page.goto('about:blank')
    const out = await page.request.post(`${API}/api/auth/logout`)
    expect(out.ok(), `logout → ${out.status()}`).toBeTruthy()
    expect((await page.request.get(`${API}/api/me`)).status()).toBe(401)
    await page.goto(`${BASE}/login`)
    await expect(page.getByRole('button', { name: 'Sign in with Stub IdP' })).toBeVisible({ timeout: 15_000 })
    await providerSignIn(page, 'stub-return@example.test')
    await expect(page).not.toHaveURL(/auth\/callback/, { timeout: 15_000 })
    const secondResponse = await page.request.get(`${API}/api/me`)
    expect(secondResponse.ok(), `GET /api/me → ${secondResponse.status()}`).toBeTruthy()
    const second = await secondResponse.json() as { id: number }
    expect(second.id).toBe(first.id)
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
