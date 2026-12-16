import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import ImportExport from '../app/pages/ImportExport.tsx'

// The page has several file inputs (Excel import, Epic CSV, Epic PDF); this
// helper targets the Excel one these tests are about.
function getExcelUploadInput(): HTMLInputElement {
  const input = document.querySelector('input#import-file[type="file"]') as HTMLInputElement
  if (!input) throw new Error('No Excel import file input found')
  return input
}

beforeEach(() => {
  localStorage.setItem('auth_token', 'test-token')
  vi.restoreAllMocks()
})

function renderPage() {
  return render(<MemoryRouter><ImportExport /></MemoryRouter>)
}

describe('ImportExport', () => {
  it('renders all sections including template', () => {
    renderPage()
    expect(screen.getByText('Import / Export')).toBeInTheDocument()
    expect(screen.getByText('Enter it myself')).toBeInTheDocument()
    expect(screen.getByText('Download Blank Template')).toBeInTheDocument()
    expect(screen.getByText('Download Sample (fake data)')).toBeInTheDocument()
    expect(screen.getByText('Import from Excel')).toBeInTheDocument()
    expect(screen.getByText('Export to Excel')).toBeInTheDocument()
  })

  it('leads with the Eureka import, ahead of typing it in', () => {
    renderPage()
    const headings = screen.getAllByText(
      /Import from Eureka|Enter it myself|Import from Excel/)
    expect(headings.map(h => h.textContent)).toEqual(
      ['Import from Eureka', 'Enter it myself', 'Import from Excel'])
  })

  it('shows confirmation dialog after file selection', async () => {
    renderPage()
    const input = getExcelUploadInput()
    const file = new File(['test'], 'Vesting.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    await userEvent.upload(input, file)

    expect(screen.getByText(/Data for each imported sheet will be replaced/)).toBeInTheDocument()
    expect(screen.getByText('Import')).toBeInTheDocument()
    expect(screen.getByText('Cancel')).toBeInTheDocument()
  })

  it('cancel clears confirmation', async () => {
    renderPage()
    const input = getExcelUploadInput()
    const file = new File(['test'], 'Vesting.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    await userEvent.upload(input, file)

    await userEvent.click(screen.getByText('Cancel'))
    expect(screen.queryByText(/Data for each imported sheet/)).not.toBeInTheDocument()
  })

  it('shows success message after import', async () => {
    // A fresh Response per call: a body can only be read once, and the page
    // now also asks whether an assistant left a draft on mount.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ grants: 12, loans: 21, prices: 8, sheets_imported: ['Schedule', 'Loans', 'Prices'] }), { status: 201 })
    )
    renderPage()
    const input = getExcelUploadInput()
    const file = new File(['test'], 'Vesting.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    await userEvent.upload(input, file)
    await userEvent.click(screen.getByText('Import'))

    await waitFor(() => {
      expect(screen.getByText(/Imported Schedule, Loans, Prices: 12 grants, 21 loans, 8 prices/)).toBeInTheDocument()
    })
  })

  it('shows error message on import failure', async () => {
    // Only the import itself fails; the page's other calls (backups list,
    // config) succeed, so the one error on screen is the import's.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/import/excel')) {
        return new Response(JSON.stringify({ detail: 'Bad file format' }), { status: 400 })
      }
      if (url.includes('/api/import/backups')) {
        return new Response(JSON.stringify([]), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })
    renderPage()
    const input = getExcelUploadInput()
    const file = new File(['test'], 'Vesting.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    await userEvent.upload(input, file)
    await userEvent.click(screen.getByText('Import'))

    await waitFor(() => {
      expect(screen.getByText('Bad file format')).toBeInTheDocument()
    })
  })

  it('template download triggers fetch', async () => {
    const mockBlob = new Blob(['xlsx-data'])
    const mockResponse = {
      ok: true,
      status: 200,
      blob: () => Promise.resolve(mockBlob),
    } as unknown as Response
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockResponse)
    const createObjectURL = vi.fn(() => 'blob:test')
    const revokeObjectURL = vi.fn()
    globalThis.URL.createObjectURL = createObjectURL
    globalThis.URL.revokeObjectURL = revokeObjectURL

    renderPage()
    await userEvent.click(screen.getByText('Download Blank Template'))

    await waitFor(() => {
      expect(createObjectURL).toHaveBeenCalled()
    })
  })

  it('sample download triggers fetch', async () => {
    const mockBlob = new Blob(['xlsx-data'])
    const mockResponse = {
      ok: true,
      status: 200,
      blob: () => Promise.resolve(mockBlob),
    } as unknown as Response
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockResponse)
    const createObjectURL = vi.fn(() => 'blob:test')
    const revokeObjectURL = vi.fn()
    globalThis.URL.createObjectURL = createObjectURL
    globalThis.URL.revokeObjectURL = revokeObjectURL

    renderPage()
    await userEvent.click(screen.getByText('Download Sample (fake data)'))

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith('/api/import/sample', expect.any(Object))
      expect(createObjectURL).toHaveBeenCalled()
    })
  })

  it('export triggers download', async () => {
    const mockBlob = new Blob(['xlsx-data'])
    const mockResponse = {
      ok: true,
      status: 200,
      blob: () => Promise.resolve(mockBlob),
    } as unknown as Response
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockResponse)
    const createObjectURL = vi.fn(() => 'blob:test')
    const revokeObjectURL = vi.fn()
    globalThis.URL.createObjectURL = createObjectURL
    globalThis.URL.revokeObjectURL = revokeObjectURL

    renderPage()
    await userEvent.click(screen.getByText('Export to Excel'))

    await waitFor(() => {
      expect(createObjectURL).toHaveBeenCalled()
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:test')
    })
  })

  it('shows error on export failure', async () => {
    const mockResponse = { ok: false, status: 500 } as unknown as Response
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockResponse)

    renderPage()
    await userEvent.click(screen.getByText('Export to Excel'))

    await waitFor(() => {
      expect(screen.getByText('Export failed (500)')).toBeInTheDocument()
    })
  })

  it('export failure can be retried and then succeeds', async () => {
    let exportCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/export/excel')) {
        exportCalls++
        if (exportCalls === 1) return { ok: false, status: 500 } as unknown as Response
        return {
          ok: true, status: 200,
          blob: () => Promise.resolve(new Blob(['xlsx-data'])),
        } as unknown as Response
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })
    const createObjectURL = vi.fn(() => 'blob:test')
    globalThis.URL.createObjectURL = createObjectURL
    globalThis.URL.revokeObjectURL = vi.fn()

    renderPage()
    await userEvent.click(screen.getByText('Export to Excel'))
    await waitFor(() => {
      expect(screen.getByText('Export failed (500)')).toBeInTheDocument()
    })

    await userEvent.click(screen.getByText('Export to Excel'))
    // The retry must actually re-request the export; assert that first
    // (it is the earliest signal), then the download hand-off.
    await waitFor(() => {
      expect(exportCalls).toBe(2)
    })
    await waitFor(() => {
      expect(createObjectURL).toHaveBeenCalled()
    })
  })

  it('a failed import can be retried with the same file, without re-picking it', async () => {
    const postedFiles: string[] = []
    let importCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/api/import/backups')) {
        return new Response(JSON.stringify([]), { status: 200 })
      }
      if (url.includes('/api/import/excel')) {
        importCalls++
        const file = (init?.body as FormData).get('file') as File
        postedFiles.push(file.name)
        if (importCalls === 1) {
          return new Response(JSON.stringify({ detail: 'Bad price dates' }), { status: 400 })
        }
        return new Response(JSON.stringify({
          grants: 12, loans: 21, prices: 8, payoff_sales: 0,
          sheets_imported: ['Schedule', 'Loans', 'Prices'],
        }), { status: 201 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    renderPage()
    const input = getExcelUploadInput()
    const file = new File(['test'], 'Vesting.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    await userEvent.upload(input, file)
    await userEvent.click(screen.getByText('Import'))

    await waitFor(() => {
      expect(screen.getByText('Bad price dates')).toBeInTheDocument()
    })
    await userEvent.click(screen.getByRole('button', { name: 'Retry import' }))

    await waitFor(() => {
      expect(screen.getByText(/Imported Schedule, Loans, Prices: 12 grants, 21 loans, 8 prices/)).toBeInTheDocument()
    })
    expect(postedFiles).toEqual(['Vesting.xlsx', 'Vesting.xlsx'])
  })
})

const BACKUP = {
  id: 7, created_at: '2026-12-01T10:00:00', grant_count: 12, price_count: 8,
  loan_count: 21, loan_payment_count: 3, sale_count: 2,
  included: { grants: true, prices: true, loans: true, loan_payments: true, sales: true },
}

function mockBackupsFetch(onRestore?: () => Response) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input)
    if (url.includes('/restore')) {
      return onRestore ? onRestore()
        : new Response(JSON.stringify({
          restored_grants: 12, restored_prices: 8, restored_loans: 21,
          restored_loan_payments: 3, restored_sales: 2,
        }), { status: 200 })
    }
    if (url.includes('/api/import/backups')) {
      return new Response(JSON.stringify([BACKUP]), { status: 200 })
    }
    void init
    return new Response(JSON.stringify({}), { status: 200 })
  })
}

