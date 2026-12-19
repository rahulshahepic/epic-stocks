const REVIEW_TEST_BACKEND = process.env.VITE_BACKEND_ORIGIN ?? 'http://localhost:8000'
import { createHash } from 'node:crypto'
import { test, expect, type Locator, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs } from './helpers'
import { compensationHost } from './compensation-card-fixture'
import { comparisonSnapshot, pluginHost, retirementHost, snapshots } from './plugin-host'

const API = process.env.E2E_API_URL ?? `${REVIEW_TEST_BACKEND}`

async function connect(page: Page, scope = 'comp:read') {
  const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect'
  const verifier = 'a'.repeat(64)
  const registration = await page.request.post(`${API}/oauth/register`, { data: {
    client_name: 'ChatGPT', redirect_uris: [redirect], token_endpoint_auth_method: 'none',
  } })
  expect(registration.status()).toBe(201)
  const { client_id } = await registration.json()
  const query = new URLSearchParams({ response_type: 'code', client_id,
    redirect_uri: redirect, scope, code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url') })
  const authorization = await page.request.get(`${API}/oauth/authorize?${query}`)
  expect(authorization.ok()).toBeTruthy()
  const html = await authorization.text()
  const action = html.match(/<form method="post" action="([^"]+)"/)?.[1]
  const request = html.match(/name="request" value="([^"]+)"/)?.[1]
  const csrf = html.match(/name="csrf" value="([^"]+)"/)?.[1]
  expect(action).toBeTruthy()
  expect(request).toBeTruthy()
  expect(csrf).toBeTruthy()
  const consent = await page.request.post(new URL(action!, API).href, {
    form: { request: request!, csrf: csrf!, decision: 'allow' }, maxRedirects: 0,
  })
  expect(consent.status()).toBe(302)
  const code = new URL(consent.headers().location).searchParams.get('code')
  expect(code).toBeTruthy()
  const exchange = await page.request.post(`${API}/oauth/token`, { form: {
    grant_type: 'authorization_code', code: code!, redirect_uri: redirect,
    client_id, code_verifier: verifier,
  } })
  expect(exchange.ok()).toBeTruthy()
  const tokens = await exchange.json()
  return { Authorization: `Bearer ${tokens.access_token}` }
}

async function connector(page: Page, scope?: string) {
  const headers = await connect(page, scope)
  let id = 0
  return async (method: string, params = {}) => {
    const response = await page.request.post(`${API}/mcp`, {
      headers, data: { jsonrpc: '2.0', id: ++id, method, params },
    })
    expect(response.ok()).toBeTruthy()
    return response.json()
  }
}

async function retirementRpc(page: Page) {
  await loginAs(page, `resource-loader-${Date.now()}@example.com`)
  const rpc = await connector(page)
  return async (method: string, params = {}) => {
    const body = await rpc(method, params)
    expect(body.error).toBeUndefined()
    return body.result
  }
}

