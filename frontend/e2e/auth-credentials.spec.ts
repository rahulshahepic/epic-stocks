/**
 * E2E for the restricted-identity sign-in doors (directory reviewers and
 * internal test users) when a credential has lapsed: expired and revoked
 * credentials are refused exactly like a wrong password, and a session
 * whose credential dies mid-flight drops to a stable sign-in.
 * Requires the E2E backend (E2E_TEST=1, ADMIN_EMAIL=admin@e2e.test).
 */
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { loginAs, navigateTo, postRetryingBusy, type PostOutcome } from './helpers'

const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:5173'
const API_BASE = process.env.E2E_API_URL ?? BASE_URL

async function adminContext(browser: Browser) {
  const context = await browser.newContext()
  const page = await context.newPage()
  await loginAs(page, 'admin@e2e.test', 'Admin User')
  return { context, page }
}

async function provisionReviewer(adminPage: Page) {
  const provision = await adminPage.request.post(`${API_BASE}/api/admin/reviewers/access`, {
    data: { platform: 'anthropic', scenario: 'empty', days: 7 },
  })
  expect(provision.ok(), `reviewer provision → ${provision.status()}`).toBeTruthy()
  const issued = await provision.json() as { login: string; password: string }
  const list = await adminPage.request.get(`${API_BASE}/api/admin/reviewers`)
  expect(list.ok()).toBeTruthy()
  const rows = await list.json() as Array<{ id: number; login: string }>
  const row = rows.find(r => r.login === issued.login)
  expect(row, 'provisioned reviewer appears in the admin list').toBeTruthy()
  return { id: row!.id, login: issued.login, password: issued.password }
}

async function provisionTestUser(adminPage: Page) {
  const provision = await adminPage.request.post(`${API_BASE}/api/admin/test-users/access`, {
    data: { label: `Credential door ${Date.now()}`, scenario: 'empty', days: 7 },
  })
  expect(provision.ok(), `test-user provision → ${provision.status()}`).toBeTruthy()
  const issued = await provision.json() as { id: number; login: string; password: string }
  expect(issued.id).toBeTruthy()
  return issued
}

async function managePost(adminPage: Page, kind: 'reviewers' | 'test-users', id: number,
  data: { action: string; confirm?: string }): Promise<PostOutcome> {
  const response = await adminPage.request.post(`${API_BASE}/api/admin/${kind}/${id}/manage`, { data })
  let body: unknown = null
  try { body = await response.json() } catch { /* non-JSON body */ }
  return {
    status: response.status(),
    ok: response.ok(),
    retryAfter: response.headers()['retry-after'] ?? null,
    body,
  }
}

async function revoke(adminPage: Page, kind: 'reviewers' | 'test-users', id: number) {
  // The manage calls take the account's exclusive lock; a live session
  // for that account (the mid-flight test) can hold the shared lock, so
  // go through the busy-retry helper rather than asserting first-try.
  const { outcome: preview } = await postRetryingBusy(
    () => managePost(adminPage, kind, id, { action: 'revoke' }))
  expect(preview.ok, `revoke preview → ${preview.status}`).toBeTruthy()
  const { confirm } = preview.body as { confirm: string }
  expect(confirm).toBeTruthy()
  const { outcome: applied } = await postRetryingBusy(
    () => managePost(adminPage, kind, id, { action: 'revoke', confirm }))
  expect(applied.ok, `revoke apply → ${applied.status}`).toBeTruthy()
  expect((applied.body as { applied: boolean }).applied).toBe(true)
}

/** Submit one of the server-rendered credential forms in a real page and
 *  return the POST response's status and body text. */
async function submitCredentialForm(page: Page, door: '/reviewer-login' | '/test-user-login',
  login: string, password: string) {
  await page.goto(`${API_BASE}${door}`)
  await page.locator('input[name="login"]').fill(login)
  await page.locator('input[name="password"]').fill(password)
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().includes(door) && r.request().method() === 'POST'),
    page.getByRole('button', { name: 'Sign in to fictional account' }).click(),
  ])
  return { status: response.status(), text: await response.text() }
}

async function expectNoSession(context: BrowserContext) {
  const cookies = await context.cookies()
  expect(cookies.find(c => c.name === 'session')).toBeUndefined()
  expect(cookies.find(c => c.name === 'auth_hint')).toBeUndefined()
}

