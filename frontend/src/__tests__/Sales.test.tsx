import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import Sales, { TaxCard } from '../app/pages/Sales.tsx'
import { api, ConflictError } from '../api.ts'

const MOCK_SALES = [
  {
    id: 1, version: 1,
    date: '2023-06-01', shares: 100, price_per_share: 25.50, notes: 'Q2 sale',
  },
  {
    id: 2, version: 1,
    date: '2023-12-01', shares: 50, price_per_share: 30.00, notes: '',
  },
]

const MOCK_TAX = {
  gross_proceeds: 2550.0,
  cost_basis: 1000.0,
  net_gain: 1550.0,
  lt_shares: 100,
  lt_gain: 1550.0,
  taxable_lt_gain: 1550.0,
  lt_rate: 0.2536,
  lt_tax: 393.08,
  st_shares: 0,
  st_gain: 0.0,
  taxable_st_gain: 0.0,
  st_rate: 0.4465,
  st_tax: 0.0,
  niit_rate: 0.038,
  niit_taxable_gain: 1550.0,
  niit_tax: 58.9,
  niit_threshold: null,
  niit_pre_sale_magi: null,
  niit_filing_status: null,
  niit_assumption: 'maximum' as const,
  unvested_shares: 0,
  unvested_proceeds: 0.0,
  unvested_rate: 0.4465,
  unvested_tax: 0.0,
  estimated_tax: 451.98,
  net_proceeds: 2098.02,
}

const MOCK_TAX_ST = {
  ...MOCK_TAX,
  lt_shares: 0,
  lt_gain: 0,
  taxable_lt_gain: 0,
  lt_tax: 0,
  st_shares: 100,
  st_gain: 1550.0,
  taxable_st_gain: 1550.0,
  st_rate: 0.4845,
  st_tax: 750.98,
  estimated_tax: 750.98,
  net_proceeds: 1799.02,
}

beforeEach(() => {
  localStorage.setItem('auth_token', 'test-token')
  vi.restoreAllMocks()
})

function mockApi(opts: { failFetch?: boolean; stcg?: boolean; sales?: unknown[] } = {}) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (opts.failFetch) throw new Error('fail')
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url
    const method = init?.method ?? 'GET'

    if (url.endsWith('/api/sales/tax') && method === 'GET') {
      const tax = opts.stcg ? MOCK_TAX_ST : MOCK_TAX
      return new Response(JSON.stringify({ 1: tax, 2: tax }), { status: 200 })
    }
    if (url.match(/\/api\/sales\/\d+\/tax/) && method === 'GET') {
      return new Response(JSON.stringify(opts.stcg ? MOCK_TAX_ST : MOCK_TAX), { status: 200 })
    }
    if (url.endsWith('/api/sales') && method === 'GET') {
      return new Response(JSON.stringify(opts.sales ?? MOCK_SALES), { status: 200 })
    }
    if (url.endsWith('/api/sales') && method === 'POST') {
      const body = JSON.parse(init?.body as string)
      return new Response(JSON.stringify({ id: 3, version: 1, ...body }), { status: 201 })
    }
    if (url.match(/\/api\/sales\/\d+/) && method === 'PUT') {
      const body = JSON.parse(init?.body as string)
      return new Response(JSON.stringify({ id: 1, version: 2, ...body }), { status: 200 })
    }
    if (url.match(/\/api\/sales\/\d+/) && method === 'DELETE') {
      return new Response(null, { status: 204 })
    }
    return new Response('Not found', { status: 404 })
  })
}

function renderSales() {
  return render(<MemoryRouter><Sales /></MemoryRouter>)
}

