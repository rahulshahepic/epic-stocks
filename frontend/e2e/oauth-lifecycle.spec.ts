/**
 * Package 10 (#955): the full AI-authorization lifecycle through the normal
 * browser entry points — consent grant/deny, narrower scopes, tool behaviour
 * after each boundary, Settings disconnect/reconnect, code replay, redirect
 * rejection, and the Admin AI controls (redirect-rule lifecycle and approval
 * request disposition). Backend unit suites pin the protocol mechanics; this
 * spec proves the user-visible journeys and persisted read-back.
 *
 * Requires the standard E2E backend (E2E_TEST=1, ADMIN_EMAIL=admin@e2e.test).
 * All accounts, clients and redirect rules are synthetic and unique per test.
 */
import { createHash, randomUUID } from 'node:crypto'
import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs } from './helpers'

const BACKEND = process.env.VITE_BACKEND_ORIGIN ?? 'http://localhost:8000'
const API = process.env.E2E_API_URL ?? BACKEND
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:5173'
const REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect'
const ADMIN_EMAIL = 'admin@e2e.test'

const axe = (page: Page) =>
  new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()

function pkce() {
  const verifier = 'v'.repeat(43) + randomUUID().replace(/-/g, '')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

async function registerClient(request: APIRequestContext, name: string, admin = false) {
  const registration = await request.post(`${API}/${admin ? 'admin-oauth' : 'oauth'}/register`, {
    data: { client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' },
  })
  expect(registration.status(), await registration.text()).toBe(201)
  return (await registration.json()).client_id as string
}

function authorizeUrl(clientId: string, scope: string, admin = false, redirect = REDIRECT) {
  const { verifier, challenge } = pkce()
  const query = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirect,
    code_challenge: challenge, code_challenge_method: 'S256', scope, state: 'lifecycle-state',
  })
  return { url: `${API}/${admin ? 'admin-oauth' : 'oauth'}/authorize?${query}`, verifier }
}

/** Fulfil the assistant's callback so the browser never leaves for real. */
async function stubRedirect(page: Page) {
  await page.route(`${REDIRECT}**`, route =>
    route.fulfill({ contentType: 'text/html', body: 'Callback received (test)' }))
}

/** Click Connect/Cancel on the consent page and return the redirect URL. */
async function submitConsent(page: Page, button: 'Connect' | 'Cancel', admin = false) {
  const submitted = page.waitForResponse(response =>
    response.url().endsWith(`/${admin ? 'admin-oauth' : 'oauth'}/authorize`)
    && response.request().method() === 'POST')
  await page.getByRole('button', { name: button, exact: true }).click({ noWaitAfter: true })
  const response = await submitted
  expect(response.status()).toBe(302)
  const location = new URL(response.headers().location)
  // The browser follows the redirect to the assistant's callback. That
  // redirected request can escape route interception (observed behind this
  // environment's egress proxy: the request fails with a tunnel error and
  // the frame commits to a browser error page seconds later), and a goto
  // issued while that error navigation is still in flight is interrupted by
  // it. So wait for the frame to settle on a terminal page — the stubbed
  // callback or the error page — fully loaded and stable, before returning.
  let lastState = ''
  let stableSamples = 0
  for (let i = 0; i < 60 && stableSamples < 3; i++) {
    const url = page.url()
    const onTerminalPage = url.startsWith(location.origin) || url.startsWith('chrome-error://')
    const ready = onTerminalPage
      ? await page.evaluate(() => document.readyState).catch(() => 'loading')
      : 'loading'
    const state = `${url}|${ready}`
    stableSamples = state === lastState && ready === 'complete' ? stableSamples + 1 : 0
    lastState = state
    if (stableSamples < 3) await page.waitForTimeout(150)
  }
  return location
}

