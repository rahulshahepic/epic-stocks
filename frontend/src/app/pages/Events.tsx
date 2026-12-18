import { accountUsage } from '../productUsage.ts'
import { DateInput } from '../../scaffold/components/ui/DateInput.tsx'
import AnnualStockSummary from '../components/AnnualStockSummary.tsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useSearchParams } from 'react-router-dom'
import { api } from '../../api.ts'
import type { TimelineEvent, TaxBreakdown, TaxSettings } from '../../api.ts'
import { useApiData } from '../hooks/useApiData.ts'
import { useDataSync } from '../hooks/useDataSync.ts'
import { useViewing } from '../../scaffold/contexts/viewing.ts'
import { useIsMobile } from '../hooks/useIsMobile.ts'
import { TaxCard } from './Sales.tsx'
import React from 'react'
import { fmtFullDate, fmt$, fmtNum, fmtPct, fmtPrice } from '../format.ts'
import { Card } from '../../scaffold/components/ui/Card.tsx'
import { useToday } from '../dateUtils.ts'

const EVENT_TYPES = ['Exercise', 'Down payment exchange', 'Vesting', 'Share Price', 'Loan Payoff', 'Early Loan Payment', 'Sale']

const TYPE_COLORS: Record<string, string> = {
  'Exercise': 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300',
  'Down payment exchange': 'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-300',
  'Vesting': 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300',
  'Share Price': 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
  'Loan Payoff': 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300',
  'Early Loan Payment': 'bg-pink-100 text-pink-800 dark:bg-pink-900/40 dark:text-pink-300',
  'Sale': 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300',
}

const WI_TAX_DEFAULTS: TaxSettings = {
  federal_income_rate: 0.37, federal_lt_cg_rate: 0.20, federal_st_cg_rate: 0.37,
  niit_rate: 0.038, state_income_rate: 0.0765, state_lt_cg_rate: 0.0536,
  state_st_cg_rate: 0.0765, lt_holding_days: 365, lot_selection_method: 'lifo',
  loan_payoff_method: 'epic_lifo', flexible_payoff_enabled: false,
  prefer_stock_dp: false,
  deduct_investment_interest: false,
  deduction_excluded_years: null,
  taxable_years: [],
}

function estTaxForVesting(e: TimelineEvent, ts: TaxSettings): number {
  const incomeRate = ts.federal_income_rate + ts.state_income_rate
  return e.income * incomeRate
}

function est83bTax(e: TimelineEvent, ts: TaxSettings): number {
  const ltCgRate = ts.federal_lt_cg_rate + ts.niit_rate + ts.state_lt_cg_rate
  return e.income * ltCgRate
}

function TaxRow({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <div className={`flex justify-between gap-4 ${bold ? 'font-semibold text-cs-text' : 'text-cs-text-2'}`}>
      <span>{label}</span>
      <span className="tabular-nums">{value}</span>
    </div>
  )
}

function SaleTaxError() {
  return <p role="alert" className="mt-2 text-xs text-red-700 dark:text-red-300">Could not load the sale tax breakdown. Open it again to retry.</p>
}

function VestingTaxCard({ e, ts }: { e: TimelineEvent; ts: TaxSettings }) {
  const today = useToday()
  const incomeRate = ts.federal_income_rate + ts.state_income_rate
  const totalTax = e.income * incomeRate
  const sharesToCover = e.share_price > 0 ? Math.ceil(totalTax / e.share_price) : 0
  const isFuture = e.date > today

  return (
    <div className="rounded-lg border border-orange-200 bg-orange-50 p-4 text-xs dark:border-orange-800 dark:bg-orange-900/20">
      <h3 className="mb-3 text-sm font-semibold text-cs-text">Estimated Tax</h3>
      <InlineTerm term="ordinary_income" figure={fmt$(e.income)} />
      <div className="space-y-1">
        <TaxRow
          label={`Ordinary income × ${fmtPct(incomeRate)}`}
          value={`${fmt$(e.income)} → ${fmt$(totalTax)}`}
        />
        <div className="my-2 border-t border-orange-200 dark:border-orange-700" />
        <TaxRow label="Estimated total tax" value={fmt$(totalTax)} bold />
        {isFuture && sharesToCover > 0 && (
          <TaxRow label="Sell to cover" value={`≈ ${sharesToCover.toLocaleString()} shares`} />
        )}
      </div>
    </div>
  )
}

