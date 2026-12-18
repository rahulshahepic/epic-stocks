import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { api, type ExpenseFundingPlan } from '../api.ts'
import ExpenseFunding from '../app/pages/ExpenseFunding.tsx'

afterEach(() => vi.restoreAllMocks())

it('restores focus after the funding disclosure closes and its trigger is enabled', async () => {
  const plan: ExpenseFundingPlan = {
    method: 'savings', event_id: 'home', title: 'Fixture home', due_date: '2030-01-01',
    initial_cash: 25000, first_month_only: false, monthly_cost: 0, months_to_save: 12, sale: null,
  }
  vi.spyOn(api, 'getExpenseFundingOptions').mockResolvedValue({
    ...plan, confirmation: 'fixture-confirmation', sale_unavailable: null,
  })
  vi.spyOn(api, 'confirmExpenseFunding').mockResolvedValue(plan)
  const onPlan = vi.fn()
  render(<ExpenseFunding expenseId="home" title="Fixture home" ready canReview initiallyOpen onPlan={onPlan} />)

  const save = await screen.findByRole('button', { name: 'Use savings plan' })
  const trigger = screen.getByRole('button', { name: 'Funding options for Fixture home' })
  // An animation frame can run before React commits the enabled trigger.
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
    callback(0)
    return 1
  })
  save.focus()
  fireEvent.click(save)
  expect(trigger).toBeDisabled()
  await waitFor(() => expect(trigger).toHaveFocus())
  expect(trigger).toHaveAttribute('aria-expanded', 'false')
  expect(onPlan).toHaveBeenCalledWith('home', plan)
})
