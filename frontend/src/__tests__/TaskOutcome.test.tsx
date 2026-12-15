import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Link, MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import TaskOutcome from '../app/components/TaskOutcome'
import { api } from '../api'

afterEach(() => vi.restoreAllMocks())

type Snapshot = Awaited<ReturnType<typeof api.getDashboardSnapshot>>
const snapshot = (...summary_sentences: string[]) => ({ summary_sentences } as Snapshot)
function deferred() {
  let resolve!: (s: Snapshot) => void
  const promise = new Promise<Snapshot>(res => { resolve = res })
  return { promise, resolve }
}
function saved(message: string) {
  act(() => window.dispatchEvent(new CustomEvent('equity-task-saved', { detail: message })))
}
function setup() {
  render(<MemoryRouter initialEntries={['/sales']}><TaskOutcome /><Link to="/other">Other page</Link></MemoryRouter>)
}

it('renders only the current outcome and its position and retirement links', async () => {
  const first = deferred(), second = deferred()
  vi.spyOn(api, 'getDashboardSnapshot').mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  setup()
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
  saved('First sale saved')
  saved('Second sale saved')
  await act(async () => second.resolve(snapshot('Second summary', 'Second detail', 'Third detail', 'Excluded detail')))
  await act(async () => first.resolve(snapshot('Outdated first summary')))
  expect(screen.getByRole('status')).toHaveTextContent('Second sale saved')
  expect(screen.getByText('Second summary')).toBeVisible()
  expect(screen.getByText('Third detail')).toBeVisible()
  expect(screen.queryByText('Excluded detail')).not.toBeInTheDocument()
  expect(screen.queryByText('Outdated first summary')).not.toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'See updated position →' })).toHaveAttribute('href', '/')
  expect(screen.getByRole('link', { name: 'Review retirement' })).toHaveAttribute('href', '/retirement')
})

it('retains the save confirmation if the summary request fails, then dismisses it', async () => {
  vi.spyOn(api, 'getDashboardSnapshot').mockRejectedValue(new Error('offline'))
  setup()
  saved('Sale saved')
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Sale saved'))
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss saved result' }))
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
})

it('does not show a late summary after navigating away', async () => {
  const pending = deferred()
  vi.spyOn(api, 'getDashboardSnapshot').mockReturnValue(pending.promise)
  setup()
  saved('Sale saved')
  fireEvent.click(screen.getByRole('link', { name: 'Other page' }))
  await act(async () => pending.resolve(snapshot('Late summary')))
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
  expect(screen.queryByText('Late summary')).not.toBeInTheDocument()
})
