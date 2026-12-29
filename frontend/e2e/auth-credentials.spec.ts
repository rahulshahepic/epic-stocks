/**
 * E2E for the restricted-identity sign-in doors (directory reviewers and
 * internal test users) when a credential has lapsed: expired and revoked
 * credentials are refused exactly like a wrong password, and a session
 * whose credential dies mid-flight drops to a stable sign-in.
 * Requires the E2E backend (E2E_TEST=1, ADMIN_EMAIL=admin@e2e.test).
 */
import { createHmac } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import AxeBuilder from '@axe-core/playwright'
import { test, expect, request as playwrightRequest, type Browser, type BrowserContext, type Page } from '@playwright/test'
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
  return {
    status: response.status(),
    retryAfter: response.headers()['retry-after'] ?? null,
    body: await response.text(),
  }
}

async function revoke(adminPage: Page, kind: 'reviewers' | 'test-users', id: number) {
  // The manage calls take the account's exclusive lock; a live session
  // for that account (the mid-flight test) can hold the shared lock, so
  // go through the busy-retry helper rather than asserting first-try.
  const { outcome: preview } = await postRetryingBusy(
    () => managePost(adminPage, kind, id, { action: 'revoke' }))
  expect(preview.status, 'revoke preview').toBe(200)
  const { confirm } = JSON.parse(preview.body) as { confirm: string }
  expect(confirm).toBeTruthy()
  const { outcome: applied } = await postRetryingBusy(
    () => managePost(adminPage, kind, id, { action: 'revoke', confirm }))
  expect(applied.status, 'revoke apply').toBe(200)
  expect((JSON.parse(applied.body) as { applied: boolean }).applied).toBe(true)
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

    // Park the page off-app before revoking: the live session's
    // reads hold the synthetic account's shared lock, and under
    // suite load they can starve the revoke's exclusive lock past
    // the busy-retry budget. The session stays live in this context;
    // only the page's fetching stops. Returning to the app root is
    // the reload that takes the revocation's 401.
    await page.goto('about:blank')
    await revoke(adminPage, 'reviewers', reviewer.id)

    // The 401 handler answers with a full-page redirect, which can
    // abort the navigation itself — that abort is the expected path.
    await page.goto(`${API_BASE}/`).catch(() => {})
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

/** Mint a session JWT the way scaffold/auth.py's sign_jwt does.
 *  Only possible against the isolated E2E signing configuration
 *  (docker-compose.e2e.yml's disposable JWT_SECRET, wired to the
 *  runners as E2E_JWT_SECRET); never a production or staging secret,
 *  and no application endpoint is involved. */
function mintSession(secret: string, userId: number, expOffsetSeconds: number): string {
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const header = b64({ alg: 'HS256', typ: 'JWT' })
  const payload = b64({
    sub: String(userId), exp: now + expOffsetSeconds, sv: 0,
    siat: now + Math.min(expOffsetSeconds, 0) - 3600, typ: 'session',
  })
  const signature = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url')
  return `${header}.${payload}.${signature}`
}

test('a genuinely time-expired session is rejected by the server and lands on a stable sign-in', async ({ browser }) => {
  const secret = process.env.E2E_JWT_SECRET
  test.skip(!secret, 'E2E_JWT_SECRET is not set on this runner; the isolated E2E signing configuration is required')
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const page = await context.newPage()
  try {
    await loginAs(page, 'expired-session@e2e.test', 'Expired Session')
    const me = await (await page.request.get(`${API_BASE}/api/me`)).json() as { id: number }
    await navigateTo(page, 'Planning')
    await expect(page).toHaveURL(/\/planning$/)

    // Fixture control: an identically shaped token that has NOT
    // expired is accepted for the same account, proving the fixture
    // secret and claim shape are right and only the exp differs in
    // the expired case. Probed through an isolated request context
    // so the browser's own cookie jar is never touched: a direct
    // probe on the page's request context would share the jar, and
    // the rejection's Set-Cookie would sign the browser out before
    // the browser itself ever presented the expired cookie.
    const probe = await playwrightRequest.newContext({
      baseURL: API_BASE,
      extraHTTPHeaders: { Cookie: `session=${mintSession(secret!, me.id, 3600)}` },
    })
    const accepted = await probe.get('/api/me')
    expect(accepted.status()).toBe(200)
    expect((await accepted.json() as { id: number }).id).toBe(me.id)
    await probe.dispose()

    // Present the expired version to the browser itself, with both
    // cookies intact, and let the browser's own request take the
    // real 401.
    const cookies = await context.cookies()
    const session = cookies.find(c => c.name === 'session')
    const hint = cookies.find(c => c.name === 'auth_hint')
    expect(session).toBeTruthy()
    expect(hint).toBeTruthy()
    const planningUrl = page.url()
    // Stop the existing app from consuming the replacement cookie before
    // the test can observe the browser presenting it on the next load.
    await page.goto('about:blank')
    await context.addCookies([
      {
        name: 'session', value: mintSession(secret!, me.id, -3600),
        domain: session!.domain, path: session!.path,
        httpOnly: true, secure: session!.secure, sameSite: session!.sameSite,
      },
      {
        name: 'auth_hint', value: '1',
        domain: hint!.domain, path: hint!.path,
        httpOnly: false, secure: hint!.secure, sameSite: hint!.sameSite,
      },
    ])
    // Both cookies are in the jar before the browser asks for
    // anything: the rejection below is the server answering the
    // browser's own request, not a jar that was pre-cleared.
    const jar = await context.cookies()
    expect(jar.find(c => c.name === 'session')?.value).toContain('.')
    expect(jar.find(c => c.name === 'auth_hint')?.value).toBe('1')
    // Planning starts several authenticated API requests. Any of their
    // 401s can trigger sign-in and cancel the other in-flight requests.
    const appOrigin = new URL(planningUrl).origin
    await Promise.all([
      page.waitForResponse(response => {
        const url = new URL(response.url())
        return response.status() === 401 && url.origin === appOrigin && url.pathname.startsWith('/api/')
      }, { timeout: 15_000 }),
      // The sign-in redirect can abort the navigation itself.
      page.goto(planningUrl).catch(() => {}),
    ])
    await expect(page).toHaveURL(/\/login\?next=%2Fplanning/, { timeout: 15_000 })
    await expect(page.getByText('Connect an AI assistant')).toBeVisible({ timeout: 15_000 })
    await page.waitForTimeout(1_500)
    await expect(page).toHaveURL(/\/login\?next=%2Fplanning/)
    await expect.poll(async () => (await context.cookies()).find(c => c.name === 'session'),
      { timeout: 10_000 }).toBeUndefined()
    await expect.poll(async () => (await context.cookies()).find(c => c.name === 'auth_hint'),
      { timeout: 10_000 }).toBeUndefined()

    // A renewed sign-in returns to the kept destination.
    await page.request.post(`${API_BASE}/api/auth/test-login`, { data: { email: 'expired-session@e2e.test', name: 'Expired Session' } })
    await page.reload()
    await expect(page).toHaveURL(/\/planning$/, { timeout: 15_000 })
  } finally {
    await context.close()
  }
})

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']
const EVIDENCE_DIR = process.env.E2E_EVIDENCE_DIR

async function captureEvidence(page: Page, name: string) {
  if (!EVIDENCE_DIR) return
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await page.screenshot({ path: `${EVIDENCE_DIR}/${name}.png` })
}

async function tabUntilFocused(page: Page, locator: ReturnType<Page['getByRole']>, maxTabs = 60) {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  for (let i = 0; i < maxTabs; i++) {
    if (await locator.evaluate(el => el === document.activeElement).catch(() => false)) return
    await page.keyboard.press('Tab')
  }
  throw new Error('control not reachable by keyboard')
}

for (const theme of ['light', 'dark'] as const) {
  test(`a sign-out the server refuses keeps the session, and a retry signs out (${theme})`, async ({ browser }) => {
    const context = await browser.newContext({ serviceWorkers: 'block' })
    const page = await context.newPage()
    try {
      await page.emulateMedia({ colorScheme: theme })
      await loginAs(page, `logout-failure-${theme}@e2e.test`, 'Logout Failure')
      await navigateTo(page, 'Planning')
      await expect(page).toHaveURL(/\/planning$/)

      // The server cannot commit the sign-out (the invalidation write
      // failed): the entry point must not announce a sign-out that did
      // not happen. The session stays live and the control stays
      // available for a retry.
      await page.route('**/api/auth/logout', route =>
        route.fulfill({ status: 500, contentType: 'application/json', body: '{"detail":"Sign-out could not be completed. Please try again."}' }))
      const signOut = page.getByRole('button', { name: 'Sign out of your account' })
      // Keyboard operation: reach the control by Tab and trigger it
      // with Enter; the failure is announced accessibly, focus stays
      // on the control, and the error state is axe-clean.
      await tabUntilFocused(page, signOut)
      await page.keyboard.press('Enter')
      await expect(page.getByRole('alert')).toContainText('Could not sign out. You are still signed in', { timeout: 15_000 })
      await expect(signOut).toBeVisible()
      expect(await signOut.evaluate(el => el === document.activeElement)).toBe(true)
      expect(page.url()).not.toContain('/login')
      const stillMe = await page.request.get(`${API_BASE}/api/me`)
      expect(stillMe.status()).toBe(200)
      expect((await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()).violations).toEqual([])
      await captureEvidence(page, `signout-failure-header-${theme}-mobile`)

      // Retry by keyboard from the retained focus.
      await page.unroute('**/api/auth/logout')
      await page.keyboard.press('Enter')
      await expect(page).toHaveURL(/\/login/, { timeout: 15_000 })
      const gone = await page.request.get(`${API_BASE}/api/me`)
      expect(gone.status()).toBe(401)
    } finally {
      await context.close()
    }
  })
}

test('the refused sign-out error state holds up on the desktop layout', async ({ browser }) => {
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const page = await context.newPage()
  try {
    // loginAs asserts the mobile shell; widen after sign-in.
    await loginAs(page, 'logout-failure-desktop@e2e.test', 'Logout Failure Desktop')
    await page.setViewportSize({ width: 1280, height: 900 })
    await navigateTo(page, 'Planning')
    await page.route('**/api/auth/logout', route =>
      route.fulfill({ status: 500, contentType: 'application/json', body: '{"detail":"Sign-out could not be completed. Please try again."}' }))
    await page.getByRole('button', { name: 'Sign out of your account' }).click()
    await expect(page.getByRole('alert')).toContainText('Could not sign out. You are still signed in', { timeout: 15_000 })
    expect((await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()).violations).toEqual([])
    await captureEvidence(page, 'signout-failure-header-light-desktop')
    await page.unroute('**/api/auth/logout')
    await page.getByRole('button', { name: 'Sign out of your account' }).click()
    await expect(page).toHaveURL(/\/login/, { timeout: 15_000 })
  } finally {
    await context.close()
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

for (const theme of ['light', 'dark'] as const) {
  test(`a refused sign-out at the Settings entry point is announced and retryable (${theme})`, async ({ browser }) => {
    const context = await browser.newContext({ serviceWorkers: 'block' })
    const page = await context.newPage()
    try {
      await page.emulateMedia({ colorScheme: theme })
      await loginAs(page, `logout-failure-settings-${theme}@e2e.test`, 'Logout Failure Settings')
      await page.goto(`${API_BASE}/settings#account`)
      await page.route('**/api/auth/logout', route =>
        route.fulfill({ status: 500, contentType: 'application/json', body: '{"detail":"Sign-out could not be completed. Please try again."}' }))
      const signOut = page.getByRole('button', { name: 'Sign Out', exact: true })
      await tabUntilFocused(page, signOut)
      await page.keyboard.press('Enter')
      await expect(page.getByRole('alert')).toContainText('Could not sign out. You are still signed in', { timeout: 15_000 })
      expect(await signOut.evaluate(el => el === document.activeElement)).toBe(true)
      const stillMe = await page.request.get(`${API_BASE}/api/me`)
      expect(stillMe.status()).toBe(200)
      expect((await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()).violations).toEqual([])
      await captureEvidence(page, `signout-failure-settings-${theme}-mobile`)
      await page.unroute('**/api/auth/logout')
      await page.keyboard.press('Enter')
      await expect(page).toHaveURL(/\/login/, { timeout: 15_000 })
    } finally {
      await context.close()
    }
  })
}
