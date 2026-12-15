import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import AppSettingsSections from '../app/components/AppSettingsSections.tsx'
import { api, type TaxSettings } from '../api.ts'
import { resetConfigCache } from '../scaffold/hooks/useConfig.ts'

const baseline: TaxSettings = {
  federal_income_rate: 0.3, federal_lt_cg_rate: 0.15, federal_st_cg_rate: 0.3,
  niit_rate: 0.038, state_income_rate: 0.05, state_lt_cg_rate: 0.05, state_st_cg_rate: 0.05,
  lt_holding_days: 365, lot_selection_method: 'fifo', loan_payoff_method: 'fifo',
  flexible_payoff_enabled: true, prefer_stock_dp: false, deduct_investment_interest: false,
  investment_interest_method: 'accrual', deduction_excluded_years: null,
  taxable_years: [2024, 2025], default_projected_loan_rate: 0.03,
  projected_loan_rate: null, exit_payoff_lag_days: 0,
}

beforeEach(() => {
  resetConfigCache()
  vi.spyOn(api, 'getTaxSettings').mockResolvedValue(baseline)
  vi.spyOn(api, 'updateTaxSettings').mockImplementation(async changes => ({ ...baseline, ...changes }))
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ epic_mode: false })))
})
afterEach(() => vi.restoreAllMocks())

async function open(hash = '#tax') {
  render(<MemoryRouter initialEntries={['/settings' + hash]}><AppSettingsSections /></MemoryRouter>)
  await screen.findByRole('button', { name: 'Edit' })
}

describe('Stock, tax and loan assumptions', () => {
  it('confirms only changes and converts percentages to fractions, including deduction scope', async () => {
    await open()
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByLabelText('Federal income rate (%)'), { target: { value: '33.5' } })
    fireEvent.click(screen.getByRole('checkbox', { name: /Estimate investment interest deduction/ }))
    fireEvent.change(screen.getByLabelText('Investment interest method'), { target: { value: 'cash' } })
    fireEvent.click(screen.getByText('Customize by year'))
    fireEvent.click(screen.getByRole('checkbox', { name: '2024' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(api.updateTaxSettings).not.toHaveBeenCalled()
    expect(screen.getByRole('status')).toHaveTextContent('Review these changes')
    fireEvent.change(screen.getByLabelText('Federal income rate (%)'), { target: { value: '34' } })
    expect(screen.queryByRole('button', { name: 'Confirm and save assumptions' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and save assumptions' }))
    await waitFor(() => expect(api.updateTaxSettings).toHaveBeenCalledWith({
      federal_income_rate: 0.34, deduct_investment_interest: true,
      investment_interest_method: 'cash', deduction_excluded_years: [2024],
    }))
    expect(await screen.findByText('34.00%')).toBeVisible()
    expect(screen.getByText('Enabled (excl. 2024)')).toBeVisible()
  })

  it('does not send no-op edits and keeps unsaved loan changes on server failure', async () => {
    await open('#loans')
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(api.updateTaxSettings).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByLabelText('Future interest-loan rate (%)'), { target: { value: '4.25' } })
    fireEvent.change(screen.getByLabelText(/^Loan payoff after exit/), { target: { value: '30' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    vi.mocked(api.updateTaxSettings).mockRejectedValueOnce(new Error('Server rejected assumption'))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and save assumptions' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Server rejected assumption')
    expect(screen.getByLabelText('Future interest-loan rate (%)')).toHaveValue(4.25)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and save assumptions' }))
    await waitFor(() => expect(api.updateTaxSettings).toHaveBeenLastCalledWith({
      projected_loan_rate: 0.0425, exit_payoff_lag_days: 30,
    }))
    expect(await screen.findByText('4.25%')).toBeVisible()
  })

  it('retries a failed initial fetch and saves only the down payment preference', async () => {
    vi.mocked(api.getTaxSettings).mockRejectedValueOnce(new Error('Offline'))
    render(<MemoryRouter initialEntries={['/settings#stock-down-payment']}><AppSettingsSections /></MemoryRouter>)
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your assumptions')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Prefer stock for down payment/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.updateTaxSettings).toHaveBeenCalledWith({ prefer_stock_dp: true }))
    expect(await screen.findByText('Yes — auto-calculate DP shares')).toBeVisible()
  })
})
