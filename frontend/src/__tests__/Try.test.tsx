import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { AppProvider } from '../app/AppProvider.tsx'
import Try from '../app/pages/Try.tsx'
import { resetConfigCache } from '../scaffold/hooks/useConfig.ts'
import { platform } from '../platform/index.ts'

// Dates are deliberately far from "today" in both directions so the as-of
// control has something to move between whenever this suite runs.
const PAST = '2020-06-30'
const FUTURE = '2099-06-30'

function event(over: Record<string, unknown>) {
  return {
    date: PAST, grant_year: 2020, grant_type: 'Bonus', event_type: 'Vesting',
    granted_shares: null, grant_price: 0, exercise_price: null, vested_shares: 100,
    price_increase: 0, share_price: 10, cum_shares: 100, income: 1000, cum_income: 1000,
    vesting_cap_gains: 0, price_cap_gains: 0, total_cap_gains: 0, cum_cap_gains: 0,
    ...over,
  }
}

const CLEAN = {
  draft: {
    grants: [{ year: 2020, type: 'Bonus', shares: 400, price: 0, vest_start: '2021-09-30', periods: 4, exercise_date: '2020-12-31', dp_shares: 0, election_83b: false, loans: [] }],
    prices: [{ effective_date: PAST, price: 10 }],
  },
  grants: [
    // Fully vested by any plausible "today": 4 yearly periods from 2021.
    { id: -1, year: 2020, type: 'Bonus', shares: 400, price: 5, vest_start: '2021-09-30', periods: 4, exercise_date: '2020-12-31', dp_shares: 0, election_83b: false, version: 1 },
    // Never vested within the dates this suite uses — its 200 shares must still
    // be valued, at their $8 cost basis, or net worth understates by $1,600.
    { id: -2, year: 2024, type: 'Purchase', shares: 200, price: 8, vest_start: '2199-09-30', periods: 2, exercise_date: '2024-12-31', dp_shares: 0, election_83b: false, version: 1 },
  ],
  loans: [{ id: -1001, grant_year: 2020, grant_type: 'Bonus', loan_type: 'Purchase', loan_year: 2020, amount: 700, interest_rate: 0.01, due_date: '2029-07-15', loan_number: 'L-1', refinances_loan_id: null, version: 1 }],
  prices: [
    { id: -1, effective_date: PAST, price: 10, is_estimate: false, version: 1 },
    { id: -2, effective_date: FUTURE, price: 25, is_estimate: false, version: 1 },
  ],
  timeline: [
    event({}),
    event({ date: FUTURE, share_price: 25, vested_shares: 100, cum_shares: 200, income: 2500, cum_income: 3500 }),
  ],
  summary: { grants: 1, loans: 1, prices: 2, total_shares: 400, total_loan_balance: 700, grant_years: [2020] },
  price_is_stale: false,
  tax_defaults: {
    federal_income_rate: 0.37, federal_lt_cg_rate: 0.2, federal_st_cg_rate: 0.37,
    niit_rate: 0.038, state_income_rate: 0.0765, state_lt_cg_rate: 0.0536,
    state_st_cg_rate: 0.0765, lt_holding_days: 365, lot_selection_method: 'lifo',
    loan_payoff_method: 'epic_lifo', flexible_payoff_enabled: false, prefer_stock_dp: false,
    deduct_investment_interest: false, deduction_excluded_years: null, taxable_years: [],
  },
  findings: [],
  blocked: false,
  reconciles: true,
}

const BLOCKED = {
  ...CLEAN,
  blocked: true,
  reconciles: false,
  findings: [
    { code: 'C1', severity: 'error', subject: '2031',
      message: "The statement's own subtotal for 2031 is 2,032,000.00." },
  ],
}

function mockFetch(...responses: unknown[]) {
  const calls: Array<{ url: string; body: FormData | null }> = []
  let i = 0
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : (input as Request).url
    // The page reads /api/config to decide what to offer. It is not one of the
    // analyze calls these tests count, so it neither consumes a queued
    // response nor lands in `calls`.
    if (url.includes('/api/config')) {
      return new Response(JSON.stringify({}), { status: 200 })
    }
    if (url.includes('/api/onboarding/')) {
      return new Response(JSON.stringify({ token: null }), { status: 200 })
    }
    if (url.includes('/api/product-usage/public')) {
      return new Response(null, { status: 204 })
    }
    calls.push({ url, body: (init?.body as FormData) ?? null })
    const body = responses[Math.min(i, responses.length - 1)]
    i += 1
    if (body instanceof Response) return body
    return new Response(JSON.stringify(body), { status: 200 })
  })
  return calls
}