async function expectRecoveryLayout(page: Page, control: Locator) {
  await expect(control).toBeFocused()
  await expect.poll(() => control.evaluate(node => {
    const style = getComputedStyle(node)
    return node.matches(':focus-visible') &&
      ((style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0) ||
        style.boxShadow !== 'none')
  })).toBe(true)
  const cardRoot = page.frameLocator('iframe').locator('html')
  await expect.poll(() => cardRoot.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
}

const recoveryCases = [
  ['light', 375], ['dark', 375], ['light', 1280], ['dark', 1280],
] as const

for (const [theme, width] of recoveryCases) {
  test(`scoped portfolio host retains its snapshot after a real refusal and retries — ${theme} / ${width}`, async ({ page }, info) => {
    await loginAs(page, `portfolio-scope-${theme}-${width}-${info.retry}@e2e.test`)
    await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
    const grant = await page.request.post('/api/grants', { data: {
      year: 2020, type: 'Purchase', shares: 1000, price: 10,
      exercise_date: '2020-01-01', vest_start: '2021-01-01', periods: 4,
    } })
    await expect(grant).toBeOK()
    const equity = await connector(page, 'equity:read')
    const limited = await connector(page, 'comp:read')
    const { result: { tools } } = await equity('tools/list')
    const uri = tools.find((tool: { name: string }) => tool.name === 'show_equity')._meta.ui.resourceUri
    expect((await limited('resources/read', { uri })).error).toBeDefined()
    const { result: { contents: [resource] } } = await equity('resources/read', { uri })
    const { result: initial } = await equity('tools/call', { name: 'show_equity', arguments: {} })
    let connection = limited
    const widget = await pluginHost(page, {
      theme, resourceHtml: resource.text, initial: initial.structuredContent,
      toolCallback: async params => (await connection('tools/call', params)).result,
    })
    const overview = widget.getByRole('button', { name: 'Overview', exact: true })
    const grants = widget.getByRole('button', { name: 'Grants', exact: true })
    const status = widget.getByRole('status')
    await expect(overview).toHaveAttribute('aria-pressed', 'true')
    await grants.press('Enter')
    await expect(status).toContainText(/displayed data was not refreshed.*permission/i)
    await expect(overview).toHaveAttribute('aria-pressed', 'true')
    await expect(widget.getByText('2020 · Purchase', { exact: true })).toBeHidden()
    await expectRecoveryLayout(page, grants)
    await page.screenshot({ path: info.outputPath(`mcp-card-recovery-portfolio-refused-${theme}-${width}.png`) })
    const axe = () => new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
    expect((await axe()).violations).toEqual([])

    connection = equity
    await grants.press('Enter')
    await expect(grants).toHaveAttribute('aria-pressed', 'true')
    await expect(widget.getByText('2020 · Purchase', { exact: true })).toBeVisible()
    await expect(status).toBeEmpty()
    await expectRecoveryLayout(page, grants)
    await page.screenshot({ path: info.outputPath(`mcp-card-recovery-portfolio-retried-${theme}-${width}.png`) })
    expect((await axe()).violations).toEqual([])
  })

  test(`scoped retirement host requires an explicit fixed-input retry after a real refusal — ${theme} / ${width}`, async ({ page }, info) => {
    await loginAs(page, `retirement-scope-${theme}-${width}-${info.retry}@e2e.test`)
    await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
    await expect(await page.request.patch('/api/me/profile', { data: { date_of_birth: '1980-06-15' } })).toBeOK()
    const full = await connector(page, 'equity:read comp:read')
    const limited = await connector(page, 'comp:read')
    const { result: { tools } } = await full('tools/list')
    const uri = tools.find((tool: { name: string }) => tool.name === 'show_retirement')._meta.ui.resourceUri
    const { result: { contents: [resource] } } = await limited('resources/read', { uri })
    const { result: initial } = await full('tools/call', {
      name: 'show_retirement', arguments: { recalculate_exit: false, overrides: { retirementDate: '2032-01-02', epicExit: 1, paths: 100 } },
    })
    expect(initial.isError, initial.content[0]?.text).toBeFalsy()
    const savedPlan = async () => {
      const response = await page.request.get('/api/retirement/params')
      await expect(response).toBeOK()
      return response.json()
    }
    const before = await savedPlan()
    const responses: unknown[] = []
    const widget = await retirementHost(page, theme, {
      resourceHtml: resource.text, initial: initial.structuredContent,
      readyText: 'Simulation complete. Changes are not saved.',
      toolCallback: async params => {
        const { result } = await limited('tools/call', params)
        responses.push(result)
        return result
      },
    })
    await widget.getByRole('button', { name: 'Compare dates', exact: true }).press('Enter')
    const project = widget.getByRole('checkbox', { name: 'Project Epic exit separately for each date' })
    const compare = widget.getByRole('button', { name: 'Compare retirement dates', exact: true })
    await expect(project).toBeChecked()
    await compare.press('Enter')
    const error = widget.getByRole('alert')
    await expect(error).toContainText('require equity:read')
    await expect(widget.locator('#compare')).toBeHidden()
    expect(responses).toEqual([expect.objectContaining({ isError: true })])
    await expectRecoveryLayout(page, compare)
    await page.screenshot({ path: info.outputPath(`mcp-card-recovery-retirement-refused-${theme}-${width}.png`) })
    const axe = () => new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
    expect((await axe()).violations).toEqual([])

    await project.press('Space')
    await expect(project).not.toBeChecked()
    await compare.press('Enter')
    await expect(widget.getByRole('status')).toContainText('Neither scenario was saved')
    await expect(widget.locator('#compare').getByText(/fixed input/)).toHaveCount(2)
    await expect(error).toBeHidden()
    expect(responses).toHaveLength(2)
    expect(await savedPlan()).toEqual(before)
    await expectRecoveryLayout(page, compare)
    await page.screenshot({ path: info.outputPath(`mcp-card-recovery-retirement-retried-${theme}-${width}.png`) })
    expect((await axe()).violations).toEqual([])
  })
}

// Hold the normal fixture host's reply while the card remains interactive.
function heldReply() {
  let release!: (result: object) => void
  const promise = new Promise<object>(resolve => { release = resolve })
  return { promise, release }
}

async function expectPendingControl(page: Page, button: Locator, focus = button) {
  await expect(button).toHaveAttribute('aria-disabled', 'true')
  await expect(button).toBeDisabled()
  // The focused trigger must not be natively disabled.
  expect(await button.evaluate(node => (node as HTMLButtonElement).disabled)).toBe(false)
  await expectRecoveryLayout(page, focus)
}

for (const [theme, width] of recoveryCases) {
  test(`portfolio in-flight keyboard controls recover on completion and cancellation — ${theme} / ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
    let reply = heldReply()
    const calls: object[] = []
    const widget = await pluginHost(page, {
      theme, initial: snapshots.events,
      toolCallback: params => { calls.push(params); return reply.promise },
    })
    const refresh = widget.getByRole('button', { name: 'Refresh', exact: true })
    const apply = widget.getByRole('button', { name: 'Apply', exact: true })
    const overview = widget.getByRole('button', { name: 'Overview', exact: true })
    const events = widget.getByRole('button', { name: 'Events', exact: true })
    const explain = widget.getByRole('button', { name: 'Explain this', exact: true })
    const from = widget.getByLabel('From', { exact: true })
    const status = widget.getByRole('status')
    await expect(apply).toBeEnabled()
    const audit = async () => expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
    for (const [trigger, focus, cancel] of [
      [events, events, false], [refresh, refresh, true], [apply, apply, false], [apply, from, false],
    ] as const) {
      reply = heldReply()
      const before = calls.length
      await focus.press('Enter')
      await expect(status).toContainText('Reading your events')
      await expect.poll(() => calls.length).toBe(before + 1)
      await expectPendingControl(page, trigger, focus)
      await expect(overview).toBeDisabled()
      await expect(explain).toBeDisabled()
      await expect(trigger === refresh ? apply : refresh).toBeDisabled()
      // Space on the date field edits a date segment rather than clicking Apply.
      // Exercise both keys on the buttons and implicit Enter from the date field.
      await page.keyboard.press('Enter')
      if (focus === trigger) await page.keyboard.press('Space')
      await audit()
      expect(calls).toHaveLength(before + 1)
      if (trigger === refresh) {
        await page.screenshot({ path: info.outputPath(`mcp-card-recovery-portfolio-pending-${theme}-${width}.png`) })
      }
      if (cancel) {
        await page.evaluate(() => window.frames[0].postMessage({
          jsonrpc: '2.0', method: 'ui/notifications/tool-cancelled',
        }, '*'))
        await expect(status).toContainText('request was cancelled')
        await expect(trigger).toBeEnabled()
        await expect(trigger).not.toHaveAttribute('aria-disabled')
        await expectRecoveryLayout(page, focus)
      }
      reply.release({ structuredContent: snapshots.events })
      await expect(status).toBeEmpty()
      await expect(trigger).toBeEnabled()
      await expect(trigger).not.toHaveAttribute('aria-disabled')
      await expect(overview).toBeEnabled()
      await expect(explain).toBeEnabled()
      await expectRecoveryLayout(page, focus)
      expect(calls).toHaveLength(before + 1)
    }
  })

  test(`retirement in-flight keyboard comparison recovers on completion — ${theme} / ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
    const reply = heldReply()
    const calls: object[] = []
    const widget = await retirementHost(page, theme, {
      toolCallback: params => { calls.push(params); return reply.promise },
    })
    await widget.getByRole('button', { name: 'Compare dates', exact: true }).press('Enter')
    const compare = widget.getByRole('button', { name: 'Compare retirement dates', exact: true })
    const project = widget.getByRole('checkbox', { name: 'Project Epic exit separately for each date' })
    await compare.press('Enter')
    await expect(widget.getByRole('status')).toContainText('Comparing retirement dates')
    await expect.poll(() => calls.length).toBe(1)
    await expectPendingControl(page, compare)
    await expect(project).toBeDisabled()
    await expect(widget.locator('#run')).toBeDisabled()
    await expect(widget.locator('#save')).toBeDisabled()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Space')
    expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
    expect(calls).toHaveLength(1)
    await page.screenshot({ path: info.outputPath(`mcp-card-recovery-retirement-pending-${theme}-${width}.png`) })
    reply.release({ structuredContent: comparisonSnapshot })
    await expect(widget.getByRole('status')).toContainText('Neither scenario was saved')
    await expect(compare).toBeEnabled()
    await expect(compare).not.toHaveAttribute('aria-disabled')
    await expect(project).toBeEnabled()
    await expectRecoveryLayout(page, compare)
    expect(calls).toHaveLength(1)
  })
}