describe('TaxCard', () => {
  it('explains the exact unavailable manual-lot shares separately from other unvested shares', () => {
    render(<TaxCard breakdown={{
      ...MOCK_TAX, lots: [], unvested_shares: 25, manual_lot_shortfall: 20,
    }} />)
    expect(screen.getByRole('alert')).toHaveTextContent('20 shares from the manually selected lots are no longer available')
    expect(screen.getByRole('alert')).toHaveTextContent('The estimate treats their sale proceeds as ordinary income.')
    expect(screen.getByText(/Warning: 5 shares may not yet be vested/)).toBeVisible()
    expect(screen.queryByText(/Warning: 25 shares may not yet be vested/)).not.toBeInTheDocument()
  })

  it.each([0, undefined])('keeps the normal unvested warning when manual-lot shortfall is %s', shortfall => {
    render(<TaxCard breakdown={{
      ...MOCK_TAX, lots: [], unvested_shares: 5, manual_lot_shortfall: shortfall,
    }} />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText(/Warning: 5 shares may not yet be vested/)).toBeVisible()
  })

  it('does not misdescribe unavailable selected lots as not yet vested', () => {
    render(<TaxCard breakdown={{
      ...MOCK_TAX, lots: [], unvested_shares: 1, manual_lot_shortfall: 1,
    }} />)
    expect(screen.getByRole('alert')).toHaveTextContent('1 share from the manually selected lots is no longer available')
    expect(screen.queryByText(/may not yet be vested/)).not.toBeInTheDocument()
  })

  it.each([
    { winning: 'Long-term', losing: 'Short-term', ltGain: 400, stGain: -300, ltTax: 25.36, stTax: 0, rate: '25.36%' },
    { winning: 'Short-term', losing: 'Long-term', ltGain: -300, stGain: 400, ltTax: 0, stTax: 44.65, rate: '44.65%' },
  ])('shows the loss offset and the taxable $winning gain', ({ winning, losing, ltGain, stGain, ltTax, stTax, rate }) => {
    render(<TaxCard breakdown={{
      ...MOCK_TAX, lots: [], gross_proceeds: 2000, cost_basis: 1900, net_gain: 100,
      lt_shares: 10, st_shares: 10, lt_gain: ltGain, st_gain: stGain,
      taxable_lt_gain: ltGain > 0 ? 100 : 0, taxable_st_gain: stGain > 0 ? 100 : 0,
      lt_tax: ltTax, st_tax: stTax, niit_taxable_gain: 100, niit_tax: 3.8,
      estimated_tax: ltTax + stTax + 3.8, net_proceeds: 2000 - ltTax - stTax - 3.8,
    }} />)
    expect(screen.getByText(`${winning} gain before offset`).parentElement).toHaveTextContent('$400.00')
    expect(screen.getByText(`${losing} loss`).parentElement).toHaveTextContent('-$300.00')
    expect(screen.getByText(`${winning} gain after offset × ${rate}`).parentElement)
      .toHaveTextContent(`$100.00 → $${(ltTax + stTax).toFixed(2)}`)
  })
})

