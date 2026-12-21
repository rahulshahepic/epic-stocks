import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import type { Page } from '@playwright/test'
import { createHash } from 'node:crypto'

test.use({ hasTouch: true })

async function capture(page: Page, file: string) {
  await page.evaluate(() => new Promise<void>(resolve => { window.scrollTo(0, 0); requestAnimationFrame(() => requestAnimationFrame(() => resolve())) }))
  await page.screenshot({ path: file, fullPage: true, style: '[aria-label="Mobile navigation"]{visibility:hidden!important}' })
}

for (const theme of ['light', 'dark'] as const) {
  for (const device of ['mobile', 'desktop'] as const) {
    test(`public MCP setup ${theme} ${device}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: theme })
      await page.setViewportSize(device === 'mobile' ? { width: 375, height: 812 } : { width: 1280, height: 900 })
      await page.goto('/mcp-setup')
      await expect(page.getByRole('heading', { name: 'Connect an AI assistant' })).toBeVisible()
      await expect(page.getByRole('heading', { name: 'After connecting' })).toBeVisible()
      await expect(page.getByText('get_import_guide', { exact: true })).toBeVisible()
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
      await capture(page, `../screenshots/mcp-public-setup-${theme}-${device}.png`)
    })

    test(`staging fake account and MCP setup ${theme} ${device}`, async ({ page }) => {
      test.skip(!(await (await page.request.get('/api/config')).json()).staging_demo, 'Staging-only workflow')
      await page.emulateMedia({ colorScheme: theme })
      await page.setViewportSize(device === 'mobile' ? { width: 375, height: 812 } : { width: 1280, height: 900 })
      await page.request.post('/api/auth/test-login', { data: { email: `seed-${theme}-${device}-${test.info().retry}@e2e.test`, name: 'Fictional Test User' } })
      await page.goto('/')
      await expect(page.getByRole('heading', { name: 'Set up a fictional staging account' })).toBeVisible()
      await capture(page, `../screenshots/staging-seed-${theme}-${device}.png`)
      const seeded = page.waitForResponse(r => r.url().endsWith('/api/demo/seed') && r.request().method() === 'POST')
      await page.getByRole('button', { name: /Load Established/ }).click()
      expect((await seeded).status()).toBe(200)
      await expect(page.getByRole('heading', { name: 'Set up a fictional staging account' })).toHaveCount(0)
      await expect(page.getByText('Staging environment — fictional test data')).toBeVisible()
      await expect(page.getByText('Estimated cash if you left today', { exact: false })).toBeVisible()
      await page.goto('/connect-ai')
      await expect(page.getByRole('heading', { name: 'Staging test connector' })).toBeVisible()
      await page.getByLabel('Your assistant').selectOption('chatgpt')
      await expect(page.getByRole('link', { name: 'download the staging ChatGPT plugin' })).toHaveAttribute('href', '/api/ai/plugin/chatgpt')
      await expect(page.getByRole('link', { name: 'download the staging ChatGPT plugin' })).toHaveAttribute('download', 'epic-stocks-staging-test-chatgpt.zip')
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
      expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
      await capture(page, `../screenshots/staging-connect-ai-${theme}-${device}.png`)
      expect((await page.request.post('/api/demo/seed', { data: { profile: 'early' } })).status()).toBe(409)
    })
  }
}

test('public setup is discoverable before signing in', async ({ page }) => {
  await page.goto('/login')
  await page.getByRole('link', { name: 'Open the setup guide' }).click()
  await expect(page.getByRole('heading', { name: 'Connect an AI assistant' })).toBeVisible()
  const doc = await (await page.request.get('/mcp/setup.json')).json()
  expect(doc.transport).toBe('streamable-http')
  expect(doc.authentication.type).toBe('oauth2')
  expect((await page.request.get('/api/grants')).status()).toBe(401)
  expect((await page.request.get('/robots.txt')).status()).toBe(200)
  expect((await page.request.get('/llms.txt')).status()).toBe(200)
})


for (const theme of ['light', 'dark'] as const) {
  test(`unknown OAuth client has setup recovery ${theme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme })
    await page.goto('/oauth/authorize?client_id=unregistered-staging-test')
    await expect(page.getByRole('heading', { name: 'Unknown application' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'MCP setup guide' })).toHaveAttribute('href', '/mcp-setup')
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
    await capture(page, `../screenshots/oauth-registration-recovery-${theme}-mobile.png`)
  })
}


