/**
 * E2E for account entry edges: ordinary sign-out, the mid-session 401
 * return route, and the directory reviewer sign-in's negative path.
 * Requires the E2E backend (E2E_TEST=1, ADMIN_EMAIL=admin@e2e.test).
 */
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
