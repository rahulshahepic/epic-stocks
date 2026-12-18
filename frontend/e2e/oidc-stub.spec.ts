import AxeBuilder from '@axe-core/playwright'
import { test, expect, request as playwrightRequest } from '@playwright/test'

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

  test('a refresh held in a second tab cannot restore the shared session after sign-out', async ({ browser }) => {
    // Two pages, one cookie jar — the boundary the race actually
    // lives on. Tab B's mount refresh is held at a route gate with
    // its REAL re-issuing response; tab A signs out through the
    // normal control; only after tab A's clearing response has
    // verifiably emptied the jar is tab B's held response delivered.
    // Tab B's document stays alive throughout, so a cookie in that
    // late delivery can still land. Sign-out broadcasts its hold,
    // so tab B's refresh is cancelled by tab A's sign-out; without
    // that coordination the late delivery restores the session.
    const context = await browser.newContext({ serviceWorkers: 'block' })
    const tabA = await context.newPage()
    const tabB = await context.newPage()
    try {
      const first = await signInThroughStub(tabA, 'stub-tabs@example.test')

      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      let refreshInFlight!: () => void
      const inFlight = new Promise<void>((resolve) => { refreshInFlight = resolve })
      let refreshSettled!: () => void
      const refreshDone = new Promise<void>((resolve) => { refreshSettled = resolve })
      let heldReissuance = false
      await tabB.route('**/api/auth/refresh', async (route) => {
        const response = await route.fetch()
        // The held response must be a REAL re-issuance: a successful
        // refresh carrying a fresh session cookie. A failed or
        // cookie-less response could not restore anything, and this
        // test would prove nothing without it.
        const setCookie = response.headers()['set-cookie'] ?? ''
        heldReissuance = response.status() === 200 && /(?:^|, )session=/.test(setCookie)
        refreshInFlight()
        await gate
        // With the broadcast barrier, tab A's sign-out has already
        // cancelled this request in tab B, so there is nothing live
        // to deliver to. Without it, the request is alive and this
        // delivery is the resurrection.
        await route.fulfill({ response }).catch(() => {})
        refreshSettled()
      })

      // Tab B opens the app on the shared session; its mount
      // refresh is now provably in flight and held.
      await tabB.goto(`${BASE}/`)
      await inFlight
      expect(heldReissuance).toBe(true)

      // Tab A signs out. Wait for the clearing itself: the logout
      // response, and a jar with no session cookie.
      const clearing = tabA.waitForResponse(
        r => r.url().includes('/api/auth/logout') && r.status() === 200,
        { timeout: 15_000 },
      )
      await tabA.getByRole('button', { name: 'Sign out of your account' }).click()
      await clearing
      await expect.poll(async () => (await context.cookies()).find(c => c.name === 'session'),
        { timeout: 10_000 }).toBeUndefined()
      await expect(tabA).toHaveURL(/\/login/, { timeout: 15_000 })

      // Only now deliver tab B's held re-issuing response. Wait
      // for the page itself to receive it (on code without the
      // barrier the request is alive and the response reaches tab
      // B, cookie and all; with the barrier the request was
      // cancelled and no response ever arrives).
      const delivered = tabB.waitForResponse(
        r => r.url().includes('/api/auth/refresh'),
        { timeout: 10_000 },
      ).catch(() => null)
      release()
      await refreshDone
      await delivered
      await expect.poll(async () => (await context.cookies()).find(c => c.name === 'session'),
        { timeout: 10_000 }).toBeUndefined()
      await expect.poll(async () => (await context.cookies()).find(c => c.name === 'auth_hint'),
        { timeout: 10_000 }).toBeUndefined()
      expect((await tabB.request.get(`${API}/api/me`)).status()).toBe(401)

      await providerSignIn(tabA, 'stub-tabs@example.test')
      await expect(tabA).not.toHaveURL(/auth\/callback/, { timeout: 15_000 })
      const secondResponse = await tabA.request.get(`${API}/api/me`)
      expect(secondResponse.ok(), `GET /api/me → ${secondResponse.status()}`).toBeTruthy()
      expect((await secondResponse.json() as { id: number }).id).toBe(first.id)
    } finally {
      await context.close()
    }
  })

  test('a held re-issuance and a late-joining tab cannot resurrect the session either', async ({ browser }) => {
    // The joiner case, with the held refresh belonging to the
    // joiner itself. Tab A's logout REQUEST is held before it
    // reaches the server (route.fetch() would apply the response's
    // clearing cookies to the shared jar at fetch time, which is
    // not what holding a response means in a real browser). Tab C
    // opens while the sign-out is in flight — after tab A's
    // broadcast, so no client-side coordination reaches it — and
    // its mount refresh is admitted and held with its real
    // re-issuing response; the held route's completion is observed
    // explicitly before the test goes on. What a held response
    // cannot model in this harness is the network delivery into
    // the jar AFTER the clearing (the fetch applied its cookies
    // before it), so the presentation steps stock the exact
    // delivered token into the jar, as detailed below. The token
    // belongs to the lineage the server invalidated at logout:
    // presented on its own and from the browser it is refused,
    // and the joiner's next load lands on sign-in.
    const context = await browser.newContext({ serviceWorkers: 'block' })
    const tabA = await context.newPage()
    const tabC = await context.newPage()
    try {
      const first = await signInThroughStub(tabA, 'stub-joiner@example.test')

      let releaseLogout!: () => void
      const logoutGate = new Promise<void>((resolve) => { releaseLogout = resolve })
      let logoutHeld!: () => void
      const logoutInFlight = new Promise<void>((resolve) => { logoutHeld = resolve })
      await tabA.route('**/api/auth/logout', async (route) => {
        logoutHeld()
        await logoutGate
        await route.continue()
      })
      await tabA.getByRole('button', { name: 'Sign out of your account' }).click()
      await logoutInFlight

      let releaseRefresh!: () => void
      const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve })
      let refreshHeld!: () => void
      const refreshInFlight = new Promise<void>((resolve) => { refreshHeld = resolve })
      let refreshSettled!: () => void
      const refreshDelivered = new Promise<void>((resolve) => { refreshSettled = resolve })
      let heldReissuance = false
      let heldToken: string | undefined
      await tabC.route('**/api/auth/refresh', async (route) => {
        const response = await route.fetch()
        const setCookie = response.headers()['set-cookie'] ?? ''
        heldReissuance = response.status() === 200 && /(?:^|, )session=/.test(setCookie)
        heldToken = /(?:^|, )session=([^;,]+)/.exec(setCookie)?.[1]
        refreshHeld()
        await refreshGate
        await route.fulfill({ response })
        refreshSettled()
      })
      await tabC.goto(`${BASE}/`)
      await refreshInFlight
      expect(heldReissuance).toBe(true)
      // The joiner was genuinely admitted on the live session, and
      // its document stays settled with the refresh still held: it
      // issues no request of its own after this point, so nothing
      // aborts the held fetch before the delivery.
      await expect(tabC.getByRole('button', { name: 'Sign out of your account' })).toBeVisible({ timeout: 15_000 })

      // The clearing lands; the jar is verifiably empty.
      const clearing = tabA.waitForResponse(
        r => r.url().includes('/api/auth/logout') && r.status() === 200,
        { timeout: 15_000 },
      )
      releaseLogout()
      await clearing
      await expect(tabA).toHaveURL(/\/login/, { timeout: 15_000 })
      await expect.poll(async () => (await context.cookies()).find(c => c.name === 'session'),
        { timeout: 10_000 }).toBeUndefined()

      // Deliver the joiner's held re-issuance. The token it carries
      // was captured from the response itself before delivery: the
      // jar is not a stable witness afterwards, because the
      // joiner's own next request presents the token, is refused,
      // and the refusal clears the jar again — correctly, but
      // racily for an observer.
      expect(heldToken, 'the held response carries the re-issued session cookie').toBeTruthy()
      releaseRefresh()
      await refreshDelivered
      // Place the delivered token in the jar for the reload
      // below. A held response cannot model a post-clearing
      // delivery in this harness: route.fetch applies the
      // response's cookies at fetch time (before the clearing),
      // and the fulfilment does not re-apply them afterwards, so
      // the jar the reload presents is stocked directly, with the
      // cleared cookie's own attributes. What the reload then
      // proves is the browser-level claim: a browser holding this
      // exact late-delivered token after the sign-out presents it,
      // is refused (the 401 is observed on the page itself), and
      // the refusal clears the jar.
      await expect.poll(async () => (await context.cookies()).find(c => c.name === 'auth_hint'),
        { timeout: 10_000 }).toBeUndefined()
      // A real re-issuance sets both cookies; the hint is what
      // makes the app present the session on its next load at all.
      await context.addCookies([
        {
          name: 'session', value: heldToken!,
          domain: '127.0.0.1', path: '/',
          httpOnly: true, secure: false, sameSite: 'Lax',
        },
        {
          name: 'auth_hint', value: '1',
          domain: '127.0.0.1', path: '/',
          httpOnly: false, secure: false, sameSite: 'Lax',
        },
      ])
      expect((await context.cookies()).find(c => c.name === 'session')?.value).toBe(heldToken)

      // The exact delivered token, presented on its own, is refused.
      const deliveredToken = heldToken
      const probe = await playwrightRequest.newContext({
        baseURL: API,
        extraHTTPHeaders: { Cookie: `session=${deliveredToken}` },
      })
      expect((await probe.get('/api/me')).status()).toBe(401)
      await probe.dispose()

      // Presented from the browser itself, the delivered token is
      // refused, and the refusal's clearing empties the jar. (The
      // joiner's app does not present it on its own: the first
      // tab's sign-out already cleared the shared local session
      // state, so the app goes straight to sign-in — the token is
      // dead weight in the jar until anything presents it, and the
      // first presentation kills it.)
      const presented = await tabC.request.get(`${API}/api/me`)
      expect(presented.status()).toBe(401)
      await tabC.reload()
      await expect(tabC).toHaveURL(/\/login/, { timeout: 15_000 })
      await expect.poll(async () => (await context.cookies()).find(c => c.name === 'session'),
        { timeout: 10_000 }).toBeUndefined()
      await expect.poll(async () => (await context.cookies()).find(c => c.name === 'auth_hint'),
        { timeout: 10_000 }).toBeUndefined()

      await providerSignIn(tabA, 'stub-joiner@example.test')
      await expect(tabA).not.toHaveURL(/auth\/callback/, { timeout: 15_000 })
      const secondResponse = await tabA.request.get(`${API}/api/me`)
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