test('mobile fictional workspace persists edits and confirms profile changes', async ({ page }) => {
  test.skip(!(await (await page.request.get('/api/config')).json()).staging_demo, 'Staging-only workflow')
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.setViewportSize({ width: 375, height: 812 })
  await page.request.post('/api/auth/test-login', { data: { email: `workspace-mobile-${test.info().retry}@e2e.test`, name: 'Fictional Browser Tester' } })
  await page.goto('/')
  await page.getByRole('button', { name: /Load Early career/ }).tap()
  await expect(page.getByRole('heading', { name: 'Set up a fictional staging account' })).toHaveCount(0)
  expect((await (await page.request.get('/api/grants')).json()).length).toBe(6)
  await page.goto('/retirement#spending')
  const spending = page.getByLabel(/^Default spend/)
  await expect(spending).toHaveValue('40000')
  let busyInjected = false
  await page.route('**/api/retirement/params', async route => {
    if (route.request().method() === 'PUT' && route.request().postDataJSON()?.params?.defaultSpend === 66 && !busyInjected) {
      busyInjected = true
      await route.fulfill({ status: 409, headers: { 'Retry-After': '1' }, contentType: 'application/json', body: JSON.stringify({ detail: 'Synthetic account is busy; retry this request shortly.' }) })
    } else await route.continue()
  })
  const refusedSave = page.waitForResponse(response => response.url().endsWith('/api/retirement/params') && response.request().method() === 'PUT' && response.status() === 409)
  await spending.fill('66000')
  await spending.press('Tab')
  await refusedSave
  await spending.fill('77000')
  await spending.press('Tab')
  await expect.poll(async () => (await (await page.request.get('/api/retirement/params')).json()).params.defaultSpend).toBe(77)
  expect(busyInjected).toBe(true)
  await page.reload()
  await expect(page.getByLabel(/^Default spend/)).toHaveValue('77000')
  expect((await (await page.request.get('/api/retirement/params')).json()).params.defaultSpend).toBe(77)
  await page.goto('/settings')
  await page.getByRole('button', { name: /Load Established/ }).tap()
  await expect(page.getByRole('button', { name: 'Reset fictional workspace' })).toBeVisible()
  expect((await (await page.request.get('/api/grants')).json()).length).toBe(6)
  await capture(page, '../screenshots/staging-workspace-reset-dark-mobile.png')
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
  await page.getByRole('button', { name: 'Keep testing edits' }).tap()
  expect((await (await page.request.get('/api/retirement/params')).json()).params.defaultSpend).toBe(77)
  for (const [label, count] of [['Established', 20], ['Planning an exit', 40]] as const) {
    await page.getByRole('button', { name: `Load ${label}` }).tap()
    await page.getByRole('button', { name: 'Reset fictional workspace' }).tap()
    await expect(page.getByRole('heading', { name: 'Fictional staging workspace' })).toHaveCount(0)
    expect((await (await page.request.get('/api/grants')).json()).length).toBe(count)
    await page.goto('/settings')
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
})

for (const theme of ['light', 'dark'] as const) {
  test(`staging review browser pairing ${theme}`, async ({ page }) => {
    test.skip(!(await (await page.request.get('/api/config')).json()).staging_demo, 'Staging-only workflow')
    await page.emulateMedia({ colorScheme: theme })
    await page.setViewportSize({ width: 375, height: 812 })
    const response = await page.goto('/staging-review-login')
    expect(response?.status()).toBe(200)
    await expect(page.getByRole('heading', { name: 'Staging test browser' })).toBeVisible()
    await expect(page.locator('.review-pair-id')).toHaveText(/^[0-9a-f]{64}$/)
    expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
    // Mask the public correlation value, which changes for every browser.
    await page.screenshot({ path: `../screenshots/staging-review-pair-${theme}-mobile.png`, fullPage: true,
      mask: [page.locator('.review-pair-id')], maskColor: theme === 'dark' ? '#252220' : '#F0EDE9' })
    await page.keyboard.press('Tab')
    const next = page.getByRole('button', { name: 'Continue to fictional account' })
    await expect(next).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('status')).toContainText('No active pairing')
    expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
    expect((await page.request.get('/api/me')).status()).toBe(401)
  })
}