const csv = () => new File(['a,b'], 'shares.csv', { type: 'text/csv' })

function renderTry() {
  return render(
    <AppProvider>
      <MemoryRouter initialEntries={['/try']}>
        <Try />
      </MemoryRouter>
    </AppProvider>
  )
}

async function upload(withStatement = true) {
  await userEvent.upload(screen.getByLabelText(/Data for Stock Workbook/i), csv())
  if (withStatement) await userEvent.upload(screen.getByLabelText(/Stock Loan Statement/i), new File(['pdf'], 'loans.pdf', { type: 'application/pdf' }))
  await userEvent.click(screen.getByRole('button', { name: 'See my numbers' }))
}

describe('Try — restored preview ownership', () => {
  beforeEach(() => { sessionStorage.clear() })
  afterEach(() => { sessionStorage.clear(); document.cookie = 'auth_hint=; Max-Age=0; path=/' })

  function seedRestored(account?: string) {
    sessionStorage.setItem('trial_draft', JSON.stringify(CLEAN.draft))
    sessionStorage.setItem('trial_saved_at', String(Date.now()))
    sessionStorage.setItem('trial_preview', JSON.stringify(CLEAN))
    if (account) sessionStorage.setItem('trial_carryover_account', account)
  }

  function mockIdentity(email: string | null) {
    const calls: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      calls.push(url)
      if (url.includes('/api/config')) return new Response(JSON.stringify({}), { status: 200 })
      if (url.includes('/api/me')) {
        return email
          ? new Response(JSON.stringify({ id: 7, email, name: 'Owner', is_admin: false, is_content_admin: false }), { status: 200 })
          : new Response(JSON.stringify({ detail: 'identity unavailable' }), { status: 500 })
      }
      if (url.includes('/api/onboarding/')) return new Response(JSON.stringify({ token: null }), { status: 200 })
      if (url.includes('/api/product-usage/')) return new Response(null, { status: 204 })
      if (url.includes('/api/epic-import/changes')) return new Response(JSON.stringify({ changes: [{ kind: 'grant', action: 'create', values: { year: 2020 } }], findings: [], blocked: false }), { status: 200 })
      if (url.includes('/api/changes/preview')) return new Response(JSON.stringify({ applied: false, confirm: 'tok', changes: [], position_before: {}, position_after: {} }), { status: 200 })
      if (url.includes('/api/changes/apply')) return new Response(JSON.stringify({ applied: true, changes: [], position_before: {}, position_after: {} }), { status: 200 })
      return new Response('Not found', { status: 404 })
    })
    return calls
  }

  it('does not restore a preview bound to a different account', async () => {
    seedRestored('owner@example.com')
    mockIdentity('someone-else@example.com')
    renderTry()
    // The upload stage settles with no sign of the owner's preview.
    expect(await screen.findByRole('button', { name: 'See my numbers' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Save & sign up' })).toBeNull()
    expect(sessionStorage.getItem('trial_draft')).toBe(JSON.stringify(CLEAN.draft))
  })

  it('does not restore a bound preview when identity cannot be established', async () => {
    seedRestored('owner@example.com')
    mockIdentity(null)
    renderTry()
    expect(await screen.findByRole('button', { name: 'See my numbers' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Save & sign up' })).toBeNull()
  })

  it('restores a preview bound to the signed-in account itself', async () => {
    seedRestored('owner@example.com')
    mockIdentity('owner@example.com')
    renderTry()
    expect(await screen.findByRole('button', { name: 'Save & sign up' })).toBeVisible()
  })

  it('a session switch after restore blocks the save: nothing is written and the binding survives', async () => {
    // Regression (third review): the preview was restored while its
    // owner was signed in; the shared browser's session then changed
    // to a different account in another tab. Saving from the original
    // tab must not submit the owner's draft to the new account, nor
    // rebind it.
    seedRestored('owner@example.com')
    let switched = false
    const calls: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      calls.push(url)
      if (url.includes('/api/config')) return new Response(JSON.stringify({}), { status: 200 })
      if (url.includes('/api/me')) {
        const email = switched ? 'someone-else@example.com' : 'owner@example.com'
        return new Response(JSON.stringify({ id: 7, email, name: 'Owner', is_admin: false, is_content_admin: false }), { status: 200 })
      }
      if (url.includes('/api/onboarding/')) return new Response(JSON.stringify({ token: null }), { status: 200 })
      if (url.includes('/api/product-usage/')) return new Response(null, { status: 204 })
      if (url.includes('/api/epic-import/changes')) return new Response(JSON.stringify({ changes: [{ kind: 'grant', action: 'create', values: { year: 2020 } }], findings: [], blocked: false }), { status: 200 })
      if (url.includes('/api/changes/preview')) return new Response(JSON.stringify({ applied: false, confirm: 'tok', changes: [], position_before: {}, position_after: {} }), { status: 200 })
      if (url.includes('/api/changes/apply')) return new Response(JSON.stringify({ applied: true, changes: [], position_before: {}, position_after: {} }), { status: 200 })
      return new Response('Not found', { status: 404 })
    })
    document.cookie = 'auth_hint=1; path=/'
    renderTry()
    const save = await screen.findByRole('button', { name: 'Save & sign up' })
    switched = true
    await userEvent.click(save)
    expect(await screen.findByText(/belongs to a different account/i)).toBeVisible()
    expect(calls.some(u => u.includes('/api/epic-import/changes'))).toBe(false)
    expect(calls.some(u => u.includes('/api/changes/apply'))).toBe(false)
    expect(sessionStorage.getItem('trial_carryover_account')).toBe('owner@example.com')
    expect(sessionStorage.getItem('trial_draft')).toBe(JSON.stringify(CLEAN.draft))
  })

  it('a 401 during the signed-in save still stamps the attempt failed for its owner', async () => {
    // Regression (third review): the 401 expires the session hint, so
    // the old isLoggedIn() check in the failure path read false and
    // the failure was never stamped — the next sign-in replayed the
    // write. The stamps are facts about the attempt, not the session.
    seedRestored()
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      if (url.includes('/api/config')) return new Response(JSON.stringify({}), { status: 200 })
      if (url.includes('/api/me')) return new Response(JSON.stringify({ id: 7, email: 'owner@example.com', name: 'Owner', is_admin: false, is_content_admin: false }), { status: 200 })
      if (url.includes('/api/onboarding/')) return new Response(JSON.stringify({ token: null }), { status: 200 })
      if (url.includes('/api/product-usage/')) return new Response(null, { status: 204 })
      if (url.includes('/api/epic-import/changes')) return new Response(JSON.stringify({ changes: [{ kind: 'grant', action: 'create', values: { year: 2020 } }], findings: [], blocked: false }), { status: 200 })
      if (url.includes('/api/changes/preview')) return new Response(JSON.stringify({ applied: false, confirm: 'tok', changes: [], position_before: {}, position_after: {} }), { status: 200 })
      if (url.includes('/api/changes/apply')) return new Response(JSON.stringify({ detail: 'session expired' }), { status: 401 })
      return new Response('Not found', { status: 404 })
    })
    document.cookie = 'auth_hint=1; path=/'
    renderTry()
    await userEvent.click(await screen.findByRole('button', { name: 'Save & sign up' }))
    await waitFor(() => expect(sessionStorage.getItem('trial_carryover_failed')).toBe('1'))
    expect(sessionStorage.getItem('trial_carryover_attempted')).toBe('1')
    expect(sessionStorage.getItem('trial_carryover_account')).toBe('owner@example.com')
    expect(sessionStorage.getItem('trial_draft')).toBe(JSON.stringify(CLEAN.draft))
  })

  it('the signed-out save of a restored preview preserves its account binding', async () => {
    // Regression (third review): the signed-out branch stashed the
    // draft, and stashing cleared the binding — leaving the owner's
    // draft unbound for whoever signed in next.
    seedRestored('owner@example.com')
    mockIdentity('owner@example.com')
    renderTry()
    await userEvent.click(await screen.findByRole('button', { name: 'Save & sign up' }))
    await waitFor(() => expect(sessionStorage.getItem('trial_preview')).not.toBeNull())
    expect(sessionStorage.getItem('trial_carryover_account')).toBe('owner@example.com')
    expect(sessionStorage.getItem('trial_draft')).toBe(JSON.stringify(CLEAN.draft))
  })

  it('a failed FRESH preview keeps its owner and stamps through the signed-out detour', async () => {
    // Regression (fourth review): the preview was fresh, not restored.
    // Its first save failed; the owner then signed out in another tab
    // and clicked Save again in this one. The detour re-stashes the
    // same draft — the binding and the attempted/failed stamps must
    // survive it, so the next sign-in meets the gate, not an unbound,
    // never-attempted draft it would apply automatically.
    let applyCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      if (url.includes('/api/config')) return new Response(JSON.stringify({}), { status: 200 })
      if (url.includes('/api/trial/analyze')) return new Response(JSON.stringify(CLEAN), { status: 200 })
      if (url.includes('/api/me')) return new Response(JSON.stringify({ id: 7, email: 'a@example.com', name: 'A', is_admin: false, is_content_admin: false }), { status: 200 })
      if (url.includes('/api/onboarding/')) return new Response(JSON.stringify({ token: null }), { status: 200 })
      if (url.includes('/api/product-usage/')) return new Response(null, { status: 204 })
      if (url.includes('/api/epic-import/changes')) return new Response(JSON.stringify({ changes: [{ kind: 'grant', action: 'create', values: { year: 2020 } }], findings: [], blocked: false }), { status: 200 })
      if (url.includes('/api/changes/preview')) return new Response(JSON.stringify({ applied: false, confirm: 'tok', changes: [], position_before: {}, position_after: {} }), { status: 200 })
      if (url.includes('/api/changes/apply')) { applyCalls++; return new Response(JSON.stringify({ detail: { message: 'apply exploded' } }), { status: 500 }) }
      return new Response('Not found', { status: 404 })
    })
    document.cookie = 'auth_hint=1; path=/'
    renderTry()
    await upload()
    await userEvent.click(await screen.findByRole('button', { name: 'Save & sign up' }))
    await waitFor(() => expect(sessionStorage.getItem('trial_carryover_account')).toBe('a@example.com'))
    expect(sessionStorage.getItem('trial_carryover_attempted')).toBe('1')
    expect(sessionStorage.getItem('trial_carryover_failed')).toBe('1')
    expect(applyCalls).toBe(1)
    // Another tab signs the session out; this tab's still-open preview
    // now takes the signed-out detour to the login page.
    document.cookie = 'auth_hint=; Max-Age=0; path=/'
    await userEvent.click(screen.getByRole('button', { name: 'Save & sign up' }))
    await waitFor(() => expect(sessionStorage.getItem('trial_preview')).not.toBeNull())
    expect(sessionStorage.getItem('trial_carryover_account')).toBe('a@example.com')
    expect(sessionStorage.getItem('trial_carryover_attempted')).toBe('1')
    expect(sessionStorage.getItem('trial_carryover_failed')).toBe('1')
    expect(sessionStorage.getItem('trial_draft')).toBe(JSON.stringify(CLEAN.draft))
    expect(applyCalls).toBe(1)
  })

  it('a signed-in save binds the attempt to the verified account before writing', async () => {
    seedRestored()
    const calls = mockIdentity('owner@example.com')
    document.cookie = 'auth_hint=1; path=/'
    renderTry()
    await userEvent.click(await screen.findByRole('button', { name: 'Save & sign up' }))
    await waitFor(() => expect(sessionStorage.getItem('trial_draft')).toBeNull())
    const meAt = calls.findIndex(u => u.includes('/api/me'))
    const applyAt = calls.findIndex(u => u.includes('/api/changes/apply'))
    expect(meAt).toBeGreaterThanOrEqual(0)
    expect(applyAt).toBeGreaterThan(meAt)
  })

  it('a signed-in save is not attempted at all when identity cannot be verified', async () => {
    seedRestored()
    const calls = mockIdentity(null)
    document.cookie = 'auth_hint=1; path=/'
    renderTry()
    await userEvent.click(await screen.findByRole('button', { name: 'Save & sign up' }))
    expect(await screen.findByText(/could not verify your account/i)).toBeVisible()
    expect(calls.some(u => u.includes('/api/epic-import/changes'))).toBe(false)
    expect(calls.some(u => u.includes('/api/changes/apply'))).toBe(false)
    // The preview is still on screen and still on this device.
    expect(screen.getByRole('button', { name: 'Save & sign up' })).toBeVisible()
    expect(sessionStorage.getItem('trial_draft')).toBe(JSON.stringify(CLEAN.draft))
  })
})