describe('Sales', () => {
  it('shows loading initially', () => {
    mockApi()
    renderSales()
    expect(screen.getByText('Loading...')).toBeInTheDocument()
  })

  it('renders sales list', async () => {
    mockApi()
    renderSales()
    await waitFor(() => {
      expect(screen.getByText('2 sales')).toBeInTheDocument()
    })
    expect(screen.getByText('Jun 1, 2023')).toBeInTheDocument()
  })

  it('shows gross proceeds', async () => {
    mockApi()
    renderSales()
    await waitFor(() => {
      // 100 * 25.50 = $2,550.00
      expect(screen.getByText('$2,550.00')).toBeInTheDocument()
    })
  })

  it('opens add sale form', async () => {
    mockApi()
    renderSales()
    await waitFor(() => expect(screen.getByText('+ Sale')).toBeInTheDocument())
    await userEvent.click(screen.getByText('+ Sale'))
    // Form opens in Plan Sale mode (today's date = future or today)
    expect(screen.getByText('Plan Sale')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Plan sale' })).toBeInTheDocument()
  })

  it('prefills saved pay and sends household NIIT assumptions with the preview', async () => {
    mockApi()
    vi.spyOn(api, 'getCompEntries').mockResolvedValue({ entries: [
      { id: 'salary', type: 'salary', effective_date: '2026-01-01', amount: 120_000 },
      { id: 'bonus', type: 'bonus', date: '2026-06-01', amount: 10_000 },
    ] })
    const preview = vi.spyOn(api, 'previewSale').mockResolvedValue({
      shares_needed: 10, gross_proceeds: 1_000, estimated_tax: 200, net_proceeds: 800,
      covers_loan: null, loan_balance: null, niit_taxable_gain: 0, niit_tax: 0,
      niit_threshold: 200_000, niit_pre_sale_magi: 153_000,
      niit_filing_status: 'single', niit_assumption: 'threshold',
    })
    renderSales()
    await userEvent.click(await screen.findByText('+ Sale'))
    fireEvent.change(screen.getByLabelText('Sale Date'), { target: { value: '2026-06-15' } })
    expect(await screen.findByText('$120,000.00')).toBeVisible()
    expect(screen.getByText('$10,000.00')).toBeVisible()
    expect(screen.getByText(/Include investment income and gains from earlier sales/)).toBeVisible()
    await userEvent.selectOptions(screen.getByLabelText('Federal filing status'), 'single')
    fireEvent.change(screen.getByLabelText('Spouse income'), { target: { value: '20000' } })
    fireEvent.change(screen.getByLabelText('Other household income'), { target: { value: '5000' } })
    fireEvent.change(screen.getByLabelText('Pretax deductions'), { target: { value: '2000' } })
    await userEvent.click(screen.getByRole('button', { name: '# Shares' }))
    fireEvent.change(screen.getByLabelText('Price per Share'), { target: { value: '100' } })
    fireEvent.change(screen.getByLabelText('Shares to sell'), { target: { value: '10' } })

    await waitFor(() => expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({
      niit_filing_status: 'single',
      niit_pre_sale_magi: 153_000,
      niit_income_source: 'compensation',
    })), { timeout: 2000 })
  })

  it('opens edit form via pencil icon', async () => {
    mockApi()
    renderSales()
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Edit sale' })).toHaveLength(2))
    await userEvent.click(screen.getAllByRole('button', { name: 'Edit sale' })[0])
    expect(screen.getByText('Edit Sale')).toBeInTheDocument()
  })

  it('preserves the saved NIIT income source when editing its MAGI snapshot', async () => {
    const saved = {
      ...MOCK_SALES[0],
      loan_id: null,
      niit_filing_status: 'single' as const,
      niit_pre_sale_magi: 150_000,
      niit_income_source: 'compensation' as const,
    }
    mockApi({ sales: [saved] })
    const update = vi.spyOn(api, 'updateSale').mockResolvedValue({ ...saved, version: 2 })
    renderSales()
    await userEvent.click((await screen.findAllByRole('button', { name: 'Edit sale' }))[0])
    expect(screen.getByRole('button', { name: 'Enter MAGI directly' })).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(update).toHaveBeenCalledWith(saved.id, expect.objectContaining({
      niit_pre_sale_magi: 150_000,
      niit_income_source: 'compensation',
    })))
  })

  it('edit form shows delete sale button', async () => {
    mockApi()
    renderSales()
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Edit sale' })).toHaveLength(2))
    await userEvent.click(screen.getAllByRole('button', { name: 'Edit sale' })[0])
    expect(screen.getByText('Delete sale')).toBeInTheDocument()
  })

  it('cancel returns to list', async () => {
    mockApi()
    renderSales()
    await waitFor(() => expect(screen.getByText('+ Sale')).toBeInTheDocument())
    await userEvent.click(screen.getByText('+ Sale'))
    await userEvent.click(screen.getByText('Cancel'))
    expect(screen.getByText('Sales')).toBeInTheDocument()
  })

  it('keeps unsaved edits retryable after a network failure and uses the loaded version', async () => {
    mockApi()
    const update = vi.spyOn(api, 'updateSale')
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce({ ...MOCK_SALES[1], loan_id: null, version: 2, notes: 'Corrected' })
    renderSales()
    await userEvent.click((await screen.findAllByRole('button', { name: 'Edit sale' }))[0])
    fireEvent.change(screen.getByLabelText('Notes (optional)'), { target: { value: 'Corrected' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Offline')).toBeVisible()
    expect(screen.getByLabelText('Notes (optional)')).toHaveValue('Corrected')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText('2 sales')
    expect(update).toHaveBeenCalledTimes(2)
    expect(update).toHaveBeenLastCalledWith(2, expect.objectContaining({ version: 1, notes: 'Corrected' }))
  })

  it('shows a stale-version conflict and reloads instead of overwriting', async () => {
    mockApi()
    const update = vi.spyOn(api, 'updateSale').mockRejectedValueOnce(new ConflictError(2))
    renderSales()
    await userEvent.click((await screen.findAllByRole('button', { name: 'Edit sale' }))[0])
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/This record was changed on another device/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Reload latest' }))
    await screen.findByText('2 sales')
    expect(update).toHaveBeenCalledOnce()
  })

  it('does not delete when confirmation is cancelled', async () => {
    mockApi()
    const remove = vi.spyOn(api, 'deleteSale').mockResolvedValue(undefined)
    vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    renderSales()
    await userEvent.click((await screen.findAllByRole('button', { name: 'Edit sale' }))[0])
    fireEvent.click(screen.getByRole('button', { name: 'Delete sale' }))
    expect(remove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Delete sale' }))
    await waitFor(() => expect(remove).toHaveBeenCalledWith(2))
  })

  it('shows Tax column header', async () => {
    mockApi()
    renderSales()
    await waitFor(() => expect(screen.getByText('2 sales')).toBeInTheDocument())
    expect(screen.getByText('Tax')).toBeInTheDocument()
  })

  it('tax amounts load eagerly and clicking expands breakdown', async () => {
    mockApi()
    renderSales()
    // Tax amounts should appear without any click
    await waitFor(() => expect(screen.getAllByText('$451.98')).not.toHaveLength(0))
    // Click the first tax cell to expand the full breakdown
    const taxButtons = screen.getAllByRole('button').filter(b => b.textContent?.includes('$451.98'))
    await userEvent.click(taxButtons[0])
    await waitFor(() => {
      expect(screen.getByText('Estimated Tax Breakdown')).toBeInTheDocument()
    })
    expect(screen.getAllByText(/Total from sale/).length).toBeGreaterThan(0)
    expect(screen.getByText(/Estimated total tax/)).toBeInTheDocument()
  })

  it('shows short-term badge when sale has short-term gains', async () => {
    mockApi({ stcg: true })
    renderSales()
    await waitFor(() => {
      expect(screen.getAllByText('Short-term')).not.toHaveLength(0)
    })
  })

  it('shows error on fetch failure', async () => {
    mockApi({ failFetch: true })
    renderSales()
    await waitFor(() => {
      expect(screen.getByText('Failed to load sales')).toBeInTheDocument()
    })
  })

  it('shows empty state when no sales', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify([]), { status: 200 })
    )
    renderSales()
    await waitFor(() => {
      expect(screen.getByText(/No sales yet/)).toBeInTheDocument()
    })
  })
})