test('a revoked reviewer credential is refused at the sign-in door exactly like a wrong password', async ({ browser }) => {
  const { context: adminCtx, page: adminPage } = await adminContext(browser)
  const attemptContext = await browser.newContext()
  const page = await attemptContext.newPage()
  try {
    const reviewer = await provisionReviewer(adminPage)

    const wrong = await submitCredentialForm(page, '/reviewer-login', reviewer.login, 'definitely-wrong-password')
    expect(wrong.status).toBe(401)
    expect(wrong.text).toContain('Reviewer credentials are invalid or expired')
    await expectNoSession(attemptContext)

    await revoke(adminPage, 'reviewers', reviewer.id)

    const revoked = await submitCredentialForm(page, '/reviewer-login', reviewer.login, reviewer.password)
    expect(revoked.status).toBe(401)
    // Byte-identical: the door does not disclose that this credential
    // exists but has been revoked.
    expect(revoked.text).toBe(wrong.text)
    await expectNoSession(attemptContext)
  } finally {
    await attemptContext.close()
    await adminCtx.close()
  }
})

test('a reviewer session revoked mid-flight drops to a stable sign-in', async ({ browser }) => {
  const { context: adminCtx, page: adminPage } = await adminContext(browser)
  const context = await browser.newContext()
  const page = await context.newPage()
  try {
    const reviewer = await provisionReviewer(adminPage)
    await page.goto(`${API_BASE}/reviewer-login`)
    await page.locator('input[name="login"]').fill(reviewer.login)
    await page.locator('input[name="password"]').fill(reviewer.password)
    await Promise.all([
      page.waitForURL(url => url.pathname === '/', { timeout: 15_000 }),
      page.getByRole('button', { name: 'Sign in to fictional account' }).click(),
    ])
    const me = await page.request.get(`${API_BASE}/api/me`)
    expect(me.ok()).toBeTruthy()

    await revoke(adminPage, 'reviewers', reviewer.id)

    // The 401 handler answers with a full-page redirect, which can
    // abort the reload itself — that abort is the expected path.
    await page.reload().catch(() => {})
    await expect(page).toHaveURL(/\/login/, { timeout: 15_000 })
    await page.waitForTimeout(1_500)
    await expect(page).toHaveURL(/\/login/)
    const after = await page.request.get(`${API_BASE}/api/me`)
    expect(after.status()).toBe(401)
  } finally {
    await context.close()
    await adminCtx.close()
  }
})

test('the test-user sign-in door refuses a wrong password and a revoked credential identically', async ({ browser }) => {
  const { context: adminCtx, page: adminPage } = await adminContext(browser)
  const attemptContext = await browser.newContext()
  const page = await attemptContext.newPage()
  try {
    const user = await provisionTestUser(adminPage)

    const wrong = await submitCredentialForm(page, '/test-user-login', user.login, 'definitely-wrong-password')
    expect(wrong.status).toBe(401)
    expect(wrong.text).toContain('Test user credentials are invalid or expired')
    await expectNoSession(attemptContext)

    await revoke(adminPage, 'test-users', user.id)

    const revoked = await submitCredentialForm(page, '/test-user-login', user.login, user.password)
    expect(revoked.status).toBe(401)
    expect(revoked.text).toBe(wrong.text)
    await expectNoSession(attemptContext)
  } finally {
    await attemptContext.close()
    await adminCtx.close()
  }
})

test('a session cookie that no longer validates lands on a stable sign-in with the destination kept', async ({ browser }) => {
  const context = await browser.newContext()
  const page = await context.newPage()
  try {
    await loginAs(page, 'dead-cookie@e2e.test', 'Dead Cookie')
    await navigateTo(page, 'Planning')
    await expect(page).toHaveURL(/\/planning$/)

    // Replace the session cookie with a value that cannot validate.
    // The server's rejection must clear both cookies and park the
    // browser on sign-in — the readable auth_hint must not bounce it
    // back to the page that just rejected it.
    const cookies = await context.cookies()
    const session = cookies.find(c => c.name === 'session')
    expect(session).toBeTruthy()
    await context.addCookies([{
      name: 'session', value: 'dead.session.value',
      domain: session!.domain, path: session!.path,
      httpOnly: true, secure: session!.secure, sameSite: session!.sameSite,
    }])
    await page.reload().catch(() => {})
    await expect(page).toHaveURL(/\/login\?next=%2Fplanning/, { timeout: 15_000 })
    await expect(page.getByText('Connect an AI assistant')).toBeVisible({ timeout: 15_000 })
    await page.waitForTimeout(1_500)
    await expect(page).toHaveURL(/\/login\?next=%2Fplanning/)
    await expect.poll(async () => (await context.cookies()).find(c => c.name === 'session'),
      { timeout: 10_000 }).toBeUndefined()
    await expect.poll(async () => (await context.cookies()).find(c => c.name === 'auth_hint'),
      { timeout: 10_000 }).toBeUndefined()
  } finally {
    await context.close()
  }
})
