import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import Content from '../app/pages/Content.tsx'
import { resetContentCache } from '../app/hooks/useContent.ts'
import { resetMeCache } from '../scaffold/hooks/useMe.ts'

const CONTENT = {
  grant_templates: [
    { id: 1, year: 2025, type: 'Purchase', vest_start: '2026-09-30', periods: 4, exercise_date: '2025-12-31', default_catch_up: false, show_dp_shares: true, default_purchase_due_date: '2034-06-30', default_tax_due_date: null, display_order: 0 },
  ],
  bonus_schedule_variants: [],
  loan_rates: { interest: { '2025': 0.04 }, tax: {}, purchase_original: {} },
  loan_rates_all: [
    { id: 11, loan_kind: 'interest', grant_type: null, year: 2025, rate: 0.04 },
  ],
  loan_refinances: { purchase: {}, tax: {} },
  loan_refinances_all: [],
  grant_program_settings: {
    tax_fallback_federal: 0.37, tax_fallback_state: 0.0765,
    dp_min_percent: 0.10, dp_min_cap: 20000,
    flexible_payoff_enabled: false,
    price_years_start: 2018, price_years_end: 2026,
  },
}

const ADMIN_ME = { id: 1, email: 'admin@test.com', name: 'Admin', is_admin: true, is_content_admin: false }
const EDITOR_ME = { id: 2, email: 'editor@test.com', name: 'Editor', is_admin: false, is_content_admin: true }
const REGULAR_ME = { id: 3, email: 'regular@test.com', name: 'Regular', is_admin: false, is_content_admin: false }

function mockApi(me: typeof ADMIN_ME, rejectFirstRate = false, retrySettings = false) {
  let settings = CONTENT.grant_program_settings
  let rejectSettings = retrySettings
  const calls: Array<{ url: string; method: string; body?: unknown }> = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : (input as Request).url
    const method = (init?.method ?? 'GET').toUpperCase()
    const bodyTxt = typeof init?.body === 'string' ? init.body : undefined
    calls.push({ url, method, body: bodyTxt ? JSON.parse(bodyTxt) : undefined })
    if (url.includes('/api/me')) return new Response(JSON.stringify(me), { status: 200 })
    if (url.includes('/api/content/grant-templates')) return new Response(JSON.stringify({ id: 42 }), { status: 201 })
    if (url.includes('/api/content/loan-rates') && method === 'POST' && rejectFirstRate) {
      rejectFirstRate = false
      return new Response(JSON.stringify({ detail: 'Fictional duplicate rate' }), { status: 400 })
    }
    if (url.includes('/api/content/grant-program-settings') && method === 'PUT') {
      if (rejectSettings) {
        rejectSettings = false
        return new Response(JSON.stringify({ detail: 'Fictional settings retry' }), { status: 503 })
      }
      if (retrySettings) settings = { ...settings, dp_min_cap: 150, flexible_payoff_enabled: true }
      return new Response(JSON.stringify({ id: 1 }), { status: 200 })
    }
    if (url.includes('/api/content')) return new Response(JSON.stringify({ ...CONTENT, grant_program_settings: settings }), { status: 200 })
    return new Response('{}', { status: 200 })
  })
  return calls
}

beforeEach(() => {
  resetContentCache()
  resetMeCache()
  vi.restoreAllMocks()
  document.cookie = 'auth_hint=1'
})

function renderContent(hash = '#templates') {
  return render(
    <MemoryRouter initialEntries={[`/content${hash}`]}>
      <Content />
    </MemoryRouter>,
  )
}

