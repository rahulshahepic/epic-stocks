import { accountUsage } from '../productUsage.ts'
import { reportDateErrors } from '../../scaffold/components/ui/dateValidation.ts'
import { DateInput } from '../../scaffold/components/ui/DateInput.tsx'
import { RecordListControls } from '../components/RecordListControls.tsx'
import { useRecordList } from '../hooks/useRecordList.ts'
import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { useIsMobile } from '../hooks/useIsMobile.ts'
import { api, ConflictError } from '../../api.ts'
import type { LoanEntry, LoanPayoffSuggestion, SaleEntry, TaxSettings } from '../../api.ts'
import { useApiData } from '../hooks/useApiData.ts'
import { broadcastChange, useDataSync } from '../hooks/useDataSync.ts'
import { useViewing } from '../../scaffold/contexts/viewing.ts'
import { TaxRateFields, TrancheTable } from './Sales.tsx'
import { DEFAULT_RATES, ratesFromDefaults, ratesFromSale, type TaxRates } from './salesTaxRates.ts'
import type { TrancheAllocation } from '../../api.ts'
import { useConfig } from '../../scaffold/hooks/useConfig.ts'
import { GRANT_TYPE_NAMES } from '../grantTypes.ts'
import { fmtFullDate, fmt$ } from '../format.ts'
import { Field, SelectField, FIELD_INPUT_CLASS } from '../../scaffold/components/ui/Field.tsx'
import { ConflictBanner } from '../../scaffold/components/ui/ConflictBanner.tsx'
import { Card } from '../../scaffold/components/ui/Card.tsx'
import { useToday } from '../dateUtils.ts'
import ModalPortal from '../../scaffold/components/ModalPortal.tsx'

type LoanForm = Omit<LoanEntry, 'id' | 'version'>
type Mode = 'list' | 'add' | 'edit'

const empty: LoanForm = {
  grant_year: new Date().getFullYear(),
  grant_type: 'Purchase',
  loan_type: 'Interest',
  loan_year: new Date().getFullYear(),
  amount: 0,
  interest_rate: 0,
  due_date: '',
  loan_number: null,
  refinances_loan_id: null,
  disbursed_on: null,
}

function loanLabel(l: LoanEntry, refinancedIds?: Set<number>) {
  const num = l.loan_number ? ` #${l.loan_number}` : ''
  const rate = `${(l.interest_rate * 100).toFixed(2)}%`
  const refinanced = refinancedIds?.has(l.id) ? ' [refinanced]' : ''
  return `${l.grant_year} ${l.grant_type} ${l.loan_type}${num} – ${rate} – ${fmtFullDate(l.due_date)}${refinanced}`
}

const LOAN_TYPES = ['Interest', 'Tax', 'Purchase']

