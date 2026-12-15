import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import Loans from '../app/pages/Loans.tsx'
import { resetConfigCache } from '../scaffold/hooks/useConfig.ts'

const PAST_DUE = {
  id: 7, version: 1, grant_year: 2012, grant_type: 'Purchase', loan_type: 'Purchase',
  loan_year: 2012, amount: 100000, interest_rate: 0.05, due_date: '2021-07-15',
  loan_number: null, refinances_loan_id: null,
}

const calls: string[] = []
let epicMode = true
let sales: unknown[] = []

beforeEach(() => {
  localStorage.setItem('auth_token', 'test-token')
  vi.restoreAllMocks()
  resetConfigCache()
  calls.length = 0
  epicMode = true
  sales = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url
    const method = init?.method ?? 'GET'
    calls.push(`${method} ${url}`)
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
    if (url.includes('/api/config')) return json({ epic_mode: epicMode })
    if (url.includes('/payoff-sale-suggestion')) {
      const d = new URL(url, 'http://x').searchParams.get('payoff_date')
      return json({ date: d, shares: 100, price_per_share: 10, loan_id: 7, notes: '', cash_due: 1000 })
    }
    if (url.includes('/execute-payoff')) return json({ id: 1, date: '2021-07-15' }, 201)
    if (url.includes('/api/sales/tranche-allocation')) return json({ lines: [] })
    if (url.includes('/api/sales') && method === 'GET') return json(sales)
    if (url.includes('/api/loans') && method === 'GET') return json([PAST_DUE])
    return json([])
  })
})

describe('Recording a past-due payoff', () => {
  it('defaults to the due date, and the date can be changed', async () => {
    render(<MemoryRouter><Loans /></MemoryRouter>)
    const buttons = await screen.findAllByText('Calculate repayment')
    await userEvent.click(buttons[0])
    expect(await screen.findByText("Record this loan's payoff")).toBeInTheDocument()
    const input = screen.getByLabelText(/Paid on/) as HTMLInputElement
    expect(input.value).toBe('2021-07-15')
    await waitFor(() => expect(calls.some(c => c.includes('payoff-sale-suggestion?payoff_date=2021-07-15'))).toBe(true))
    await userEvent.click(await screen.findByText('Confirm Payoff'))
    await waitFor(() => expect(calls.some(c => c.startsWith('POST') && c.includes('execute-payoff?payoff_date=2021-07-15'))).toBe(true))
  })
  it('offers ordinary users the guarded payoff endpoint instead of editing a linked generated sale', async () => {
    epicMode = false
    sales = [{ id: 2, version: 1, loan_id: 7, date: '2099-12-31', is_generated: true, shares: 50, price_per_share: 10 }]
    render(<MemoryRouter><Loans /></MemoryRouter>)
    await userEvent.click(await screen.findByRole('button', { name: 'Calculate repayment' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm Payoff' }))
    await waitFor(() => expect(calls.some(c => c.includes('POST /api/loans/7/execute-payoff?payoff_date=2021-07-15'))).toBe(true))
    expect(calls.some(c => c.includes('PUT /api/sales/2'))).toBe(false)
  })

  it('does not offer a calculated overwrite of a user-owned repayment', async () => {
    epicMode = false
    sales = [{ id: 3, version: 1, loan_id: 7, date: '2099-12-31', is_generated: false, shares: 75, price_per_share: 10 }]
    render(<MemoryRouter><Loans /></MemoryRouter>)
    expect(await screen.findByText('Manage repayment in Sales')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Calculate repayment' })).not.toBeInTheDocument()
    expect(calls.some(c => c.includes('execute-payoff'))).toBe(false)
  })

  it('waits for repayment ownership before exposing a potentially destructive payoff action', async () => {
    epicMode = false
    const baseFetch = vi.mocked(fetch).getMockImplementation()!
    let release!: (response: Response) => void
    const pending = new Promise<Response>(resolve => { release = resolve })
    vi.mocked(fetch).mockImplementation((input, init) => {
      const url = String(input)
      return url.endsWith('/api/sales') ? pending : baseFetch(input, init)
    })
    render(<MemoryRouter><Loans /></MemoryRouter>)
    await waitFor(() => expect(calls.some(c => c.includes('/api/loans'))).toBe(true))
    expect(screen.queryByRole('button', { name: 'Calculate repayment' })).not.toBeInTheDocument()
    expect(screen.getByText('Loading...')).toBeInTheDocument()
    await act(async () => release(new Response(JSON.stringify([
      { id: 3, version: 1, loan_id: 7, date: '2099-12-31', is_generated: false, shares: 75, price_per_share: 10 },
    ]), { status: 200 })))
    expect(await screen.findByText('Manage repayment in Sales')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Calculate repayment' })).not.toBeInTheDocument()
  })

})
