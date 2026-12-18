import { reportDateErrors } from '../../scaffold/components/ui/dateValidation.ts'
import { DisclosureButton, DisclosureSummary } from '../../scaffold/components/ui/Disclosure.tsx'
import { RecordListControls } from '../components/RecordListControls.tsx'
import { useRecordList } from '../hooks/useRecordList.ts'
import EquityTerms from '../components/EquityTerms.tsx'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useIsMobile } from '../hooks/useIsMobile.ts'
import { api, ConflictError } from '../../api.ts'
import type { GrantEntry, LoanEntry, LoanPaymentEntry, PriceEntry, SaleEntry, TaxSettings, SaleEstimate } from '../../api.ts'
import { useApiData } from '../hooks/useApiData.ts'
import { useContent } from '../hooks/useContent.ts'
import { broadcastChange, useDataSync } from '../hooks/useDataSync.ts'
import { TaxRateFields } from './Sales.tsx'
import { DEFAULT_RATES, ratesFromDefaults, ratesFromSale, type TaxRates } from './salesTaxRates.ts'
import { useConfig } from '../../scaffold/hooks/useConfig.ts'
import { useViewing } from '../../scaffold/contexts/viewing.ts'
import { ZERO_BASIS_TYPES } from '../grantTypes.ts'
import { fmtFullDate, fmtMonthYear, fmtNum, fmtPrice } from '../format.ts'
import { Field, FIELD_INPUT_CLASS, SelectField } from '../../scaffold/components/ui/Field.tsx'
import { ConflictBanner } from '../../scaffold/components/ui/ConflictBanner.tsx'
import { Card } from '../../scaffold/components/ui/Card.tsx'
import { useToday } from '../dateUtils.ts'
import ModalPortal from '../../scaffold/components/ModalPortal.tsx'
import VestingEditor from '../components/VestingEditor.tsx'
import { scheduleProblem, vestingOf } from '../vesting.ts'

type GrantForm = Omit<GrantEntry, 'id' | 'version'>
type Mode = 'list' | 'add' | 'edit'

const empty: GrantForm = {
  year: new Date().getFullYear(),
  type: 'Purchase',
  shares: 0,
  price: 0,
  vest_start: '',
  periods: 4,
  vesting: [],
  exercise_date: '',
  dp_shares: 0,
  election_83b: false,
}

function VestingSchedule({ grant }: { grant: GrantEntry }) {
  const vesting = vestingOf(grant)
  const first = vesting[0]?.date
  const last = vesting.at(-1)?.date
  if (!first || !last) return <span className="text-cs-muted">No vesting dates</span>
  const annual = vesting.length > 1 && vesting.every(({ date }, index) =>
    date.slice(4) === first.slice(4) && Number(date.slice(0, 4)) === Number(first.slice(0, 4)) + index,
  )
  return (
    <details>
      <DisclosureSummary className="min-h-11 cursor-pointer content-center text-cs-text-2">
        {vesting.length} {annual ? 'annual ' : ''}{vesting.length === 1 ? 'vest' : 'vests'} · {fmtMonthYear(first)}
        {last !== first && ` to ${fmtMonthYear(last)}`}
      </DisclosureSummary>
      <ul className="list-disc space-y-1 pb-2 pl-5 text-cs-text-2">
        {vesting.map(vest => <li key={vest.date}>{fmtNum(vest.shares)} shares on {fmtFullDate(vest.date)}</li>)}
      </ul>
    </details>
  )
}

function priceAt(date: string, prices: PriceEntry[] | null | undefined): number {
  if (!prices || prices.length === 0) return 0
  let last = 0
  for (const p of [...prices].sort((a, b) => a.effective_date.localeCompare(b.effective_date))) {
    if (p.effective_date <= date) last = p.price
    else break
  }
  return last
}

