import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import ChangeList from '../app/components/ChangeList.tsx'
import type { Change, ChangeResult } from '../api.ts'

const CHANGES: Change[] = [
  { kind: 'grant', action: 'create', label: '2024 RSU grant', values: { year: 2024 } },
  { kind: 'price', action: 'create', label: 'Price 2024-03-01', values: { price: 10 } },
]

function previewResult(confirm: string): ChangeResult {
  return {
    applied: false,
    changes: [],
    position_before: { total_stock_value: 1000, outstanding_loan_balance: 0, net_equity: 1000 },
    position_after: { total_stock_value: 2000, outstanding_loan_balance: 0, net_equity: 2000 },
    confirm,
  }
}

function appliedResult(): ChangeResult {
  return {
    applied: true,
    changes: [
      { kind: 'grant', action: 'create', id: 1, label: '2024 RSU grant' },
      { kind: 'price', action: 'create', id: 2, label: 'Price 2024-03-01' },
    ],
    position_before: { total_stock_value: 1000 },
    position_after: { total_stock_value: 2000 },
  }
}

beforeEach(() => {
  localStorage.setItem('auth_token', 'test-token')
  vi.restoreAllMocks()
})

describe('ChangeList failed confirmation', () => {
  it('a stale confirmation is refused, the preview is discarded, and a fresh check saves exactly once', async () => {
    const appliedTokens: string[] = []
    let applyCalls = 0
    let previewCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/api/changes/preview')) {
        previewCalls++
        return new Response(JSON.stringify(previewResult(`token-${previewCalls}`)), { status: 200 })
      }
      if (url.includes('/api/changes/apply')) {
        applyCalls++
        const body = JSON.parse(String(init?.body)) as { confirm: string }
        appliedTokens.push(body.confirm)
        if (applyCalls === 1) {
          // The account moved after the preview: the backend refuses the
          // stale confirmation token and saves nothing.
          return new Response(
            JSON.stringify({ detail: 'Your data changed since this preview. Check the changes again.' }),
            { status: 409 })
        }
        return new Response(JSON.stringify(appliedResult()), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })
    const onApplied = vi.fn()
    render(
      <MemoryRouter>
        <ChangeList changes={CHANGES} onApplied={onApplied} />
      </MemoryRouter>,
    )

    await userEvent.click(screen.getByRole('button', { name: 'Review and save' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Save 2 changes' })).toBeInTheDocument()
    })

    await userEvent.click(screen.getByRole('button', { name: 'Save 2 changes' }))
    await waitFor(() => {
      expect(screen.getByText(/Your data changed since this preview/)).toBeInTheDocument()
    })
    // The refused preview is gone: saving again is impossible until the
    // changes are checked afresh, so the stale token cannot be replayed.
    expect(screen.queryByRole('button', { name: 'Save 2 changes' })).not.toBeInTheDocument()
    expect(onApplied).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: 'Review and save' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Save 2 changes' })).toBeInTheDocument()
    })
    await userEvent.click(screen.getByRole('button', { name: 'Save 2 changes' }))

    await waitFor(() => {
      expect(screen.getByText('Saved 2 changes.')).toBeInTheDocument()
    })
    // Two previews, two apply attempts, the second with the fresh token —
    // and exactly one successful save.
    expect(previewCalls).toBe(2)
    expect(appliedTokens).toEqual(['token-1', 'token-2'])
    expect(onApplied).toHaveBeenCalledTimes(1)
  })
})
