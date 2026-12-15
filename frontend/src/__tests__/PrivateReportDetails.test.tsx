import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { api, type PrivateReport } from '../api.ts'
import { platform } from '../platform/index.ts'
import { PrivateReportDetails } from '../scaffold/pages/admin/PrivateReportDetails.tsx'

const fixture: PrivateReport = {
  expires_at_utc: '2030-01-01T00:00:00Z',
  details: { message: 'Fictional private message', email: null, path: '/import', app_version: null, error_ref: null },
  documents: [{ id: 2, name: 'fictional.csv', size: 12, mime_type: 'text/csv', sha256: 'fixture' }],
}
afterEach(() => vi.restoreAllMocks())

describe('private report controls', () => {
  it('opens on demand, previews and downloads only the selected document, and confirms deletion', async () => {
    const open = vi.spyOn(api, 'adminPrivateReport').mockResolvedValue(fixture)
    const preview = vi.spyOn(api, 'adminPrivateReportText').mockResolvedValue({ text: 'Fictional CSV', truncated: true })
    const blob = new Blob(['Fictional CSV'])
    vi.spyOn(api, 'adminPrivateReportDocument').mockResolvedValue(blob)
    const storage = vi.spyOn(platform.files, 'saveBlob').mockResolvedValue(undefined)
    const purge = vi.spyOn(api, 'adminPurgePrivateReport').mockResolvedValue(undefined)
    const onPurge = vi.fn()
    render(<PrivateReportDetails reportId={7} onPurge={onPurge} />)
    expect(open).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Open private details' }))
    expect(await screen.findByText(fixture.details.message)).toBeVisible()
    expect(open).toHaveBeenCalledWith(7, expect.any(AbortSignal))
    fireEvent.click(screen.getByRole('button', { name: 'View text' }))
    expect(await screen.findByText('Fictional CSV')).toBeVisible()
    expect(preview).toHaveBeenCalledWith(7, 2, expect.any(AbortSignal))
    expect(screen.getByText(/Preview truncated/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Hide text' }))
    expect(screen.queryByText('Fictional CSV')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Download original' }))
    await waitFor(() => expect(storage).toHaveBeenCalledWith(blob, 'fictional.csv'))
    fireEvent.click(screen.getByRole('button', { name: 'Delete sensitive material…' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(purge).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Delete sensitive material…' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete private material' }))
    await waitFor(() => expect(onPurge).toHaveBeenCalledOnce())
    expect(purge).toHaveBeenCalledWith(7)
    expect(screen.queryByText(fixture.details.message)).not.toBeInTheDocument()
  })

  it('does not erase the private material or report success on a failed purge', async () => {
    vi.spyOn(api, 'adminPrivateReport').mockResolvedValueOnce(fixture)
    const purge = vi.spyOn(api, 'adminPurgePrivateReport').mockRejectedValueOnce(new Error('Purge failed')).mockResolvedValueOnce(undefined)
    const onPurge = vi.fn()
    render(<PrivateReportDetails reportId={7} onPurge={onPurge} />)
    fireEvent.click(screen.getByRole('button', { name: 'Open private details' }))
    await screen.findByText(fixture.details.message)
    fireEvent.click(screen.getByRole('button', { name: 'Delete sensitive material…' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete private material' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Purge failed')
    expect(onPurge).not.toHaveBeenCalled()
    expect(screen.getByText(fixture.details.message)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Delete private material' }))
    await waitFor(() => expect(onPurge).toHaveBeenCalledOnce())
    expect(purge).toHaveBeenCalledTimes(2)
  })
})