async function exchange(request: APIRequestContext, code: string, verifier: string,
  clientId: string, admin = false) {
  return request.post(`${API}/${admin ? 'admin-oauth' : 'oauth'}/token`, {
    form: {
      grant_type: 'authorization_code', code, redirect_uri: REDIRECT,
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

function uniqueEmail(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`
}

test.describe('AI authorization lifecycle (browser)', () => {
  test('denying consent returns access_denied, mints no code and connects nothing', async ({ page }) => {
    await loginAs(page, uniqueEmail('oauth-deny'))
    const clientId = await registerClient(page.request, 'Deny Path Assistant')
    const { url } = authorizeUrl(clientId, 'equity:read comp:read')
    await stubRedirect(page)
    await page.goto(url)
    await expect(page.getByRole('button', { name: 'Connect', exact: true })).toBeVisible()
    expect((await axe(page)).violations).toEqual([])

    const location = await submitConsent(page, 'Cancel')
    expect(location.origin + location.pathname).toBe(REDIRECT)
    expect(location.searchParams.get('error')).toBe('access_denied')
    expect(location.searchParams.get('state')).toBe('lifecycle-state')
    expect(location.searchParams.get('code')).toBeNull()

    const connections = await page.request.get(`${API}/api/oauth/connections`)
    expect(await connections.json()).toEqual([])
    await page.goto(`${BASE}/settings#ai-connections`)
    await expect(page.getByText('Nothing connected yet.')).toBeVisible()
  })

  test('an unregistered redirect is refused in the browser without leaving the server', async ({ page }) => {
    await loginAs(page, uniqueEmail('oauth-redirect'))
    const clientId = await registerClient(page.request, 'Redirect Check Assistant')
    const { url } = authorizeUrl(clientId, 'equity:read', false, 'https://evil.example/oauth/callback')
    await page.goto(url)
    expect(new URL(page.url()).hostname).not.toBe('evil.example')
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
      const { url, verifier } = authorizeUrl(clientId, 'equity:read comp:read')
      await stubRedirect(page)
      await page.goto(url)

      // Narrow the grant in the browser: salary/retirement read only.
      const equity = page.getByRole('group', { name: 'Equity', exact: true })
      await equity.getByRole('checkbox', { name: /Read your equity/ }).uncheck()
      const compensation = page.getByRole('group', { name: 'Compensation', exact: true })
      await expect(compensation.getByRole('checkbox', { name: /Read your salary/ })).toBeChecked()
      await expect(page.getByRole('status')).toContainText('read-only')
      expect((await axe(page)).violations).toEqual([])
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

      const location = await submitConsent(page, 'Connect')
      const code = location.searchParams.get('code')
      expect(code).toBeTruthy()
      expect(location.searchParams.get('state')).toBe('lifecycle-state')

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

  test('disconnect in Settings denies the next request, code replay fails, reconnect restores access', async ({ page }) => {
    await loginAs(page, uniqueEmail('oauth-revoke'))
    const clientName = 'Revoke Path Assistant'
    const clientId = await registerClient(page.request, clientName)
    await stubRedirect(page)

    const first = authorizeUrl(clientId, 'equity:read')
    await page.goto(first.url)
    const firstCode = (await submitConsent(page, 'Connect')).searchParams.get('code')!
    const firstExchange = await exchange(page.request, firstCode, first.verifier, clientId)
    expect(firstExchange.ok()).toBeTruthy()
    const firstTokens = await firstExchange.json()
    expect(await toolNames(page.request, firstTokens.access_token)).toContain('list_grants')

    // The spent code cannot be exchanged a second time.
    const replay = await exchange(page.request, firstCode, first.verifier, clientId)
    expect(replay.ok()).toBeFalsy()

    // A wrong PKCE verifier is refused too, on a fresh code.
    const second = authorizeUrl(clientId, 'equity:read')
    await page.goto(second.url)
    const secondCode = (await submitConsent(page, 'Connect')).searchParams.get('code')!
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
    const activity = await (await page.request.get(`${API}/api/oauth/activity`)).json()
    expect(activity).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'disconnected', client_name: clientName }),
    ]))

    // Reconnect with a fresh grant and the same client: access works again.
    const third = authorizeUrl(clientId, 'equity:read')
    await page.goto(third.url)
    const thirdCode = (await submitConsent(page, 'Connect')).searchParams.get('code')!
    const thirdExchange = await exchange(page.request, thirdCode, third.verifier, clientId)
    expect(thirdExchange.ok()).toBeTruthy()
    const thirdTokens = await thirdExchange.json()
    expect(await toolNames(page.request, thirdTokens.access_token)).toContain('list_grants')
  })
})