function Unrealized83bCard({ e, ts }: { e: TimelineEvent; ts: TaxSettings }) {
  const today = useToday()
  const ltCgRate = ts.federal_lt_cg_rate + ts.niit_rate + ts.state_lt_cg_rate
  const potentialTax = e.income * ltCgRate
  const isFuture = e.date > today

  return (
    <div className="rounded-lg border border-violet-200 bg-violet-50 p-4 text-xs dark:border-violet-800 dark:bg-violet-900/20">
      <h3 className="mb-3 text-sm font-semibold text-cs-text">83(b) Election — Gain if you sold today</h3>
      <InlineTerm term="election_83b" />
      <InlineTerm term="long_term" />
      <div className="space-y-1">
        <TaxRow label="Gain at vesting (on paper)" value={fmt$(e.income)} />
        <TaxRow label="What you paid per share (83(b) sets this to $0)" value="$0" />
        <div className="my-2 border-t border-violet-200 dark:border-violet-700" />
        <TaxRow label="No income tax due at vesting" value="$0" />
        <TaxRow
          label={`Long-term capital gains tax × ${fmtPct(ltCgRate)}`}
          value={`→ ~${fmt$(potentialTax)}`}
        />
        {isFuture && (
          <p className="pt-1 text-cs-text-2">You only owe this tax when you sell. The long-term clock starts at vesting.</p>
        )}
      </div>
    </div>
  )
}

function InterestDeductionCard({ e }: { e: TimelineEvent }) {
  const stcgDed = e.interest_deduction_on_stcg ?? 0
  const ltcgDed = e.interest_deduction_on_ltcg ?? 0
  const total = e.interest_deduction_applied ?? 0
  return (
    <div className="rounded-lg border border-purple-200 bg-purple-50 p-3 text-xs dark:border-purple-800 dark:bg-purple-900/20">
      <h3 className="mb-2 text-xs font-semibold text-purple-900 dark:text-purple-200">Loan interest reduces the tax on these gains</h3>
      <div className="space-y-1">
        {stcgDed > 0 && (
          <TaxRow label="Subtracted from short-term gains" value={`−${fmt$(stcgDed)}`} />
        )}
        {ltcgDed > 0 && (
          <TaxRow label="Subtracted from long-term gains" value={`−${fmt$(ltcgDed)}`} />
        )}
        <div className="my-1.5 border-t border-purple-200 dark:border-purple-700" />
        <TaxRow label="Total loan-interest deduction used" value={fmt$(total)} bold />
        {e.adjusted_total_cap_gains != null && (
          <TaxRow
            label={`Capital gains reported (${fmt$(e.total_cap_gains)} − ${fmt$(total)})`}
            value={fmt$(e.adjusted_total_cap_gains)}
          />
        )}
      </div>
      <p className="mt-2 text-[10px] text-purple-700 dark:text-purple-300">
        Interest you paid on investment loans can reduce the tax on these capital gains. Leftover interest rolls over to future years. (IRS Form 4952.)
      </p>
    </div>
  )
}

export default function Events() {
  const { viewing } = useViewing()
  const vid = viewing?.invitationId
  return <EventsAccount key={vid ?? 'own'} vid={vid} />
}

