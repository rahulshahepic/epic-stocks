/**
 * Package 10 (#955): the full AI-authorization lifecycle through the normal
 * browser entry points — consent grant/deny, narrower scopes, granted and
 * refused write tools, code expiry and recovery, Settings disconnect and
 * reconnect, redirect rejection, admin revocation, and the Admin AI
 * controls (redirect-rule lifecycle, approval request disposition and the
 * admin action journal). Backend unit suites pin the protocol mechanics;
 * this spec proves the user-visible journeys and persisted read-back.
 *
 * The assistant callback is a loopback HTTP receiver owned by this spec, so
 * the browser's redirect is genuinely delivered and asserted — no external
 * service is ever contacted, and a callback that fails to arrive fails the
 * test instead of being waved through.
 *
 * Requires the standard E2E backend (E2E_TEST=1, ADMIN_EMAIL=admin@e2e.test).
 * All accounts, clients and redirect rules are synthetic and unique per test.
 */
import { createHash, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs } from './helpers'

const BACKEND = process.env.VITE_BACKEND_ORIGIN ?? 'http://localhost:8000'
const API = process.env.E2E_API_URL ?? BACKEND
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:5173'
const ADMIN_EMAIL = 'admin@e2e.test'

const axe = (page: Page) =>
  new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()

// ── Loopback assistant callback ─────────────────────────────────────────────
// The OAuth server permits http loopback redirect URIs when the server has
// no DOMAIN (the E2E configuration), which is how a locally run MCP client
// authorizes. Callbacks are matched by their unique state value, so a late
// or stray delivery can never satisfy the wrong test.
let callbackServer: Server
let callbackOrigin = ''
const callbackBuffer = new Map<string, URLSearchParams>()
const callbackWaiters = new Map<string, (params: URLSearchParams) => void>()

test.beforeAll(async () => {
  callbackServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<title>Assistant callback (test)</title>Callback received (test)')
    const state = url.searchParams.get('state') ?? ''
    const waiter = callbackWaiters.get(state)
    if (waiter) {
      callbackWaiters.delete(state)
      waiter(url.searchParams)
    } else {
      callbackBuffer.set(state, url.searchParams)
    }
  })
  await new Promise<void>(resolve => callbackServer.listen(0, '127.0.0.1', resolve))
  const address = callbackServer.address()
  if (!address || typeof address !== 'object') throw new Error('callback server has no address')
  callbackOrigin = `http://127.0.0.1:${address.port}`
})

test.afterAll(async () => {
  await new Promise(resolve => callbackServer.close(resolve))
})

const callbackUri = () => `${callbackOrigin}/callback`

function nextCallback(state: string): Promise<URLSearchParams> {
  const buffered = callbackBuffer.get(state)
  if (buffered) {
    callbackBuffer.delete(state)
    return Promise.resolve(buffered)
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      callbackWaiters.delete(state)
      reject(new Error(`consent callback for state ${state} never reached the loopback receiver`))
    }, 20_000)
    callbackWaiters.set(state, params => {
      clearTimeout(timer)
      resolve(params)
    })
  })
}

function pkce() {
  const verifier = 'v'.repeat(43) + randomUUID().replace(/-/g, '')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

async function registerClient(request: APIRequestContext, name: string, admin = false) {
  const registration = await request.post(`${API}/${admin ? 'admin-oauth' : 'oauth'}/register`, {
    data: { client_name: name, redirect_uris: [callbackUri()], token_endpoint_auth_method: 'none' },
  })
  expect(registration.status(), await registration.text()).toBe(201)
  return (await registration.json()).client_id as string
}

function authorizeUrl(clientId: string, scope: string, admin = false, redirect = '') {
  const { verifier, challenge } = pkce()
  const state = `st-${randomUUID()}`
  const query = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirect || callbackUri(),
    code_challenge: challenge, code_challenge_method: 'S256', scope, state,
  })
  return { url: `${API}/${admin ? 'admin-oauth' : 'oauth'}/authorize?${query}`, verifier, state }
}

/**
 * Click Connect/Cancel on the consent page and return the callback the
 * loopback receiver actually got. The browser must end up on the loopback
 * origin: anything else means the redirect left for somewhere unplanned.
 */
async function submitConsent(page: Page, button: 'Connect' | 'Cancel', state: string,
  viaKeyboard = false) {
  const consentUrl = new URL(page.url())
  const control = page.getByRole('button', { name: button, exact: true })
  const [decision] = await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url())
      return response.request().method() === 'POST'
        && url.origin === consentUrl.origin && url.pathname === consentUrl.pathname
    }),
    viaKeyboard ? control.press('Enter') : control.click(),
  ])
  expect(decision.status(), 'consent form redirects after submission').toBe(302)

  // Start the callback wait after the consent response. The receiver buffers
  // requests that get here first, so a fast redirect still counts.
  const [params] = await Promise.all([
    nextCallback(state),
    page.waitForURL(url => url.origin === callbackOrigin && url.pathname === '/callback'),
  ])
  expect(params.get('state')).toBe(state)
  return params
}

/**
 * Consent without a browser: the authorize page and the consent POST are
 * driven through the request context with redirects disabled, so the
 * code is read from the 302 Location and is never delivered anywhere —
 * no navigation, no DNS, no proxy traffic for the redirect host. Used
 * for rule-covered provider patterns, which must not be navigated to;
 * the loopback tests remain the browser callback proof.
 */
async function apiConsentCode(request: APIRequestContext, clientId: string,
  scope: string, redirectUri: string) {
  const attempt = authorizeUrl(clientId, scope, false, redirectUri)
  const consentPage = await request.get(attempt.url, { maxRedirects: 0 })
  // The authorized consent screen must actually be displayed: a fresh
  // grant answers 200 with the form, never a silent redirect — anything
  // else fails here rather than being read as a code source.
  expect(consentPage.status(), await consentPage.text()).toBe(200)
  const html = await consentPage.text()
  const hidden = (name: string) =>
    new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1]
  const requestToken = hidden('request')
  const csrf = hidden('csrf')
  expect(requestToken, 'consent form carries a request token').toBeTruthy()
  expect(csrf, 'consent form carries a csrf token').toBeTruthy()
  const form = new URLSearchParams()
  form.set('request', requestToken!)
  form.set('csrf', csrf!)
  form.set('permission_selection', '1')
  for (const part of scope.split(' ')) form.append('selected_scope', part)
  form.set('decision', 'allow')
  const consent = await request.post(`${API}/oauth/authorize`, {
    data: form.toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    maxRedirects: 0,
  })
  expect(consent.status(), await consent.text()).toBe(302)
  const location = consent.headers()['location']
  expect(location, 'consent redirects to the callback').toBeTruthy()
  // The redirect must be exactly the registered callback: same origin
  // and path, this attempt's state, and a non-empty code.
  const callback = new URL(location)
  const registered = new URL(redirectUri)
  expect(callback.origin).toBe(registered.origin)
  expect(callback.pathname).toBe(registered.pathname)
  expect(callback.searchParams.get('state')).toBe(attempt.state)
  const code = callback.searchParams.get('code')
  expect(code, 'callback carries a code').toBeTruthy()
  return { code, verifier: attempt.verifier }
}