describe('Sales — who maintains a repayment sale', () => {
  // Every repayment sale written before `is_generated` existed reads as
  // user-owned, because the migration will not guess from an encrypted note. So
  // "Regen payoff sales" quietly stops touching them, and without a marker the
  // page gives the user no way to tell which rows those are.
  const payoff = (over: Record<string, unknown>) => ({
    id: 9, version: 1, date: '2030-01-01', shares: 40,
    price_per_share: 12, notes: 'Auto-generated payoff sale for loan 123',
    loan_id: 5, ...over,
  })

  it('marks a repayment sale the app no longer maintains', async () => {
    mockApi({ sales: [payoff({ is_generated: false })] })
    renderSales()
    await waitFor(() => expect(screen.queryByText('Loading...')).not.toBeInTheDocument())
    expect(screen.getAllByText('Yours').length).toBeGreaterThan(0)
  })

  it('leaves an app-maintained repayment sale unmarked', async () => {
    mockApi({ sales: [payoff({ is_generated: true })] })
    renderSales()
    await waitFor(() => expect(screen.queryByText('Loading...')).not.toBeInTheDocument())
    expect(screen.getAllByText('Repayment').length).toBeGreaterThan(0)
    expect(screen.queryByText('Yours')).not.toBeInTheDocument()
  })

  it('never marks a cash sale, which the app never maintained', async () => {
    mockApi()
    renderSales()
    await waitFor(() => expect(screen.queryByText('Loading...')).not.toBeInTheDocument())
    expect(screen.queryByText('Yours')).not.toBeInTheDocument()
  })
})