export default function Grants() {
  const records = useRecordList()
  const { viewing } = useViewing()
  const vid = viewing?.invitationId
  const readOnly = !!viewing
  const today = useToday()

  const fetchGrants = useCallback(() => vid ? api.getSharedGrants(vid) : api.getGrants(), [vid])
  const { data: grants, loading, reload } = useApiData<GrantEntry[]>(fetchGrants)
  const fetchPrices = useCallback(() => vid ? api.getSharedPrices(vid) : api.getPrices(), [vid])
  const { data: prices } = useApiData<PriceEntry[]>(fetchPrices)
  const fetchLoans = useCallback(() => vid ? api.getSharedLoans(vid) : api.getLoans(), [vid])
  const { data: loans, reload: reloadLoans } = useApiData<LoanEntry[]>(fetchLoans)
  const fetchLoanPayments = useCallback(() => vid ? Promise.resolve([]) : api.getLoanPayments(), [vid])
  const { data: loanPayments } = useApiData<LoanPaymentEntry[]>(fetchLoanPayments)
  const fetchSales = useCallback(() => vid ? api.getSharedSales(vid) : api.getSales(), [vid])
  const { data: sales, reload: reloadSales } = useApiData<SaleEntry[]>(fetchSales)
  const fetchTaxSettings = useCallback(() => vid ? api.getSharedTaxSettings(vid) : api.getTaxSettings(), [vid])
  const { data: taxSettings } = useApiData<TaxSettings>(fetchTaxSettings)

  const programSettings = useContent()?.grant_program_settings
  const config = useConfig()
  const epicMode = (config?.epic_mode ?? false) || readOnly
  const isMobile = useIsMobile()

  // IDs of loans that have been superseded by a refinance — never show these as the active loan
  const refinancedLoanIds = new Set((loans ?? []).map(l => l.refinances_loan_id).filter((id): id is number => id !== null))

  const [mode, setMode] = useState<Mode>('list')
  const [expandedGrantId, setExpandedGrantId] = useState<number | null>(null)
  const [form, setForm] = useState<GrantForm>(empty)
  const [editId, setEditId] = useState<number | null>(null)
  const [editVersion, setEditVersion] = useState(1)
  const [savedVesting, setSavedVesting] = useState("[]")
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)

  // Sell modal state
  const [sellModal, setSellModal] = useState<{
    grantYear: number
    grantType: string
  } | null>(null)
  const [sellLoanId, setSellLoanId] = useState<number | null>(null)
  const sellLoans = sellModal ? (loans ?? []).filter(l => l.grant_year === sellModal.grantYear &&
    l.grant_type === sellModal.grantType && l.loan_type === 'Purchase' && !refinancedLoanIds.has(l.id)) : []
  const selectedSaleLoan = sellLoans.find(l => l.id === sellLoanId)
  const [sellDate, setSellDate] = useState('')
  const [sellPrice, setSellPrice] = useState('')
  const [sellTargetCash, setSellTargetCash] = useState('')
  const [sellQuote, setSellQuote] = useState<{ key: string; estimate?: SaleEstimate; error?: string } | null>(null)
  const [sellQuoteAttempt, setSellQuoteAttempt] = useState(0)
  const quoteRates = useMemo(() => ratesFromDefaults(taxSettings), [taxSettings])
  const quotePrice = Number(sellPrice)
  const quoteCash = Number(sellTargetCash)
  const sellQuoteKey = sellModal && sellDate && Number.isFinite(quotePrice) && quotePrice > 0 &&
    Number.isFinite(quoteCash) && quoteCash > 0
    ? JSON.stringify([sellModal, sellLoanId, sellDate, sellPrice, sellTargetCash, sellQuoteAttempt, quoteRates, taxSettings?.lot_selection_method, taxSettings?.loan_payoff_method]) : null
  const currentQuote = sellQuoteKey && sellQuote?.key === sellQuoteKey ? sellQuote : null
  const sellEstimate = currentQuote?.estimate ?? null
  const sellEstimateLoading = !!sellQuoteKey && !currentQuote
  const [sellSubmitting, setSellSubmitting] = useState(false)
  const [sellError, setSellError] = useState('')
  const sellDialogRef = useRef<HTMLDivElement>(null)
  const sellOpenerRef = useRef<HTMLButtonElement>(null)

  useDataSync('grants', reload)
  useDataSync('sales', reloadSales)

  // Loan fields (Purchase grants only)
  const [loanAmount, setLoanAmount] = useState(0)
  const [loanRate, setLoanRate] = useState(0)
  const [loanDueDate, setLoanDueDate] = useState('')
  const [loanNumber, setLoanNumber] = useState('')
  const [editLoanId, setEditLoanId] = useState<number | null>(null)
  const [editLoanVersion, setEditLoanVersion] = useState(1)

  // Catch-up shares (add mode only)
  const [catchUpChecked, setCatchUpChecked] = useState(false)
  const [catchUpShares, setCatchUpShares] = useState(0)

  // Payoff sale
  const [payoffSaleChecked, setPayoffSaleChecked] = useState(true)
  const [saleRates, setSaleRates] = useState<TaxRates>(DEFAULT_RATES)

  function resetForm() {
    setForm(empty)
    setLoanAmount(0)
    setLoanRate(0)
    setLoanDueDate('')
    setLoanNumber('')
    setEditId(null)
    setEditVersion(1)
    setEditLoanId(null)
    setEditLoanVersion(1)
    setPayoffSaleChecked(true)
    setSaleRates(ratesFromDefaults(taxSettings))
    setCatchUpChecked(false)
    setCatchUpShares(0)
    setError('')
    setConflict(false)
  }

  function openPurchase() {
    resetForm()
    setForm({ ...empty, type: 'Purchase', price: priceAt(today, prices) })
    setMode('add')
  }

  function openBonus() {
    resetForm()
    setForm({ ...empty, type: 'Bonus', price: priceAt(today, prices), dp_shares: 0 })
    setMode('add')
  }

  function openEdit(g: GrantEntry) {
    const { id, version, ...rest } = g
    const vesting = vestingOf(g)
    setForm({ ...rest, vesting })
    setSavedVesting(JSON.stringify(vesting))
    setEditId(id)
    setEditVersion(version)
    setError('')
    setConflict(false)

    const existingLoan = loans?.find(
      l => l.grant_year === g.year && l.grant_type === g.type && l.loan_type === 'Purchase' && !refinancedLoanIds.has(l.id)
    ) ?? null

    if (existingLoan) {
      setLoanAmount(existingLoan.amount)
      setLoanRate(existingLoan.interest_rate)
      setLoanDueDate(existingLoan.due_date)
      setLoanNumber(existingLoan.loan_number ?? '')
      setEditLoanId(existingLoan.id)
      setEditLoanVersion(existingLoan.version)

      const linkedSale = sales?.find(s => s.loan_id === existingLoan.id) ?? null
      setPayoffSaleChecked(!!linkedSale)
      setSaleRates(linkedSale ? ratesFromSale(linkedSale, taxSettings) : ratesFromDefaults(taxSettings))
    } else {
      setLoanAmount(0)
      setLoanRate(0)
      setLoanDueDate('')
      setLoanNumber('')
      setEditLoanId(null)
      setEditLoanVersion(1)
      setPayoffSaleChecked(true)
      setSaleRates(ratesFromDefaults(taxSettings))
    }
    setMode('edit')
  }

  async function handleSave(addAnother: boolean) {
    if (saving) return
    setSaving(true)
    setError('')
    try {
      if (mode === 'add') {
        if (form.type === 'Purchase') {
          await api.newPurchase({
            year: form.year,
            shares: form.shares,
            price: form.price,
            vest_start: form.vest_start,
            periods: form.periods,
            exercise_date: form.exercise_date,
            dp_shares: form.dp_shares || undefined,
            loan_amount: loanAmount || undefined,
            loan_rate: loanRate || undefined,
            loan_due_date: loanDueDate || undefined,
            loan_number: loanNumber || undefined,
            payoff_sale: { enabled: payoffSaleChecked, ...saleRates },
          })
          broadcastChange('loans')
          broadcastChange('sales')
          reloadLoans()
          reloadSales()
        } else if (ZERO_BASIS_TYPES.has(form.type)) {
          // Cost basis is $0 by definition, so these vest as ordinary income.
          await api.createGrant({
            year: form.year,
            type: form.type,
            shares: form.shares,
            price: 0,
            vest_start: form.vest_start,
            periods: form.periods,
            exercise_date: form.exercise_date,
            dp_shares: 0,
            election_83b: !!form.election_83b,
          })
        } else {
          await api.addBonus({
            year: form.year,
            shares: form.shares,
            price: form.price || undefined,
            vest_start: form.vest_start,
            periods: form.periods,
            exercise_date: form.exercise_date,
            election_83b: form.election_83b || undefined,
          })
        }
        if (catchUpChecked && catchUpShares > 0) {
          await api.createGrant({
            year: form.year,
            type: 'Catch-Up',
            shares: catchUpShares,
            price: 0,
            vest_start: form.vest_start,
            periods: form.periods,
            exercise_date: form.exercise_date,
            dp_shares: 0,
            election_83b: false,
          })
        }
      } else if (mode === 'edit' && editId != null) {
        // Send the schedule only when it was edited: a first date and count
        // would re-split it and undo dates moved for a leave.
        const { vesting, vest_start: _vs, periods: _p, ...fields } = form
        const scheduleEdited = JSON.stringify(vesting) !== savedVesting
        if (scheduleEdited) {
          const problem = scheduleProblem(vesting, form.shares)
          if (problem) throw new Error(problem)
        }
        await api.updateGrant(editId, {
          ...fields, ...(scheduleEdited ? { vesting } : {}), version: editVersion,
        })

        if (form.type === 'Purchase') {
          let loanId = editLoanId

          if (editLoanId != null) {
            await api.updateLoanWithPayoff(
              editLoanId,
              {
                amount: loanAmount,
                interest_rate: loanRate,
                due_date: loanDueDate,
                loan_number: loanNumber || null,
                version: editLoanVersion,
              },
              { enabled: payoffSaleChecked, ...saleRates },
            )
            broadcastChange('loans')
            reloadLoans()
          } else if (loanAmount > 0) {
            const newLoan = await api.createLoanWithPayoff(
              {
                grant_year: form.year,
                grant_type: 'Purchase',
                loan_type: 'Purchase',
                loan_year: form.year,
                amount: loanAmount,
                interest_rate: loanRate,
                due_date: loanDueDate,
                loan_number: loanNumber || null,
                refinances_loan_id: null,
              },
              { enabled: payoffSaleChecked, ...saleRates },
            )
            loanId = newLoan.id
            broadcastChange('loans')
            reloadLoans()
          }
          if (loanId != null) {
            broadcastChange('sales')
            reloadSales()
          }
        }
      }

      broadcastChange('grants')
      reload()
      if (addAnother) {
        const prevType = form.type
        resetForm()
        setForm(() => ({ ...empty, type: prevType, price: priceAt(today, prices) }))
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
    if (saving || !confirm('Delete this grant?')) return
    setSaving(true)
    setError('')
    try {
      await api.deleteGrant(id)
      broadcastChange('grants')
      reload()
      setMode('list')
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Could not delete grant. Try again.')
    } finally {
      setSaving(false)
    }
  }

  function selectSaleLoan(loan: LoanEntry | undefined) {
    setSellLoanId(loan?.id ?? null)
    const paid = loan ? (loanPayments ?? [])
      .filter(p => p.loan_id === loan.id && p.date <= today)
      .reduce((sum, p) => sum + p.amount, 0) : 0
    setSellTargetCash(loan ? String(Math.max(0, loan.amount - paid)) : '')
    setSellQuote(null)
    setSellError('')
  }

  function openSellModal(g: GrantEntry, opener: HTMLButtonElement) {
    sellOpenerRef.current = opener
    const loan = loans?.find(l => l.grant_year === g.year && l.grant_type === g.type && l.loan_type === 'Purchase' && !refinancedLoanIds.has(l.id))
    setSellModal({ grantYear: g.year, grantType: g.type })
    setSellDate(today)
    setSellPrice(String(priceAt(today, prices) || ''))
    selectSaleLoan(loan)
  }

  function closeSellModal() {
    setSellModal(null)
    setSellQuote(null)
    setSellError('')
  }

  // When the sale date changes, snap the price to the rate in effect on that date.
  // Deliberately keyed on sellDate alone: adding `prices` or `sellModal` would
  // re-run this on an unrelated reload and overwrite a price the user has typed.
  useEffect(() => {
    if (!sellModal || !sellDate) return
    setSellPrice(String(priceAt(sellDate, prices) || ''))
  }, [sellDate]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!sellModal || !sellQuoteKey) return
    let active = true
    const timer = setTimeout(async () => {
      try {
        const estimate = await api.previewSale({
          ...quoteRates,
          price_per_share: quotePrice,
          target_net_cash: quoteCash,
          date: sellDate,
          loan_id: sellLoanId,
        })
        if (active) setSellQuote({ key: sellQuoteKey, estimate })
      } catch {
        if (active) setSellQuote({ key: sellQuoteKey, error: 'Could not estimate the sale. Try again.' })
      }
    }, 300)
    return () => { active = false; clearTimeout(timer) }
  }, [sellModal, sellLoanId, sellQuoteKey, quotePrice, quoteCash, sellDate, quoteRates])

  useEffect(() => {
    if (!sellModal) return
    const opener = sellOpenerRef.current
    sellDialogRef.current?.focus()
    return () => { if (opener?.isConnected) opener.focus() }
  }, [sellModal])

  function changeSaleInput(setter: (value: string) => void, value: string) {
    setSellQuote(null)
    setSellError('')
    setter(value)
  }

  async function handleSell() {
    if (!sellModal || !sellEstimate || sellSubmitting || sellEstimate.covers_loan === false) return
    sellDialogRef.current?.focus()
    setSellSubmitting(true)
    setSellError('')
    try {
      await api.createSale({
        date: sellDate || today,
        shares: sellEstimate.shares_needed,
        price_per_share: parseFloat(sellPrice),
        notes: `Sale — ${sellModal.grantType} ${sellModal.grantYear}`,
        loan_id: sellLoanId,
        ...quoteRates,
      })
      broadcastChange('sales')
      // A sale changes the sale ledger, not the grant rows. Keep the opener mounted.
      reloadSales()
      closeSellModal()
    } catch (e: unknown) {
      setSellError(e instanceof Error ? e.message : 'Failed to create sale')
    } finally {
      setSellSubmitting(false)
    }
  }

  // Also wait on config: epicMode below reads config?.epic_mode, and config is
  // fetched independently of the grants list. Without this, the list can finish
  // loading (and this placeholder can unmount) before epic_mode arrives, so the
  // Sell/Edit button below renders for the pre-epic-mode state for one tick.
  if (loading || !config) return <p className="p-6 text-center text-sm text-cs-text-2">Loading...</p>
  if (!grants) return <p className="p-6 text-center text-sm text-red-500">Failed to load grants</p>

  const showLoanSection = form.type === 'Purchase'

  if (mode !== 'list') {
    const title = mode === 'add'
      ? (form.type === 'Purchase' ? 'New Purchase Grant' : 'New Bonus Grant')
      : 'Edit Grant'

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
        {error && <p role="alert" className="text-xs text-red-700 dark:text-red-300">{error}</p>}

        {/* Grant type selector — only for add mode */}
        {mode === 'add' && (
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setForm(f => ({ ...f, type: 'Purchase', dp_shares: f.dp_shares }))}
              className={`rounded-md px-3 py-1 text-xs font-medium ${form.type === 'Purchase' ? 'bg-cs-brand text-white' : 'bg-cs-raised text-cs-text-2 hover:bg-stone-200 dark:hover:bg-stone-700 '}`}
            >
              Purchase
            </button>
            <button
              type="button"
              onClick={() => setForm(f => ({ ...f, type: 'Bonus', dp_shares: 0 }))}
              className={`rounded-md px-3 py-1 text-xs font-medium ${form.type === 'Bonus' ? 'bg-emerald-700 text-white' : 'bg-cs-raised text-cs-text-2 hover:bg-stone-200 dark:hover:bg-stone-700 '}`}
            >
              Bonus
            </button>
            <button
              type="button"
              onClick={() => setForm(f => ({ ...f, type: 'Developer Bonus Shares', price: 0, periods: 5, dp_shares: 0 }))}
              className={`rounded-md px-3 py-1 text-xs font-medium ${form.type === 'Developer Bonus Shares' ? 'bg-violet-700 text-white' : 'bg-cs-raised text-cs-text-2 hover:bg-stone-200 dark:hover:bg-stone-700 '}`}
            >
              Developer Bonus
            </button>
          </div>
        )}

        <div className="grid grid-cols-2 gap-3">
          <Field label="Year" type="number" value={form.year} onChange={v => setForm(f => ({ ...f, year: +v }))} />
          <Field label="Shares" type="number" value={form.shares} onChange={v => setForm(f => ({ ...f, shares: +v }))} />
          {!ZERO_BASIS_TYPES.has(form.type) && (
            <Field
              label={form.type === 'Bonus' ? 'Price per share at grant (optional)' : 'Price per share at grant'}
              type="number" step="0.01"
              value={form.price}
              onChange={v => setForm(f => ({ ...f, price: +v }))}
            />
          )}
          {mode === 'edit' ? (
            <VestingEditor rows={form.vesting} shares={form.shares}
              onChange={vesting => setForm(f => ({ ...f, vesting }))} />
          ) : (
            <>
              <Field label="Vest Start" type="date" value={form.vest_start} onChange={v => setForm(f => ({ ...f, vest_start: v }))} />
              <Field label="Vest Periods" type="number" value={form.periods} onChange={v => setForm(f => ({ ...f, periods: +v }))} />
            </>
          )}
          <Field label="Exercise Date" type="date" value={form.exercise_date} onChange={v => setForm(f => ({ ...f, exercise_date: v }))} />
          {form.type === 'Purchase' && (
            <label className="block">
              <span className="text-xs text-cs-muted">Shares used as down payment</span>
              <p className="text-xs text-cs-text-2">Existing shares you handed in toward this purchase. Bonus shares are used first, then oldest — this swap is not taxed.</p>
              <input
                type="number"
                value={Math.abs(form.dp_shares)}
                onChange={e => setForm(f => ({ ...f, dp_shares: -Math.abs(+e.target.value) }))}
                className={FIELD_INPUT_CLASS}
              />
            </label>
          )}
          {!(form.price > 0) && (
            <label className="col-span-2 flex items-start gap-2 pt-1">
              <input
                type="checkbox"
                checked={!!form.election_83b}
                onChange={e => setForm(f => ({ ...f, election_83b: e.target.checked }))}
                className="mt-0.5 rounded border-cs-border-strong"
              />
              <span className="text-xs text-cs-text-2">
                Filed an 83(b) election — you pay income tax on the full grant now instead of at each vesting. Later growth is taxed as capital gains when you sell.
              </span>
            </label>
          )}
        </div>

        {mode === 'add' && (
          <div className="space-y-2">
            <label className="flex items-center gap-2 text-xs text-cs-text-2">
              <input
                type="checkbox"
                checked={catchUpChecked}
                onChange={e => setCatchUpChecked(e.target.checked)}
                className="rounded border-cs-border-strong"
              />
              <span>Includes Catch-Up shares — bonus shares you paid nothing for; they vest as regular income</span>
            </label>
            {catchUpChecked && (
              <div className="pl-5">
                <Field label="Catch-Up Shares" type="number" value={catchUpShares} onChange={v => setCatchUpShares(+v)} />
              </div>
            )}
          </div>
        )}

        {showLoanSection && (
          <>
            <h3 className="pt-1 text-sm font-medium text-cs-text-2">
              {mode === 'edit' && editLoanId != null ? 'Purchase Loan' : mode === 'edit' ? 'Add Loan' : 'Optional Loan'}
            </h3>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Loan Amount" type="number" step="0.01" value={loanAmount} onChange={v => {
                const total = (form.price || 0) * (form.shares || 0)
                // Once content loads, use the same minimum as the server.
                // If unavailable, let the server validate instead of using stale defaults.
                const maxLoan = total > 0 && programSettings
                  ? total - Math.min(total * programSettings.dp_min_percent, programSettings.dp_min_cap)
                  : Infinity
                setLoanAmount(Math.min(+v, maxLoan))
              }} />
              <Field label="Interest Rate (%)" type="number" step="0.01" value={+(loanRate * 100).toFixed(4)} onChange={v => setLoanRate(+v / 100)} />
              <Field label="Due Date" type="date" value={loanDueDate} onChange={v => setLoanDueDate(v)} />
              <Field label="Loan Number" type="text" value={loanNumber} onChange={v => setLoanNumber(v)} />
            </div>
            {loanAmount > 0 && (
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
            )}
          </>
        )}

        <div className="flex items-center justify-between pt-2">
          <div className="flex gap-2">
            <button
              onClick={event => { if (!reportDateErrors(event.currentTarget.closest('[role="dialog"], main'))) void handleSave(false) }}
              disabled={saving}
              className="rounded-md bg-cs-brand px-3 py-1.5 text-xs font-medium text-white hover:bg-cs-brand-hover disabled:opacity-50"
            >
              {saving ? 'Saving...' : 'Save'}
            </button>
            {mode !== 'edit' && (
              <button
                onClick={event => { if (!reportDateErrors(event.currentTarget.closest('[role="dialog"], main'))) void handleSave(true) }}
                disabled={saving}
                className="rounded-md bg-rose-50 px-3 py-1.5 text-xs font-medium text-cs-brand hover:bg-indigo-200 dark:bg-rose-900/40 dark:text-rose-300 dark:hover:bg-rose-900/50 disabled:opacity-50"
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
              Delete grant
            </button>
          )}
        </div>
      </div>
    )
  }

  const visibleRows = records.select(grants, row => String(row.year), row => row.shares, row => [row.year, row.type, row.exercise_date, row.vest_start])

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold text-cs-text">Grants</h2>
        {!epicMode && (
          <div className="flex gap-2">
            <button onClick={openPurchase} className="rounded-full bg-cs-brand px-3 py-1 text-xs font-semibold text-white hover:bg-cs-brand-hover">
              + Purchase
            </button>
            <button onClick={openBonus} className="rounded-md bg-emerald-700 px-2 py-1 text-xs font-medium text-white hover:bg-emerald-800">
              + Bonus
            </button>
          </div>
        )}
      </div>
      <EquityTerms terms={['vesting', 'grant', 'basis', 'loan', 'tax', 'election_83b', 'tranche']} />
      {epicMode && (
        <p className="rounded-md bg-rose-50 px-3 py-2 text-xs text-cs-brand dark:bg-indigo-900/20 dark:text-rose-300">
          {readOnly ? 'Viewing shared data — read only' : 'Data provided by Epic — view only'}
        </p>
      )}

      {grants.length > 0 && <RecordListControls name="grants" controls={records} count={visibleRows.length} total={grants.length} />}

      {/* Mobile card layout */}
      {isMobile ? <div className="record-list space-y-2">
        {visibleRows.map(g => {
          const loan = loans?.find(l => l.grant_year === g.year && l.grant_type === g.type && l.loan_type === 'Purchase' && !refinancedLoanIds.has(l.id))
          const linkedSale = loan ? sales?.find(s => s.loan_id === loan.id) : undefined
          const hasSale = !!linkedSale
          const isExpanded = expandedGrantId === g.id
          return (
            <div key={g.id} className="rounded-xl border border-cs-border bg-cs-surface p-3 text-xs shadow-card">
              {/* Line 1: Year + Type + Action */}
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="font-medium text-cs-text-2">{g.year}</span>
                  <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${g.type === 'Purchase' ? 'bg-rose-50 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300' : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300'}`}>
                    {g.type}
                  </span>
                  {g.election_83b && (
                    <span className="rounded-full bg-violet-100 px-1.5 py-0.5 text-[9px] font-medium text-violet-700 dark:bg-violet-900/40 dark:text-violet-300">83(b)</span>
                  )}
                </div>
                {readOnly ? null : epicMode ? (
                  <button disabled={loans == null || loanPayments == null} onClick={e => openSellModal(g, e.currentTarget)} className="rounded-lg px-2 text-emerald-700 hover:text-emerald-800 dark:text-emerald-300 disabled:opacity-50">Record a sale</button>
                ) : (
                  <button onClick={() => openEdit(g)} className="text-cs-brand hover:text-cs-brand-hover dark:hover:text-rose-300">Edit</button>
                )}
              </div>
              {/* Line 2: Shares + Cost Basis */}
              <div className="mt-1 text-cs-text-2">
                <span className="tabular-nums">{fmtNum(g.shares)}</span> shares <span className="text-cs-muted">&middot;</span> <span className="tabular-nums">{fmtPrice(g.price)}</span> basis
              </div>
              <VestingSchedule grant={g} />
              {g.exercise_date && <p className="text-cs-muted">Exercised {fmtFullDate(g.exercise_date)}</p>}
              {loan && (
                <DisclosureButton
                  type="button"
                  onClick={() => setExpandedGrantId(isExpanded ? null : g.id)}
                  aria-expanded={isExpanded}
                  className="mt-1 flex min-h-11 w-full items-center justify-between rounded-lg bg-cs-raised px-3 text-left font-medium text-cs-text"
                >
                  {hasSale ? 'Loan and sale details' : 'Loan details'}
                </DisclosureButton>
              )}
              {/* Expanded loan detail */}
              {isExpanded && loan && (
                <div className="mt-2 rounded-md bg-cs-raised p-3 ">
                  <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
                    <div><span className="text-cs-text-2">Amount</span> <span className="ml-1 font-medium text-cs-text-2">{fmtPrice(loan.amount)}</span></div>
                    <div><span className="text-cs-text-2">Rate</span> <span className="ml-1 font-medium text-cs-text-2">{(loan.interest_rate * 100).toFixed(2)}%</span></div>
                    <div><span className="text-cs-text-2">Due</span> <span className="ml-1 font-medium text-cs-text-2">{fmtFullDate(loan.due_date)}</span></div>
                    <div><span className="text-cs-text-2">Loan #</span> <span className="ml-1 font-medium text-cs-text-2">{loan.loan_number ?? '\u2014'}</span></div>
                  </div>
                  {linkedSale ? (
                    <p className="mt-2 text-[10px] text-green-900 dark:text-green-300">
                      {'\u2713'} Payoff sale {fmtFullDate(linkedSale.date)} &middot; {fmtNum(linkedSale.shares)} shares @ {fmtPrice(linkedSale.price_per_share)}
                    </p>
                  ) : (
                    <p className="mt-2 text-[10px] text-amber-700 dark:text-amber-300">No payoff sale linked</p>
                  )}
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
                <th className="px-3 py-2">Year</th>
                <th className="px-3 py-2">Type</th>
                <th className="px-3 py-2 text-right">Shares</th>
                <th className="px-3 py-2 text-right">Cost Basis</th>
                <th className="px-3 py-2">Vesting schedule</th>
                <th className="px-3 py-2">Exercise</th>
                <th className="px-3 py-2">Loan</th>
                <th className="px-3 py-2"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {visibleRows.map(g => {
                const loan = loans?.find(l => l.grant_year === g.year && l.grant_type === g.type && l.loan_type === 'Purchase' && !refinancedLoanIds.has(l.id))
                const linkedSale = loan ? sales?.find(s => s.loan_id === loan.id) : undefined
                const hasSale = !!linkedSale
                const isExpanded = expandedGrantId === g.id
                return (
                  <Fragment key={g.id}>
                    <tr className="bg-cs-surface">
                      <td className="px-3 py-2 text-cs-text-2">{g.year}</td>
                      <td className="px-3 py-2">
                        <span className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-medium ${g.type === 'Purchase' ? 'bg-rose-50 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300' : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300'}`}>
                          {g.type}
                        </span>
                        {g.election_83b && (
                          <span className="ml-1 inline-block rounded-full bg-violet-100 px-1.5 py-0.5 text-[9px] font-medium text-violet-700 dark:bg-violet-900/40 dark:text-violet-300">83(b)</span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right text-cs-text-2">{fmtNum(g.shares)}</td>
                      <td className="px-3 py-2 text-right text-cs-text-2">{fmtPrice(g.price)}</td>
                      <td className="px-3 py-2"><VestingSchedule grant={g} /></td>
                      <td className="px-3 py-2 text-cs-muted">{g.exercise_date}</td>
                      <td className="px-3 py-2">
                        {loan ? (
                          <DisclosureButton
                            onClick={() => setExpandedGrantId(isExpanded ? null : g.id)}
                            aria-expanded={isExpanded}
                            className="w-full rounded-lg bg-cs-raised px-3 text-left text-xs font-medium text-cs-text"
                          >
                            {hasSale ? 'Loan and sale details' : 'Loan details'}
                          </DisclosureButton>
                        ) : (
                          <span className="text-[10px] text-cs-text-2">&mdash;</span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right">
                        {readOnly ? null : epicMode ? (
                          <button disabled={loans == null || loanPayments == null} onClick={e => openSellModal(g, e.currentTarget)} className="rounded-lg px-2 text-emerald-700 hover:text-emerald-800 dark:text-emerald-300 dark:hover:text-emerald-300 disabled:opacity-50">Record a sale</button>
                        ) : (
                          <button onClick={() => openEdit(g)} className="text-cs-brand hover:text-cs-brand-hover dark:hover:text-rose-300">Edit</button>
                        )}
                      </td>
                    </tr>
                    {isExpanded && loan && (
                      <tr key={`${g.id}-loan`} className="bg-cs-surface">
                        <td colSpan={8} className="px-3 pb-3 pt-0">
                          <div className="rounded-md bg-cs-raised p-3 ">
                            <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
                              <div><span className="text-cs-text-2">Amount</span> <span className="ml-1 font-medium text-cs-text-2">{fmtPrice(loan.amount)}</span></div>
                              <div><span className="text-cs-text-2">Rate</span> <span className="ml-1 font-medium text-cs-text-2">{(loan.interest_rate * 100).toFixed(2)}%</span></div>
                              <div><span className="text-cs-text-2">Due</span> <span className="ml-1 font-medium text-cs-text-2">{fmtFullDate(loan.due_date)}</span></div>
                              <div><span className="text-cs-text-2">Loan #</span> <span className="ml-1 font-medium text-cs-text-2">{loan.loan_number ?? '\u2014'}</span></div>
                            </div>
                            {linkedSale ? (
                              <p className="mt-2 text-[10px] text-green-900 dark:text-green-300">
                                {'\u2713'} Repayment sale {fmtFullDate(linkedSale.date)} &middot; {fmtNum(linkedSale.shares)} shares @ {fmtPrice(linkedSale.price_per_share)}
                              </p>
                            ) : (
                              <p className="mt-2 text-[10px] text-amber-700 dark:text-amber-300">No sale linked to repay this loan</p>
                            )}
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
      {grants.length === 0 && (
        <p className="px-3 py-6 text-center text-xs text-cs-text-2">
          {epicMode
            ? 'No grants yet.'
            : <>No grants yet. Tap <span className="font-medium">+ Purchase</span> or <span className="font-medium">+ Bonus</span> above, or head to Import / Export to bring in your documents.</>}
        </p>
      )}
      {!records.query.trim() && <p className="text-xs text-cs-text-2">{grants.length} grants</p>}

      {/* Sell Shares Modal */}
      {sellModal && (
        <ModalPortal><div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4">
          <div ref={sellDialogRef} role="dialog" aria-modal="true" aria-labelledby="grant-sale-title" tabIndex={-1}
            className="w-full max-w-sm max-h-[90vh] overflow-y-auto rounded-lg bg-cs-surface p-5 shadow-xl"
            onKeyDown={event => {
              if (event.key === 'Escape' && !sellSubmitting) { event.stopPropagation(); closeSellModal(); return }
              if (event.key !== 'Tab') return
              const controls = event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled)')
              const first = controls[0], last = controls[controls.length - 1]
              if (!first) { event.preventDefault(); return }
              if (event.shiftKey && (document.activeElement === first || document.activeElement === event.currentTarget)) {
                event.preventDefault(); last.focus()
              } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault(); first.focus()
              }
            }}>
            <div className="mb-4 flex items-center justify-between">
              <h3 id="grant-sale-title" className="text-sm font-semibold text-cs-text">
                Record a sale — {sellModal.grantType} {sellModal.grantYear}
              </h3>
              <button onClick={closeSellModal} disabled={sellSubmitting} aria-label="Close dialog" className="text-cs-text-2 hover:text-cs-text-2 ">✕</button>
            </div>

            <div className="space-y-3">
              {sellLoans.length > 0 && (
                <div>
                  <SelectField label="Loan to repay" value={sellLoanId ?? ''} disabled={sellSubmitting}
                    onChange={v => selectSaleLoan(sellLoans.find(l => String(l.id) === v))}>
                    <option value="">No loan (cash-out sale)</option>
                    {sellLoans.map(loan => (
                      <option key={loan.id} value={loan.id}>
                        {loan.loan_number || `Purchase loan ${loan.loan_year} (${fmtFullDate(loan.due_date)})`} — {fmtPrice(loan.amount)}
                      </option>
                    ))}
                  </SelectField>
                  {selectedSaleLoan && <p className="mt-1 text-xs text-cs-text-2">Due {fmtFullDate(selectedSaleLoan.due_date)}</p>}
                </div>
              )}
              <Field label="Sale Date" type="date" value={sellDate} disabled={sellSubmitting} onChange={v => changeSaleInput(setSellDate, v)} />
              <Field label="Target Net Cash ($)" type="number" step="0.01" placeholder="e.g. 50000"
                value={sellTargetCash} disabled={sellSubmitting} onChange={v => changeSaleInput(setSellTargetCash, v)} />
              <Field label="Price per Share ($)" type="number" step="0.01" placeholder="e.g. 125.00"
                value={sellPrice} disabled={sellSubmitting} onChange={v => changeSaleInput(setSellPrice, v)} />

              <p className="text-xs text-cs-text-2">Shares are selected using your saved sale settings.</p>
              <div role="status">
                {sellEstimateLoading && (
                  <p className="text-center text-xs text-cs-text-2">Estimating...</p>
                )}

                {sellEstimate && !sellEstimateLoading && (
                  <div className="rounded-md bg-cs-raised p-3 text-xs">
                    <div className="grid grid-cols-2 gap-y-1.5">
                      <span className="text-cs-muted">Shares needed</span>
                      <span className="text-right font-medium text-cs-text">{fmtNum(sellEstimate.shares_needed)}</span>
                      <span className="text-cs-muted">Gross proceeds</span>
                      <span className="text-right font-medium text-cs-text">{fmtPrice(sellEstimate.gross_proceeds)}</span>
                      <span className="text-cs-muted">Est. tax</span>
                      <span className="text-right font-medium text-red-800 dark:text-red-300">{fmtPrice(sellEstimate.estimated_tax)}</span>
                      <span className="text-cs-muted">Net proceeds</span>
                      <span className="text-right font-medium text-emerald-900 dark:text-emerald-300">{fmtPrice(sellEstimate.net_proceeds)}</span>
                      {sellEstimate.loan_balance != null && (
                        <>
                          <span className="text-cs-muted">Loan balance</span>
                          <span className="text-right font-medium text-cs-text">{fmtPrice(sellEstimate.loan_balance)}</span>
                          <span className="text-cs-muted">Covers loan</span>
                          <span className={`text-right font-medium ${sellEstimate.covers_loan ? 'text-emerald-900 dark:text-emerald-300' : 'text-red-800 dark:text-red-300'}`}>
                            {sellEstimate.covers_loan ? 'Yes' : 'No'}
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                )}

              </div>

              {currentQuote?.error && (
                <div>
                  <p role="alert" className="text-xs text-red-700 dark:text-red-300">{currentQuote.error}</p>
                  <button type="button" onClick={() => { sellDialogRef.current?.focus(); setSellQuoteAttempt(n => n + 1) }} className="min-h-11 text-xs text-cs-brand">Retry estimate</button>
                </div>
              )}
              {sellError && <p role="alert" className="text-xs text-red-700 dark:text-red-300">{sellError}</p>}

              <div className="flex justify-end gap-2 pt-1">
                <button onClick={closeSellModal} disabled={sellSubmitting} className="rounded-md bg-cs-raised px-3 py-1.5 text-xs font-medium text-cs-text-2 hover:bg-stone-200 dark:hover:bg-stone-700">
                  Cancel
                </button>
                <button
                  onClick={event => { if (!reportDateErrors(event.currentTarget.closest('[role="dialog"], main'))) void handleSell() }}
                  disabled={!sellEstimate || sellSubmitting || sellEstimate.covers_loan === false}
                  className="rounded-md bg-emerald-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-800 disabled:opacity-50"
                >
                  {sellSubmitting ? 'Recording sale…' : 'Save sale record'}
                </button>
              </div>
            </div>
          </div>
        </div></ModalPortal>
      )}
    </div>
  )
}
