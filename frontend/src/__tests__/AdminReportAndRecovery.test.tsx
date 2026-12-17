import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { api, type UserReportEntry, type ErrorLogEntry } from '../api.ts'
import { ReportsSection } from '../scaffold/pages/admin/ReportsSection.tsx'
import { ErrorLogSection } from '../scaffold/pages/admin/ErrorLogSection.tsx'
import { RotationBanner } from '../scaffold/pages/admin/RotationBanner.tsx'

const report: UserReportEntry = {
  id: 1, timestamp: '2025-01-01T00:00:00Z', message: 'Fictional report', source: 'manual', path: '/import',
  error_ref: null, error_message: null, include_details: false, user_id: null, email: null,
  user_agent: null, app_version: null, client_log: null, status: 'new', has_sensitive_material: true, error_traceback: null,
}
const error: ErrorLogEntry = { id: 8, timestamp: report.timestamp, method: 'POST', path: '/fixture', error_type: 'TestError', error_message: 'Fictional error', traceback: 'Fictional trace', user_id: null }
afterEach(() => vi.restoreAllMocks())

describe('admin reports and recovery', () => {
  it('keeps ordinary deletion unavailable until private material is purged, and persists status changes', async () => {
    vi.spyOn(api, 'adminPrivateReport').mockResolvedValue({ expires_at_utc: '2030-01-01', details: { message: 'Private fictional report', email: null, path: null, app_version: null, error_ref: null }, documents: [] })
    const purge = vi.spyOn(api, 'adminPurgePrivateReport').mockResolvedValue(undefined)
    const setStatus = vi.spyOn(api, 'adminSetReportStatus').mockResolvedValue(undefined)
    const remove = vi.spyOn(api, 'adminDeleteReport').mockResolvedValue(undefined)
    function Fixture() { const [rows, setRows] = useState([report]); return <ReportsSection reports={rows} onReportsChanged={setRows} /> }
    render(<Fixture />)
    fireEvent.click(screen.getByRole('button', { name: /Fictional report/ }))
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Delete sensitive material…' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete private material' }))
    expect(await screen.findByRole('button', { name: 'Delete' })).toBeVisible()
    expect(purge).toHaveBeenCalledWith(1)
    fireEvent.click(screen.getByRole('button', { name: 'Mark resolved' }))
    await screen.findByText('Nothing reported.')
    expect(setStatus).toHaveBeenCalledWith(1, 'resolved')
    fireEvent.click(screen.getByRole('button', { name: 'Show resolved' }))
    fireEvent.click(screen.getByRole('button', { name: 'Reopen' }))
    await waitFor(() => expect(setStatus).toHaveBeenLastCalledWith(1, 'new'))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText('Nothing reported.')).toBeVisible()
    expect(remove).toHaveBeenCalledWith(1)
  })

  it('reveals traces only on expansion and clears the list only after the API succeeds', async () => {
    let resolve!: () => void
    const clear = vi.spyOn(api, 'adminClearErrors').mockImplementation(() => new Promise<void>(done => { resolve = done }))
    const onCleared = vi.fn()
    render(<ErrorLogSection errorLogs={[error]} onCleared={onCleared} />)
    expect(screen.queryByText('Fictional trace')).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('Fictional error'))
    expect(screen.getByText('Fictional trace')).toBeVisible()
    fireEvent.click(screen.getByText('Fictional error'))
    expect(screen.queryByText('Fictional trace')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }))
    expect(clear).toHaveBeenCalledOnce()
    expect(onCleared).not.toHaveBeenCalled()
    resolve()
    await waitFor(() => expect(onCleared).toHaveBeenCalledWith([]))
  })

  it('keeps the traceback behind expansion on a populated row; the uid is admin-surface data shown collapsed', () => {
    // The privacy boundary on this admin-only surface: the traceback
    // (which can carry internals) renders only after the operator
    // expands the row, while the row's user id is triage data the
    // collapsed row shows deliberately. Guide captures omit both.
    const populated: ErrorLogEntry = { ...error, user_id: 42 }
    render(<ErrorLogSection errorLogs={[populated]} onCleared={vi.fn()} />)
    expect(screen.getByText('uid:42')).toBeInTheDocument()
    expect(screen.queryByText('Fictional trace')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Fictional error/ }))
    expect(screen.getByText('Fictional trace')).toBeVisible()
  })

  it('exposes trace expansion with a real named button and expansion state', () => {
    render(<ErrorLogSection errorLogs={[error]} onCleared={vi.fn()} />)
    const toggle = screen.getByRole('button', { name: /Fictional error/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Fictional trace')).toBeVisible()
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Fictional trace')).not.toBeInTheDocument()
  })

  it('keeps a report unchanged after status and delete failures and permits retry', async () => {
    const setStatus = vi.spyOn(api, 'adminSetReportStatus').mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined)
    const remove = vi.spyOn(api, 'adminDeleteReport').mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined)
    function Fixture() { const [rows, setRows] = useState([{ ...report, has_sensitive_material: false }]); return <ReportsSection reports={rows} onReportsChanged={setRows} /> }
    render(<Fixture />)
    fireEvent.click(screen.getByRole('button', { name: /Fictional report/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Mark resolved' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not update report status')
    expect(screen.getByRole('button', { name: 'Mark resolved' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Mark resolved' }))
    await screen.findByText('Nothing reported.')
    fireEvent.click(screen.getByRole('button', { name: 'Show resolved' }))
    fireEvent.click(screen.getByRole('button', { name: 'Reopen' }))
    await waitFor(() => expect(setStatus).toHaveBeenLastCalledWith(1, 'new'))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not delete report')
    expect(screen.getByRole('button', { name: /Fictional report/ })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await screen.findByText('Nothing reported.')
    expect(remove).toHaveBeenCalledTimes(2)
  })

  it('clearing errors rejects without losing entries, then succeeds on retry', async () => {
    const clear = vi.spyOn(api, 'adminClearErrors').mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined)
    const onCleared = vi.fn()
    render(<ErrorLogSection errorLogs={[error]} onCleared={onCleared} />)
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not clear error logs')
    expect(onCleared).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: /Fictional error/ })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }))
    await waitFor(() => expect(onCleared).toHaveBeenCalledWith([]))
    expect(clear).toHaveBeenCalledTimes(2)
  })

  it('keeps the interrupted rotation warning on failure and only clears it after restore', async () => {
    const restore = vi.spyOn(api, 'adminRotationRestore').mockRejectedValueOnce(new Error('Fictional failure')).mockResolvedValueOnce({ restored: 3 })
    const notify = vi.spyOn(window, 'alert').mockImplementation(() => {})
    const restored = vi.fn()
    render(<RotationBanner onRestored={restored} />)
    fireEvent.click(screen.getByRole('button', { name: 'Restore from snapshot' }))
    await waitFor(() => expect(notify).toHaveBeenCalledWith('Restore failed: Fictional failure'))
    expect(restored).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Restore from snapshot' }))
    await waitFor(() => expect(restored).toHaveBeenCalledOnce())
    expect(restore).toHaveBeenCalledTimes(2)
    expect(notify).toHaveBeenLastCalledWith('Restored 3 user key(s) from snapshot. Maintenance mode cleared.')
  })
})
