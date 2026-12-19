import { afterEach, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import AnnualStockSummary from '../app/components/AnnualStockSummary.tsx'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('uses the completed server year when the browser calendar disagrees', async () => {
  vi.spyOn(Date.prototype, 'getFullYear').mockReturnValue(2027)
  const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({
    year: 2025, note: 'Completed server year', price_is_estimate: false, rows: [],
  }), { status: 200 }))
  vi.stubGlobal('fetch', fetcher)
  render(<AnnualStockSummary openFromLink />)
  expect(await screen.findByText('Completed server year')).toBeInTheDocument()
  expect(screen.getByText('Your 2025 stock summary')).toBeInTheDocument()
  expect(String(fetcher.mock.calls[0][0])).toMatch(/\/api\/annual-stock-summary$/)
})

it('returns focus to the disclosure when keyboard retry replaces the error', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({
      year: 2025, note: 'Recovered annual summary', price_is_estimate: false, rows: [],
    }), { status: 200 })))
  render(<AnnualStockSummary openFromLink />)
  const retry = await screen.findByRole('button', { name: 'Retry summary' })
  retry.focus()
  fireEvent.click(retry, { detail: 0 })
  expect(await screen.findByText('Recovered annual summary')).toBeInTheDocument()
  expect(screen.getByText('Your 2025 stock summary')).toHaveFocus()
})
