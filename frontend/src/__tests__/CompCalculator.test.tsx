import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import CompCalculator from '../app/pages/CompCalculator.tsx'
import { api, type TaxSettings, type DashboardData, type PriceEntry } from '../api.ts'

const taxSettings: TaxSettings = {
  federal_income_rate: 0.3, federal_lt_cg_rate: 0.15, federal_st_cg_rate: 0.3,
  niit_rate: 0.038, state_income_rate: 0.05, state_lt_cg_rate: 0.05, state_st_cg_rate: 0.05,
  lt_holding_days: 365, lot_selection_method: 'fifo', loan_payoff_method: 'fifo',
  flexible_payoff_enabled: false, prefer_stock_dp: false, deduct_investment_interest: false,
  deduction_excluded_years: null, taxable_years: [],
}
const salary = { id: 'salary', type: 'salary', effective_date: '2025-01-01', amount: 120000 }
const bonus = { id: 'bonus', type: 'bonus', date: '2025-12-01', amount: 5000, note: 'Fictional bonus' }

beforeEach(() => {
  vi.spyOn(api, 'getLoans').mockResolvedValue([])
  vi.spyOn(api, 'getLoanPayments').mockResolvedValue([])
  vi.spyOn(api, 'getGrants').mockResolvedValue([])
  vi.spyOn(api, 'getSales').mockResolvedValue([])
  vi.spyOn(api, 'getPrices').mockResolvedValue([
    { effective_date: '2024-12-31', price: 100 },
    { effective_date: '2025-12-31', price: 120 },
  ] as PriceEntry[])
  vi.spyOn(api, 'getTaxSettings').mockResolvedValue(taxSettings)
  vi.spyOn(api, 'getDashboard').mockResolvedValue({} as DashboardData)
  vi.spyOn(api, 'getRetirementParams').mockResolvedValue({ params: { defaultSpend: 75 } })
  vi.spyOn(api, 'getCompEntries').mockResolvedValue({ entries: [salary, bonus] })
  vi.spyOn(api, 'saveCompEntries').mockImplementation(async entries => ({ entries }))
  vi.spyOn(api, 'saveRetirementParams').mockImplementation(async params => ({ params }))
})

afterEach(() => vi.restoreAllMocks())

async function open(section = '#pay') {
  render(<MemoryRouter initialEntries={['/comp-calculator' + section]}>
    <Routes>
      <Route path="/comp-calculator" element={<CompCalculator />} />
      <Route path="/planning" element={<h1>Retirement destination</h1>} />
    </Routes>
  </MemoryRouter>)
  await screen.findByRole('heading', { name: 'Total Comp Calculator' })
  if (section === '#pay') {
    fireEvent.click(screen.getByRole('button', { name: /Salary & bonus/ }))
    await screen.findByText('Fictional bonus', { exact: false })
  }
}

describe('Compensation Calculator', () => {
  it('edits saved salary without changing bonus or entry identity, then deletes the bonus', async () => {
    await open()
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0])
    fireEvent.change(screen.getByLabelText('Annual salary'), { target: { value: '140000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.saveCompEntries).toHaveBeenLastCalledWith([
      { ...salary, amount: 140000 }, bonus,
    ], expect.any(AbortSignal)), { timeout: 2000 })
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' })[1])
    await waitFor(() => expect(api.saveCompEntries).toHaveBeenLastCalledWith([
      { ...salary, amount: 140000 },
    ], expect.any(AbortSignal)), { timeout: 2000 })
    expect(screen.queryByText('Fictional bonus', { exact: false })).not.toBeInTheDocument()
  })

  it('rejects a nonpositive bonus, persists a valid cash bonus, and blocks navigation on save failure until retry', async () => {
    await open()
    vi.mocked(api.saveCompEntries).mockRejectedValue(new Error('Save offline'))
    fireEvent.click(screen.getByRole('button', { name: '+ Add bonus' }))
    fireEvent.change(screen.getByLabelText('Amount', { exact: true }), { target: { value: '-100' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(screen.getByLabelText('Amount', { exact: true })).toBeVisible()
    expect(api.saveCompEntries).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('Date', { exact: true }), { target: { value: '2025-06-01' } })
    fireEvent.change(screen.getByLabelText('Amount', { exact: true }), { target: { value: '3000' } })
    fireEvent.change(screen.getByLabelText('Note (optional)'), { target: { value: ' New bonus ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(screen.getByRole('link', { name: 'Retirement' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Pay entries not saved. Save offline')
    expect(screen.queryByRole('heading', { name: 'Retirement destination' })).not.toBeInTheDocument()
    vi.mocked(api.saveCompEntries).mockImplementation(async entries => ({ entries }))
    fireEvent.click(screen.getByRole('link', { name: 'Retirement' }))
    await screen.findByRole('heading', { name: 'Retirement destination' })
    expect(api.saveCompEntries).toHaveBeenLastCalledWith([
      salary, bonus, { id: expect.any(String), type: 'bonus', date: '2025-06-01', amount: 3000, note: 'New bonus' },
    ], expect.any(AbortSignal))
  })

  it('saves and clears the shared planned exit without erasing other retirement parameters', async () => {
    await open('#stock')
    const date = screen.getByLabelText('Planned exit date')
    fireEvent.change(date, { target: { value: '2028-04-01' } })
    await waitFor(() => expect(api.saveRetirementParams).toHaveBeenLastCalledWith({
      defaultSpend: 75, retirementDate: '2028-04-01',
    }, expect.any(AbortSignal)))
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    await waitFor(() => expect(api.saveRetirementParams).toHaveBeenLastCalledWith({
      defaultSpend: 75,
    }, expect.any(AbortSignal)))
    expect(date).toHaveValue('')
  })
})