function EventsAccount({ vid }: { vid?: number }) {
  const [searchParams] = useSearchParams()
  const { hash } = useLocation()
  const showAnnualSummary = hash === '#annual-summary'
  const fetchEvents = useCallback(() => vid ? api.getSharedEvents(vid) : api.getEvents(), [vid])
  const fetchTaxSettings = useCallback(() => vid ? api.getSharedTaxSettings(vid) : api.getTaxSettings(), [vid])
  const { data: events, loading, error, reload } = useApiData<TimelineEvent[]>(fetchEvents)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const retryingTimeline = useRef(false)
  useEffect(() => {
    if (!loading && !error && retryingTimeline.current) {
      retryingTimeline.current = false
      headingRef.current?.focus()
    }
  }, [loading, error])
  const hasVesting = !loading && (events?.some(event => event.event_type === 'Vesting') ?? false)
  useEffect(() => {
    if (!vid && hasVesting) accountUsage('vesting')
  }, [vid, hasVesting])
  const { data: taxSettings } = useApiData<TaxSettings>(fetchTaxSettings)
  useDataSync('sales', reload)
  const initialTypes = searchParams.get('types')?.split(',').filter(Boolean) ?? []
  const [typeFilter, setTypeFilter] = useState<Set<string>>(
    initialTypes.length ? new Set(initialTypes) : new Set()
  )
  const [highlightedRows, setHighlightedRows] = useState<Set<number>>(new Set())
  const today = useToday()
  const highlightDate = searchParams.get('date')
  const [jumpDate, setJumpDate] = useState<string | null>(null)
  const isMobile = useIsMobile()
  const highlightRefs = useRef<Map<number, HTMLElement>>(new Map())
  const jumpHighlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [typeDropdownOpen, setTypeDropdownOpen] = useState(false)
  const typeDropdownRef = useRef<HTMLDivElement>(null)
  const filtered = useMemo(
    () => typeFilter.size > 0 ? (events ?? []).filter(e => typeFilter.has(e.event_type)) : (events ?? []),
    [events, typeFilter],
  )
  const filteredRef = useRef(filtered)
  useEffect(() => { filteredRef.current = filtered }, [filtered])

  const highlightAndScroll = useCallback((indices: Set<number>) => {
    if (jumpHighlightTimer.current) clearTimeout(jumpHighlightTimer.current)
    setHighlightedRows(indices)
    const firstIndex = Math.min(...indices)
    requestAnimationFrame(() => highlightRefs.current.get(firstIndex)?.scrollIntoView?.({ behavior: 'smooth', block: 'center' }))
    jumpHighlightTimer.current = setTimeout(() => setHighlightedRows(new Set()), 2000)
  }, [])

  useEffect(() => () => {
    if (jumpHighlightTimer.current) clearTimeout(jumpHighlightTimer.current)
  }, [])

  useEffect(() => {
    if (!typeDropdownOpen) return
    function handleClick(e: MouseEvent) {
      if (typeDropdownRef.current && !typeDropdownRef.current.contains(e.target as Node)) {
        setTypeDropdownOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [typeDropdownOpen])

  useEffect(() => {
    if (showAnnualSummary || !highlightDate || !events) return
    const matchingIndices = new Set<number>()
    filteredRef.current.forEach((e, i) => {
      if (typeof e.date === 'string' && e.date.startsWith(highlightDate)) {
        matchingIndices.add(i)
      }
    })
    if (matchingIndices.size === 0) {
      const next = filteredRef.current.findIndex(e => e.date >= highlightDate)
      if (next >= 0) matchingIndices.add(next)
      else if (filteredRef.current.length) matchingIndices.add(filteredRef.current.length - 1)
    }
    if (matchingIndices.size > 0) highlightAndScroll(matchingIndices)
  }, [showAnnualSummary, highlightDate, events, highlightAndScroll])

  function toggleType(t: string) {
    setTypeFilter(prev => {
      const next = new Set(prev)
      if (next.has(t)) next.delete(t)
      else next.add(t)
      return next
    })
  }

  // Per-sale-row inline TaxCard state
  const [breakdowns, setBreakdowns] = useState<Map<number, TaxBreakdown>>(new Map())
  const [expandedSales, setExpandedSales] = useState<Set<number>>(new Set())
  const [loadingTaxIds, setLoadingTaxIds] = useState<Set<number>>(new Set())
  const [failedTaxIds, setFailedTaxIds] = useState<Set<number>>(new Set())

  const [expandedVesting, setExpandedVesting] = useState<Set<TimelineEvent>>(new Set())
  const [expandedMobileRows, setExpandedMobileRows] = useState<Set<TimelineEvent>>(new Set())

  const ts = taxSettings ?? WI_TAX_DEFAULTS

  function jumpToDate(date: string, useDynamicToday = false) {
    setJumpDate(useDynamicToday ? null : date)
    if (!filtered.length) return
    const nextIndex = filtered.findIndex(e => e.date >= date)
    highlightAndScroll(new Set([nextIndex >= 0 ? nextIndex : filtered.length - 1]))
  }

  function toggleVestingTax(event: TimelineEvent) {
    setExpandedVesting(prev => {
      const next = new Set(prev)
      if (next.has(event)) next.delete(event)
      else next.add(event)
      return next
    })
  }

  async function toggleSaleTax(saleId: number) {
    if (loadingTaxIds.has(saleId)) return
    if (breakdowns.has(saleId)) {
      setExpandedSales(prev => {
        const next = new Set(prev)
        if (next.has(saleId)) next.delete(saleId)
        else next.add(saleId)
        return next
      })
      return
    }
    setLoadingTaxIds(prev => new Set(prev).add(saleId))
    setFailedTaxIds(prev => { const next = new Set(prev); next.delete(saleId); return next })
    try {
      const tax = await (vid ? api.getSharedSaleTax(vid, saleId) : api.getSaleTax(saleId))
      setBreakdowns(prev => new Map(prev).set(saleId, tax))
      setExpandedSales(prev => new Set(prev).add(saleId))
    } catch {
      setFailedTaxIds(prev => new Set(prev).add(saleId))
    } finally {
      setLoadingTaxIds(prev => { const next = new Set(prev); next.delete(saleId); return next })
    }
  }

  if (loading) return <p className="p-6 text-center text-sm text-cs-text-2">Loading...</p>
  if (error || !events) return (
    <p role="alert" className="p-6 text-center text-sm text-red-700 dark:text-red-300">
      Failed to load events.{' '}
      <button type="button" className="min-h-11 underline" onClick={() => { retryingTimeline.current = true; reload() }}>Retry loading events</button>
    </p>
  )

  const yearStart = `${today.slice(0, 4)}-01-01`
  const hasPastRecords = events.some(e => e.event_type !== 'Share Price' && e.date < yearStart)
  const hasInterestDeduction = events.some(e => (e.interest_deduction_applied ?? 0) > 0)

  return (
    <div className="record-list space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.14em] text-cs-text-2">The archive</p>
          <h1 ref={headingRef} tabIndex={-1} className="mt-1 font-serif text-2xl font-semibold text-cs-text">Events Timeline</h1>
        </div>
        <div className="relative" ref={typeDropdownRef}>
          <button
            onClick={() => setTypeDropdownOpen(p => !p)}
            aria-expanded={typeDropdownOpen}
            aria-haspopup="listbox"
            className="flex items-center gap-1 rounded-md border border-cs-border-strong bg-cs-surface px-2 py-1 text-xs text-cs-text "
          >
            {typeFilter.size === 0
              ? `All types (${events.length})`
              : typeFilter.size === 1
                ? `${[...typeFilter][0]} (${filtered.length})`
                : `${typeFilter.size} types (${filtered.length})`}
            <span className="text-cs-text-2">{typeDropdownOpen ? '▲' : '▼'}</span>
          </button>
          {typeDropdownOpen && (
            <div className="absolute right-0 z-10 mt-1 w-56 rounded-md border border-cs-border bg-cs-surface py-1 shadow-lg ">
              <button
                onClick={() => { setTypeFilter(new Set()); setTypeDropdownOpen(false) }}
                className="w-full px-3 py-1.5 text-left text-xs text-cs-muted hover:bg-cs-raised "
              >
                Clear selection
              </button>
              <div className="my-1 border-t border-gray-100 " />
              {EVENT_TYPES.map(t => (
                <label key={t} className="flex cursor-pointer items-center gap-2 px-3 py-1.5 hover:bg-cs-raised">
                  <input
                    type="checkbox"
                    checked={typeFilter.has(t)}
                    onChange={() => toggleType(t)}
                    className="h-3.5 w-3.5 accent-blue-600"
                  />
                  <span className="flex-1 text-xs text-cs-text-2">{t}</span>
                  <span className="text-[10px] text-cs-text-2">{events.filter(e => e.event_type === t).length}</span>
                </label>
              ))}
            </div>
          )}
        </div>
      </div>

      {!vid && (hasPastRecords || showAnnualSummary) && <AnnualStockSummary key={showAnnualSummary ? 'link' : 'events'} openFromLink={showAnnualSummary} />}

      <div className="campus-wayfinder rounded-2xl border border-cs-border bg-cs-surface px-3 py-2.5 shadow-card sm:flex sm:items-center sm:gap-3 sm:px-4">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <label htmlFor="events-jump-date" className="shrink-0 text-xs font-medium text-cs-muted">Go to date</label>
          <DateInput
            id="events-jump-date"
            value={jumpDate ?? today}
            onChange={e => { if (e.target.value) jumpToDate(e.target.value) }}
            className="h-7 flex-1 rounded border border-cs-border-strong bg-cs-surface px-2 text-xs text-cs-text"
          />
        </div>
        <button
          type="button"
          onClick={() => jumpToDate(today, true)}
          className="mt-2 rounded bg-cs-brand px-2 py-1 text-xs font-medium text-white sm:mt-0"
        >
          Today
        </button>
      </div>

      {/* Mobile card layout */}
      {isMobile ? <div className="campus-event-list space-y-2">
        {filtered.map((e, i) => {
          const saleId = e.sale_id ?? null
          const bd = saleId != null ? breakdowns.get(saleId) : undefined
          const isSaleExpanded = saleId != null && expandedSales.has(saleId)
          const isVestingExpanded = expandedVesting.has(e)
          const isLoadingSale = saleId != null && loadingTaxIds.has(saleId)
          const hasST = (e.st_shares ?? 0) > 0
          const is83b = e.event_type === 'Vesting' && e.income > 0 && !!e.election_83b
          const hasVestingTax = e.event_type === 'Vesting' && e.income > 0 && !e.election_83b
          const isMobileExpanded = expandedMobileRows.has(e)

          const sharesDisplay = e.event_type === 'Early Loan Payment'
            ? (e.amount != null ? fmt$(e.amount) : null)
            : (e.vested_shares ?? e.granted_shares) != null ? fmtNum(e.vested_shares ?? e.granted_shares) : null

          // Cap gains / gross proceeds
          let capGainsLabel: string | null = null
          let capGainsValue: React.ReactNode = null
          if (e.event_type === 'Loan Payoff' && e.cash_due != null) {
            capGainsLabel = 'Amount due'
            capGainsValue = <span className="text-yellow-700 dark:text-yellow-400">{fmt$(e.cash_due)} <span className={e.status === 'covered' ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}>{e.status === 'covered' ? '\u2713' : '!'}</span></span>
          } else if (e.event_type === 'Sale' && e.gross_proceeds != null) {
            capGainsLabel = 'Total from sale'
            capGainsValue = <span className="text-green-700 dark:text-green-300">{fmt$(e.gross_proceeds)}</span>
          } else if (e.adjusted_total_cap_gains != null && e.adjusted_total_cap_gains !== e.total_cap_gains) {
            capGainsLabel = 'Capital gains'
            capGainsValue = <span className="text-purple-700 dark:text-purple-300">{fmt$(e.adjusted_total_cap_gains)} <span className="text-[9px] text-purple-700 dark:text-purple-300">adj.</span></span>
          } else if (e.total_cap_gains) {
            capGainsLabel = 'Capital gains'
            capGainsValue = <span className="text-purple-700 dark:text-purple-300">{fmt$(e.total_cap_gains)}</span>
          }

          // Tax display
          let taxNode: React.ReactNode = null
          if (e.event_type === 'Sale' && saleId != null) {
            taxNode = (
              <button
                type="button"
                onClick={() => toggleSaleTax(saleId)}
                aria-expanded={isSaleExpanded}
                aria-disabled={isLoadingSale}
                aria-label={isSaleExpanded ? 'Hide tax breakdown' : 'Show tax breakdown'}
                className="inline-flex items-center gap-1"
              >
                {isLoadingSale ? <span className="text-cs-text-2">...</span> : (
                  <>
                    {hasST && <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">Short-term</span>}
                    <span className={`underline decoration-dotted ${hasST ? 'text-amber-700 dark:text-amber-300' : 'text-orange-700 dark:text-orange-300'}`}>{e.actual_tax_paid != null ? fmt$(e.actual_tax_paid) : e.estimated_tax != null ? fmt$(e.estimated_tax) : '\u2014'}</span>
                  </>
                )}
              </button>
            )
          } else if (is83b) {
            taxNode = <button type="button" onClick={() => toggleVestingTax(e)} aria-expanded={isVestingExpanded} aria-label={isVestingExpanded ? 'Hide 83(b) details' : 'Show 83(b) details'}><span className="text-violet-700 underline decoration-dotted dark:text-violet-300">~{fmt$(est83bTax(e, ts))}</span></button>
          } else if (hasVestingTax) {
            taxNode = <button type="button" onClick={() => toggleVestingTax(e)} aria-expanded={isVestingExpanded} aria-label={isVestingExpanded ? 'Hide vesting tax' : 'Show vesting tax'}><span className="text-orange-700 underline decoration-dotted dark:text-orange-300">{fmt$(estTaxForVesting(e, ts))}</span></button>
          }

          const autoShowInterestDed = e.event_type === 'Share Price' && (e.interest_deduction_applied ?? 0) > 0

          return (
            <React.Fragment key={i}>
              <div
                ref={(el) => { if (el) highlightRefs.current.set(i, el); else highlightRefs.current.delete(i) }}
                data-event-type={e.event_type}
                className={[
                  'campus-event-card rounded-lg border border-cs-border p-3 text-xs bg-cs-surface',
                  highlightedRows.has(i) ? 'ring-2 ring-inset ring-blue-400' : '',
                ].join(' ')}
              >
                {/* Line 1: Date + Type badge */}
                <button
                  type="button"
                  aria-expanded={isMobileExpanded}
                  aria-label={`Event details: ${e.event_type} on ${fmtFullDate(e.date)}`}
                  onClick={() => setExpandedMobileRows(prev => {
                    const next = new Set(prev)
                    if (next.has(e)) next.delete(e)
                    else next.add(e)
                    return next
                  })}
                  className="flex min-h-11 w-full items-center justify-between gap-2 text-left"
                >
                  <span className="flex items-center gap-2">
                    <span className="text-cs-text-2">{fmtFullDate(e.date)}</span>
                    <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${TYPE_COLORS[e.event_type] ?? ''}`}>
                      {e.event_type}
                    </span>
                    {(e.is_estimate || e.price_is_estimate) && <span className="text-[9px] uppercase tracking-wide text-amber-600 dark:text-amber-400">tentative</span>}
                  </span>
                  <span aria-hidden="true" className="text-cs-muted">{isMobileExpanded ? '▴' : '▾'}</span>
                </button>
                {/* Line 2: Grant + Shares */}
                <div className="mt-1 flex items-center justify-between text-cs-muted">
                  <span>{e.grant_year ? `${e.grant_year} ${e.grant_type}` : ''}</span>
                  {sharesDisplay && (
                    <span className={`tabular-nums font-medium ${e.event_type === 'Sale' ? 'text-red-600 dark:text-red-400' : 'text-cs-text-2'}`}>
                      {sharesDisplay}{e.event_type !== 'Early Loan Payment' ? ' shares' : ''}
                    </span>
                  )}
                </div>
                {/* Collapsed: tax indicator for quick reference */}
                {!isMobileExpanded && taxNode && (
                  <div className="mt-0.5 flex justify-end text-[10px]">
                    {taxNode}
                  </div>
                )}
                {/* Expanded secondary fields */}
                {isMobileExpanded && (
                  <div className="mt-2 space-y-1 border-t border-cs-border pt-2 ">
                    <div className="flex justify-between">
                      <span className="text-cs-muted">Price</span>
                      <span className="tabular-nums text-cs-text-2">{fmtPrice(e.share_price)}</span>
                    </div>
                    {(is83b || e.income > 0) && (
                      <div className="flex justify-between">
                        <span className="text-cs-muted">Income</span>
                        {is83b
                          ? <span className="tabular-nums text-violet-700 dark:text-violet-300">~{fmt$(e.income)}</span>
                          : <span className="tabular-nums text-emerald-700 dark:text-emerald-300">{fmt$(e.income)}</span>}
                      </div>
                    )}
                    {capGainsLabel && (
                      <div className="flex justify-between">
                        <span className="text-cs-muted">{capGainsLabel}</span>
                        <span className="tabular-nums">{capGainsValue}</span>
                      </div>
                    )}
                    {taxNode && (
                      <div className="flex justify-between">
                        <span className="text-cs-muted">Tax</span>
                        <span className="tabular-nums">{taxNode}</span>
                      </div>
                    )}
                    <div className="flex justify-between">
                      <span className="text-cs-muted">Shares held</span>
                      <span className="tabular-nums font-medium text-cs-text">{fmtNum(e.cum_shares)}</span>
                    </div>
                  </div>
                )}
                {saleId != null && failedTaxIds.has(saleId) && <SaleTaxError />}
                {isSaleExpanded && bd && <div className="mt-2"><TaxCard breakdown={bd} /></div>}
                {isVestingExpanded && hasVestingTax && <div className="mt-2"><VestingTaxCard e={e} ts={ts} /></div>}
                {isVestingExpanded && is83b && <div className="mt-2"><Unrealized83bCard e={e} ts={ts} /></div>}
                {(isVestingExpanded || (isMobileExpanded && autoShowInterestDed)) && (e.interest_deduction_applied ?? 0) > 0 && (
                  <div className="mt-2"><InterestDeductionCard e={e} /></div>
                )}
              </div>
            </React.Fragment>
          )
        })}
      </div> : /* Desktop table layout */
        <Card pad="none" className="campus-ledger overflow-x-auto" tabIndex={0}>
          <table className="w-full text-left text-xs">
            <thead className="bg-cs-raised">
              <tr className="text-cs-text-2">
                <th className="px-3 py-2">Date</th>
                <th className="px-3 py-2">Type</th>
                <th className="px-3 py-2">Grant</th>
                <th className="px-3 py-2 text-right">Shares</th>
                <th className="px-3 py-2 text-right">Price</th>
                <th className="px-3 py-2 text-right">Income</th>
                <th className="px-3 py-2 text-right">{hasInterestDeduction ? 'Capital gains (adj.)' : 'Capital gains'}</th>
                <th className="px-3 py-2 text-right">Tax</th>
                <th className="px-3 py-2 text-right">Shares held</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {filtered.map((e, i) => {
                const saleId = e.sale_id ?? null
                const bd = saleId != null ? breakdowns.get(saleId) : undefined
                const isSaleExpanded = saleId != null && expandedSales.has(saleId)
                const isVestingExpanded = expandedVesting.has(e)
                const isLoadingSale = saleId != null && loadingTaxIds.has(saleId)
                const hasST = (e.st_shares ?? 0) > 0
                const is83b = e.event_type === 'Vesting' && e.income > 0 && !!e.election_83b
                const hasVestingTax = e.event_type === 'Vesting' && e.income > 0 && !e.election_83b

                return (
                  <React.Fragment key={i}>
                    <tr
                      ref={(el) => {
                        if (el) highlightRefs.current.set(i, el)
                        else highlightRefs.current.delete(i)
                      }}
                      className={[
                        'bg-cs-surface',
                        highlightedRows.has(i) ? 'ring-2 ring-inset ring-blue-400' : '',
                      ].join(' ')}
                    >
                      <td className="whitespace-nowrap px-3 py-2 text-cs-text-2">{fmtFullDate(e.date)}</td>
                      <td className="px-3 py-2">
                        <span className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-medium ${TYPE_COLORS[e.event_type] ?? ''}`}>
                          {e.event_type}
                        </span>
                        {(e.is_estimate || e.price_is_estimate) && (
                          <span className="ml-1 text-[9px] uppercase tracking-wide text-amber-600 dark:text-amber-400">tentative</span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-cs-muted">
                        {e.grant_year ? `${e.grant_year} ${e.grant_type}` : '—'}
                      </td>
                      <td className={`px-3 py-2 text-right ${e.event_type === 'Sale' ? 'text-red-700 dark:text-red-400' : 'text-cs-text-2'}`}>
                        {e.event_type === 'Early Loan Payment'
                          ? (e.amount != null ? fmt$(e.amount) : '—')
                          : fmtNum(e.vested_shares ?? e.granted_shares)}
                      </td>
                      <td className="px-3 py-2 text-right text-cs-text-2">{fmtPrice(e.share_price)}</td>
                      <td className="px-3 py-2 text-right">
                        {is83b
                          ? <span className="text-violet-700 dark:text-violet-300">~{fmt$(e.income)}</span>
                          : e.income
                            ? <span className="text-emerald-700 dark:text-emerald-300">{fmt$(e.income)}</span>
                            : '—'}
                      </td>
                      <td className="px-3 py-2 text-right text-purple-700 dark:text-purple-300">
                        {e.event_type === 'Loan Payoff' && e.cash_due != null
                          ? <span className="text-yellow-700 dark:text-yellow-400">
                            {fmt$(e.cash_due)}
                            {' '}
                            <span className={e.status === 'covered' ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}>
                              {e.status === 'covered' ? '✓' : '!'}
                            </span>
                          </span>
                          : e.event_type === 'Sale' && e.gross_proceeds != null
                            ? <span className="text-green-700 dark:text-green-300">{fmt$(e.gross_proceeds)}</span>
                            : e.adjusted_total_cap_gains != null && e.adjusted_total_cap_gains !== e.total_cap_gains
                              ? <span title={`Gross: ${fmt$(e.total_cap_gains)} − ${fmt$(e.interest_deduction_applied ?? 0)} loan interest`}>
                                {fmt$(e.adjusted_total_cap_gains)}
                                <span className="ml-1 text-[9px] text-purple-700 dark:text-purple-300">adj.</span>
                              </span>
                              : e.total_cap_gains ? fmt$(e.total_cap_gains) : '—'}
                      </td>
                      <td className="px-3 py-2 text-right">
                        {e.event_type === 'Sale' && saleId != null ? (
                          <button
                            onClick={() => toggleSaleTax(saleId)}
                            aria-expanded={isSaleExpanded}
                            aria-disabled={isLoadingSale}
                            aria-label={`${isSaleExpanded ? 'Hide' : 'Show'} tax breakdown`}
                            className="inline-flex items-center gap-1"
                          >
                            {isLoadingSale ? (
                              <span className="text-cs-text-2">...</span>
                            ) : (
                              <>
                                {hasST && (
                                  <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
                                    Short-term
                                  </span>
                                )}
                                <span className={`underline decoration-dotted ${hasST ? 'text-amber-700 dark:text-amber-300' : 'text-orange-700 dark:text-orange-300'}`}>
                                  {e.actual_tax_paid != null ? fmt$(e.actual_tax_paid) : e.estimated_tax != null ? fmt$(e.estimated_tax) : '—'}
                                </span>
                              </>
                            )}
                          </button>
                        ) : is83b ? (
                          <button type="button" onClick={() => toggleVestingTax(e)} aria-expanded={isVestingExpanded} aria-label={isVestingExpanded ? 'Hide 83(b) details' : 'Show 83(b) details'}>
                            <span className="text-violet-700 underline decoration-dotted dark:text-violet-300">
                              ~{fmt$(est83bTax(e, ts))}
                            </span>
                          </button>
                        ) : hasVestingTax ? (
                          <button type="button" onClick={() => toggleVestingTax(e)} aria-expanded={isVestingExpanded} aria-label={isVestingExpanded ? 'Hide vesting tax' : 'Show vesting tax'}>
                            <span className="text-orange-700 underline decoration-dotted dark:text-orange-300">
                              {fmt$(estTaxForVesting(e, ts))}
                            </span>
                          </button>
                        ) : e.event_type === 'Share Price' ? (
                          <span className="text-xs text-cs-text-2">—*</span>
                        ) : '—'}
                      </td>
                      <td className="px-3 py-2 text-right font-medium text-cs-text">{fmtNum(e.cum_shares)}</td>
                    </tr>
                    {saleId != null && failedTaxIds.has(saleId) && (
                      <tr className="bg-cs-surface"><td colSpan={9} className="px-3 pb-3 pt-0"><SaleTaxError /></td></tr>
                    )}
                    {isSaleExpanded && bd && (
                      <tr className="bg-cs-surface">
                        <td colSpan={9} className="px-3 pb-3 pt-0">
                          <TaxCard breakdown={bd} />
                        </td>
                      </tr>
                    )}
                    {isVestingExpanded && hasVestingTax && (
                      <tr className="bg-cs-surface">
                        <td colSpan={9} className="px-3 pb-3 pt-0">
                          <VestingTaxCard e={e} ts={ts} />
                        </td>
                      </tr>
                    )}
                    {isVestingExpanded && is83b && (
                      <tr className="bg-cs-surface">
                        <td colSpan={9} className="px-3 pb-3 pt-0">
                          <Unrealized83bCard e={e} ts={ts} />
                        </td>
                      </tr>
                    )}
                    {(isVestingExpanded || (e.event_type === 'Share Price' && (e.interest_deduction_applied ?? 0) > 0))
                      && (e.interest_deduction_applied ?? 0) > 0 && (
                      <tr className="bg-cs-surface">
                        <td colSpan={9} className="px-3 pb-3 pt-0">
                          <InterestDeductionCard e={e} />
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                )
              })}
            </tbody>
          </table>
        </Card>}
      <p className="text-xs text-cs-text-2">{filtered.length} events &nbsp;·&nbsp; * on-paper growth — you only owe tax when you sell</p>
    </div>
  )
}
import { InlineTerm } from '../components/EquityTerms.tsx'