async function exchange(request: APIRequestContext, code: string, verifier: string,
  clientId: string, admin = false) {
  return request.post(`${API}/${admin ? 'admin-oauth' : 'oauth'}/token`, {
    form: {
      grant_type: 'authorization_code', code, redirect_uri: callbackUri(),
      client_id: clientId, code_verifier: verifier,
    },
  })
}

async function mcp(request: APIRequestContext, token: string, method: string,
  params: Record<string, unknown> = {}, admin = false) {
  return request.post(`${API}/${admin ? 'admin-mcp' : 'mcp'}`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { jsonrpc: '2.0', id: 1, method, params },
  })
}

async function toolNames(request: APIRequestContext, token: string, admin = false) {
  const response = await mcp(request, token, 'tools/list', {}, admin)
  expect(response.ok(), await response.text()).toBeTruthy()
  const body = await response.json()
  return (body.result.tools as { name: string }[]).map(tool => tool.name)
}

async function callTool(request: APIRequestContext, token: string, name: string,
  args: Record<string, unknown> = {}, admin = false) {
  const response = await mcp(request, token, 'tools/call', { name, arguments: args }, admin)
  return { status: response.status(), body: await response.json() }
}

function toolResultText(call: { body: { result?: { content?: { text: string }[] } } }) {
  return call.body.result?.content?.[0]?.text ?? ''
}

