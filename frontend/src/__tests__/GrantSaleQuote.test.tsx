import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import Grants from '../app/pages/Grants'
import { api, type SaleEstimate } from '../api'
import { resetConfigCache } from '../scaffold/hooks/useConfig'

const grant = { id: 1, version: 1, year: 2021, type: 'Purchase', shares: 100, price: 10,
  vest_start: '2021-01-01', periods: 1, vesting: [{ date: '2021-01-01', shares: 100 }],
  exercise_date: '2021-01-01', dp_shares: 0, election_83b: true }
const estimate = (shares: number): SaleEstimate => ({
  shares_needed: shares, gross_proceeds: shares * 10, estimated_tax: 0, net_proceeds: shares * 10,
  covers_loan: null, loan_balance: null, niit_taxable_gain: 0, niit_tax: 0,
  niit_threshold: null, niit_pre_sale_magi: null, niit_filing_status: null, niit_assumption: 'maximum',
})
function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (v: Error) => void
  const promise = new Promise<T>((r, j) => { resolve = r; reject = j })
  return { promise, resolve, reject }
}
beforeEach(() => {
  vi.restoreAllMocks()
  resetConfigCache()
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = String(input)
    const data = url.endsWith('/api/config') ? { epic_mode: true }
      : url.endsWith('/api/grants') ? [grant]
        : url.endsWith('/api/prices') ? [{ effective_date: '2021-01-01', price: 10 }]
          : url.endsWith('/api/tax-settings') ? null : []
    return new Response(JSON.stringify(data), { status: 200 })
  })
})
async function open() {
  render(<MemoryRouter><Grants /></MemoryRouter>)
  const opener = await screen.findByRole('button', { name: 'Record a sale' })
  await userEvent.click(opener)
  return { opener, cash: screen.getByLabelText('Target Net Cash ($)'), save: screen.getByRole('button', { name: 'Save sale record' }) }
}
describe('Grant sale quotes', () => {
  it('invalidates old quotes immediately and ignores an older response that arrives last', async () => {
    const old = deferred<SaleEstimate>()
    const current = deferred<SaleEstimate>()
    const quote = vi.spyOn(api, 'previewSale').mockResolvedValueOnce(estimate(10))
      .mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
    const write = vi.spyOn(api, 'createSale').mockRejectedValue(new Error('Fixture submission stopped'))
    const { cash, save } = await open()
    fireEvent.change(cash, { target: { value: '100' } })
    await waitFor(() => expect(save).toBeEnabled())
    fireEvent.change(cash, { target: { value: '200' } })
    expect(save).toBeDisabled()
    await waitFor(() => expect(quote).toHaveBeenCalledTimes(2))
    fireEvent.change(cash, { target: { value: '300' } })
    await waitFor(() => expect(quote).toHaveBeenCalledTimes(3))
    await act(async () => current.resolve(estimate(30)))
    await waitFor(() => expect(save).toBeEnabled())
    await act(async () => old.resolve(estimate(20)))
    await userEvent.click(save)
    expect(quote.mock.calls[2][0]).toEqual(expect.objectContaining({ price_per_share: 10, target_net_cash: 300, loan_id: null }))
    expect(write).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ shares: 30, price_per_share: 10, loan_id: null }))
  })
  it('keeps writes disabled after an estimator error and retries the exact current inputs', async () => {
    const quote = vi.spyOn(api, 'previewSale').mockRejectedValueOnce(new Error('Unavailable'))
      .mockResolvedValueOnce(estimate(7))
    const write = vi.spyOn(api, 'createSale').mockRejectedValue(new Error('Fixture submission stopped'))
    const { cash, save, opener } = await open()
    fireEvent.change(cash, { target: { value: '70' } })
    await screen.findByRole('alert')
    expect(save).toBeDisabled()
    expect(write).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Retry estimate' }))
    await waitFor(() => expect(save).toBeEnabled())
    expect(quote).toHaveBeenCalledTimes(2)
    expect(quote.mock.calls[1]).toEqual(quote.mock.calls[0])
    fireEvent.change(cash, { target: { value: '' } })
    expect(save).toBeDisabled()
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
    expect(write).not.toHaveBeenCalled()
  })

  it('makes a matching loan explicit, ignores unrelated/refinanced loans, and requotes before saving', async () => {
    const old = deferred<SaleEstimate>()
    const loan = { id: 12, grant_year: 2021, grant_type: 'Purchase', loan_type: 'Purchase',
      loan_year: 2021, amount: 80, interest_rate: 0, due_date: '2040-01-01',
      loan_number: 'FIXTURE-12', refinances_loan_id: 11, version: 1 }
    vi.spyOn(api, 'getLoans').mockResolvedValue([
      { ...loan, id: 11, loan_number: 'OLD', refinances_loan_id: null },
      loan,
      { ...loan, id: 13, grant_year: 2022, loan_number: 'OTHER', refinances_loan_id: null },
    ])
    const linkedEstimate = { ...estimate(8), loan_balance: 80, covers_loan: true }
    const quote = vi.spyOn(api, 'previewSale').mockResolvedValueOnce(linkedEstimate)
      .mockReturnValueOnce(old.promise).mockResolvedValueOnce(linkedEstimate)
    const write = vi.spyOn(api, 'createSale').mockRejectedValue(new Error('Fixture submission stopped'))
    const { cash, save } = await open()
    const picker = await screen.findByRole('combobox', { name: 'Loan to repay' })
    expect(picker).toHaveValue('12')
    expect(screen.getByRole('option', { name: /FIXTURE-12/ })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /OLD|OTHER/ })).not.toBeInTheDocument()
    await waitFor(() => expect(save).toBeEnabled())
    await userEvent.selectOptions(picker, '')
    expect(cash).toHaveValue(null)
    expect(save).toBeDisabled()
    fireEvent.change(cash, { target: { value: '60' } })
    await waitFor(() => expect(quote).toHaveBeenCalledTimes(2))
    await userEvent.selectOptions(picker, '12')
    expect(cash).toHaveValue(80)
    expect(save).toBeDisabled()
    await waitFor(() => expect(save).toBeEnabled())
    await act(async () => old.resolve(estimate(6)))
    expect(quote.mock.calls.map(([body]) => [body.loan_id, body.target_net_cash])).toEqual([
      [12, 80], [null, 60], [12, 80],
    ])
    await userEvent.click(save)
    expect(write).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ loan_id: 12, shares: 8 }))
  })

  it('does not open a sale with unknown loan data', async () => {
    const pending = deferred<Awaited<ReturnType<typeof api.getLoans>>>()
    vi.spyOn(api, 'getLoans').mockReturnValue(pending.promise)
    render(<MemoryRouter><Grants /></MemoryRouter>)
    const opener = await screen.findByRole('button', { name: 'Record a sale' })
    expect(opener).toBeDisabled()
    await userEvent.click(opener)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await act(async () => pending.resolve([]))
    await waitFor(() => expect(opener).toBeEnabled())
    await userEvent.click(opener)
    expect(screen.getByRole('dialog')).toBeVisible()
  })

})