describe('Try — upload stage', () => {
  beforeEach(() => { sessionStorage.clear() })
  afterEach(() => { vi.restoreAllMocks() })

  it('will not read until a file is chosen', () => {
    mockFetch(CLEAN)
    renderTry()
    expect(screen.getByRole('button', { name: 'See my numbers' })).toBeDisabled()
  })

  it('says no account is needed, up front', () => {
    mockFetch(CLEAN)
    renderTry()
    expect(screen.getByText(/No account needed/i)).toBeInTheDocument()
  })

  it('explains partial inputs and server processing before upload', async () => {
    mockFetch(CLEAN)
    renderTry()
    await userEvent.click(screen.getByText('Which files do I need?'))
    expect(screen.getByText(/No loans\? You can skip/)).toBeVisible()
    expect(screen.getByText(/Files are sent to the server/)).toBeVisible()
    await upload(false)
    expect(screen.getByText(/No loan statement uploaded/)).toBeVisible()
  })

  it('surfaces a server error instead of a blank panel', async () => {
    mockFetch(new Response(JSON.stringify({ detail: 'Upload your share summary CSV' }), { status: 400 }))
    renderTry()
    await upload()
    expect(await screen.findByText('Upload your share summary CSV')).toBeInTheDocument()
  })

  it('links to sign-in for anyone who already has an account', () => {
    mockFetch(CLEAN)
    renderTry()
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login')
  })

  it('offers a way to report a problem', () => {
    mockFetch(CLEAN)
    renderTry()
    expect(screen.getByRole('button', { name: 'Report a problem' })).toBeInTheDocument()
  })
})