for (const theme of ['light', 'dark'] as const) {
  for (const device of ['mobile', 'desktop'] as const) {
    test(`staging admin review consent ${theme} ${device}`, async ({ page, browser }) => {
      test.skip(!(await (await page.request.get('/api/config')).json()).staging_demo, 'Staging-only workflow')
      await page.emulateMedia({ colorScheme: theme })
      await page.setViewportSize(device === 'mobile' ? { width: 375, height: 812 } : { width: 1280, height: 900 })
      const api = process.env.E2E_API_URL ?? process.env.VITE_BACKEND_ORIGIN ?? 'http://localhost:8000'
      const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect'
      const verifier = 'v'.repeat(64)
      const challenge = createHash('sha256').update(verifier).digest('base64url')
      expect((await page.request.post(`${api}/api/auth/test-login`, {
        data: { email: 'admin@e2e.test', name: 'Fictional administrator' },
      })).ok()).toBeTruthy()
      const registration = await page.request.post(`${api}/admin-oauth/register`, {
        data: { client_name: 'Staging test connection', redirect_uris: [redirect], token_endpoint_auth_method: 'none' },
      })
      expect(registration.ok()).toBeTruthy()
      const { client_id } = await registration.json()
      const query = new URLSearchParams({
        response_type: 'code', client_id, redirect_uri: redirect,
        code_challenge: challenge, code_challenge_method: 'S256',
        scope: 'admin:read admin:operate admin:reports:sensitive admin:staging:test',
      })
      await page.goto(`${api}/admin-oauth/authorize?${query}`)
      const read = page.getByRole('checkbox', { name: /Read site deployment status/ })
      const operate = page.getByRole('checkbox', { name: /Operate Site Admin/ })
      const sensitive = page.getByRole('checkbox', { name: /Read support reports with separately consented/ })
      const testing = page.getByRole('checkbox', { name: /Staging test account access/ })
      await expect(page.locator('input[value^="admin:review:"]')).toHaveCount(0)
      const summary = page.getByRole('status')
      await expect(read).toBeChecked()
      for (const checkbox of [operate, sensitive, testing]) await expect(checkbox).not.toBeChecked()
      const axe = () => new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
      expect((await axe()).violations).toEqual([])
      // Keyboard, visible focus, and explicit combined selection.
      await testing.focus()
      await expect(testing).toBeFocused()
      await page.keyboard.press('Space')
      await expect(testing).toBeChecked()
      await expect(testing).toHaveCSS('outline-style', 'solid')
      await expect(summary).toContainText('fictional test accounts')
      expect((await axe()).violations).toEqual([])
      await operate.check()
      await sensitive.check()
      await expect(summary).toContainText('without a separate in-app approval')
      await expect(summary).toContainText('consented financial details')
      await expect(summary).toContainText('fictional test accounts')
      await expect(summary).not.toContainText('read-only')
      await read.uncheck()
      await expect.poll(() => read.evaluate(input => (input as HTMLInputElement).validationMessage))
        .toContain('also select read access')
      await read.check()
      expect((await axe()).violations).toEqual([])
      expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false)
      await capture(page, `../screenshots/staging-admin-review-consent-${theme}-${device}.png`)
      // Exercise the normal OAuth form submission and token exchange. Redirect
      // stays local to this test, and the code/token never enters screenshots.
      await page.route(redirect + '**', route => route.fulfill({ body: 'Connected (test)' }))
      const approved = page.waitForResponse(r => r.url().endsWith('/admin-oauth/authorize') && r.request().method() === 'POST')
      await page.getByRole('button', { name: 'Connect', exact: true }).click()
      const response = await approved
      expect(response.status()).toBe(302)
      const code = new URL(response.headers().location).searchParams.get('code')
      expect(code).toBeTruthy()
      const grant = await page.request.post(`${api}/admin-oauth/token`, {
        form: { grant_type: 'authorization_code', code: code!, client_id, code_verifier: verifier },
      })
      expect(grant.ok()).toBeTruthy()
      const data = await grant.json()
      expect(data.scope.split(' ').sort()).toEqual(['admin:read', 'admin:operate', 'admin:reports:sensitive', 'admin:staging:test'].sort())
      const tools = await page.request.post(`${api}/admin-mcp`, {
        headers: { Authorization: `Bearer ${data.access_token}` },
        data: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      })
      expect(tools.ok()).toBeTruthy()
      const catalog = (await tools.json()).result.tools
      const names = catalog.map((tool: { name: string }) => tool.name)
      expect(names.length).toBeLessThanOrEqual(60)
      expect(names).toEqual(expect.arrayContaining([
        'admin_deployment_status', 'admin_triage', 'admin_private_report',
        'admin_prepare_review_account', 'admin_pair_review_browser',
        'admin_read_operator_status', 'admin_show_recovery', 'admin_recovery_status',
        'admin_submit_sealed_recovery_test',
      ]))
      const triage = catalog.find((tool: { name: string }) => tool.name === 'admin_triage')
      expect(triage.inputSchema.properties.operation.enum).toContain('set_report_status')
      expect(names).not.toContain('admin_set_report_status')
      // The actual testing workflow needs neither a GitHub identity nor a
      // separate approval. Use a fresh native browser and a fictional fixture.
      const invoke = async (name: string, args: Record<string, unknown>) => {
        const reply = await page.request.post(`${api}/admin-mcp`, {
          headers: { Authorization: `Bearer ${data.access_token}` },
          data: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } },
        })
        expect(reply.ok()).toBeTruthy()
        const { result } = await reply.json()
        expect(result.isError).not.toBeTruthy()
        return JSON.parse(result.content[0].text)
      }
      const head = 'a'.repeat(40)
      const fixture = await invoke('admin_prepare_review_account', { pr: 1006, head, scenario: 'established' })
      expect(fixture.account_id).toBeGreaterThan(0)
      const native = await browser.newContext({ baseURL: api, viewport: page.viewportSize()!, colorScheme: theme })
      try {
        const testPage = await native.newPage()
        await testPage.goto('/staging-review-login')
        const pairingId = await testPage.locator('.review-pair-id').textContent()
        await invoke('admin_pair_review_browser', { account_id: fixture.account_id, head, pairing_id: pairingId! })
        await testPage.getByRole('button', { name: 'Continue to fictional account' }).click()
        await expect.poll(async () => (await testPage.request.get('/api/me')).status()).toBe(200)
        const me = await (await testPage.request.get('/api/me')).json()
        expect(me.test_user_account.id).toBe(fixture.account_id)
        expect((await testPage.request.get('/api/admin/test-users')).status()).toBe(403)
      } finally {
        await native.close()
      }

    })
  }
}