it('cancels queued sale previews when leaving the page', async () => {
  mockApi()
  const view = renderSales()
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Edit sale' })).toHaveLength(2))
  vi.useFakeTimers()
  try {
    const tranche = vi.spyOn(api, 'getTrancheAllocation')
    const estimate = vi.spyOn(api, 'estimateSale')
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit sale' })[0])
    view.unmount()
    await vi.advanceTimersByTimeAsync(500)
    expect(tranche).not.toHaveBeenCalled()
    expect(estimate).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

it('explains future generated repayments without mislabeling confirmed payoffs', async () => {
  mockApi({sales: [
    {...MOCK_SALES[0], loan_id: 11, is_generated: true},
    {...MOCK_SALES[1], date: '2090-01-01', loan_id: 22, is_generated: true},
  ]})
  renderSales()
  expect(await screen.findByText(/Planned by the app for loan repayment/)).toBeInTheDocument()
  expect(screen.getAllByText(/Planned by the app for loan repayment/)).toHaveLength(1)
  expect(screen.getByRole('link', {name: 'Repayment settings'})).toHaveAttribute('href', '/settings#loans')
})

describe('Recorded sale reconciliation', () => {
  it.each([0, 125])('retains the estimate and reports the actual %s payment separately', actual => {
    render(<TaxCard breakdown={{ ...MOCK_TAX, lots: [], actual_tax_paid: actual, net_proceeds: 2550 - actual }} />)
    expect(screen.getByText('Estimated total tax').parentElement).toHaveTextContent('$451.98')
    expect(screen.getByText('Actual tax paid').parentElement).toHaveTextContent('$' + actual.toFixed(2))
    expect(screen.getByText('Net after tax').parentElement).toHaveTextContent(actual ? '$2,425.00' : '$2,550.00')
  })

  it('restores the selected order and keeps a zero payment when editing', async () => {
    mockApi({ sales: [{ ...MOCK_SALES[0], lot_selection_method: 'lifo', actual_tax_paid: 0 }] })
    const update = vi.spyOn(api, 'updateSale')
    renderSales()
    await userEvent.click((await screen.findAllByRole('button', { name: 'Edit sale' }))[0])
    expect(screen.getByLabelText('Which shares to sell first')).toHaveValue('lifo')
    const actual = screen.getByLabelText(/Actual tax paid/)
    expect(actual).toHaveValue(0)
    fireEvent.change(actual, { target: { value: '-5' } })
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.change(actual, { target: { value: '0' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(update).toHaveBeenCalledWith(1, expect.objectContaining({
      actual_tax_paid: 0, lot_selection_method: 'lifo', lot_overrides: null,
    })))
  })
})

it('keeps the sale available for retry when deletion is rejected and sends no request on cancel', async () => {
  mockApi()
  const confirmDelete = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true)
  const remove = vi.spyOn(api, 'deleteSale').mockRejectedValueOnce(new Error('Fictional deletion rejection')).mockResolvedValue(undefined)
  renderSales()
  await userEvent.click((await screen.findAllByRole('button', { name: 'Edit sale' }))[0])
  await userEvent.click(screen.getByRole('button', { name: 'Delete sale' }))
  expect(remove).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: 'Delete sale' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Fictional deletion rejection')
  expect(remove).toHaveBeenCalledTimes(1)
  await userEvent.click(screen.getByRole('button', { name: 'Delete sale' }))
  await waitFor(() => expect(remove).toHaveBeenCalledTimes(2))
  expect(confirmDelete).toHaveBeenCalledTimes(3)
})