export default function Loans() {
  const records = useRecordList()
  const { viewing } = useViewing()
  const vid = viewing?.invitationId
  const readOnly = !!viewing
  const today = useToday()

  const fetchLoans = useCallback(() => vid ? api.getSharedLoans(vid) : api.getLoans(), [vid])
  const { data: loans, loading, reload } = useApiData<LoanEntry[]>(fetchLoans)
  const hasLoans = !loading && !!loans?.length
  useEffect(() => {
    if (!readOnly && hasLoans) accountUsage('loans')
  }, [readOnly, hasLoans])
  const fetchSales = useCallback(() => vid ? api.getSharedSales(vid) : api.getSales(), [vid])
  const { data: sales, loading: salesLoading, error: salesError, reload: reloadSales } = useApiData<SaleEntry[]>(fetchSales)
  const fetchTaxSettings = useCallback(() => vid ? api.getSharedTaxSettings(vid) : api.getTaxSettings(), [vid])
  const { data: taxSettings } = useApiData<TaxSettings>(fetchTaxSettings)

  const [mode, setMode] = useState<Mode>('list')
  const [expandedLoanId, setExpandedLoanId] = useState<number | null>(null)
  const [form, setForm] = useState<LoanForm>(empty)
  const [editId, setEditId] = useState<number | null>(null)
  const [editVersion, setEditVersion] = useState(1)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [payoffSaleChecked, setPayoffSaleChecked] = useState(true)
  const [saleRates, setSaleRates] = useState<TaxRates>(DEFAULT_RATES)
  const [regenerating, setRegenerating] = useState(false)
  const [payoffDate, setPayoffDate] = useState('')
  const [payoffModal, setPayoffModal] = useState<{ loan: LoanEntry; suggestion: LoanPayoffSuggestion | null; existingSale: SaleEntry | null } | null>(null)
  const [payoffExecuting, setPayoffExecuting] = useState(false)
  const [payoffError, setPayoffError] = useState('')
  const [payoffTranche, setPayoffTranche] = useState<TrancheAllocation | null>(null)
  const [payoffTrancheLoading, setPayoffTrancheLoading] = useState(false)
  const payoffRequest = useRef(0)
  const payoffBusy = useRef(false)
  const payoffDialog = useRef<HTMLDivElement>(null)
  const payoffOpen = payoffModal !== null


  const config = useConfig()
  const epicMode = !!config?.epic_mode || readOnly
  const isMobile = useIsMobile()

  useDataSync('loans', reload)
  useDataSync('sales', reloadSales)

  function resetForm() {
    setForm(empty)
    setEditId(null)
    setEditVersion(1)
    setError('')
    setConflict(false)
    setPayoffSaleChecked(true)
    setSaleRates(ratesFromDefaults(taxSettings))
  }

  function openAdd() {
    resetForm()
    setPayoffSaleChecked(true)
    setSaleRates(ratesFromDefaults(taxSettings))
    setMode('add')
  }

  function openEdit(l: LoanEntry) {
    const { id, version, ...rest } = l  
    setForm(rest)
    setEditId(id)
    setEditVersion(version)
    setError('')
    setConflict(false)
    const linkedSale = sales?.find(s => s.loan_id === id) ?? null
    setPayoffSaleChecked(!!linkedSale)
    setSaleRates(linkedSale ? ratesFromSale(linkedSale, taxSettings) : ratesFromDefaults(taxSettings))
    setMode('edit')
  }

  async function handleSave(addAnother: boolean) {
    setSaving(true)
    setError('')
    try {
      if (mode === 'add') {
        await api.createLoanWithPayoff(form, { enabled: payoffSaleChecked, ...saleRates })
      } else if (editId != null) {
        await api.updateLoanWithPayoff(
          editId,
          { ...form, version: editVersion },
          { enabled: payoffSaleChecked, ...saleRates },
        )
      } else {
        return
      }

      broadcastChange('loans')
      broadcastChange('sales')
      reload()
      reloadSales()
      if (addAnother) {
        resetForm()
      } else {
        setMode('list')
        resetForm()
      }
    } catch (e: unknown) {
      if (e instanceof ConflictError) {
        setConflict(true)
      } else {
        setError(e instanceof Error ? e.message : 'Save failed')
      }
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete(id: number) {
    if (saving || !confirm('Delete this loan?')) return
    setSaving(true)
    setError('')
    try {
      await api.deleteLoan(id)
      broadcastChange('loans')
      broadcastChange('sales')
      reload()
      reloadSales()
      setMode('list')
      resetForm()
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Could not delete loan. Try again.')
    } finally {
      setSaving(false)
    }
  }

  async function handleRegenerateAll() {
    if (!confirm('Recalculate how many shares each future loan\'s repayment sale should sell, using your current lot-selection setting?')) return
    setRegenerating(true)
    try {
      const result = await api.regenerateAllPayoffSales()
      broadcastChange('sales')
      reloadSales()
      const parts: string[] = []
      if (result.updated) parts.push(`updated ${result.updated}`)
      if (result.created) parts.push(`created ${result.created}`)
      // A run that touched nothing because every sale is yours is not the same
      // answer as "nothing needed changing", and saying the latter sends people
      // looking for a bug in the recalculation.
      const skipped = result.skipped_user_owned
        ? `${result.skipped_user_owned} repayment sale${result.skipped_user_owned === 1 ? ' is' : 's are'} yours to maintain and ${result.skipped_user_owned === 1 ? 'was' : 'were'} left alone. Delete one to have the app compute it again.`
        : ''
      const summary = parts.length ? `Repayment sales: ${parts.join(', ')}.` : 'No changes needed.'
      alert(skipped ? `${summary}\n\n${skipped}` : summary)
    } catch (e: unknown) {
      alert(e instanceof Error ? e.message : 'Failed to update repayment sales')
    } finally {
      setRegenerating(false)
    }
  }

  const closePayoffModal = useCallback(() => {
    if (payoffBusy.current) return
    payoffRequest.current++
    setPayoffModal(null)
    setPayoffTranche(null)
  }, [])

  useEffect(() => {
    if (!payoffOpen) return
    const opener = document.activeElement
    payoffDialog.current?.focus()
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        closePayoffModal()
      }
      if (event.key !== 'Tab') return
      const controls = payoffDialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), a[href], summary')
      if (!controls?.length) return
      const first = controls[0], last = controls[controls.length - 1]
      if (!payoffDialog.current?.contains(document.activeElement) || (event.shiftKey ? document.activeElement === first || document.activeElement === payoffDialog.current : document.activeElement === last)) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      if (opener instanceof HTMLElement) opener.focus()
    }
  }, [payoffOpen, closePayoffModal])

  async function openPayoffModal(loan: LoanEntry, paidOn?: string) {
    const existingSale = sales?.find(s => s.loan_id === loan.id) ?? null
    const request = ++payoffRequest.current
    const date = paidOn ?? (loan.due_date < today ? loan.due_date : today)
    setPayoffDate(date)
    setPayoffModal({ loan, suggestion: null, existingSale })
    setPayoffError('')
    setPayoffTranche(null)
    setPayoffTrancheLoading(true)
    try {
      const suggestion = await api.getLoanPayoffSuggestion(loan.id, date)
      if (request !== payoffRequest.current) return
      setPayoffModal({ loan, suggestion, existingSale })
      try {
        const alloc = await api.getTrancheAllocation({
          sale_date: suggestion.date,
          shares: suggestion.shares,
          method: 'epic_lifo',
          grant_year: loan.grant_year,
          grant_type: loan.grant_type,
        })
        if (request === payoffRequest.current) setPayoffTranche(alloc)
      } catch {
        // tranche load is non-fatal
      }
    } catch {
      if (request === payoffRequest.current) setPayoffError('Failed to load payoff estimate. Try again.')
    } finally {
      if (request === payoffRequest.current) setPayoffTrancheLoading(false)
    }
  }

  async function handleExecutePayoff() {
    if (!payoffModal?.suggestion || payoffBusy.current) return
    payoffBusy.current = true
    setPayoffExecuting(true)
    setPayoffError('')
    try {
      // The guarded payoff endpoint preserves a user-owned or already-recorded
      // sale and maintains generated-sale ownership/rates. Generic sale edits
      // bypass those rules and must never be used to confirm a payoff.
      await api.executePayoff(payoffModal.loan.id, payoffDate || undefined)
      broadcastChange('loans')
      broadcastChange('sales')
      reload()
      reloadSales()
      payoffBusy.current = false
      closePayoffModal()
    } catch (e: unknown) {
      setPayoffError(e instanceof Error ? e.message : 'Failed to execute payoff')
    } finally {
      payoffBusy.current = false
      setPayoffExecuting(false)
    }
  }

  function payoffAction(loan: LoanEntry, linkedSale?: SaleEntry) {
    if (readOnly) return null
    if (linkedSale && (!linkedSale.is_generated || linkedSale.date <= today || linkedSale.actual_tax_paid != null)) {
      return <span className="text-xs text-cs-text-2">Manage repayment in Sales</span>
    }
    return <button onClick={() => openPayoffModal(loan)} className="text-xs font-medium text-cs-brand dark:text-rose-300 hover:text-cs-brand-hover dark:hover:text-rose-200">Calculate repayment</button>
  }

  // Also wait on config: epicMode below reads config?.epic_mode, and config is
  // fetched independently of the loans list. Without this, the list can finish
  // loading (and this placeholder can unmount) before epic_mode arrives, so the
  // Calculate-repayment/Edit button below renders for the pre-epic-mode state
  // for one tick.
  if (loading || salesLoading || !config) return <p className="p-6 text-center text-sm text-cs-text-2">Loading...</p>
  if (!loans) return <p role="alert" className="p-6 text-center text-sm text-red-700 dark:text-red-300">Failed to load loans</p>
  if (salesError || !sales) return <div className="p-6 text-center text-sm">
    <p role="alert" className="text-red-700 dark:text-red-300">Could not load repayment sales. Retry before managing loans.</p>
    <button onClick={reloadSales} className="mt-2 text-cs-brand dark:text-rose-300 underline">Retry</button>
  </div>

  if (mode !== 'list') {
    const title = mode === 'add' ? 'Add Loan' : 'Edit Loan'

    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold text-cs-text">{title}</h2>
          <button onClick={() => { setMode('list'); resetForm() }} className="text-xs text-cs-muted hover:text-cs-text-2 ">Cancel</button>
        </div>
        {conflict && (
          <ConflictBanner
            onReload={() => { reload(); setMode('list'); resetForm() }}
            onDiscard={() => { setMode('list'); resetForm() }}
          />
        )}
        {error && <p role="alert" className="text-xs text-red-700 dark:text-red-400">{error}</p>}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Grant Year" type="number" value={form.grant_year} onChange={v => setForm(f => ({ ...f, grant_year: +v }))} />
          <SelectField label="Grant Type" value={form.grant_type}
            onChange={v => setForm(f => ({ ...f, grant_type: v }))}>
            {GRANT_TYPE_NAMES.map(name => <option key={name} value={name}>{name}</option>)}
          </SelectField>
          <SelectField label="Loan Type" value={form.loan_type}
            onChange={v => setForm(f => ({ ...f, loan_type: v }))}>
            {LOAN_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
          </SelectField>
          <Field label="Loan Year" type="number" value={form.loan_year} onChange={v => setForm(f => ({ ...f, loan_year: +v }))} />
          <Field label="Amount" type="number" step="0.01" value={form.amount} onChange={v => setForm(f => ({ ...f, amount: +v }))} />
          <Field label="Interest Rate (%)" type="number" step="0.01" value={+(form.interest_rate * 100).toFixed(4)} onChange={v => setForm(f => ({ ...f, interest_rate: +v / 100 }))} />
          <Field label="Due Date" type="date" value={form.due_date} onChange={v => setForm(f => ({ ...f, due_date: v }))} />
          <Field label="Loan Number" type="text" value={form.loan_number ?? ''} onChange={v => setForm(f => ({ ...f, loan_number: v || null }))} />
          <Field label="Disbursed On (optional)" type="date" value={form.disbursed_on ?? ''} onChange={v => setForm(f => ({ ...f, disbursed_on: v || null }))} />
          <label className="col-span-2 block">
            <span className="text-xs text-cs-muted">Refinances loan (optional)</span>
            <select
              value={form.refinances_loan_id ?? ''}
              onChange={e => setForm(f => ({ ...f, refinances_loan_id: e.target.value ? +e.target.value : null }))}
              className={FIELD_INPUT_CLASS}
            >
              <option value="">— None —</option>
              {(() => {
                const refinancedIds = new Set((loans ?? []).map(o => o.refinances_loan_id).filter((id): id is number => id !== null))
                return (loans ?? [])
                  .filter(l => l.id !== editId)
                  .map(l => (
                    <option key={l.id} value={l.id}>{loanLabel(l, refinancedIds)}</option>
                  ))
              })()}
            </select>
            {form.refinances_loan_id && (
              <p className="mt-1 text-[10px] text-amber-700 dark:text-amber-300">
                The old loan will be marked "Refinanced" with nothing left to pay, and any sale that was set up to repay it will be removed.
              </p>
            )}
          </label>
        </div>

        <div className="space-y-3">
          <label className="flex items-center gap-2 text-xs text-cs-text-2">
            <input
              type="checkbox"
              checked={payoffSaleChecked}
              onChange={e => setPayoffSaleChecked(e.target.checked)}
              className="rounded border-cs-border-strong"
            />
            <span>Sell shares to repay this loan</span>
          </label>
          {payoffSaleChecked && (
            <TaxRateFields
              rates={saleRates}
              onChange={setSaleRates}
              onReset={() => setSaleRates(ratesFromDefaults(taxSettings))}
            />
          )}
        </div>

        <div className="flex items-center justify-between pt-2">
          <div className="flex gap-2">
            <button
              onClick={event => { if (!reportDateErrors(event.currentTarget.closest('[role="dialog"], main'))) void handleSave(false) }}
              disabled={saving}
              className="rounded-full bg-cs-brand dark:bg-rose-800 px-3 py-1.5 text-xs font-semibold text-white hover:bg-cs-brand-hover dark:hover:bg-rose-900 disabled:opacity-50"
            >
              {saving ? 'Saving...' : 'Save'}
            </button>
            {mode === 'add' && (
              <button
                onClick={event => { if (!reportDateErrors(event.currentTarget.closest('[role="dialog"], main'))) void handleSave(true) }}
                disabled={saving}
                className="rounded-md bg-red-100 px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-200 dark:bg-red-900/40 dark:text-red-300 dark:hover:bg-red-900/60 disabled:opacity-50"
              >
                Save & Add Another
              </button>
            )}
          </div>
          {mode === 'edit' && editId != null && (
            <button
              onClick={() => handleDelete(editId)}
              disabled={saving}
              className="text-xs text-red-700 hover:text-red-800 dark:text-red-400 dark:hover:text-red-300 disabled:opacity-50"
            >
              Delete loan
            </button>
          )}
        </div>
      </div>
    )
  }

  const visibleRows = records.select(loans, row => String(row.loan_year), row => row.amount, row => [row.loan_year, row.grant_year, row.grant_type, row.loan_type, row.loan_number, row.due_date])

  return (
    <div className="space-y-4">
      <EquityTerms terms={['loan', 'accrued_interest', 'capitalised_interest', 'lot_selection']} title="Understand loan balances and repayment" />
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold text-cs-text">Loans</h2>
        {epicMode
          ? <p className="text-xs text-cs-brand dark:text-rose-300">{readOnly ? 'Viewing shared data — read only' : 'Data provided by Epic'}</p>
          : <div className="flex gap-2">
            <button
              onClick={handleRegenerateAll}
              disabled={regenerating}
              className="rounded-md bg-cs-raised px-2 py-1 text-xs font-medium text-cs-text-2 hover:bg-cs-border disabled:opacity-50"
              title="Recalculate how many shares each future loan's repayment sale should sell, using your current lot-selection setting"
            >
              {regenerating ? 'Updating…' : 'Update repayment sales'}
            </button>
            <button onClick={openAdd} className="rounded-full bg-cs-brand dark:bg-rose-800 px-3 py-1 text-xs font-semibold text-white hover:bg-cs-brand-hover dark:hover:bg-rose-900">
              + Loan
            </button>
          </div>
        }
      </div>

      {loans.length > 0 && <RecordListControls name="loans" controls={records} count={visibleRows.length} total={loans.length} />}

      {/* Mobile card layout */}
      {isMobile ? <div className="record-list space-y-2">
        {visibleRows.map(l => {
          const linkedSale = sales?.find(s => s.loan_id === l.id)
          const hasSale = !!linkedSale
          const isExpanded = expandedLoanId === l.id
          const refinancedByLoan = loans.find(other => other.refinances_loan_id === l.id)
          return (
            <div key={l.id} className="rounded-xl border border-cs-border bg-cs-surface p-3 text-xs shadow-card">
              {/* Line 1: Grant + Type + Action */}
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="font-medium text-cs-text-2">{l.grant_year} {l.grant_type}</span>
                  <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    l.loan_type === 'Interest' ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' :
                      l.loan_type === 'Tax' ? 'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-300' :
                        'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300'
                  }`}>
                    {l.loan_type}
                  </span>
                  {refinancedByLoan && (
                    <span className="rounded-full bg-cs-raised px-1.5 py-0.5 text-[9px] font-medium text-cs-text-2 ">Refinanced</span>
                  )}
                </div>
                {!readOnly && !epicMode && <button onClick={() => openEdit(l)} className="text-cs-brand dark:text-rose-300 hover:text-cs-brand-hover dark:hover:text-rose-200">Edit</button>}
              </div>
              {/* Line 2: Amount + Rate */}
              <div className="mt-1 text-cs-text-2">
                <span className="tabular-nums">{fmt$(l.amount)}</span> @ <span className="tabular-nums">{(l.interest_rate * 100).toFixed(2)}%</span>
              </div>
              {!refinancedByLoan && <div className="mt-2">{payoffAction(l, linkedSale)}</div>}
              {/* Line 3: Due + Sale + Expand */}
              <div className="mt-1 space-y-2 text-cs-muted">
                <span>Due: {fmtFullDate(l.due_date)} <span className="text-cs-muted">&middot;</span> Loan year: {l.loan_year}</span>
                <button
                  onClick={() => setExpandedLoanId(isExpanded ? null : l.id)}
                  aria-expanded={isExpanded}
                  className="flex w-full items-center justify-between gap-2 rounded-lg bg-cs-raised px-3 text-left text-cs-text"
                >
                  {hasSale ? (linkedSale?.is_generated && linkedSale.date > today ? 'Planned repayment sale' : 'Recorded repayment sale') : 'Loan details'} <span aria-hidden="true">{isExpanded ? '▴' : '▾'}</span>
                </button>
              </div>
              {/* Expanded detail */}
              {isExpanded && (
                <div className="mt-2 rounded-md bg-cs-raised p-3 ">
                  <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
                    {l.loan_number && <div className="col-span-2"><span className="text-cs-text-2">Loan #</span> <span className="ml-1 font-medium text-cs-text-2">{l.loan_number}</span></div>}
                    {linkedSale && (
                      <>
                        <div><span className="text-cs-text-2">Sale date</span> <span className="ml-1 font-medium text-cs-text-2">{fmtFullDate(linkedSale.date)}</span></div>
                        <div><span className="text-cs-text-2">Shares</span> <span className="ml-1 font-medium text-cs-text-2">{linkedSale.shares.toLocaleString('en-US')}</span></div>
                        <div><span className="text-cs-text-2">Price</span> <span className="ml-1 font-medium text-cs-text-2">{linkedSale.price_per_share.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 })}</span></div>
                        <div><span className="text-cs-text-2">Gross</span> <span className="ml-1 font-medium text-cs-text-2">{fmt$(linkedSale.shares * linkedSale.price_per_share)}</span></div>
                      </>
                    )}
                    {!l.loan_number && !linkedSale && (
                      <div className="col-span-2 text-cs-text-2">No additional details</div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )
        })}
      </div> : /* Desktop table layout */
        <Card pad="none" className="record-list overflow-x-auto" tabIndex={0}>
          <table className="w-full text-left text-xs">
            <thead className="bg-cs-raised">
              <tr className="text-cs-text-2">
                <th className="px-3 py-2">Grant</th>
                <th className="px-3 py-2 text-right">Loan Yr</th>
                <th className="px-3 py-2">Type</th>
                <th className="px-3 py-2 text-right">Amount</th>
                <th className="px-3 py-2 text-right">Rate</th>
                <th className="px-3 py-2">Due</th>
                <th className="px-3 py-2">Sale</th>
                <th className="px-3 py-2"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {visibleRows.map(l => {
                const linkedSale = sales?.find(s => s.loan_id === l.id)
                const hasSale = !!linkedSale
                const isExpanded = expandedLoanId === l.id
                const refinancedByLoan = loans.find(other => other.refinances_loan_id === l.id)
                return (
                  <Fragment key={l.id}>
                    <tr className="bg-cs-surface">
                      <td className="whitespace-nowrap px-3 py-2 text-cs-text-2">
                        {l.grant_year} {l.grant_type}
                        {refinancedByLoan && (
                          <span className="ml-1.5 inline-block rounded-full bg-cs-raised px-1.5 py-0.5 text-[9px] font-medium text-cs-text-2 " title={`Refinanced by ${loanLabel(refinancedByLoan)}`}>
                            Refinanced
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right text-cs-muted">{l.loan_year}</td>
                      <td className="px-3 py-2">
                        <span className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-medium ${
                          l.loan_type === 'Interest' ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' :
                            l.loan_type === 'Tax' ? 'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-300' :
                              'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300'
                        }`}>
                          {l.loan_type}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-right text-cs-text-2">{fmt$(l.amount)}</td>
                      <td className="px-3 py-2 text-right text-cs-muted">{(l.interest_rate * 100).toFixed(2)}%</td>
                      <td className="px-3 py-2 text-cs-muted">{fmtFullDate(l.due_date)}</td>
                      <td className="px-3 py-2">
                        <button
                          onClick={() => setExpandedLoanId(isExpanded ? null : l.id)}
                          aria-expanded={isExpanded}
                          className={`text-[10px] underline decoration-dotted ${hasSale ? 'text-green-700 dark:text-green-300' : 'text-cs-text-2'}`}
                        >
                          {hasSale ? (linkedSale?.is_generated && linkedSale.date > today ? 'Planned repayment sale' : 'Recorded repayment sale') : 'none'}
                        </button>
                      </td>
                      <td className="px-3 py-2 text-right">
                        <div className="flex flex-wrap justify-end gap-2">
                          {!readOnly && !epicMode && <button onClick={() => openEdit(l)} className="text-cs-brand dark:text-rose-300 hover:text-cs-brand-hover dark:hover:text-rose-200">Edit</button>}
                          {!refinancedByLoan && payoffAction(l, linkedSale)}
                        </div>
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr key={`${l.id}-detail`} className="bg-cs-surface">
                        <td colSpan={8} className="px-3 pb-3 pt-0">
                          <div className="rounded-md bg-cs-raised p-3 ">
                            <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
                              {l.loan_number && <div className="col-span-2"><span className="text-cs-text-2">Loan #</span> <span className="ml-1 font-medium text-cs-text-2">{l.loan_number}</span></div>}
                              {linkedSale && (
                                <>
                                  <div><span className="text-cs-text-2">Sale date</span> <span className="ml-1 font-medium text-cs-text-2">{fmtFullDate(linkedSale.date)}</span></div>
                                  <div><span className="text-cs-text-2">Shares</span> <span className="ml-1 font-medium text-cs-text-2">{linkedSale.shares.toLocaleString('en-US')}</span></div>
                                  <div><span className="text-cs-text-2">Price</span> <span className="ml-1 font-medium text-cs-text-2">{linkedSale.price_per_share.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 })}</span></div>
                                  <div><span className="text-cs-text-2">Gross</span> <span className="ml-1 font-medium text-cs-text-2">{fmt$(linkedSale.shares * linkedSale.price_per_share)}</span></div>
                                </>
                              )}
                              {!l.loan_number && !linkedSale && (
                                <div className="col-span-2 text-cs-text-2">No additional details</div>
                              )}
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </Card>}
      {loans.length === 0 && (
        <p className="px-3 py-6 text-center text-xs text-cs-text-2">
          {epicMode
            ? 'No loans yet.'
            : <>No loans yet. Tap <span className="font-medium">+ Loan</span> above to record one.</>}
        </p>
      )}
      {!records.query.trim() && <p className="text-xs text-cs-text-2">{loans.length} loans</p>}

      {payoffModal && (
        <ModalPortal><div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4" onClick={closePayoffModal}>
          <div ref={payoffDialog} role="dialog" aria-modal="true" aria-labelledby="payoff-title" tabIndex={-1} data-payoff-editor className="w-full max-w-sm max-h-[90vh] overflow-y-auto rounded-lg bg-cs-surface p-5 shadow-xl " onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 id="payoff-title" className="text-sm font-semibold text-cs-text">{payoffModal.loan.due_date < today ? "Record this loan's payoff" : "Repay this loan early"}</h3>
              <button onClick={closePayoffModal} disabled={payoffExecuting} aria-label="Close dialog" className="text-cs-text-2 hover:text-cs-text-2 ">✕</button>
            </div>
            <p className="mt-1 text-xs text-cs-muted">
              {payoffModal.loan.grant_year} {payoffModal.loan.grant_type} — {payoffModal.loan.loan_type} loan
            </p>
            {payoffModal.existingSale && (
              <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">
                The existing planned repayment sale on {fmtFullDate(payoffModal.existingSale.date)} will be updated.
              </p>
            )}
            {payoffModal.loan.due_date < today && (
              <label className="mt-3 block">
                <span className="text-xs text-cs-text-2">Paid on</span>
                <DateInput
                  required
                  max={today}
                  value={payoffDate}
                  disabled={payoffExecuting}
                  onChange={e => e.target.value && openPayoffModal(payoffModal.loan, e.target.value)}
                  className={FIELD_INPUT_CLASS}
                />
                <span className="mt-1 block text-[11px] text-cs-text-2">
                  Due {fmtFullDate(payoffModal.loan.due_date)}. Epic collects on the due date unless the loan was extended — change this if it was paid later.
                </span>
              </label>
            )}

            {!payoffModal.suggestion && !payoffError && (
              <p className="mt-4 text-center text-xs text-cs-text-2">Loading estimate…</p>
            )}

            {payoffModal.suggestion && (
              <>
                <dl className="mt-4 space-y-2 text-xs">
                  <div className="flex justify-between">
                    <dt className="text-cs-muted">Outstanding balance</dt>
                    <dd className="font-medium text-cs-text">{payoffModal.suggestion.cash_due.toLocaleString('en-US', { style: 'currency', currency: 'USD' })}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-cs-muted">Shares to sell</dt>
                    <dd className="font-medium text-cs-text">{payoffModal.suggestion.shares.toLocaleString('en-US')}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-cs-muted">Price per share</dt>
                    <dd className="font-medium text-cs-text">{payoffModal.suggestion.price_per_share.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 })}</dd>
                  </div>
                  <div className="flex justify-between border-t border-gray-100 pt-2 ">
                    <dt className="text-cs-muted">Est. gross proceeds</dt>
                    <dd className="font-medium text-cs-text">{(payoffModal.suggestion.shares * payoffModal.suggestion.price_per_share).toLocaleString('en-US', { style: 'currency', currency: 'USD' })}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-cs-muted">Sale date</dt>
                    <dd className="font-medium text-cs-text">{fmtFullDate(payoffModal.suggestion.date)}</dd>
                  </div>
                </dl>
                <div className="mt-3">
                  <TrancheTable
                    lines={payoffTranche?.lines ?? []}
                    loading={payoffTrancheLoading && !payoffTranche}
                    manual={false}
                    manualAlloc={{}}
                    onManualChange={() => {}}
                    date={payoffModal.suggestion.date}
                  />
                </div>
              </>
            )}

            {payoffError && <p role="alert" className="mt-3 text-xs text-red-700 dark:text-red-400">{payoffError}</p>}
            {payoffError && !payoffModal.suggestion && <button onClick={() => openPayoffModal(payoffModal.loan, payoffDate)} className="mt-2 text-xs text-cs-brand dark:text-rose-300 underline">Retry estimate</button>}

            <div className="mt-4 flex justify-end gap-2">
              <button onClick={closePayoffModal} disabled={payoffExecuting} className="rounded-md px-3 py-1.5 text-xs text-cs-muted hover:text-cs-text-2 ">Cancel</button>
              <button
                onClick={event => { if (!reportDateErrors(event.currentTarget.closest('[data-payoff-editor]'))) void handleExecutePayoff() }}
                disabled={payoffExecuting || !payoffModal.suggestion}
                className="rounded-md bg-cs-brand dark:bg-rose-800 px-3 py-1.5 text-xs font-medium text-white hover:bg-cs-brand-hover dark:hover:bg-rose-900 disabled:opacity-50"
              >
                {payoffExecuting ? 'Processing…' : 'Confirm Payoff'}
              </button>
            </div>
          </div>
        </div></ModalPortal>
      )}
    </div>
  )
}
import EquityTerms from '../components/EquityTerms.tsx'