test('cached retirement metadata loads through authenticated MCP resource reads', async ({ page }) => {
  const rpc = await retirementRpc(page)
  const { tools } = await rpc('tools/list')
  const currentUri = tools.find((tool: { name: string }) => tool.name === 'show_retirement')._meta.ui.resourceUri
  // A client can keep its old descriptor after the server advertises a new one.
  for (const uri of ['ui://epic-stocks/retirement-v3.html', currentUri]) {
    const { contents } = await rpc('resources/read', { uri })
    expect(contents[0].uri).toBe(uri)
    expect(contents[0].mimeType).toBe('text/html;profile=mcp-app')
    const card = await retirementHost(page, 'light', { resourceHtml: contents[0].text })
    await expect(card.locator('#resultsView')).toBeVisible()
    await card.getByRole('button', { name: 'Compare dates', exact: true }).click()
    await expect(card.getByLabel('Project Epic exit separately for each date')).toBeChecked()
  }
})

test('a host opens the scoped comparison resource with side-by-side metrics', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  const rpc = await retirementRpc(page)
  const { tools } = await rpc('tools/list')
  const compare = tools.find((tool: { name: string }) => tool.name === 'compare_retirement_scenarios')
  expect(compare.outputSchema.properties.scenarios.maxItems).toBe(3)
  const uri = compare._meta.ui.resourceUri
  const { contents } = await rpc('resources/read', { uri })
  expect(contents[0].uri).toBe(uri)
  const card = await retirementHost(page, 'dark', {
    resourceHtml: contents[0].text, initial: {
      ...comparisonSnapshot,
      account_context: { synthetic: true, scenario: 'established employee', fixture_version: 1 },
    }, readyText: 'Retirement comparison',
  })
  const overview = card.getByRole('table', { name: 'Retirement scenario metrics' })
  await expect(overview.getByRole('columnheader', { name: 'Work one more year' })).toBeVisible()
  await expect(overview.getByRole('row', { name: /Retirement date/ })).toContainText('2033-01-02')
  await expect(overview.getByRole('row', { name: /Epic payout/ })).toContainText('After tax and loans')
  await expect(overview.getByRole('row', { name: /Epic payout/ })).toContainText('Fixed input')
  await expect(overview.getByRole('row', { name: /Starting assets/ })).toContainText('$8.70M')
  await expect(overview.getByRole('row', { name: /Any funding shortfall/ })).toContainText('1.8%')
  await expect(overview.getByRole('row', { name: /Portfolio exhaustion/ })).toContainText('Unavailable')
  await expect(card.getByText(/Fictional test account/)).toBeVisible()
  await expect(card.getByText(/pre-retirement funding gap of/)).toContainText('$0.45M')
  const distribution = card.getByRole('table', { name: 'Ending wealth by percentile' })
  await expect(distribution).toBeHidden()
  await card.getByText('All ending wealth percentiles').click()
  await expect(distribution.getByRole('row', { name: /^95%/ })).toContainText('$46.00M')
  const frame = page.frames()[1]
  expect(await frame.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})