function uniqueEmail(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`
}

async function adminJournal(request: APIRequestContext, action: string) {
  const response = await request.get(`${API}/api/admin/mcp/journal?action=${action}&via=browser&limit=50`)
  expect(response.ok(), await response.text()).toBeTruthy()
  return response.json() as Promise<{
    action: string; outcome: string; target_id: number | null; request_id: number | null
    before?: { label?: string } | null; after?: { label?: string } | null
  }[]>
}

test.describe('AI authorization lifecycle (browser)', () => {
  for (const theme of ['light', 'dark'] as const) {
    test(`stale recovery cookies no longer skip connector sign-in — ${theme}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: theme })
      await page.route('**/api/auth/providers', route => route.fulfill({
        json: [{ name: 'google', label: 'Google' }],
      }))
      const clientId = await registerClient(page.request, 'Recovery Test Assistant')
      const { url } = authorizeUrl(clientId, 'equity:read')
      // Use the frontend origin so its login route and the proxied OAuth
      // response operate on the same browser cookies, as they do in staging.
      const authorize = new URL(url)
      const origin = new URL(BASE).origin
      const entry = new URL(authorize.pathname + authorize.search, origin)
      await page.context().addCookies([
        { name: 'session', value: 'invalidated-session', url: origin, httpOnly: true },
        { name: 'auth_hint', value: '1', url: origin },
      ])

      await page.goto(entry.href)
      const signIn = page.getByRole('button', { name: 'Sign in with Google' })
      await expect(signIn).toBeVisible()
      expect(new URL(page.url()).searchParams.get('next')).toMatch(/^\/oauth\/authorize\/resume\?request=/)
      const cookies = await page.context().cookies(origin)
      expect(cookies.filter(cookie => ['session', 'auth_hint'].includes(cookie.name))).toEqual([])
      await signIn.focus()
      await expect(signIn).toBeFocused()
      expect((await axe(page)).violations).toEqual([])
    })
  }

  test('denying consent returns access_denied, mints no code and connects nothing', async ({ page }) => {
    await loginAs(page, uniqueEmail('oauth-deny'))
    const clientId = await registerClient(page.request, 'Deny Path Assistant')
    const { url, state } = authorizeUrl(clientId, 'equity:read comp:read')
    await page.goto(url)
    await expect(page.getByRole('button', { name: 'Connect', exact: true })).toBeVisible()
    expect((await axe(page)).violations).toEqual([])

    // Deny by keyboard: focus the Cancel button and press Enter.
    const params = await submitConsent(page, 'Cancel', state, true)
    expect(params.get('error')).toBe('access_denied')
    expect(params.get('code')).toBeNull()

    const connections = await page.request.get(`${API}/api/oauth/connections`)
    expect(await connections.json()).toEqual([])
    await page.goto(`${BASE}/settings#ai-connections`)
    await expect(page.getByText('Nothing connected yet.')).toBeVisible()
  })

  test('an unregistered redirect is refused in the browser without leaving the server', async ({ page }) => {
    await loginAs(page, uniqueEmail('oauth-redirect'))
    const clientId = await registerClient(page.request, 'Redirect Check Assistant')
    const { url } = authorizeUrl(clientId, 'equity:read', false, 'https://evil.example/oauth/callback')

    // The authorization response itself: 400 and no Location to follow.
    const response = await page.request.get(url, { maxRedirects: 0 })
    expect(response.status()).toBe(400)
    expect(response.headers()['location']).toBeUndefined()

    // In the browser the refusal is the server's own page, on its origin.
    await page.goto(url)
    expect(new URL(page.url()).origin).toBe(new URL(API).origin)
    await expect(page.getByText('Invalid redirect address')).toBeVisible()
    await expect(page.getByText('is not one it registered')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Connect', exact: true })).toHaveCount(0)
    const connections = await page.request.get(`${API}/api/oauth/connections`)
    expect(await connections.json()).toEqual([])
  })

  for (const theme of ['light', 'dark'] as const) {
    test(`narrower scopes limit tools and the audit records the boundary — ${theme}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: theme })
      await loginAs(page, uniqueEmail('oauth-narrow'))
      const clientName = `Narrow Scope ${theme} Assistant`
      const clientId = await registerClient(page.request, clientName)
      const { url, verifier, state } = authorizeUrl(clientId, 'equity:read comp:read')
      await page.goto(url)

      // Narrow the grant in the browser: salary/retirement read only.
      const equity = page.getByRole('group', { name: 'Equity', exact: true })
      await equity.getByRole('checkbox', { name: /Read your equity/ }).uncheck()
      const compensation = page.getByRole('group', { name: 'Compensation', exact: true })
      await expect(compensation.getByRole('checkbox', { name: /Read your salary/ })).toBeChecked()
      await expect(page.getByRole('status')).toContainText('read-only')
      expect((await axe(page)).violations).toEqual([])
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

      const params = await submitConsent(page, 'Connect', state, theme === 'dark')
      const code = params.get('code')
      expect(code).toBeTruthy()

      const exchanged = await exchange(page.request, code!, verifier, clientId)
      expect(exchanged.ok(), await exchanged.text()).toBeTruthy()
      const tokens = await exchanged.json()
      expect(tokens.scope).toBe('comp:read')

      const names = await toolNames(page.request, tokens.access_token)
      expect(names).toContain('get_compensation')
      expect(names).not.toContain('list_grants')
      expect(names).not.toContain('apply_changes')

      const allowed = await callTool(page.request, tokens.access_token, 'get_compensation')
      expect(allowed.body.error).toBeUndefined()
      expect(allowed.body.result?.isError).not.toBeTruthy()

      const denied = await callTool(page.request, tokens.access_token, 'list_grants')
      expect(denied.body.error ?? denied.body.result?.isError).toBeTruthy()

      // Audit read-back: the allowed read and the refused read are both on
      // the account's activity record, with outcomes and no figures.
      const activity = await (await page.request.get(`${API}/api/oauth/activity`)).json()
      const calls = activity.filter((entry: { event: string }) => entry.event === 'tool_call')
      expect(calls).toEqual(expect.arrayContaining([
        expect.objectContaining({ tool: 'get_compensation', outcome: 'ok', client_name: clientName }),
        expect.objectContaining({ tool: 'list_grants', outcome: 'denied', client_name: clientName }),
      ]))
      expect(JSON.stringify(activity)).not.toMatch(/\$\s?\d/)
    })
  }

  test('a granted write tool changes state; a read-only connection cannot use it', async ({ page }) => {
    await loginAs(page, uniqueEmail('oauth-write'))

    const clientId = await registerClient(page.request, 'Write Path Assistant')

    // First pass: the write permission is requested and starts ticked, and
    // the person unticks it. The resulting connection cannot write: the
    // tool is not in its catalog and calling it is refused.
    const unticked = authorizeUrl(clientId, 'equity:read equity:write')
    await page.goto(unticked.url)
    const writeBox = page.getByRole('checkbox', { name: /Add, correct or remove your grants/ })
    await expect(writeBox).toBeChecked()
    await writeBox.uncheck()
    const readCode = (await submitConsent(page, 'Connect', unticked.state)).get('code')!
    const readExchange = await exchange(page.request, readCode, unticked.verifier, clientId)
    expect(readExchange.ok(), await readExchange.text()).toBeTruthy()
    const readTokens = await readExchange.json()
    expect(readTokens.scope).not.toContain('equity:write')
    expect(await toolNames(page.request, readTokens.access_token))
      .not.toContain('set_investment_interest_method')
    const refused = await callTool(page.request, readTokens.access_token,
      'set_investment_interest_method', { method: 'cash' })
    expect(refused.body.error ?? refused.body.result?.isError).toBeTruthy()
    const before = await callTool(page.request, readTokens.access_token, 'get_investment_interest_method')
    const current = JSON.parse(toolResultText(before)).method as string

    // Second pass, write left ticked: the tool is in the catalog, the
    // write lands, and the read tool reads the new value back.
    const grant = authorizeUrl(clientId, 'equity:read equity:write')
    await page.goto(grant.url)
    await expect(page.getByRole('checkbox', { name: /Add, correct or remove your grants/ }))
      .toBeChecked()
    const code = (await submitConsent(page, 'Connect', grant.state)).get('code')!
    const exchanged = await exchange(page.request, code, grant.verifier, clientId)
    expect(exchanged.ok(), await exchanged.text()).toBeTruthy()
    const writeTokens = await exchanged.json()
    expect(writeTokens.scope).toContain('equity:write')
    expect(await toolNames(page.request, writeTokens.access_token))
      .toContain('set_investment_interest_method')
    const flipped = current === 'accrual' ? 'cash' : 'accrual'
    const written = await callTool(page.request, writeTokens.access_token,
      'set_investment_interest_method', { method: flipped })
    expect(written.body.error).toBeUndefined()
    expect(written.body.result?.isError).not.toBeTruthy()
    expect(JSON.parse(toolResultText(written)).method).toBe(flipped)
    const readBack = await callTool(page.request, writeTokens.access_token, 'get_investment_interest_method')
    expect(JSON.parse(toolResultText(readBack)).method).toBe(flipped)
  })

  test('disconnect in Settings denies the next request, code replay fails, reconnect restores access', async ({ page }) => {
    await loginAs(page, uniqueEmail('oauth-revoke'))
    const clientName = 'Revoke Path Assistant'
    const clientId = await registerClient(page.request, clientName)

    const first = authorizeUrl(clientId, 'equity:read equity:write')
    await page.goto(first.url)
    const firstCode = (await submitConsent(page, 'Connect', first.state)).get('code')!
    const firstExchange = await exchange(page.request, firstCode, first.verifier, clientId)
    expect(firstExchange.ok()).toBeTruthy()
    const firstTokens = await firstExchange.json()
    expect(await toolNames(page.request, firstTokens.access_token)).toContain('list_grants')
    // Actual calls, not just the catalog: a read lands, a write lands,
    // and the write is read back.
    const readBefore = await callTool(page.request, firstTokens.access_token,
      'get_investment_interest_method')
    expect(readBefore.status).toBe(200)
    expect(readBefore.body.error).toBeUndefined()
    const writeBefore = await callTool(page.request, firstTokens.access_token,
      'set_investment_interest_method', { method: 'cash' })
    expect(writeBefore.body.error).toBeUndefined()
    expect(writeBefore.body.result?.isError).not.toBeTruthy()
    const readBack = await callTool(page.request, firstTokens.access_token,
      'get_investment_interest_method')
    expect(toolResultText(readBack)).toContain('cash')

    // The spent code cannot be exchanged a second time.
    const replay = await exchange(page.request, firstCode, first.verifier, clientId)
    expect(replay.ok()).toBeFalsy()

    // A wrong PKCE verifier is refused too, on a fresh code.
    const second = authorizeUrl(clientId, 'equity:read')
    await page.goto(second.url)
    const secondCode = (await submitConsent(page, 'Connect', second.state)).get('code')!
    const wrongVerifier = await exchange(page.request, secondCode, 'x'.repeat(64), clientId)
    expect(wrongVerifier.ok()).toBeFalsy()

    // Revoke through the normal Settings UI, cancelling once first.
    await page.goto(`${BASE}/settings#ai-connections`)
    const section = page.locator('#ai-connections')
    await expect(section.getByText(clientName)).toBeVisible()
    await section.getByRole('button', { name: 'Disconnect' }).click()
    await section.getByRole('button', { name: 'Cancel' }).click()
    await expect(section.getByText(clientName)).toBeVisible()
    await section.getByRole('button', { name: 'Disconnect' }).click()
    await section.getByRole('button', { name: 'Confirm' }).click()
    await expect(section.getByText('Nothing connected yet.')).toBeVisible()

    const afterRevoke = await mcp(page.request, firstTokens.access_token, 'tools/list')
    expect(afterRevoke.ok()).toBeFalsy()
    // The read and write calls themselves are refused too, not only the
    // catalog listing.
    for (const denied of [
      await callTool(page.request, firstTokens.access_token, 'get_investment_interest_method'),
      await callTool(page.request, firstTokens.access_token,
        'set_investment_interest_method', { method: 'accrual' }),
    ]) {
      expect(denied.status === 401 || denied.body.error !== undefined ||
        denied.body.result?.isError === true).toBe(true)
    }
    const activity = await (await page.request.get(`${API}/api/oauth/activity`)).json()
    expect(activity).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'disconnected', client_name: clientName }),
    ]))

    // Reconnect with a fresh grant and the same client: access works
    // again, for real calls as well as the catalog — the value written
    // before the disconnect is still there, and a new write lands.
    const third = authorizeUrl(clientId, 'equity:read equity:write')
    await page.goto(third.url)
    const thirdCode = (await submitConsent(page, 'Connect', third.state)).get('code')!
    const thirdExchange = await exchange(page.request, thirdCode, third.verifier, clientId)
    expect(thirdExchange.ok()).toBeTruthy()
    const thirdTokens = await thirdExchange.json()
    expect(await toolNames(page.request, thirdTokens.access_token)).toContain('list_grants')
    const readAfter = await callTool(page.request, thirdTokens.access_token,
      'get_investment_interest_method')
    expect(readAfter.body.error).toBeUndefined()
    expect(toolResultText(readAfter)).toContain('cash')
    const writeAfter = await callTool(page.request, thirdTokens.access_token,
      'set_investment_interest_method', { method: 'accrual' })
    expect(writeAfter.body.error).toBeUndefined()
    expect(writeAfter.body.result?.isError).not.toBeTruthy()
  })

  test('an expired authorization code is refused and a fresh grant recovers', async ({ page }) => {
    test.setTimeout(180_000)
    await loginAs(page, uniqueEmail('oauth-expiry'))
    const clientId = await registerClient(page.request, 'Expiry Path Assistant')

    const first = authorizeUrl(clientId, 'equity:read')
    await page.goto(first.url)
    const staleCode = (await submitConsent(page, 'Connect', first.state)).get('code')!

    // Authorization codes live for 60 seconds (tokens.py AUTH_CODE_TTL).
    await page.waitForTimeout(65_000)
    const expired = await exchange(page.request, staleCode, first.verifier, clientId)
    expect(expired.ok()).toBeFalsy()
    expect((await expired.json()).error).toBe('invalid_grant')

    // Recovery is a fresh authorize + consent; the new code exchanges and
    // the connection works.
    const second = authorizeUrl(clientId, 'equity:read')
    await page.goto(second.url)
    const freshCode = (await submitConsent(page, 'Connect', second.state)).get('code')!
    const recovered = await exchange(page.request, freshCode, second.verifier, clientId)
    expect(recovered.ok(), await recovered.text()).toBeTruthy()
    const tokens = await recovered.json()
    expect(await toolNames(page.request, tokens.access_token)).toContain('list_grants')
  })
})