describe('Try — preview', () => {
  beforeEach(() => { sessionStorage.clear(); localStorage.removeItem('onboarding_counts_v1'); resetConfigCache() })
  afterEach(() => { vi.restoreAllMocks() })

  it('shows a dashboard, not a table dump, and never logs in to do it', async () => {
    mockFetch(CLEAN)
    renderTry()
    await upload()

    // Vested 400 × $10 = $4,000, plus unvested 200 at their $8 cost = $1,600,
    // less $700 of loans.
    expect(await screen.findByText('Stock value before loans and taxes · as of', { exact: false })).toBeInTheDocument()
    expect(screen.getByText('$4,900')).toBeInTheDocument()
    expect(screen.getByText('Vested shares')).toBeInTheDocument()
    expect(screen.getByText('Loan balance')).toBeInTheDocument()
  })

  it('keeps missing debt unknown and the sales caveat beside the headline', async () => {
    mockFetch({ ...CLEAN, loans: [] })
    renderTry()
    await upload(false)
    const title = await screen.findByText(/Stock value before loans and taxes/)
    expect(title.parentElement).toHaveTextContent('Loans: not uploaded')
    expect(title.parentElement).toHaveTextContent('cannot subtract shares you have sold')
    expect(screen.getByText('Not uploaded')).toBeInTheDocument()
    expect(screen.queryByText('Stock value less listed loan principal')).not.toBeInTheDocument()
    expect(screen.queryByText(/\$0 loans/)).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /fictional employee demo/i })).not.toBeInTheDocument()
  })

  it('shows a known zero loan balance when a statement reports none', async () => {
    mockFetch({ ...CLEAN, loans: [] })
    renderTry()
    await upload()
    const title = await screen.findByText(/Stock value before loans and taxes · as of/)
    expect(title.parentElement).toHaveTextContent('$0 listed loan principal')
    expect(screen.queryByText('Not uploaded')).not.toBeInTheDocument()
  })

  it('values unvested shares at cost, not at zero', async () => {
    // The regression this pins: valuing only vested shares while still
    // subtracting every loan reported a *negative* net worth to a real user
    // whose position was millions in the black.
    mockFetch(CLEAN)
    renderTry()
    await upload()

    expect(await screen.findByText('Unvested shares')).toBeInTheDocument()
    // The count shows in both the hero line and its own card.
    expect(screen.getAllByText('200').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText('$1,600')).toBeInTheDocument()       // 200 × $8 cost
    expect(screen.getByText('$5,600')).toBeInTheDocument()       // 4,000 + 1,600
    expect(screen.getByText('Stock value less listed loan principal')).toBeInTheDocument()
  })

  it('shows share counts without a valuation before the first applicable price', async () => {
    mockFetch(CLEAN)
    renderTry()
    await upload()
    fireEvent.change(await screen.findByLabelText('As of'), { target: { value: '2019-12-31' } })
    const title = await screen.findByText(/Vested shares · as of/)
    expect(title.parentElement).toHaveTextContent('Price unavailable')
    expect(screen.queryByText(/Stock value before loans and taxes · as of/)).toBeNull()
  })

  it('asks for the current price when the files only carry older ones', async () => {
    mockFetch({ ...CLEAN, price_is_stale: true })
    renderTry()
    await upload()

    expect(await screen.findByText(/newest price in your files/i)).toBeInTheDocument()
    expect(screen.getByLabelText('Current share price')).toBeInTheDocument()
  })

  it('does not ask for a price when the files are already current', async () => {
    mockFetch(CLEAN)   // price_is_stale: false
    renderTry()
    await upload()

    await screen.findByText('Stock value before loans and taxes · as of', { exact: false })
    expect(screen.queryByLabelText('Current share price')).not.toBeInTheDocument()
  })

  it('re-reads the files with the entered price rather than guessing one', async () => {
    const calls = mockFetch({ ...CLEAN, price_is_stale: true })
    renderTry()
    await upload()

    await userEvent.type(await screen.findByLabelText('Current share price'), '12.50')
    await userEvent.click(screen.getByRole('button', { name: 'Use this price' }))

    // A second analyze call, carrying the price — the server recomputes the whole
    // timeline from it, so the charts and the cards cannot disagree.
    await waitFor(() => expect(calls.length).toBe(2))
    expect(calls[1].body?.get('current_price')).toBe('12.5')
    expect(await screen.findByText(/Added .* as this year’s announced price/)).toBeInTheDocument()
  })

  it('offers a way to report a problem with the numbers it just computed', async () => {
    mockFetch(CLEAN)
    renderTry()
    await upload()
    await screen.findByText('Stock value before loans and taxes · as of', { exact: false })
    expect(screen.getByRole('button', { name: 'Report a problem' })).toBeInTheDocument()
  })

  it('says plainly that nothing has been saved', async () => {
    mockFetch(CLEAN)
    renderTry()
    await upload()
    expect(await screen.findByText(/Preview · nothing saved/)).toBeInTheDocument()
  })

  it('moves the whole position when the as-of date moves', async () => {
    mockFetch(CLEAN)
    renderTry()
    await upload()

    // Today, at the $10 price: 4,000 vested + 1,600 unvested − 700 loans.
    expect(await screen.findByText('$4,900')).toBeInTheDocument()

    // Past the future price event, at $25: 10,000 vested + 1,600 − 700.
    fireEvent.change(screen.getByLabelText('As of'), { target: { value: '2099-12-31' } })
    expect(await screen.findByText('$10,900')).toBeInTheDocument()
  })

  it('jumps to the last event with the shortcut', async () => {
    mockFetch(CLEAN)
    renderTry()
    await upload()

    await userEvent.click(await screen.findByRole('button', { name: 'Last event' }))
    expect(await screen.findByText('$10,900')).toBeInTheDocument()
  })

  it('has a Today shortcut on the date control', async () => {
    mockFetch(CLEAN)
    renderTry()
    await upload()
    expect(await screen.findByRole('button', { name: 'Today' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Last event' })).toBeInTheDocument()
  })

  it('does not jump to a distant tentative price when choosing Last event', async () => {
    mockFetch({ ...CLEAN, timeline: [...CLEAN.timeline,
      event({ date: '2199-01-01', event_type: 'Share Price', is_estimate: true })] })
    renderTry()
    await upload()
    await userEvent.click(await screen.findByRole('button', { name: 'Last event' }))
    expect(screen.getByLabelText('As of')).toHaveValue(FUTURE)
  })

  it('switches to the events timeline on the Events tab', async () => {
    mockFetch(CLEAN)
    renderTry()
    await upload()

    await userEvent.click(await screen.findByRole('button', { name: 'Events' }))
    expect(await screen.findByText('2 computed events')).toBeInTheDocument()
    const table = screen.getByRole('table')
    expect(within(table).getAllByText('Vesting').length).toBe(2)
  })

  it('sells what an account adds, not just the numbers', async () => {
    mockFetch(CLEAN)
    renderTry()
    await upload()

    expect(await screen.findByText('Notifications')).toBeInTheDocument()
    expect(screen.getByText('Retirement simulator')).toBeInTheDocument()
    expect(screen.getByText('Total comp calculator')).toBeInTheDocument()
    expect(screen.getByText('Sales you have already made')).toBeInTheDocument()
  })

  it('offers connecting an assistant among the reasons to sign up', async () => {
    // The figures just computed on screen are exactly what it would answer
    // from, so this is the moment the feature is worth mentioning.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      const body = url.includes('/api/config') ? { ai_connections: true } : CLEAN
      return new Response(JSON.stringify(body), { status: 200 })
    })
    renderTry()
    await upload()

    expect(await screen.findByText(/Ask ChatGPT or Claude about it/i)).toBeInTheDocument()
  })

  it('does not offer it when the server has AI connections switched off', async () => {
    mockFetch(CLEAN)   // no ai_connections flag
    renderTry()
    await upload()

    expect(await screen.findByText('Notifications')).toBeInTheDocument()
    expect(screen.queryByText(/Ask ChatGPT or Claude about it/i)).not.toBeInTheDocument()
  })

  it('stashes the computed data and sends the user to sign in on save', async () => {
    mockFetch(CLEAN)
    renderTry()
    await upload()

    await userEvent.click(await screen.findByRole('button', { name: /Save my numbers/i }))

    const stashed = await platform.storage.get('trial_draft')
    expect(stashed).not.toBeNull()
    expect(JSON.parse(stashed as string)).toEqual(CLEAN.draft)
  })

  it('explains that opting into linked measurement is separate from anonymous preview totals', () => {
    mockFetch(CLEAN)
    renderTry()
    const choice = screen.getByRole('checkbox', { name: 'Help improve setup (optional)' })
    expect(choice).not.toBeChecked()
    expect(choice).toHaveAccessibleDescription(/Separate anonymous preview totals are counted either way/)
  })

  it('counts the save press, carrying no payload with it', async () => {
    localStorage.setItem('onboarding_counts_v1', 'on')
    const calls = mockFetch(CLEAN)
    renderTry()
    await upload()

    await userEvent.click(await screen.findByRole('button', { name: /Save my numbers/i }))

    const ping = calls.find(c => c.url.includes('/api/trial/save-intent'))
    expect(ping).toBeDefined()
    expect(ping?.body).toBeNull()   // a bare POST — nothing about the visitor
  })

  it('still navigates when the funnel count fails', async () => {
    // Analyze succeeds, the legacy ping 500s. Counting must never block the person.
    localStorage.setItem('onboarding_counts_v1', 'on')
    mockFetch(CLEAN, new Response('nope', { status: 500 }))
    renderTry()
    await upload()

    await userEvent.click(await screen.findByRole('button', { name: /Save my numbers/i }))
    expect(await platform.storage.get('trial_draft')).not.toBeNull()
  })

  it('offers the same save from the sticky header', async () => {
    mockFetch(CLEAN)
    renderTry()
    await upload()

    await userEvent.click(await screen.findByRole('button', { name: 'Save & sign up' }))
    expect(await platform.storage.get('trial_draft')).not.toBeNull()
  })

  it('lets someone start over with different files', async () => {
    mockFetch(CLEAN)
    renderTry()
    await upload()

    await userEvent.click(await screen.findByRole('button', { name: 'New files' }))
    expect(screen.getByRole('button', { name: 'See my numbers' })).toBeDisabled()
  })

  it('offers a report and repair options for a blocked preview and still shows the finding', async () => {
    mockFetch(BLOCKED)
    renderTry()
    await upload()

    expect(await screen.findByText(/The preview may be incomplete/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Report this import problem' })).toBeInTheDocument()
    const importerLink = screen.getByRole('link', { name: 'Epic Stocks importer code' })
    expect(importerLink).toHaveAttribute('href', 'https://github.com/rahulshahepic/epic-stocks/tree/main/backend/app/epic_import')
    expect(importerLink).toHaveAttribute('target', '_blank')
    expect(screen.getByText('C1')).toBeInTheDocument()
    expect(screen.getByText(/sign up and use the Import page to try repairing the mismatch/)).toBeInTheDocument()
  })
})