describe('ImportExport import backups', () => {
  it('lists the backups an import saved, with their contents', async () => {
    mockBackupsFetch()
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('12 grants · 8 prices · 21 loans · 3 loan payments · 2 sales')).toBeInTheDocument()
    })
    expect(screen.getByText(new Date(BACKUP.created_at).toLocaleString())).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Restore' })).toBeInTheDocument()
  })

  it('restore asks first: cancel changes nothing, confirm restores and reads back', async () => {
    let restoreCalls = 0
    mockBackupsFetch(() => {
      restoreCalls++
      return new Response(JSON.stringify({
        restored_grants: 12, restored_prices: 8, restored_loans: 21,
        restored_loan_payments: 3, restored_sales: 2,
      }), { status: 200 })
    })
    renderPage()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Restore' })).toBeInTheDocument()
    })

    await userEvent.click(screen.getByRole('button', { name: 'Restore' }))
    expect(screen.getByText(/Restore this backup\? This cannot be undone/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(restoreCalls).toBe(0)
    expect(screen.queryByText(/Restore this backup\?/)).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Restore' }))
    await userEvent.click(screen.getByRole('button', { name: 'Confirm restore' }))
    await waitFor(() => {
      expect(screen.getByText(/Restored 12 grants/)).toHaveTextContent(
        'Restored 12 grants, 8 prices, 21 loans, 3 loan payments, 2 sales.')
    })
    // The result is announced, not just shown.
    expect(screen.getByText(/Restored 12 grants/)).toHaveAttribute('role', 'status')
    expect(restoreCalls).toBe(1)
  })

  it('the confirmation names exactly what a restore replaces, clears and leaves alone', async () => {
    const mixed = {
      ...BACKUP,
      price_count: 0, sale_count: 0,
      included: { grants: true, prices: true, loans: false, loan_payments: true, sales: false },
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/import/backups')) {
        return new Response(JSON.stringify([mixed]), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })
    renderPage()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Restore' })).toBeInTheDocument()
    })
    await userEvent.click(screen.getByRole('button', { name: 'Restore' }))
    // Included with rows: replaced. Included but empty: the current rows
    // are cleared — the dangerous zero, stated plainly. Not included: the
    // current rows stay, even when the backup's count is also zero.
    expect(screen.getByText('Grants: replaced with the 12 in this backup')).toBeInTheDocument()
    expect(screen.getByText(/Prices: cleared — this backup holds none/)).toBeInTheDocument()
    expect(screen.getByText(/Loans: not in this backup — your current loans and their interest checkpoints stay/)).toBeInTheDocument()
    expect(screen.getByText('Loan payments: replaced with the 3 in this backup')).toBeInTheDocument()
    expect(screen.getByText(/Sales: not in this backup — your current sales stay/)).toBeInTheDocument()
    expect(screen.getByText(/restoring does not save a backup of what you have now/)).toBeInTheDocument()
    // The standing captions around the confirmation tell the same story:
    // the import card carries the Loans exception, and the backups intro
    // states that an included-but-empty group comes back empty — neither
    // promises that untouched sheets/groups are simply left unchanged in
    // the cases the confirmation itself excepts.
    expect(screen.getByText(/a Loans sheet also replaces your loan payments, sales and interest checkpoints/)).toBeInTheDocument()
    expect(screen.getByText(/a group it holds\s+empty comes back empty/)).toBeInTheDocument()
  })

  it('the confirmation shows the legacy loans-only closure the API reports: loans replaced with the checkpoint warning, dependents cleared', async () => {
    // A legacy loans-only backup: the API's effective map closes over the
    // loan dependents, so payments and sales arrive included with zero
    // rows even though the backup never held them.
    const legacy = {
      ...BACKUP,
      loan_payment_count: 0, sale_count: 0,
      included: { grants: false, prices: false, loans: true, loan_payments: true, sales: true },
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/import/backups')) {
        return new Response(JSON.stringify([legacy]), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })
    renderPage()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Restore' })).toBeInTheDocument()
    })
    await userEvent.click(screen.getByRole('button', { name: 'Restore' }))
    expect(screen.getByText(/Loans: replaced with the 21 in this backup — every current interest checkpoint is deleted/)).toBeInTheDocument()
    expect(screen.getByText(/Loan payments: cleared — this backup holds none/)).toBeInTheDocument()
    expect(screen.getByText(/Sales: cleared — this backup holds none/)).toBeInTheDocument()
    expect(screen.getByText(/Grants: not in this backup/)).toBeInTheDocument()
    expect(screen.getByText(/Prices: not in this backup/)).toBeInTheDocument()
  })

  it('while a restore runs, the other destructive controls are disabled and focus returns afterwards', async () => {
    const other = { ...BACKUP, id: 9, created_at: '2026-11-01T10:00:00' }
    let resolveRestore!: (r: Response) => void
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/restore')) {
        return new Promise<Response>(resolve => { resolveRestore = resolve })
      }
      if (url.includes('/api/import/backups')) {
        return new Response(JSON.stringify([BACKUP, other]), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })
    renderPage()
    const restoreButtons = await screen.findAllByRole('button', { name: 'Restore' })
    expect(restoreButtons).toHaveLength(2)
    const firstRestore = restoreButtons[0]

    await userEvent.click(firstRestore)
    const confirm = screen.getByRole('button', { name: 'Confirm restore' })
    // Opening the confirmation moves focus to it.
    expect(document.activeElement).toBe(confirm)

    await userEvent.click(confirm)
    // The in-flight restore locks the other backup's Restore and the
    // import file picker: the two destructive actions cannot overlap.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Restore' })).toBeDisabled()
    })
    expect(document.querySelector('#import-file')).toBeDisabled()

    resolveRestore(new Response(JSON.stringify({
      restored_grants: 12, restored_prices: 8, restored_loans: 21,
      restored_loan_payments: 3, restored_sales: 2,
    }), { status: 200 }))
    await waitFor(() => {
      expect(screen.getByText(/Restored 12 grants/)).toHaveTextContent('Restored 12 grants')
    })
    expect(screen.getByText(/Restored 12 grants/)).toHaveAttribute('role', 'status')
    // Focus returns to the Restore button that opened the confirmation.
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getAllByRole('button', { name: 'Restore' })[0])
    })
  })

  it('an import closes an open restore confirmation and a finished export cannot unlock it early', async () => {
    let resolveImport!: (r: Response) => void
    let importCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/import/excel')) {
        importCalls++
        return new Promise<Response>(resolve => { resolveImport = resolve })
      }
      if (url.includes('/api/export/excel')) {
        return {
          ok: true, status: 200,
          blob: () => Promise.resolve(new Blob(['xlsx-data'])),
        } as unknown as Response
      }
      if (url.includes('/api/import/backups')) {
        return new Response(JSON.stringify([BACKUP]), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })
    globalThis.URL.createObjectURL = vi.fn(() => 'blob:test')
    globalThis.URL.revokeObjectURL = vi.fn()
    renderPage()
    const restore = await screen.findByRole('button', { name: 'Restore' })
    await userEvent.click(restore)
    expect(screen.getByText(/Restore this backup\?/)).toBeInTheDocument()

    // Pick a workbook and start the import while the confirmation is open.
    const input = getExcelUploadInput()
    const file = new File(['test'], 'Vesting.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    await userEvent.upload(input, file)
    await userEvent.click(screen.getByRole('button', { name: 'Import' }))
    await waitFor(() => expect(importCalls).toBe(1))

    // The confirmation is gone (it cannot be confirmed against the moving
    // import) and the destructive controls stay locked.
    expect(screen.queryByText(/Restore this backup\?/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Restore' })).toBeDisabled()
    expect(screen.getByText('Uploading and processing...')).toBeInTheDocument()

    // An export that starts and finishes during the import must not
    // re-enable anything: it no longer shares the import's status.
    await userEvent.click(screen.getByText('Export to Excel'))
    await waitFor(() => {
      expect(screen.getByText('Export to Excel')).toBeInTheDocument()
    })
    expect(screen.getByText('Uploading and processing...')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Restore' })).toBeDisabled()

    resolveImport(new Response(JSON.stringify({
      grants: 12, loans: 21, prices: 8, payoff_sales: 0,
      sheets_imported: ['Schedule', 'Loans', 'Prices'],
    }), { status: 201 }))
    await waitFor(() => {
      expect(screen.getByText(/Imported Schedule, Loans, Prices/)).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'Restore' })).not.toBeDisabled()
  })

  it('a restore closes an open import confirmation and clears the previous import result', async () => {
    let importCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/import/excel')) {
        importCalls++
        return new Response(JSON.stringify({
          grants: 1, loans: 0, prices: 0, payoff_sales: 0, sheets_imported: ['Schedule'],
        }), { status: 201 })
      }
      if (url.includes('/restore')) {
        return new Response(JSON.stringify({
          restored_grants: 12, restored_prices: 8, restored_loans: 21,
          restored_loan_payments: 3, restored_sales: 2,
        }), { status: 200 })
      }
      if (url.includes('/api/import/backups')) {
        return new Response(JSON.stringify([BACKUP]), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })
    renderPage()
    // A completed import leaves its result on the page.
    const input = getExcelUploadInput()
    const file = new File(['test'], 'Vesting.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    await userEvent.upload(input, file)
    await userEvent.click(screen.getByRole('button', { name: 'Import' }))
    expect(await screen.findByText(/Imported Schedule: 1 grants/)).toBeInTheDocument()
    expect(screen.getByText(/Imported Schedule: 1 grants/).closest('[role="status"]')).not.toBeNull()
    expect(importCalls).toBe(1)

    // Opening a new import confirmation and then restoring instead: the
    // confirmation closes and the stale import result disappears, so the
    // restore result is the only operation state on the page.
    await userEvent.upload(input, file)
    expect(screen.getByText(/Data for each imported sheet will be replaced/)).toBeInTheDocument()
    await userEvent.click(await screen.findByRole('button', { name: 'Restore' }))
    await userEvent.click(screen.getByRole('button', { name: 'Confirm restore' }))
    expect(await screen.findByText(/Restored 12 grants/)).toBeInTheDocument()
    expect(screen.queryByText(/Data for each imported sheet will be replaced/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Imported Schedule/)).not.toBeInTheDocument()
    expect(importCalls).toBe(1)
  })

  it('a failed template download during an import neither unlocks the destructive controls nor re-posts the import', async () => {
    let resolveImport!: (r: Response) => void
    let importCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/import/excel')) {
        importCalls++
        return new Promise<Response>(resolve => { resolveImport = resolve })
      }
      if (url.includes('/api/import/template')) {
        return new Response(JSON.stringify({ detail: 'template unavailable' }), { status: 500 })
      }
      if (url.includes('/api/import/backups')) {
        return new Response(JSON.stringify([BACKUP]), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })
    renderPage()
    const input = getExcelUploadInput()
    const file = new File(['test'], 'Vesting.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    await userEvent.upload(input, file)
    await userEvent.click(screen.getByRole('button', { name: 'Import' }))
    await waitFor(() => expect(importCalls).toBe(1))
    expect(screen.getByText('Uploading and processing...')).toBeInTheDocument()

    // The template download fails on its own state: the import is still
    // running, the lock still holds, and no second import was posted.
    await userEvent.click(screen.getByRole('button', { name: 'Download Blank Template' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('template unavailable')
    expect(screen.getByText('Uploading and processing...')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Restore' })).toBeDisabled()
    expect(importCalls).toBe(1)

    resolveImport(new Response(JSON.stringify({
      grants: 12, loans: 21, prices: 8, payoff_sales: 0,
      sheets_imported: ['Schedule', 'Loans', 'Prices'],
    }), { status: 201 }))
    expect(await screen.findByText(/Imported Schedule, Loans, Prices/)).toBeInTheDocument()
    expect(importCalls).toBe(1)
  })

  it('cancelling the confirmation returns focus to the Restore button', async () => {
    mockBackupsFetch()
    renderPage()
    const restore = await screen.findByRole('button', { name: 'Restore' })
    await userEvent.click(restore)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Confirm restore' }))
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Restore' }))
    })
  })

  it('a failed restore shows the error and the backup can be tried again', async () => {
    mockBackupsFetch(() => new Response(
      JSON.stringify({ detail: 'The original unnumbered loan cannot be verified.' }),
      { status: 422 }))
    renderPage()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Restore' })).toBeInTheDocument()
    })
    await userEvent.click(screen.getByRole('button', { name: 'Restore' }))
    await userEvent.click(screen.getByRole('button', { name: 'Confirm restore' }))
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('The original unnumbered loan cannot be verified.')
    })
    expect(screen.getByRole('button', { name: 'Restore' })).toBeInTheDocument()
  })

  it('a backups load failure offers a retry that then succeeds', async () => {
    let backupCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/import/backups')) {
        backupCalls++
        if (backupCalls === 1) return new Response('boom', { status: 500 })
        return new Response(JSON.stringify([BACKUP]), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })
    renderPage()
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/Could not load your backups/)
    })
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => {
      expect(screen.getByText('12 grants · 8 prices · 21 loans · 3 loan payments · 2 sales')).toBeInTheDocument()
    })
  })

  it('says plainly when there are no backups yet', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/import/backups')) {
        return new Response(JSON.stringify([]), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })
    renderPage()
    await waitFor(() => {
      expect(screen.getByText(/No backups yet/)).toBeInTheDocument()
    })
  })
})