test.describe('Admin AI controls (browser)', () => {
  for (const theme of ['light', 'dark'] as const) {
    for (const layout of ['mobile', 'desktop'] as const) {
      test(`provider rule draft and failed changes recover — ${theme} ${layout}`, async ({ browser }, info) => {
        test.setTimeout(90_000)
        const context = await browser.newContext({
          serviceWorkers: 'block', colorScheme: theme, viewport: { width: 375, height: 812 },
        })
        const page = await context.newPage()
        const label = 'Example Provider'
        const hostname = `provider-${randomUUID().slice(0, 8)}.example`
        const pattern = `https://${hostname}/callback`
        const hostsPath = '/api/admin/mcp/hosts'
        const readSettings = async () => {
          const response = await page.request.get(`${API}/api/admin/mcp`)
          expect(response.ok()).toBeTruthy()
          return await response.json() as {
            hosts: { id: number; pattern: string; enabled: boolean }[]
            rejected: { id: number; redirect_uri: string }[]
          }
        }

        try {
          await loginAs(page, ADMIN_EMAIL, 'Admin User')
          if (layout === 'desktop') await page.setViewportSize({ width: 1280, height: 800 })
          const registration = await page.request.post(`${API}/oauth/register`, {
            data: { client_name: label, redirect_uris: [pattern], token_endpoint_auth_method: 'none' },
          })
          expect(registration.status()).toBe(400)
          const refused = (await readSettings()).rejected.find(row => row.redirect_uri === pattern)!
          expect(refused).toBeDefined()
          await page.goto(`${BASE}/admin#ai-connections`)
          const refusal = page.getByRole('listitem').filter({ has: page.getByText(pattern, { exact: true }) })
          const name = page.getByRole('textbox', { name: 'Name', exact: true })
          const callback = page.getByRole('textbox', { name: 'Callback URL or hostname' })
          const match = page.getByLabel('Match')
          const add = page.getByRole('button', { name: 'Add', exact: true })
          const alert = page.getByRole('alert').filter({ hasText: 'Example provider change temporarily unavailable' })
          const saved = async () => (await readSettings()).hosts.find(row => row.pattern === pattern)

          await refusal.getByRole('button', { name: 'Edit as rule' }).press('Enter')
          await expect(callback).toHaveValue(pattern)
          await expect(match).toHaveValue('prefix')
          await page.reload()
          await expect(callback).toHaveValue('')
          await expect(refusal).toBeVisible()
          expect(await saved()).toBeUndefined()
          expect((await axe(page)).violations).toEqual([])

          const attempt = async (path: string, method: string, button: Locator, status: number) => {
            const response = page.waitForResponse(result =>
              new URL(result.url()).pathname === path && result.request().method() === method)
            await button.press('Enter')
            expect((await response).status()).toBe(status)
          }
          const failOnce = (path: string) => page.route(`**${path}`, route => route.fulfill({
            status: 503, json: { detail: 'Example provider change temporarily unavailable' },
          }), { times: 1 })

          await name.fill(label)
          await callback.fill(pattern)
          await match.selectOption('exact')
          await name.focus()
          for (const field of [callback, match, add]) {
            await page.keyboard.press('Tab')
            await expect(field).toBeFocused()
          }
          await failOnce(hostsPath)
          await attempt(hostsPath, 'POST', add, 503)
          await expect(alert).toBeVisible()
          await expect(callback).toHaveValue(pattern)
          await expect(match).toHaveValue('exact')
          expect(await saved()).toBeUndefined()
          expect((await axe(page)).violations).toEqual([])
          await alert.scrollIntoViewIfNeeded()
          await page.screenshot({ path: info.outputPath(`admin-ai-rule-retry-${theme}-${layout}.png`) })

          await attempt(hostsPath, 'POST', add, 201)
          await expect(alert).toHaveCount(0)
          await expect(callback).toHaveValue('')
          const host = await saved()
          expect(host).toMatchObject({ pattern, enabled: true })
          const hostPath = `${hostsPath}/${host!.id}`
          const provider = page.getByRole('listitem').filter({ has: page.getByText(pattern, { exact: true }) })
          const disable = provider.getByRole('button', { name: 'Disable', exact: true })
          await failOnce(hostPath)
          await attempt(hostPath, 'PATCH', disable, 503)
          await expect(alert).toBeVisible()
          expect((await saved())?.enabled).toBe(true)
          await attempt(hostPath, 'PATCH', disable, 200)
          await expect(provider.getByRole('button', { name: 'Enable', exact: true })).toBeVisible()
          await expect(alert).toHaveCount(0)
          expect((await saved())?.enabled).toBe(false)

          const remove = provider.getByRole('button', { name: 'Remove', exact: true })
          await failOnce(hostPath)
          await attempt(hostPath, 'DELETE', remove, 503)
          await expect(alert).toBeVisible()
          expect((await saved())?.id).toBe(host!.id)
          await attempt(hostPath, 'DELETE', remove, 200)
          await expect(provider).toHaveCount(0)
          await expect(alert).toHaveCount(0)
          expect(await saved()).toBeUndefined()

          expect((await page.request.post(`${API}/oauth/register`, {
            data: { client_name: label, redirect_uris: [pattern], token_endpoint_auth_method: 'none' },
          })).status()).toBe(400)
          const rediscovered = (await readSettings()).rejected.find(row => row.redirect_uri === pattern)!
          expect(rediscovered).toBeDefined()
          const refusedPath = `/api/admin/mcp/rejected/${rediscovered.id}`
          await page.reload()
          const dismiss = refusal.getByRole('button', { name: 'Dismiss', exact: true })
          await failOnce(refusedPath)
          await attempt(refusedPath, 'DELETE', dismiss, 503)
          await expect(alert).toBeVisible()
          expect((await readSettings()).rejected).toContainEqual(expect.objectContaining({ id: rediscovered.id }))
          await attempt(refusedPath, 'DELETE', dismiss, 200)
          await expect(refusal).toHaveCount(0)
          await expect(alert).toHaveCount(0)
          expect((await readSettings()).rejected.some(row => row.redirect_uri === pattern)).toBe(false)
        } finally {
          try {
            const { hosts, rejected } = await readSettings()
            for (const host of hosts.filter(row => row.pattern === pattern)) {
              expect((await page.request.delete(`${API}${hostsPath}/${host.id}`)).ok()).toBeTruthy()
            }
            for (const row of rejected.filter(entry => entry.redirect_uri === pattern)) {
              expect((await page.request.delete(`${API}/api/admin/mcp/rejected/${row.id}`)).ok()).toBeTruthy()
            }
          } finally {
            await context.close()
          }
        }
      })
    }
  }

  test('redirect rule add, duplicate refusal, disable/enable and remove read back in the UI and API', async ({ page }) => {
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    // Unique per run: a failed attempt or a retry can never collide with a
    // rule an earlier run left behind.
    const tag = randomUUID().slice(0, 8)
    const label = `Lifecycle ${tag}`
    const pattern = `https://lifecycle-${tag}.example/oauth/callback`
    await page.goto(`${BASE}/admin#ai-connections`)
    const nameField = page.getByLabel('Name', { exact: true })
    const hostField = page.getByLabel('Callback URL or hostname')
    await expect(nameField).toBeVisible()

    const hostsPost = () => page.waitForResponse(response =>
      response.url().includes('/api/admin/mcp/hosts') && response.request().method() === 'POST')
    const readHosts = async () =>
      (await (await page.request.get(`${API}/api/admin/mcp`)).json()).hosts as
      { id: number; pattern: string; match_type: string; enabled: boolean }[]

    try {
      let submitted = hostsPost()
      await nameField.fill(label)
      await hostField.fill(pattern)
      await page.getByLabel('Match').selectOption('exact')
      await page.getByRole('button', { name: 'Add', exact: true }).click()
      expect((await submitted).status()).toBe(201)
      await expect(page.getByText(pattern)).toBeVisible()
      const added = (await readHosts()).find(host => host.pattern === pattern)
      expect(added).toMatchObject({ pattern, match_type: 'exact', enabled: true })
      const ruleId = added!.id

      // The same rule again is refused with its own distinct error, and the
      // persisted set still holds exactly one copy.
      submitted = hostsPost()
      await nameField.fill(label)
      await hostField.fill(pattern)
      await page.getByLabel('Match').selectOption('exact')
      await page.getByRole('button', { name: 'Add', exact: true }).click()
      expect((await submitted).status()).toBe(409)
      await expect(page.getByRole('alert').filter({ hasText: 'already on the list' })).toBeVisible()
      expect((await readHosts()).filter(host => host.pattern === pattern)).toHaveLength(1)

      // An unusable value is refused with a different error, awaited on its
      // own response so a stale alert cannot satisfy the assertion, and the
      // persisted set is unchanged.
      submitted = hostsPost()
      await nameField.fill(label)
      await hostField.fill('not a usable rule!!')
      await page.getByRole('button', { name: 'Add', exact: true }).click()
      expect((await submitted).status()).toBe(422)
      await expect(page.getByRole('alert').filter({ hasText: 'A callback must be a full https:// address' })).toBeVisible()
      // Scoped to this test's own writes: other suites share the backend, so
      // a global host count would couple this assertion to their timing.
      const hostsAfterInvalid = await readHosts()
      expect(hostsAfterInvalid.filter(host => host.pattern === pattern)).toHaveLength(1)
      expect(hostsAfterInvalid.some(host => host.pattern.includes('not a usable'))).toBe(false)
      // The invalid-add alert is still on screen: the full gate runs
      // against the live alert state in light too (dark already does).
      expect((await axe(page)).violations).toEqual([])

      // A client covered by this rule: registered against the rule's own
      // pattern, granted while the rule is enabled. This is an API-level
      // boundary check, not browser callback proof (the loopback tests
      // carry that): consent runs through the request context with
      // redirects disabled, so the code is read from the 302 Location
      // and the browser never navigates toward the covered host at all.
      const coveredRegistration = await page.request.post(`${API}/oauth/register`, {
        data: { client_name: 'Covered Provider Assistant', redirect_uris: [pattern], token_endpoint_auth_method: 'none' },
      })
      expect(coveredRegistration.status(), await coveredRegistration.text()).toBe(201)
      const coveredClientId = (await coveredRegistration.json()).client_id as string
      const refreshWith = async (refreshToken: string) => page.request.post(`${API}/oauth/token`, {
        form: { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: coveredClientId },
      })
      const covered = await apiConsentCode(page.request, coveredClientId, 'equity:read', pattern)
      expect(covered.code).toBeTruthy()
      const coveredExchange = await page.request.post(`${API}/oauth/token`, { form: {
        grant_type: 'authorization_code', code: covered.code!, redirect_uri: pattern,
        client_id: coveredClientId, code_verifier: covered.verifier,
      } })
      expect(coveredExchange.ok(), await coveredExchange.text()).toBeTruthy()
      let coveredTokens = await coveredExchange.json()
      expect(coveredTokens.refresh_token).toBeTruthy()
      const refreshed = await refreshWith(coveredTokens.refresh_token)
      expect(refreshed.ok(), await refreshed.text()).toBeTruthy()
      coveredTokens = await refreshed.json()

      // Back to the Admin page to work the rule's own controls.
      await page.goto(`${BASE}/admin#ai-connections`)
      await expect(nameField).toBeVisible()
      const row = page.locator('li', { hasText: pattern })
      await row.getByRole('button', { name: 'Disable' }).click()
      await expect(row.getByRole('button', { name: 'Enable' })).toBeVisible()
      expect((await readHosts()).find(host => host.id === ruleId)?.enabled).toBe(false)

      // With the provider switched off, the covered client is refused at
      // authorize and at refresh — the switch is not registration-only.
      const refused = authorizeUrl(coveredClientId, 'equity:read', false, pattern)
      await page.goto(refused.url)
      await expect(page.getByText('Connections from here are turned off')).toBeVisible()
      await expect(page.getByRole('button', { name: 'Connect', exact: true })).toHaveCount(0)
      const deniedRefresh = await refreshWith(coveredTokens.refresh_token)
      expect(deniedRefresh.ok()).toBeFalsy()
      await page.goto(`${BASE}/admin#ai-connections`)

      await row.getByRole('button', { name: 'Enable' }).click()
      await expect(row.getByRole('button', { name: 'Disable' })).toBeVisible()
      // The re-enabled state is read back through the API before removal.
      expect((await readHosts()).find(host => host.id === ruleId)?.enabled).toBe(true)
      // The denied refresh ended the old connection for good (that is what
      // the provider switch means), so recovery is a fresh grant: admission
      // is restored and the new code exchanges.
      const readmitted = await apiConsentCode(page.request, coveredClientId, 'equity:read', pattern)
      expect(readmitted.code).toBeTruthy()
      const readmitExchange = await page.request.post(`${API}/oauth/token`, { form: {
        grant_type: 'authorization_code', code: readmitted.code!, redirect_uri: pattern,
        client_id: coveredClientId, code_verifier: readmitted.verifier,
      } })
      expect(readmitExchange.ok(), await readmitExchange.text()).toBeTruthy()
      await page.goto(`${BASE}/admin#ai-connections`)
      await expect(nameField).toBeVisible()

      // SQLite can reuse IDs after deletion, so match the unique fixture label too.
      const journal = await adminJournal(page.request, 'add_redirect_rule')
      expect(journal).toEqual(expect.arrayContaining([
        expect.objectContaining({
          target_id: ruleId, outcome: 'ok', after: expect.objectContaining({ label }),
        }),
      ]))
      for (const action of ['disable_redirect_rule', 'enable_redirect_rule']) {
        const entries = await adminJournal(page.request, action)
        expect(entries.filter(entry =>
          entry.target_id === ruleId && entry.outcome === 'ok' && entry.before?.label === label))
          .toHaveLength(1)
      }

      await row.getByRole('button', { name: 'Remove' }).click()
      await expect(page.getByText(pattern)).toHaveCount(0)
      expect((await readHosts()).some(host => host.pattern === pattern)).toBe(false)
      const deletions = await adminJournal(page.request, 'delete_redirect_rule')
      expect(deletions).toEqual(expect.arrayContaining([
        expect.objectContaining({
          target_id: ruleId, outcome: 'ok', before: expect.objectContaining({ label }),
        }),
      ]))
      expect((await axe(page)).violations).toEqual([])
    } finally {
      // Verified teardown with checked reads: the settings read is
      // asserted ok, so a lost response fails the test loudly instead of
      // being read as "no hosts" and silently skipping cleanup. If the
      // UI removal never ran, the rule is deleted through the API and
      // the set is read back and asserted clean.
      const checkedHosts = async () => {
        const response = await page.request.get(`${API}/api/admin/mcp`)
        expect(response.ok(), `teardown settings read → ${response.status()}`).toBeTruthy()
        return (await response.json()).hosts as { id: number; pattern: string }[]
      }
      const leftover = (await checkedHosts()).find(host => host.pattern === pattern)
      if (leftover) {
        const deletion = await page.request.delete(`${API}/api/admin/mcp/hosts/${leftover.id}`)
        expect(deletion.ok(), `teardown delete → ${deletion.status()}`).toBeTruthy()
        expect((await checkedHosts()).some(host => host.pattern === pattern)).toBe(false)
      }
    }
  })

  test('Admin AI error states are accessible in dark mode on a desktop layout', async ({ page }) => {
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto(`${BASE}/admin#ai-connections`)
    const nameField = page.getByLabel('Name', { exact: true })
    await nameField.fill('Error State Check')
    await page.getByLabel('Callback URL or hostname').fill('not a usable rule!!')
    await page.getByLabel('Match').selectOption('exact')
    await page.getByRole('button', { name: 'Add', exact: true }).click()
    // The refusal is announced through the alert role, in this state.
    await expect(page.getByRole('alert').filter({ hasText: 'A callback must be a full https:// address' }))
      .toBeVisible()
    expect((await axe(page)).violations).toEqual([])

    // Keyboard: from the Name field, Tab walks the rule form and reaches
    // the Add button without a pointer.
    await nameField.focus()
    let reachedAdd = false
    for (let i = 0; i < 8 && !reachedAdd; i++) {
      await page.keyboard.press('Tab')
      reachedAdd = await page.evaluate(() => {
        const el = document.activeElement
        return !!el && el.tagName === 'BUTTON' && (el.textContent ?? '').trim() === 'Add'
      })
    }
    expect(reachedAdd).toBe(true)
  })

  test('an admin can revoke a user connection and the next request is denied', async ({ page, browser }) => {
    await loginAs(page, uniqueEmail('oauth-admin-revoke'))
    const clientName = 'Admin Revoke Assistant'
    const clientId = await registerClient(page.request, clientName)
    const grant = authorizeUrl(clientId, 'equity:read equity:write')
    await page.goto(grant.url)
    const code = (await submitConsent(page, 'Connect', grant.state)).get('code')!
    const exchanged = await exchange(page.request, code, grant.verifier, clientId)
    expect(exchanged.ok(), await exchanged.text()).toBeTruthy()
    const tokens = await exchanged.json()
    expect(await toolNames(page.request, tokens.access_token)).toContain('list_grants')
    // Before the revocation, a real read and a real write both land.
    const beforeRead = await callTool(page.request, tokens.access_token, 'get_investment_interest_method')
    expect(beforeRead.body.error).toBeUndefined()
    expect(beforeRead.body.result?.isError).not.toBeTruthy()
    const currentMethod = JSON.parse(toolResultText(beforeRead)).method as string
    const beforeWrite = await callTool(page.request, tokens.access_token,
      'set_investment_interest_method', { method: currentMethod === 'accrual' ? 'cash' : 'accrual' })
    expect(beforeWrite.body.error).toBeUndefined()
    expect(beforeWrite.body.result?.isError).not.toBeTruthy()
    const connections = await (await page.request.get(`${API}/api/oauth/connections`)).json()
    expect(connections).toHaveLength(1)
    const grantId = connections[0].id as number

    const adminContext = await browser.newContext()
    const adminPage = await adminContext.newPage()
    try {
      await loginAs(adminPage, ADMIN_EMAIL, 'Admin User')
      const revoked = await adminPage.request.delete(`${API}/api/admin/mcp/connections/${grantId}`)
      expect(revoked.ok(), await revoked.text()).toBeTruthy()
      const journal = await adminJournal(adminPage.request, 'revoke_connection')
      expect(journal).toEqual(expect.arrayContaining([
        expect.objectContaining({ target_id: grantId, outcome: 'ok' }),
      ]))
    } finally {
      await adminContext.close()
    }

    const afterRevoke = await mcp(page.request, tokens.access_token, 'tools/list')
    expect(afterRevoke.ok()).toBeFalsy()
    // The denial is not just the catalog closing: actual read and write
    // calls with the revoked token are refused too.
    const deniedRead = await callTool(page.request, tokens.access_token, 'get_investment_interest_method')
    expect(deniedRead.status === 401 || deniedRead.body.error || deniedRead.body.result?.isError).toBeTruthy()
    const deniedWrite = await callTool(page.request, tokens.access_token,
      'set_investment_interest_method', { method: currentMethod })
    expect(deniedWrite.status === 401 || deniedWrite.body.error || deniedWrite.body.result?.isError).toBeTruthy()
    expect(await (await page.request.get(`${API}/api/oauth/connections`)).json()).toEqual([])
  })

  test('approval requests from a limited admin connection are rejected and approved in the browser', async ({ page }) => {
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    // A limited (admin:write) admin connection, granted through the browser
    // consent screen — the write permission is never preselected.
    const clientId = await registerClient(page.request, 'Approval Lifecycle Assistant', true)
    const grant = authorizeUrl(clientId, 'admin:read admin:write', true)
    await page.goto(grant.url)
    const write = page.getByRole('checkbox', { name: /Change site settings/ })
    await expect(write).not.toBeChecked()
    await write.check()
    expect((await axe(page)).violations).toEqual([])
    const code = (await submitConsent(page, 'Connect', grant.state)).get('code')!
    const exchanged = await exchange(page.request, code, grant.verifier, clientId, true)
    expect(exchanged.ok(), await exchanged.text()).toBeTruthy()
    const { access_token: adminToken } = await exchanged.json()

    const tag = randomUUID().slice(0, 8)
    const filedIds: number[] = []
    const fileRequest = async (pattern: string) => {
      const filed = await callTool(page.request, adminToken, 'admin_request_redirect_rule',
        { label: `Approval ${tag}`, pattern }, true)
      expect(filed.body.error).toBeUndefined()
      expect(filed.body.result?.isError).not.toBeTruthy()
      const request = JSON.parse(filed.body.result.content[0].text).request as { id: number }
      filedIds.push(request.id)
      return request
    }

    try {

      // Reject: nothing is added, and the decision is in the history and the
      // admin action journal.
      const rejectedPattern = `https://approval-reject-${tag}.example/oauth/callback`
      const rejected = await fileRequest(rejectedPattern)
      await page.goto(`${BASE}/admin#ai-connections`)
      const rejectedCard = page.locator(`#admin-request-${rejected.id}`)
      await expect(rejectedCard.getByText(rejectedPattern)).toBeVisible()
      await rejectedCard.getByRole('button', { name: /^Reject:/ }).click()
      await expect(page.locator(`#admin-request-${rejected.id}`)).toHaveCount(0)
      let settings = await (await page.request.get(`${API}/api/admin/mcp`)).json()
      expect(settings.hosts.some((host: { pattern: string }) => host.pattern === rejectedPattern)).toBe(false)
      expect(settings.request_history).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: rejected.id, status: 'rejected' }),
      ]))
      const rejections = await adminJournal(page.request, 'reject_add_redirect_rule')
      expect(rejections).toEqual(expect.arrayContaining([
        expect.objectContaining({ request_id: rejected.id, outcome: 'ok' }),
      ]))

      // Approve: the rule lands and is read back in the Providers list, the
      // API and the journal.
      const approvedPattern = `https://approval-grant-${tag}.example/oauth/callback`
      const approved = await fileRequest(approvedPattern)
      // Already on the admin page: a same-URL goto is a hash-only navigation
      // and would not refetch, so reload to read the new request back.
      await page.reload()
      const approvedCard = page.locator(`#admin-request-${approved.id}`)
      await expect(approvedCard.getByText(approvedPattern)).toBeVisible()
      await approvedCard.getByRole('button', { name: /^Approve:/ }).click()
      await expect(page.locator(`#admin-request-${approved.id}`)).toHaveCount(0)
      // Exact match: the bare pattern is the providers-list <code>; history
      // entries also mention it inside longer sentences.
      await expect(page.getByText(approvedPattern, { exact: true })).toBeVisible()
      settings = await (await page.request.get(`${API}/api/admin/mcp`)).json()
      expect(settings.hosts).toEqual(expect.arrayContaining([
        expect.objectContaining({ pattern: approvedPattern, enabled: true }),
      ]))
      expect(settings.request_history).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: approved.id, status: 'approved' }),
      ]))
      const approvals = await adminJournal(page.request, 'approve_add_redirect_rule')
      expect(approvals).toEqual(expect.arrayContaining([
        expect.objectContaining({ request_id: approved.id, outcome: 'ok' }),
      ]))

      // Clean up the approved rule through the UI. The row is the list item
      // holding the exact-pattern <code> (history text only contains it as a
      // substring of longer sentences).
      const row = page.locator('li', { has: page.getByText(approvedPattern, { exact: true }) })
      await row.getByRole('button', { name: 'Remove' }).click()
      await expect(page.getByText(approvedPattern, { exact: true })).toHaveCount(0)
    } finally {
      // Verified teardown: reject this run's still-pending requests —
      // found by id AND by the run's unique tag, so a request whose
      // filing response was lost is still collected — delete any rule
      // carrying the tag, then read the settings back and assert
      // nothing of this run's remains pending or present.
      const readSettings = async () => {
        const response = await page.request.get(`${API}/api/admin/mcp`)
        expect(response.ok(), `teardown settings read → ${response.status()}`).toBeTruthy()
        return (await response.json()) as {
          hosts: { id: number; pattern: string }[]
          requests: { id: number }[]
        }
      }
      const before = await readSettings()
      // Only requests actually pending in this snapshot are rejected:
      // filed ids the test already decided are history, and rejecting
      // one of those would be an error rather than cleanup. A request
      // whose filing response was lost is still caught by the tag.
      const pendingIds = new Set<number>()
      for (const entry of before.requests) {
        if (filedIds.includes(entry.id) || JSON.stringify(entry).includes(tag)) {
          pendingIds.add(entry.id)
        }
      }
      for (const id of pendingIds) {
        const rejection = await page.request.post(`${API}/api/admin/mcp/requests/${id}/reject`)
        expect(rejection.ok(), `teardown reject ${id} → ${rejection.status()}`).toBeTruthy()
      }
      for (const host of before.hosts.filter(host => host.pattern.includes(tag))) {
        const deletion = await page.request.delete(`${API}/api/admin/mcp/hosts/${host.id}`)
        expect(deletion.ok(), `teardown host delete → ${deletion.status()}`).toBeTruthy()
      }
      const after = await readSettings()
      expect(after.hosts.some(host => host.pattern.includes(tag))).toBe(false)
      expect(after.requests.some(entry => JSON.stringify(entry).includes(tag))).toBe(false)
    }
  })

  test('a failed AI settings load is announced and passes axe with the alert displayed', async ({ browser }, info) => {
    // A dedicated context with service workers blocked: the app registers
    // one, and once it controls the page its pass-through fetches can
    // bypass request routing, which made the stub below intermittent.
    // With the worker blocked, the route deterministically intercepts.
    const context = await browser.newContext({ serviceWorkers: 'block' })
    const page = await context.newPage()
    try {
      await loginAs(page, ADMIN_EMAIL, 'Admin User')
      let stubbedLoads = 0
      await page.route('**/api/admin/mcp', route => {
        if (route.request().method() === 'GET') {
          stubbedLoads++
          return route.fulfill({
            status: 500, contentType: 'application/json',
            body: JSON.stringify({ detail: 'settings unavailable (test)' }),
          })
        }
        return route.continue()
      }, { times: 1 })
      await page.goto(`${BASE}/admin#ai-connections`)
      const alert = page.getByRole('alert').filter({ hasText: 'Failed to load AI connection settings' })
      await expect(alert).toBeVisible({ timeout: 15000 })
      expect(stubbedLoads).toBe(1)
      expect((await axe(page)).violations).toEqual([])
      await page.screenshot({ path: info.outputPath('admin-settings-load-failed-light-mobile.png') })
      await page.reload()
      await expect(page.getByRole('button', { name: 'Turn off', exact: true })).toBeEnabled()
      await expect(alert).toHaveCount(0)
    } finally {
      await context.close()
    }
  })

  for (const theme of ['light', 'dark'] as const) {
    test(`a failed initial admin load shows the page-level error — ${theme}`, async ({ browser }, info) => {
      // The Admin page's own initial load (the Promise.all of global
      // reads in Admin.tsx) is a different failure from the AI section's:
      // it replaces the whole page with the error. Failing the stats
      // read drives exactly that path. Service workers blocked, as in
      // the settings test, so the stub deterministically intercepts.
      const context = await browser.newContext({ serviceWorkers: 'block' })
      const page = await context.newPage()
      try {
        await page.emulateMedia({ colorScheme: theme })
        await loginAs(page, ADMIN_EMAIL, 'Admin User')
        let stubbedLoads = 0
        await page.route('**/api/admin/stats', route => {
          stubbedLoads++
          return route.fulfill({
            status: 500, contentType: 'application/json',
            body: JSON.stringify({ detail: 'stats unavailable (test)' }),
          })
        })
        await page.goto(`${BASE}/admin`)
        // The early-return error is a live region (role=alert) and the
        // full axe gate runs while it is the page's content.
        await expect(page.getByRole('alert')
          .filter({ hasText: 'Failed to load admin data' })).toBeVisible()
        await expect(page.getByRole('heading', { name: 'Site Admin' })).toBeVisible()
        expect(stubbedLoads).toBeGreaterThan(0)
        expect((await axe(page)).violations).toEqual([])
        await page.screenshot({ path: info.outputPath(`admin-initial-load-failed-${theme}-mobile.png`) })
      } finally {
        await context.close()
      }
    })
  }
})