test.describe('Admin AI controls (browser)', () => {
  test('redirect rule add, duplicate refusal, disable/enable and remove read back in the UI and API', async ({ page }) => {
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    const pattern = 'https://lifecycle.example/oauth/callback'
    await page.goto(`${BASE}/admin#ai-connections`)
    const nameField = page.getByLabel('Name', { exact: true })
    const hostField = page.getByLabel('Callback URL or hostname')
    await expect(nameField).toBeVisible()

    await nameField.fill('Lifecycle Test')
    await hostField.fill(pattern)
    await page.getByLabel('Match').selectOption('exact')
    await page.getByRole('button', { name: 'Add', exact: true }).click()
    await expect(page.getByText(pattern)).toBeVisible()
    let settings = await (await page.request.get(`${API}/api/admin/mcp`)).json()
    expect(settings.hosts).toEqual(expect.arrayContaining([
      expect.objectContaining({ pattern, match_type: 'exact', enabled: true }),
    ]))

    // The same rule again is refused and the error is visible, not silent.
    await nameField.fill('Lifecycle Test')
    await hostField.fill(pattern)
    await page.getByLabel('Match').selectOption('exact')
    await page.getByRole('button', { name: 'Add', exact: true }).click()
    await expect(page.getByRole('alert').first()).toBeVisible()
    settings = await (await page.request.get(`${API}/api/admin/mcp`)).json()
    expect(settings.hosts.filter((host: { pattern: string }) => host.pattern === pattern)).toHaveLength(1)

    // An unusable value is refused the same way.
    await nameField.fill('Lifecycle Test')
    await hostField.fill('not a usable rule!!')
    await page.getByRole('button', { name: 'Add', exact: true }).click()
    await expect(page.getByRole('alert').first()).toBeVisible()

    const row = page.locator('li', { hasText: pattern })
    await row.getByRole('button', { name: 'Disable' }).click()
    await expect(row.getByRole('button', { name: 'Enable' })).toBeVisible()
    settings = await (await page.request.get(`${API}/api/admin/mcp`)).json()
    expect(settings.hosts).toEqual(expect.arrayContaining([
      expect.objectContaining({ pattern, enabled: false }),
    ]))
    await row.getByRole('button', { name: 'Enable' }).click()
    await expect(row.getByRole('button', { name: 'Disable' })).toBeVisible()

    await row.getByRole('button', { name: 'Remove' }).click()
    await expect(page.getByText(pattern)).toHaveCount(0)
    settings = await (await page.request.get(`${API}/api/admin/mcp`)).json()
    expect(settings.hosts.some((host: { pattern: string }) => host.pattern === pattern)).toBe(false)
    expect((await axe(page)).violations).toEqual([])
  })

  test('approval requests from a limited admin connection are rejected and approved in the browser', async ({ page }) => {
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    // A limited (admin:write) admin connection, granted through the browser
    // consent screen — the write permission is never preselected.
    const clientId = await registerClient(page.request, 'Approval Lifecycle Assistant', true)
    const { url, verifier } = authorizeUrl(clientId, 'admin:read admin:write', true)
    await stubRedirect(page)
    await page.goto(url)
    const write = page.getByRole('checkbox', { name: /Change site settings/ })
    await expect(write).not.toBeChecked()
    await write.check()
    expect((await axe(page)).violations).toEqual([])
    const code = (await submitConsent(page, 'Connect', true)).searchParams.get('code')!
    const exchanged = await exchange(page.request, code, verifier, clientId, true)
    expect(exchanged.ok(), await exchanged.text()).toBeTruthy()
    const { access_token: adminToken } = await exchanged.json()

    const fileRequest = async (pattern: string) => {
      const filed = await callTool(page.request, adminToken, 'admin_request_redirect_rule',
        { label: 'Approval Lifecycle', pattern }, true)
      expect(filed.body.error).toBeUndefined()
      expect(filed.body.result?.isError).not.toBeTruthy()
      return JSON.parse(filed.body.result.content[0].text).request as { id: number }
    }

    // Reject: nothing is added, and the decision is in the history read-back.
    const rejectedPattern = 'https://approval-reject.example/oauth/callback'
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

    // Approve: the rule lands and is read back in the Providers list and API.
    const approvedPattern = 'https://approval-grant.example/oauth/callback'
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

    // Clean up the approved rule through the UI. The row is the list item
    // holding the exact-pattern <code> (history text only contains it as a
    // substring of longer sentences).
    const row = page.locator('li', { has: page.getByText(approvedPattern, { exact: true }) })
    await row.getByRole('button', { name: 'Remove' }).click()
    await expect(page.getByText(approvedPattern, { exact: true })).toHaveCount(0)
  })
})
