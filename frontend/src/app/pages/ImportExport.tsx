import { DateInput } from '../../scaffold/components/ui/DateInput.tsx'
import { ReportableError } from '../../scaffold/components/ReportProblem.tsx'
import { useEffect, useState, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import EpicFileImport from '../components/EpicFileImport.tsx'
import ChatImportIntro from '../components/ChatImportIntro.tsx'
import { apiFetch, apiFetchBlob } from '../../api.ts'
import { platform } from '../../platform/index.ts'
import { discardTrialPreviewForImporter } from '../trialImport.ts'
import { Card } from '../../scaffold/components/ui/Card.tsx'
import { useConfig } from '../../scaffold/hooks/useConfig.ts'


const COLUMN_GUIDE = {
  Schedule: [
    { col: 'year', desc: 'Grant year (e.g. 2021). Matches the year on your Epic annual statement.' },
    { col: 'type', desc: '"RSU" (shares you own once they vest) or "Option" (the right to buy shares at a set price). Your Epic paperwork will say which.' },
    { col: 'shares', desc: 'Total shares granted that year.' },
    { col: 'price', desc: 'What you pay per share. $0 for RSUs. For options, the price set in your contract.' },
    { col: 'vest_start', desc: 'Date vesting begins (YYYY-MM-DD). Typically March 1 of the grant year.' },
    { col: 'periods', desc: 'How many times the grant vests in pieces (usually 8 for a standard 4-year quarterly schedule).' },
    { col: 'exercise_date', desc: 'Deadline to buy the shares (options only). Leave blank for RSUs.' },
    { col: 'dp_shares', desc: 'If you handed in existing shares toward this purchase, enter the count (positive number). Find this on your purchase confirmation. Leave blank if you paid cash.' },
    { col: '83(b)', desc: 'TRUE if you filed an 83(b) election with the IRS within 30 days of this grant (ask your tax advisor if unsure). Otherwise FALSE or leave blank.' },
  ],
  Loans: [
    { col: 'grant_year', desc: 'Year of the grant this loan is associated with.' },
    { col: 'grant_type', desc: '"RSU" or "Option" — must match the Schedule entry.' },
    { col: 'loan_type', desc: '"Purchase" = the original loan you used to buy the shares. "Interest" = a loan covering interest charges. "Tax" = a loan covering withholding tax.' },
    { col: 'loan_year', desc: 'Year this loan was issued.' },
    { col: 'amount', desc: 'How much was borrowed, in dollars.' },
    { col: 'interest_rate', desc: 'Annual interest rate as a decimal (e.g. 0.05 for 5%).' },
    { col: 'due_date', desc: 'Loan due date (YYYY-MM-DD).' },
    { col: 'loan_number', desc: 'Loan number from your Epic statement. Used to link the loan to the sale that repays it.' },
    { col: 'refinances_loan_number', desc: 'If this loan replaced an older one, enter the older loan\'s number. Leave blank otherwise. The old loan will then be marked "Refinanced" with nothing left to pay.' },
  ],
  LoanPayments: [
    { col: 'loan_number', desc: 'Loan # this payment applies to (must match a Loan # in the Loans sheet).' },
    { col: 'date', desc: 'Date the payment was made (YYYY-MM-DD).' },
    { col: 'amount', desc: 'Cash amount paid. Reduces the remaining balance on the loan.' },
    { col: 'notes', desc: 'Optional notes (e.g. payment reference number).' },
  ],
  Prices: [
    { col: 'effective_date', desc: 'Date the price takes effect (YYYY-MM-DD). Usually March 1 each year when Epic announces the share price.' },
    { col: 'price', desc: 'Share price in dollars.' },
  ],
  Sales: [
    { col: 'date', desc: 'Date of the sale (YYYY-MM-DD).' },
    { col: 'shares', desc: 'Number of shares sold.' },
    { col: 'price', desc: 'Sale price per share in dollars.' },
    { col: 'notes', desc: 'Optional notes.' },
    { col: 'loan_number', desc: 'If this sale was used to repay a loan, enter the loan number. The loan will then show as paid off.' },
  ],
}

type Status = 'idle' | 'uploading' | 'success' | 'error' | 'confirm'

interface ImportResult {
  grants: number
  prices: number
  loans: number
  payoff_sales: number
  sheets_imported: string[]
}

interface ImportBackup {
  id: number
  created_at: string
  grant_count: number
  price_count: number
  loan_count: number
  loan_payment_count: number
  sale_count: number
  // Which groups a restore of this backup will replace — the server's
  // effective map, the same one restore itself applies. A group can be
  // included with a count of zero: restoring then clears the current rows.
  included: {
    grants: boolean
    prices: boolean
    loans: boolean
    loan_payments: boolean
    sales: boolean
  }
}

const BACKUP_GROUPS: {
  key: keyof ImportBackup['included']
  label: string
  count: (b: ImportBackup) => number
}[] = [
  { key: 'grants', label: 'Grants', count: b => b.grant_count },
  { key: 'prices', label: 'Prices', count: b => b.price_count },
  { key: 'loans', label: 'Loans', count: b => b.loan_count },
  { key: 'loan_payments', label: 'Loan payments', count: b => b.loan_payment_count },
  { key: 'sales', label: 'Sales', count: b => b.sale_count },
]

function backupGroupLine(b: ImportBackup, g: (typeof BACKUP_GROUPS)[number]): string {
  const n = g.count(b)
  // Interest checkpoints belong to the loan graph: replacing or clearing
  // the loans replaces or clears their checkpoints with them, and the
  // line says so rather than leaving checkpoints unmentioned.
  const noun = g.key === 'loans' ? 'loans and their interest checkpoints' : g.label.toLowerCase()
  if (!b.included[g.key]) {
    return `${g.label}: not in this backup — your current ${noun} stay as they are`
  }
  if (n === 0) {
    return `${g.label}: cleared — this backup holds none, so your current ${noun} will be deleted`
  }
  if (g.key === 'loans') {
    return `${g.label}: replaced with the ${n} in this backup — every current interest checkpoint is deleted, and only the checkpoints saved in this backup come back`
  }
  return `${g.label}: replaced with the ${n} in this backup`
}

interface RestoreResult {
  restored_grants: number
  restored_prices: number
  restored_loans: number
  restored_loan_payments: number
  restored_sales: number
}

export default function ImportExport() {
  const navigate = useNavigate()
  const config = useConfig()
  const [status, setStatus] = useState<Status>('idle')
  const [result, setResult] = useState<ImportResult | null>(null)
  const [error, setError] = useState('')
  const [failedImport, setFailedImport] = useState<{ file: File; generatePayoffSales: boolean } | null>(null)
  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [generatePayoffSales, setGeneratePayoffSales] = useState(true)
  const [showGuide, setShowGuide] = useState(false)
  const [exportAsOf, setExportAsOf] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  const [backups, setBackups] = useState<ImportBackup[] | null>(null)
  const [backupsError, setBackupsError] = useState('')
  const [confirmingBackup, setConfirmingBackup] = useState<number | null>(null)
  const [restoring, setRestoring] = useState(false)
  const backupsGen = useRef(0)
  const restoreButtonRefs = useRef(new Map<number, HTMLButtonElement>())
  const confirmButtonRef = useRef<HTMLButtonElement>(null)
  const prevConfirming = useRef<number | null>(null)

  // Opening the restore confirmation moves focus to it; closing it (cancel,
  // failure or success) returns focus to the Restore button that opened it,
  // so keyboard users are never dropped at the top of the page.
  useEffect(() => {
    if (confirmingBackup !== null) {
      confirmButtonRef.current?.focus()
    } else if (prevConfirming.current !== null) {
      restoreButtonRefs.current.get(prevConfirming.current)?.focus()
    }
    prevConfirming.current = confirmingBackup
  }, [confirmingBackup])
  const [restoreError, setRestoreError] = useState('')
  const [restoreResult, setRestoreResult] = useState<RestoreResult | null>(null)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState('')
  const [downloadError, setDownloadError] = useState('')
  // The destructive lock: import and restore replace data, so they never
  // overlap. It is a ref (checked and set synchronously, before any await
  // can interleave a second action) mirrored into state for disabling the
  // controls. Export and the template/sample downloads are read-only and
  // keep their own state — they must never touch the import status, or a
  // finished download would re-enable the destructive controls while an
  // import is still in flight.
  const destructiveRef = useRef(false)
  const [destructiveLock, setDestructiveLock] = useState(false)
  function beginDestructive(): boolean {
    if (destructiveRef.current) return false
    destructiveRef.current = true
    setDestructiveLock(true)
    return true
  }
  function endDestructive() {
    destructiveRef.current = false
    setDestructiveLock(false)
  }

  async function loadBackups() {
    // Only the newest load may publish: a slow earlier response must not
    // overwrite the list a later import or restore already refreshed.
    const gen = ++backupsGen.current
    try {
      const data = await apiFetch<ImportBackup[]>('/api/import/backups', undefined, 'Could not load your backups')
      if (gen !== backupsGen.current) return
      setBackups(Array.isArray(data) ? data : [])
      setBackupsError('')
    } catch (e: unknown) {
      if (gen !== backupsGen.current) return
      setBackupsError(e instanceof Error ? e.message : 'Could not load your backups')
    }
  }

  useEffect(() => { void loadBackups() }, [])

  async function restoreBackup(id: number) {
    if (!beginDestructive()) return
    // Mirror of the import-first rule: an import confirmation left open,
    // or a previous import's result, must not survive into the restore —
    // the operator should see exactly one operation's state.
    setSelectedFile(null)
    setStatus('idle')
    setResult(null)
    setError('')
    setFailedImport(null)
    if (fileRef.current) fileRef.current.value = ''
    setRestoring(true)
    setRestoreError('')
    setRestoreResult(null)
    try {
      const data = await apiFetch<RestoreResult>(
        `/api/import/backups/${id}/restore`, { method: 'POST' }, 'Restore failed')
      setRestoreResult(data)
      setConfirmingBackup(null)
      void loadBackups()
    } catch (e: unknown) {
      setRestoreError(e instanceof Error ? e.message : 'Restore failed')
      setConfirmingBackup(null)
    } finally {
      setRestoring(false)
      endDestructive()
    }
  }

  function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    if (destructiveRef.current) return
    const file = e.target.files?.[0]
    if (!file) return
    setFailedImport(null)
    setSelectedFile(file)
    setStatus('confirm')
    setError('')
    setResult(null)
  }

  function cancelImport() {
    setSelectedFile(null)
    setStatus('idle')
    if (fileRef.current) fileRef.current.value = ''
  }

  async function runImport(file: File, genPayoffSales: boolean) {
    if (!beginDestructive()) return
    // A restore confirmation left open from before must not survive into
    // the import: its backup is about to be superseded, and its Confirm
    // button would otherwise stay live against a moving target.
    setConfirmingBackup(null)
    setRestoreResult(null)
    setRestoreError('')
    setStatus('uploading')
    setError('')
    // The importing account is established BEFORE the upload and
    // bound into it: the server refuses the import (409) if the
    // session no longer belongs to that account when the upload
    // lands, so the write can never land in the wrong account and
    // the cleanup below acts on the account the server verified as
    // the writer — never a lookup made after the fact, which a
    // session switch in another tab could misattribute.
    let importerId: string | null = null
    try { importerId = String((await apiFetch<{ id: number }>('/api/me', {}, '')).id) } catch { /* identity unestablished */ }
    try {
      const form = new FormData()
      form.append('file', file)
      // The expected account travels in the multipart body, never
      // the URL: request targets land in server access logs, and an
      // account identity must not.
      if (importerId) form.append('expected_account', importerId)
      const data = await apiFetch<ImportResult>(
        `/api/import/excel?generate_payoff_sales=${genPayoffSales}`,
        { method: 'POST', body: form },
        'Import failed',
      )
      setResult(data)
      setStatus('success')
      // A landed manual import supersedes a retained trial preview
      // of the importing account only; another account's bound
      // preview is its only copy and survives.
      void discardTrialPreviewForImporter(importerId)
      setFailedImport(null)
      void loadBackups()
    } catch (e: unknown) {
      setFailedImport({ file, generatePayoffSales: genPayoffSales })
      setError(e instanceof Error ? e.message : 'Import failed')
      setStatus('error')
    } finally {
      setSelectedFile(null)
      if (fileRef.current) fileRef.current.value = ''
      endDestructive()
    }
  }

  async function confirmImport() {
    if (!selectedFile) return
    setFailedImport(null)
    await runImport(selectedFile, generatePayoffSales)
  }

  async function handleExport() {
    setExporting(true)
    setExportError('')
    try {
      const qs = exportAsOf ? `?as_of=${encodeURIComponent(exportAsOf)}` : ''
      const blob = await apiFetchBlob(`/api/export/excel${qs}`, 'Export failed')
      await platform.files.saveBlob(blob, exportAsOf ? `Vesting_${exportAsOf}.xlsx` : 'Vesting.xlsx')
    } catch (e: unknown) {
      setExportError(e instanceof Error ? e.message : 'Export failed')
    } finally {
      setExporting(false)
    }
  }

  async function handleTemplateDownload() {
    setDownloadError('')
    try {
      const blob = await apiFetchBlob('/api/import/template', 'Download failed')
      await platform.files.saveBlob(blob, 'Vesting_Template.xlsx')
    } catch (e: unknown) {
      setDownloadError(e instanceof Error ? e.message : 'Template download failed')
    }
  }

  async function handleSampleDownload() {
    setDownloadError('')
    try {
      const blob = await apiFetchBlob('/api/import/sample', 'Download failed')
      await platform.files.saveBlob(blob, 'Vesting_Sample.xlsx')
    } catch (e: unknown) {
      setDownloadError(e instanceof Error ? e.message : 'Sample download failed')
    }
  }

  const isImporting = status === 'uploading'
  // Import and restore both replace data; they never run at once. The
  // lock (not the display status) is what disables the controls, so a
  // download finishing can never re-enable them mid-import.
  const destructiveBusy = destructiveLock

  return (
    <div className="space-y-4">
      <h2 className="text-lg font-semibold text-cs-text">Import / Export</h2>

      {/* Direct import leads; assistants can handle other paperwork. */}

      <EpicFileImport allowAssistant={!!config?.ai_connections && !config?.epic_mode} />

      {config?.ai_connections && !config?.epic_mode && <ChatImportIntro />}

      {/* Fallback for anyone without the documents to hand. */}
      <button
        type="button"
        onClick={() => navigate('/grants')}
        className="flex w-full flex-col rounded-lg border-2 border-cs-border bg-cs-surface p-4 text-left hover:border-rose-400 hover:shadow-md "
      >
        <span className="text-sm font-semibold text-cs-text">Enter it myself</span>
        <span className="mt-1 text-xs text-cs-muted">
          No documents to hand? Add each grant on the Grants page — vesting dates start from Epic's usual schedule and every one can be changed.
        </span>
      </button>

      {/* Import from Excel */}
      <div className="flex flex-col rounded-lg border-2 border-cs-border bg-cs-surface p-4 ">
        <span className="text-sm font-semibold text-cs-text">Import from Excel</span>
        <span className="mt-1 text-xs text-cs-muted">
          Upload a .xlsx file with Schedule, Loans, Prices, and/or Sales sheets. Only sheets present in your file will be processed — others are left unchanged, except that a Loans sheet also replaces your loan payments, sales and interest checkpoints, which belong to the loans.
        </span>



        <div className="mt-3 space-y-3">
          <label htmlFor="import-file" className="sr-only">Upload Excel file (.xlsx)</label>
          <input
            id="import-file"
            ref={fileRef}
            type="file"
            accept=".xlsx,.xls"
            onChange={handleFileSelect}
            disabled={destructiveBusy}
            className="block w-full text-xs text-cs-muted file:mr-3 file:rounded-md file:border-0 file:bg-rose-50 file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-cs-brand hover:file:bg-rose-100 disabled:opacity-50 dark:file:bg-rose-900/40 dark:file:text-rose-300"
          />
          <label className="flex items-start gap-2 text-xs text-cs-text-2">
            <input
              type="checkbox"
              checked={generatePayoffSales}
              onChange={e => setGeneratePayoffSales(e.target.checked)}
              className="mt-0.5 rounded border-cs-border-strong"
            />
            <span>
              <span className="font-medium">Plan share sales to repay each loan</span>
              <span className="ml-1 text-cs-muted ">(recommended)</span>
              <br />
              <span className="text-cs-muted ">For each loan, the app will plan a share sale big enough to cover the loan plus the tax on it.</span>
            </span>
          </label>
        </div>

        {status === 'confirm' && selectedFile && (
          <div className="mt-3 rounded-md border border-amber-300 bg-amber-50 p-3 dark:border-amber-700 dark:bg-amber-900/30">
            <p className="text-xs font-medium text-amber-800 dark:text-amber-300">
              Data for each imported sheet will be replaced, and sheets not in the file are normally left untouched. One exception: a Loans sheet also clears your current loan payments, sales and interest checkpoints, because they belong to the loans — they come back only if the file carries their sheets too.
            </p>
            <div className="mt-2 flex gap-2">
              <button
                onClick={confirmImport}
                disabled={destructiveBusy}
                className="rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
              >
                Import
              </button>
              <button
                onClick={cancelImport}
                className="rounded-md border border-cs-border bg-cs-raised px-3 py-1.5 text-xs font-medium text-cs-text hover:bg-stone-200 dark:hover:bg-stone-700"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {isImporting && (
          <p className="mt-3 text-xs text-cs-muted">Uploading and processing...</p>
        )}

        {status === 'success' && result && (
          <div role="status" className="mt-3 rounded-md bg-green-50 p-3 dark:bg-green-900/30">
            <p className="text-xs font-medium text-green-800 dark:text-green-300">
              Imported {result.sheets_imported.join(', ')}: {result.grants} grants, {result.loans} loans, {result.prices} prices
              {result.payoff_sales > 0 && `, ${result.payoff_sales} repayment sales planned`}
            </p>
          </div>
        )}

        {status === 'error' && error && (
          <div className="mt-3 rounded-md bg-red-50 p-3 dark:bg-red-900/30">
            <ReportableError message={error} source={failedImport ? 'import' : 'manual'} documents={[failedImport?.file]}
              workflow={failedImport ? `Import workbook; plan loan repayment sales: ${failedImport.generatePayoffSales}` : undefined}
              className="whitespace-pre-wrap text-xs text-red-700 dark:text-red-300" />
            {failedImport && (
              <button
                onClick={() => void runImport(failedImport.file, failedImport.generatePayoffSales)}
                disabled={destructiveBusy}
                className="mt-2 rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
              >
                Retry import
              </button>
            )}
          </div>
        )}
      </div>

      {/* Export to Excel */}
      <div className="rounded-lg border-2 border-cs-border bg-cs-surface p-4">
        <button
          type="button"
          onClick={handleExport}
          disabled={exporting}
          className="flex w-full flex-col text-left hover:bg-stone-100 disabled:opacity-50 dark:hover:bg-stone-800"
        >
          <span className="text-sm font-semibold text-cs-text">
            {exporting ? 'Exporting...' : 'Export to Excel'}
          </span>
          <span className="mt-1 text-xs text-cs-text-2">
            Download your data as Vesting.xlsx — Schedule, Loans, Prices, and Events sheets.
          </span>
        </button>
        {exportError && (
          <p role="alert" className="mt-2 text-xs font-medium text-red-700 dark:text-red-300">{exportError}</p>
        )}
        <label className="mt-3 block border-t border-cs-border pt-3">
          <span className="text-xs font-medium text-cs-text">As of a past date (optional)</span>
          <DateInput
            value={exportAsOf}
            onChange={e => setExportAsOf(e.target.value)}
            className="mt-1 w-full rounded-md border border-cs-border bg-cs-surface px-2 py-1.5 text-sm text-cs-text"
          />
          <span className="mt-1 block text-xs text-cs-text-2">
            Leave blank for everything. Set it to the date of the Eureka documents you
            are checking against and the export leaves out grants, loans and prices dated
            after that day.
          </span>
        </label>
      </div>

      {/* Import backups */}
      <div className="rounded-lg border-2 border-cs-border bg-cs-surface p-4">
        <span className="text-sm font-semibold text-cs-text">Import backups</span>
        <p className="mt-1 text-xs text-cs-muted">
          Before an Excel import replaces your data, the app saves a backup of what was there.
          The last 3 are kept. Restoring one puts back the groups it holds — a group it holds
          empty comes back empty — and leaves the groups it does not hold as they are. A backup
          holding Loans also restores the payments, sales and interest checkpoints that belong
          to them. The confirmation lists exactly which is which before you decide.
        </p>
        {backupsError ? (
          <div className="mt-3">
            <p role="alert" className="text-xs text-red-700 dark:text-red-300">{backupsError}</p>
            <button
              onClick={() => void loadBackups()}
              className="mt-2 rounded-md bg-cs-raised px-3 py-1.5 text-xs font-medium text-cs-text-2 hover:bg-stone-200 dark:hover:bg-stone-700"
            >
              Try again
            </button>
          </div>
        ) : backups === null ? (
          <p className="mt-3 text-xs text-cs-muted">Loading backups...</p>
        ) : backups.length === 0 ? (
          <p className="mt-3 text-xs text-cs-muted">
            No backups yet — one is saved automatically the first time an import replaces your data.
          </p>
        ) : (
          <ul className="mt-3 space-y-2">
            {backups.map(b => (
              <li key={b.id} className="rounded-md border border-cs-border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-xs font-medium text-cs-text">{new Date(b.created_at).toLocaleString()}</p>
                    <p className="text-xs text-cs-muted">
                      {b.grant_count} grants · {b.price_count} prices · {b.loan_count} loans · {b.loan_payment_count} loan payments · {b.sale_count} sales
                    </p>
                  </div>
                  {confirmingBackup !== b.id && (
                    <button
                      ref={el => { if (el) restoreButtonRefs.current.set(b.id, el) }}
                      onClick={() => { setConfirmingBackup(b.id); setRestoreError(''); setRestoreResult(null) }}
                      disabled={destructiveBusy}
                      className="rounded-md bg-cs-raised px-3 py-1.5 text-xs font-medium text-cs-text-2 hover:bg-stone-200 disabled:opacity-50 dark:hover:bg-stone-700"
                    >
                      Restore
                    </button>
                  )}
                </div>
                {confirmingBackup === b.id && (
                  <div className="mt-2">
                    <p className="text-xs font-medium text-amber-800 dark:text-amber-300">
                      Restore this backup? This cannot be undone, and restoring does not
                      save a backup of what you have now.
                    </p>
                    <ul className="mt-1 space-y-0.5">
                      {BACKUP_GROUPS.map(g => (
                        <li key={g.key} className="text-xs text-cs-text-2">{backupGroupLine(b, g)}</li>
                      ))}
                    </ul>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <button
                        ref={confirmButtonRef}
                        onClick={() => void restoreBackup(b.id)}
                        disabled={destructiveBusy}
                        className="rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
                      >
                        {restoring ? 'Restoring...' : 'Confirm restore'}
                      </button>
                      <button
                        onClick={() => setConfirmingBackup(null)}
                        disabled={restoring}
                        className="rounded-md border border-cs-border bg-cs-raised px-3 py-1.5 text-xs font-medium text-cs-text hover:bg-stone-200 disabled:opacity-50 dark:hover:bg-stone-700"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {restoreError && (
          <p role="alert" className="mt-3 text-xs font-medium text-red-700 dark:text-red-300">{restoreError}</p>
        )}
        {restoreResult && (
          <p role="status" className="mt-3 rounded-md bg-green-50 p-3 text-xs font-medium text-green-800 dark:bg-green-900/30 dark:text-green-300">
            Restored {restoreResult.restored_grants} grants, {restoreResult.restored_prices} prices, {restoreResult.restored_loans} loans, {restoreResult.restored_loan_payments} loan payments, {restoreResult.restored_sales} sales.
          </p>
        )}
      </div>

      {/* Templates & Reference */}
      <Card pad="md">
        <p className="text-sm font-semibold text-cs-text">Templates &amp; Reference</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <button
            onClick={handleSampleDownload}
            className="rounded-md bg-rose-50 px-3 py-1.5 text-xs font-medium text-cs-brand hover:bg-rose-100 dark:bg-rose-900/40 dark:text-rose-300 dark:hover:bg-rose-900/50"
          >
            Download Sample (fake data)
          </button>
          <button
            onClick={handleTemplateDownload}
            className="rounded-md bg-cs-raised px-3 py-1.5 text-xs font-medium text-cs-text-2 hover:bg-stone-200 dark:text-stone-200 dark:hover:bg-stone-700"
          >
            Download Blank Template
          </button>
          <button
            onClick={() => setShowGuide(v => !v)}
            className="rounded-md bg-cs-raised px-3 py-1.5 text-xs font-medium text-cs-text-2 hover:bg-stone-200 dark:text-stone-200 dark:hover:bg-stone-700"
          >
            {showGuide ? 'Hide column guide' : 'Column guide'}
          </button>
        </div>
        {downloadError && (
          <p role="alert" className="mt-2 text-xs font-medium text-red-700 dark:text-red-300">{downloadError}</p>
        )}

        {showGuide && (
          <div className="mt-4 space-y-4">
            {(Object.entries(COLUMN_GUIDE) as [string, { col: string; desc: string }[]][]).map(([sheet, cols]) => (
              <div key={sheet}>
                <p className="text-xs font-semibold text-cs-text-2">{sheet} sheet</p>
                <dl className="mt-1 divide-y divide-gray-100 dark:divide-gray-800">
                  {cols.map(({ col, desc }) => (
                    <div key={col} className="flex gap-2 py-1.5">
                      <dt className="w-32 shrink-0 font-mono text-xs text-cs-brand">{col}</dt>
                      <dd className="text-xs text-cs-muted">{desc}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  )
}