for (const theme of ['light', 'dark'] as const) {
  test(`MCP retirement comparison exposes the appreciation path in ${theme} mode`, async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 })
    const rpc = await retirementRpc(page)
    const uri = 'ui://epic-stocks/retirement-compare-v3.html'
    const { contents } = await rpc('resources/read', { uri })
    expect(contents[0].uri).toBe(uri)
    const scenario = {
      ...comparisonSnapshot.scenarios[0],
      exitProjection: {
        annual_appreciation: 0.25, gross_vested: 8_000_000, liquidation_tax: 1_000_000,
        outstanding_principal: 800_000, outstanding_accrued_interest: 50_000,
        outstanding_projected_loans: 100_000, projected_payoffs_before_exit: 50_000,
        net_cash: 6_000_000,
        price_path: [
          { price_effective_date: '2026-01-01', price: 100, price_is_estimate: false, announced_date: '2026-03-01' },
          { price_effective_date: '2027-01-01', price: 125, price_is_estimate: true, expected_announcement_date: '2027-03-01' },
        ],
      },
    }
    const card = await retirementHost(page, theme, {
      resourceHtml: contents[0].text, readyText: 'Retirement comparison',
      initial: { ...comparisonSnapshot, scenarios: [scenario, comparisonSnapshot.scenarios[1]] },
    })
    const audit = async () => {
      const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
      expect(result.violations).toEqual([])
    }

    const summary = card.getByText('25% annual appreciation', { exact: true })
    const quote = card.getByText('Net exit cash: $6,000,000.00', { exact: true })
    await expect(summary).toBeVisible()
    await expect(quote).toBeHidden()
    await audit()
    await summary.focus()
    await page.keyboard.press('Enter')
    await expect(summary).toBeFocused()
    await expect(summary).toHaveCSS('outline-style', 'solid')
    await expect(quote).toBeVisible()
    await expect(card.getByText('2026-01-01 · $100.00 confirmed · announced 2026-03-01')).toBeVisible()
    await expect(card.getByText('2027-01-01 · $125.00 projected · expected announcement 2027-03-01')).toBeVisible()
    await audit()
    expect(await page.frames()[1].evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375)
    await page.keyboard.press('Space')
    await expect(quote).toBeHidden()
  })
}