describe('Content page', () => {
  it('opens a grant template from the category index', async () => {
    mockApi(ADMIN_ME)
    renderContent('')
    const templates = await screen.findByRole('link', { name: /^Grant Templates/ })
    expect(screen.queryByRole('button', { name: /Add template/ })).toBeNull()
    await userEvent.click(templates)
    expect(await screen.findByText('2026-09-30')).toBeInTheDocument()
  })

  it('allows a content admin (non-admin) to use the page', async () => {
    mockApi(EDITOR_ME)
    renderContent()
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Content Admin' })).toBeDefined())
  })

  it('redirects a non-privileged user', async () => {
    mockApi(REGULAR_ME)
    renderContent()
    // Navigate renders nothing — wait for the admin-only heading to be absent
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'Content Admin' })).toBeNull()
    })
  })

  it('POSTs a new grant template on Add', async () => {
    const calls = mockApi(ADMIN_ME)
    renderContent()
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Content Admin' })).toBeDefined())

    // Open the Add Template modal
    await userEvent.click(screen.getByRole('button', { name: /Add template/ }))
    await waitFor(() => expect(screen.getByRole('dialog')).toBeDefined())

    await userEvent.clear(screen.getByLabelText('Year'))
    await userEvent.type(screen.getByLabelText('Year'), '2030')
    // Grant type comes from a select; default is Purchase (first entry in defs)
    const vestStart = screen.getByLabelText('Vest start') as HTMLInputElement
    await userEvent.type(vestStart, '2031-09-30')
    const exerciseDate = screen.getByLabelText('Exercise date') as HTMLInputElement
    await userEvent.type(exerciseDate, '2030-12-31')

    await userEvent.click(screen.getByRole('button', { name: /^Save$/ }))

    await waitFor(() => {
      const posted = calls.find(c => c.method === 'POST' && c.url.includes('/api/content/grant-templates'))
      expect(posted).toBeTruthy()
      expect((posted?.body as { year: number; type: string }).year).toBe(2030)
      expect((posted?.body as { year: number; type: string }).type).toBe('Purchase')
    })
  })

  it('renders the modal at the body, above the fixed mobile nav', async () => {
    mockApi(ADMIN_ME)
    const { container } = renderContent()
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Content Admin' })).toBeDefined())
    await userEvent.click(screen.getByRole('button', { name: /Add template/ }))
    const dialog = await screen.findByRole('dialog')
    // Inside the page's z-[1] stacking context the nav (z-50) would cover Save.
    expect(container.contains(dialog)).toBe(false)
    expect(dialog.parentElement).toBe(document.body)
    expect(dialog.className).toContain('z-[60]')
  })

  it('opens an edit modal when a row is clicked and PUTs changes', async () => {
    const calls = mockApi(ADMIN_ME)
    renderContent()
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Content Admin' })).toBeDefined())

    // Click the existing row (year 2025)
    await userEvent.click(screen.getByText('2025'))
    await waitFor(() => expect(screen.getByRole('dialog')).toBeDefined())

    const periods = screen.getByLabelText('Periods') as HTMLInputElement
    await userEvent.clear(periods)
    await userEvent.type(periods, '6')
    await userEvent.click(screen.getByRole('button', { name: /^Save$/ }))

    await waitFor(() => {
      const put = calls.find(c => c.method === 'PUT' && c.url.includes('/api/content/grant-templates/1'))
      expect(put).toBeTruthy()
      expect((put?.body as { periods: number }).periods).toBe(6)
    })
  })

  it('deletes a row from the edit modal after confirmation', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const calls = mockApi(ADMIN_ME)
    renderContent()
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Content Admin' })).toBeDefined())

    await userEvent.click(screen.getByText('2025'))
    await waitFor(() => expect(screen.getByRole('dialog')).toBeDefined())
    await userEvent.click(screen.getByRole('button', { name: /^Delete$/ }))

    await waitFor(() => {
      const del = calls.find(c => c.method === 'DELETE' && c.url.includes('/api/content/grant-templates/1'))
      expect(del).toBeTruthy()
    })
  })

  it('PUTs grant-program-settings when toggling flexible payoff', async () => {
    const calls = mockApi(ADMIN_ME)
    renderContent('#settings')
    await userEvent.click(await screen.findByLabelText(/Flexible loan-payoff methods/i))
    await userEvent.click(screen.getByRole('button', { name: /Save settings/ }))

    await waitFor(() => {
      const put = calls.find(c => c.method === 'PUT' && c.url.includes('/api/content/grant-program-settings'))
      expect(put).toBeTruthy()
      expect((put?.body as { flexible_payoff_enabled: boolean }).flexible_payoff_enabled).toBe(true)
    })
  })
  it('rejects blank or out-of-range settings without posting, then saves corrected values', async () => {
    const calls = mockApi(ADMIN_ME)
    renderContent('#settings')
    const federal = await screen.findByLabelText('Federal tax fallback (%)')
    const cap = screen.getByLabelText('Min DP cap ($)')
    await userEvent.clear(federal)
    await userEvent.clear(cap)
    await userEvent.type(cap, '-1')
    await userEvent.click(screen.getByRole('button', { name: /Save settings/ }))
    expect(federal).toHaveFocus()
    expect(federal).toHaveValue(null)
    expect(federal).toHaveAccessibleDescription('Enter a percentage from 0 to 100.')
    expect(cap).toHaveAccessibleDescription('Enter a non-negative dollar amount.')
    expect(calls.filter(c => c.method === 'PUT')).toHaveLength(0)
    await userEvent.type(federal, '22')
    await userEvent.clear(cap)
    await userEvent.type(cap, '150')
    await userEvent.click(screen.getByRole('button', { name: /Save settings/ }))
    await waitFor(() => {
      const put = calls.find(c => c.method === 'PUT')
      expect(put?.body).toEqual({
        tax_fallback_federal: 0.22, tax_fallback_state: 0.0765,
        dp_min_percent: 0.1, dp_min_cap: 150, flexible_payoff_enabled: false,
      })
    })
  })

  it('preserves rejected settings and refreshes from server readback without replacing form controls', async () => {
    const calls = mockApi(ADMIN_ME, false, true)
    renderContent('#settings')
    const cap = await screen.findByLabelText('Min DP cap ($)')
    const flexible = screen.getByLabelText(/Flexible loan-payoff methods/i)
    const save = screen.getByRole('button', { name: /Save settings/ })
    await userEvent.clear(cap)
    await userEvent.type(cap, '151')
    await userEvent.click(flexible)
    await userEvent.click(save)
    expect(await screen.findByRole('alert')).toHaveTextContent('Fictional settings retry')
    expect(cap).toHaveValue(151)
    expect(flexible).toBeChecked()
    expect(calls.filter(c => c.url.endsWith('/api/content') && c.method === 'GET')).toHaveLength(1)

    await userEvent.click(save)
    await waitFor(() => expect(cap).toHaveValue(150))
    expect(screen.getByLabelText('Min DP cap ($)')).toBe(cap)
    expect(flexible).toBeChecked()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('Program settings saved')
    expect(calls.filter(c => c.url.endsWith('/api/content') && c.method === 'GET')).toHaveLength(2)
  })

  it('preserves the rate draft when a save is rejected, then retries', async () => {
    const calls = mockApi(ADMIN_ME, true)
    renderContent('#rates')
    await userEvent.click(await screen.findByRole('button', { name: /Add rate/ }))
    await userEvent.clear(screen.getByLabelText('Year'))
    await userEvent.type(screen.getByLabelText('Year'), '2090')
    await userEvent.clear(screen.getByLabelText('Rate (%)'))
    await userEvent.type(screen.getByLabelText('Rate (%)'), '3.25')
    await userEvent.click(screen.getByRole('button', { name: /^Save$/ }))
    await waitFor(() => expect(screen.getByRole('dialog')).toBeVisible())
    expect(screen.getByLabelText('Year')).toHaveValue(2090)
    expect(screen.getByLabelText('Rate (%)')).toHaveValue(3.25)
    expect(screen.getByText('Fictional duplicate rate')).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: /^Save$/ }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(calls.filter(c => c.url.includes('/api/content/loan-rates') && c.method === 'POST')).toHaveLength(2)
  })

})
