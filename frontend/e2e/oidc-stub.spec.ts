import { test, expect } from '@playwright/test'

// The controlled-provider OIDC journeys: the app's own stub IdP
// (backend/scaffold/routers/test_idp.py, E2E_TEST only) is configured
// as the "stub" provider in the E2E environment, so the browser runs
// the real flow — login page, provider authorize page, AuthCallback,
// session — with no external identity provider and no personal IdP.
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:5173'
const API = process.env.E2E_API_URL ?? BASE

async function signInThroughStub(page: import('@playwright/test').Page, email: string) {
  await page.goto(`${BASE}/login`)
  await page.getByRole('button', { name: 'Sign in with Stub IdP' }).click()
  // The browser leaves the app for the stub's authorize page.
  await expect(page.getByRole('heading', { name: 'Stub identity provider' })).toBeVisible({ timeout: 15_000 })
  await page.getByLabel(/Email/).fill(email)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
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
    const out = await page.request.post(`${API}/api/auth/logout`)
    expect(out.ok(), `logout → ${out.status()}`).toBeTruthy()
    expect((await page.request.get(`${API}/api/me`)).status()).toBe(401)
    const second = await signInThroughStub(page, 'stub-return@example.test')
    expect(second.id).toBe(first.id)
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