const compensationCases = [
  ['light', 'mobile', 375],
  ['dark', 'mobile', 375],
  ['light', 'desktop', 1280],
  ['dark', 'desktop', 1280],
] as const

for (const [theme, layout, width] of compensationCases) {
  test(`scoped compensation runs in the browser host — ${theme} / ${layout}`, async ({ page }, info) => {
    test.setTimeout(60_000)
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
    await loginAs(page, `compensation-host-${theme}-${layout}-${info.retry}@e2e.test`)
    const write = async (path: string, data: object) => {
      await expect(await page.request.post(path, { data })).toBeOK()
    }
    await write('/api/grants', {
      year: 2020, type: 'Purchase', shares: 1000, price: 10,
      exercise_date: '2020-01-01', vest_start: '2021-01-01', periods: 4,
    })
    for (const year of [2019, 2020, 2021, 2022, 2023, 2024, 2025]) {
      await write('/api/prices', { effective_date: `${year}-01-01`, price: 10 + (year - 2020) * 2 })
    }
    await write('/api/loans?generate_payoff_sale=false', {
      grant_year: 2020, grant_type: 'Purchase', loan_type: 'Purchase',
      loan_year: 2020, amount: 9000, interest_rate: 0.03, due_date: '2028-01-01',
    })
    await write('/api/loans?generate_payoff_sale=false', {
      grant_year: 2020, grant_type: 'Purchase', loan_type: 'Interest',
      loan_year: 2024, amount: 270, interest_rate: 0, due_date: '2028-01-01',
    })
    const reader = await connector(page, 'equity:read comp:read')
    const limited = await connector(page, 'comp:read')
    const writer = await connector(page, 'comp:read comp:write')
    const call = async (rpc: typeof reader, name: string, args = {}) => {
      const body = await rpc('tools/call', { name, arguments: args })
      expect(body.error).toBeUndefined()
      return body.result
    }
    const added = await call(writer, 'add_compensation', {
      entries: [
        { type: 'salary', effective_date: '2020-01-01', amount: 120000 },
        { type: 'bonus', date: '2024-12-01', amount: 5000 },
      ],
    })
    expect(added.isError).toBeFalsy()
    const payload = (result: { content: { text: string }[] }) => JSON.parse(result.content[0].text)
    const pay = async () => payload(await call(reader, 'get_compensation')).entries
    const before = await pay()
    const bonus = before.find((entry: { type: string }) => entry.type === 'bonus')
    const { result: { tools } } = await reader('tools/list')
    const uri = tools.find((tool: { name: string }) => tool.name === 'show_compensation')._meta.ui.resourceUri
    const denied = await limited('resources/read', { uri })
    expect(denied.error).toBeDefined()
    const { result: { contents: [resource] } } = await reader('resources/read', { uri })
    expect(resource.mimeType).toBe('text/html;profile=mcp-app')

    await page.setViewportSize({ width, height: 900 })
    await page.goto('/comp-calculator#stock')
    const date = page.getByLabel('Planned exit date')
    const savedExit = async () => {
      const response = await page.request.get('/api/retirement/params')
      await expect(response).toBeOK()
      return (await response.json()).params?.retirementDate
    }
    const paramsPath = '**/api/retirement/params'
    await page.route(paramsPath, route => route.request().method() === 'PUT'
      ? route.fulfill({ status: 503, json: { detail: 'Temporary save failure' } })
      : route.continue())
    await date.fill('2025-01-01')
    await expect(page.getByRole('alert')).toContainText('Exit date not saved')
    expect(await savedExit()).toBeUndefined()
    await page.unroute(paramsPath)
    await page.getByRole('button', { name: 'Clear', exact: true }).click()
    await date.fill('2025-01-01')
    await expect.poll(savedExit).toBe('2025-01-01')
    await expect(page.getByRole('alert')).toBeHidden()
    await page.getByLabel(/Deduct loan interest/).check()
    await page.getByRole('tab', { name: /^Results/ }).click()
    await page.getByRole('combobox', { name: /^Year/ }).selectOption('2024')
    await page.getByRole('button', { name: 'Incl. salary', exact: true }).click()
    await page.getByRole('button', { name: 'Pretax salary equivalent', exact: true }).click()
    const args = { year: 2024, deduct_interest: true }
    const initial = await call(reader, 'show_compensation', args)
    expect(initial.isError).toBeFalsy()
    const snapshot = initial.structuredContent
    const selected = snapshot.rows.find((row: { year: number }) => row.year === 2024)
    expect(snapshot.assumptions.exit_date).toBe('2025-01-01')
    expect(selected).toMatchObject({ salary: 120000, bonus: 5000 })
    expect(selected.totalTaxEquiv3y).toEqual(expect.any(Number))
    expect(selected.totalTaxEquiv5y).toEqual(expect.any(Number))
    const currency = new Intl.NumberFormat('en-US', {
      style: 'currency', currency: 'USD', maximumFractionDigits: 0,
    })
    await expect(page.getByRole('region', { name: 'Selected year compensation' }))
      .toContainText(currency.format(selected.totalTaxEquiv))
    await expect(page.getByText('3-year rolling average', { exact: true }).locator('..'))
      .toContainText(currency.format(selected.totalTaxEquiv3y))
    await expect(page.getByText('5-year rolling average', { exact: true }).locator('..'))
      .toContainText(currency.format(selected.totalTaxEquiv5y))

    let refreshConnection = reader
    const card = await compensationHost(page, theme, false, {
      html: resource.text, initial,
      refresh: args => call(refreshConnection, 'refresh_compensation', args),
    })
    const calculate = card.getByRole('button', { name: 'Recalculate' })
    const offer = card.getByLabel('Annual offer ($)')
    const audit = async () => {
      const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
      expect(result.violations).toEqual([])
    }
    await expect(card.locator('#equivalent')).toHaveText(currency.format(selected.totalTaxEquiv))
    await audit()
    await card.getByLabel('Exit date').fill('2023-01-01')
    await offer.fill('160000')
    await page.keyboard.press('Tab')
    await expect(calculate).toBeFocused()
    await expect(calculate).toHaveCSS('outline-style', 'solid')

    refreshConnection = limited
    await page.keyboard.press('Enter')
    await expect(card.getByRole('status')).toContainText(/permission/i)
    await expect(card.getByRole('region', { name: 'Compensation results' })).toBeHidden()
    await expect(calculate).toBeFocused()
    await audit()
    await card.locator('main').screenshot({ path: info.outputPath(`compensation-host-refusal-${theme}-${layout}.png`) })
    refreshConnection = reader
    await expect(calculate).toBeEnabled()
    await page.keyboard.press('Enter')
    const revised = await call(reader, 'calculate_compensation', {
      ...args, exit_date: '2023-01-01', offer_annual_pretax: 160000,
    })
    const whatIf = revised.structuredContent.rows.find((row: { year: number }) => row.year === 2024)
    expect(whatIf.afterExit).toBe(true)
    expect(whatIf.totalTaxEquiv).not.toBe(selected.totalTaxEquiv)
    expect(revised.structuredContent.saved).toBe(false)
    await expect(card.locator('#equivalent')).toHaveText(currency.format(whatIf.totalTaxEquiv))
    await expect(card.locator('#comparison')).toContainText(currency.format(Math.abs(revised.structuredContent.offer_difference)))
    await audit()
    expect(await page.frames()[1].evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await card.locator('main').screenshot({ path: info.outputPath(`compensation-host-result-${theme}-${layout}.png`) })

    let releaseRefresh: (() => void) | undefined
    const delay = new Promise<void>(resolve => { releaseRefresh = resolve })
    const delayed = refreshConnection
    refreshConnection = async (method, params) => {
      const result = await delayed(method, params)
      await delay
      return result
    }
    await calculate.press('Enter')
    await expect(card.getByRole('status')).toHaveText('Recalculating…')
    await expect(card.getByRole('region', { name: 'Compensation results' })).toBeHidden()
    await offer.fill('170000')
    releaseRefresh?.()
    await expect(card.getByRole('status')).toContainText('Assumptions changed')
    await expect(offer).toHaveValue('170000')
    await expect(card.getByRole('region', { name: 'Compensation results' })).toBeHidden()
    refreshConnection = reader
    await expect(calculate).toBeEnabled()
    await calculate.press('Enter')
    await expect(card.locator('#comparison')).toContainText('$45,000')
    let releaseCancelled: (() => void) | undefined
    const cancelled = new Promise<void>(resolve => { releaseCancelled = resolve })
    refreshConnection = async (method, params) => {
      const result = await reader(method, params)
      await cancelled
      return result
    }
    await calculate.press('Enter')
    await expect(card.getByRole('status')).toHaveText('Recalculating…')
    await page.evaluate(() => window.frames[0].postMessage({
      jsonrpc: '2.0', method: 'ui/notifications/tool-cancelled',
    }, '*'))
    await expect(card.getByRole('status')).toContainText('Calculation cancelled')
    await expect(card.getByRole('region', { name: 'Compensation results' })).toBeHidden()
    releaseCancelled?.()
    refreshConnection = reader
    await expect(calculate).toBeEnabled()
    await calculate.press('Enter')
    await expect(card.locator('#comparison')).toContainText('$45,000')

    const correction = { id: bonus.id, changes: { amount: 7000 } }
    const refused = await call(reader, 'update_compensation', correction)
    expect(refused.isError).toBeTruthy()
    const discarded = payload(await call(writer, 'update_compensation', correction))
    expect(discarded.after.amount).toBe(7000)
    expect(await pay()).toEqual(before)
    const next = { id: bonus.id, changes: { amount: 6000 } }
    const preview = payload(await call(writer, 'update_compensation', next))
    expect(payload(await call(writer, 'update_compensation', { ...next, confirm: preview.confirm })).applied).toBe(true)
    expect((await call(writer, 'update_compensation', { ...correction, confirm: discarded.confirm })).isError).toBeTruthy()
    const retry = payload(await call(writer, 'update_compensation', correction))
    expect(payload(await call(writer, 'update_compensation', { ...correction, confirm: retry.confirm })).applied).toBe(true)
    expect(await pay()).toEqual([before[0], { ...bonus, amount: 7000 }])
    expect((await call(reader, 'calculate_compensation', args)).structuredContent.assumptions.exit_date).toBe('2025-01-01')

    await page.goto('/comp-calculator#pay')
    const payEditor = page.getByRole('button', { name: /Salary & bonus/ })
    await expect(payEditor).toBeVisible()
    await payEditor.click()
    await expect(page.getByText('$7,000', { exact: true })).toBeVisible()
  })
}
