import { accountUsage } from '../productUsage.ts'
import { discardTrialPreview, hasTrialPayload, pendingCarryoverAccount, saveTrialDraft, takeStashedTrialPayload, type TrialSaveOutcome } from '../trialImport.ts'
import { DisclosureSummary } from '../../scaffold/components/ui/Disclosure.tsx'
import { DateInput } from '../../scaffold/components/ui/DateInput.tsx'
import ExitDateComparison from '../components/ExitDateComparison.tsx'
import AnnouncedPrice from '../components/AnnouncedPrice.tsx'
import { useConfig } from '../../scaffold/hooks/useConfig.ts'
import ReminderOffer from '../components/ReminderOffer.tsx'
import EquityTerms from '../components/EquityTerms.tsx'
import PositionTour from '../components/PositionTour.tsx'
import { useMe } from '../../scaffold/hooks/useMe.ts'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, Navigate, useLocation } from 'react-router-dom'
import { useChartColors, type DateRange } from '../components/chartAxes.ts'
import { useToday } from '../dateUtils.ts'
import { fmt$, fmtFullDate, fmtNum, fmtPrice, exitCashLabel, sharePriceBasis, stockValueLabel } from '../format.ts'
import { CostCards } from './dashboard/CostCards.tsx'
import { DashboardCharts } from './dashboard/DashboardCharts.tsx'
import { EarningsCards } from './dashboard/EarningsCards.tsx'
import { ShareCards } from './dashboard/ShareCards.tsx'
import {
  findStalePrice, hasDivergentFuturePrice, lastTimelineDate, maxTimelineDate,
} from './Dashboard.math.ts'
import { api, apiFetchBlob } from '../../api.ts'
import type { TimelineEvent, PriceEntry, LoanEntry, TaxSettings, ExitPreview, DeductionPreview } from '../../api.ts'
import type { DashboardSnapshot, DashboardChartsData } from './Dashboard.types.ts'
import { platform } from '../../platform/index.ts'
import ExitBreakdownCard from '../components/ExitBreakdownCard.tsx'
import { useApiData } from '../hooks/useApiData.ts'
import GetStarted from '../components/GetStarted.tsx'
import TipCarousel from '../components/TipCarousel.tsx'
import { useViewing } from '../../scaffold/contexts/viewing.ts'
import { HeroCard, IconTile } from '../../scaffold/components/ui/Card.tsx'
import { cardClass } from '../../scaffold/components/ui/cardShell.ts'
import { IconTrendUp } from '../../scaffold/components/ui/icons.tsx'
import { StatCard as Card } from '../components/StatCard.tsx'
import { StatFigure } from '../components/StatFigure.tsx'
import { StockJourney } from '../components/StockJourney.tsx'
import campusWatercolor from '../../assets/campus-watercolor.webp'

/**
 * Nudge when the newest share price on file is from an earlier year.
 *
 * Epic announces a price each spring, and every figure on this page is computed
 * from the newest one on file. Between announcements — or if someone simply has
 * not added this year's yet — the whole position is valued at a price that can
 * be a year or more old, with nothing on screen to say so. Dismissal is keyed to the year of the missing announcement.
 */
function StalePriceBanner({ latest, priceYear, readOnly, onAddPrice }: {
  latest: PriceEntry
  priceYear: string
  readOnly: boolean
  onAddPrice?: () => void
}) {
  const key = `stale-price-announcement-dismissed-${priceYear}`
  const [dismissed, setDismissed] = useState(() => {
    try { return localStorage.getItem(key) === '1' } catch { return false }
  })
  if (dismissed) return null

  return (
    <div role="region" aria-label="Stale share price" className="rounded-xl border border-amber-300 bg-amber-50 px-3 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
      <details className="group">
        <DisclosureSummary className="flex min-h-11 cursor-pointer list-none items-center gap-2 font-semibold [&::-webkit-details-marker]:hidden">
          Last recorded share price: {latest.effective_date.slice(0, 4)}
        </DisclosureSummary>
        <p className="pb-2 leading-relaxed">
          The last recorded price was {fmtPrice(latest.price)}. This year’s announced price has not been recorded.
          Any applicable growth estimate remains tentative.
        </p>
      </details>
      <div className="-mt-1 flex flex-wrap gap-x-4">
        {!readOnly && (
          onAddPrice
            ? <button type="button" onClick={onAddPrice} className="min-h-11 font-semibold underline">Add a price</button>
            : <Link to="/prices#announced-price" className="inline-flex min-h-11 items-center font-semibold underline">Add a price</Link>
        )}
        <button
          type="button"
          onClick={() => {
            setDismissed(true)
            try { localStorage.setItem(key, '1') } catch { /* private mode */ }
          }}
          className="min-h-11 font-medium hover:underline"
        >
          Dismiss
        </button>
      </div>
    </div>
  )
}

function OwnerPositionTour() {
  const me = useMe()
  return me ? <PositionTour key={me.id} accountId={me.id} /> : null
}

/**
 * A trial preview whose automatic save failed is still on this device,
 * bound to the account that attempted it. Offer the explicit choices —
 * retry the save, or discard the preview — instead of silently
 * replaying it on a later sign-in.
 */
function CarryoverRecovery({ onRecovered, onDiscarded }: { onRecovered: (outcome: TrialSaveOutcome) => void; onDiscarded: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function retry() {
    setBusy(true); setError('')
    try {
      // The identity that counts is the live one, checked at click
      // time: the session may have changed accounts in another tab
      // since this dashboard rendered. Only the account the draft is
      // bound to may submit it; anything else — a different account,
      // an unverifiable one — submits nothing and keeps the draft.
      const me = await api.getMe().catch(() => null)
      const pending = await pendingCarryoverAccount()
      if (!me || pending !== String(me.id)) {
        setError('We couldn’t verify that this preview belongs to the signed-in account, so nothing was saved. It’s still on this device for its account.')
        setBusy(false)
        return
      }
      const draft = await takeStashedTrialPayload()
      if (!draft) { onDiscarded(); return }
      // Report the save's real outcome — saved, partial, review-only or
      // already-matched — never a blanket 'saved'.
      const outcome = await saveTrialDraft(draft, String(me.id))
      onRecovered(outcome)
    } catch {
      setError('That still didn’t save. You can discard the preview, or import the files from the Import page instead.')
      setBusy(false)
    }
  }
  async function discard() {
    setBusy(true)
    // Discarding is the owner's act too: the session may have changed
    // accounts since this dashboard rendered, and one account must
    // not throw away another's only copy. Verify at click time, the
    // same standard as the retry; a mismatch or an unverifiable
    // identity leaves the stash exactly as it is.
    const me = await api.getMe().catch(() => null)
    const pending = await pendingCarryoverAccount()
    if (pending && (!me || pending !== String(me.id))) {
      setError('We couldn’t verify that this preview belongs to the signed-in account, so it wasn’t discarded. It’s still on this device for its account.')
      setBusy(false)
      return
    }
    await discardTrialPreview()
    onDiscarded()
  }
  return (
    <div role="alert" className="mb-4 rounded-xl border border-cs-border p-4 text-sm text-cs-text">
      <p>We couldn’t save your preview automatically. It’s still on this device, kept for your account.</p>
      {error && <p className="mt-2">{error}</p>}
      <div className="mt-3 flex flex-wrap gap-3">
        <button type="button" disabled={busy} onClick={() => void retry()} className="inline-flex min-h-11 items-center rounded-lg border border-cs-border-strong px-3 font-semibold text-cs-brand dark:text-rose-300 disabled:opacity-50">Retry saving my preview</button>
        <button type="button" disabled={busy} onClick={() => void discard()} className="inline-flex min-h-11 items-center rounded-lg border border-cs-border-strong px-3 font-semibold text-cs-text disabled:opacity-50">Discard the preview</button>
      </div>
    </div>
  )
}

export default function Dashboard() {
  const me = useMe()
  const config = useConfig()
  const { viewing } = useViewing()
  const { hash } = useLocation()
  const vid = viewing?.invitationId
  const readOnly = !!viewing
  const priceEditor = useRef<HTMLDetailsElement>(null)
  const [priceEditorActive, setPriceEditorActive] = useState(false)
  const openPriceEditor = useCallback(() => {
    const editor = priceEditor.current
    if (!editor) { setPriceEditorActive(true); return }
    editor.open = true
    editor.scrollIntoView?.({ block: 'start' })
    editor.querySelector('input')?.focus()
  }, [])
  useEffect(() => {
    if (priceEditorActive) openPriceEditor()
  }, [priceEditorActive, openPriceEditor])
  const today = useToday()
  const [importSaved, setImportSaved] = useState(false)
  const [carryover, setCarryover] = useState('')
  const [carryoverRecoverable, setCarryoverRecoverable] = useState(false)
  useEffect(() => {
    if (vid) return
    let active = true
    void platform.storage.get('trial_carryover_result').then(value => {
      if (!active || !value) return
      setCarryover(value); if (value === 'saved' || value === 'partial') setImportSaved(true)
      void platform.storage.remove('trial_carryover_result')
    })
    return () => { active = false }
  }, [vid])
  // A retained failed preview is recoverable only by the account it
  // is bound to. A failed draft with no binding is never offered here:
  // it cannot be attributed to this account, and offering it would
  // hand one account's preview to whoever happens to be signed in.
  const myAccountId = me?.id != null ? String(me.id) : null
  useEffect(() => {
    if (vid || !myAccountId) return
    let active = true
    void (async () => {
      const pending = await pendingCarryoverAccount()
      const present = await hasTrialPayload()
      if (!active || !present) return
      if (pending === myAccountId) {
        setCarryover(prev => prev || 'failed')
        setCarryoverRecoverable(true)
      }
    })()
    return () => { active = false }
  }, [vid, myAccountId])

  // When the recovery controls are replaced by the outcome status,
  // focus moves to that status so keyboard and screen-reader users
  // land on the result instead of losing their place to the body.
  // The status node is focused from its ref callback: the dashboard
  // can switch layout branches when the recovered data loads, which
  // remounts the status, and the focus must land on the node that
  // actually survives.
  const justRecoveredRef = useRef(false)
  const statusRef = (el: HTMLElement | null) => {
    if (el && justRecoveredRef.current) {
      justRecoveredRef.current = false
      el.focus()
    }
  }
  const [recoverySeq, setRecoverySeq] = useState(0)
  const onCarryoverRecovered = (outcome: TrialSaveOutcome) => {
    justRecoveredRef.current = true
    setRecoverySeq(n => n + 1)
    setCarryoverRecoverable(false)
    setCarryover(outcome)
    setImportSaved(outcome === 'saved' || outcome === 'partial')
    reloadEvents(); reloadPrices(); reloadLoans(); reloadDash(); reloadCharts(); reloadTaxSettings()
  }

  const fetchEvents = useCallback(() => vid ? api.getSharedEvents(vid) : api.getEvents(), [vid])
  const fetchPrices = useCallback(() => vid ? api.getSharedPrices(vid) : api.getPrices(), [vid])
  const fetchLoans = useCallback(() => vid ? api.getSharedLoans(vid) : api.getLoans(), [vid])
  const fetchTaxSettings = useCallback(() => vid ? api.getSharedTaxSettings(vid) : api.getTaxSettings(), [vid])

  const { data: events, reload: reloadEvents } = useApiData<TimelineEvent[]>(fetchEvents)
  const { data: prices, reload: reloadPrices } = useApiData<PriceEntry[]>(fetchPrices)
  const { data: loans, reload: reloadLoans } = useApiData<LoanEntry[]>(fetchLoans)
  const { data: taxSettings, reload: reloadTaxSettings } = useApiData<TaxSettings>(fetchTaxSettings)
  // After a recovery, keep focus on the outcome status across the
  // layout-branch switch that the recovered data triggers: when the
  // branch flips, the status node remounts and this effect lands
  // focus on the node that survives.
  useEffect(() => {
    if (recoverySeq) document.querySelector<HTMLElement>('[data-carryover-status]')?.focus()
  }, [recoverySeq, events])

  const c = useChartColors()
  const [rangeInterest, setRangeInterest] = useState<DateRange>({ mode: 'all', start: '', end: '' })
  const [rangeLoan, setRangeLoan] = useState<DateRange>({ mode: 'all', start: '', end: '' })
  const [range, setRange] = useState<DateRange>(() => {
    try {
      const saved = localStorage.getItem('dashboard_range')
      if (saved) return JSON.parse(saved) as DateRange
    } catch {}
    return { mode: 'all', start: '', end: '' }
  })
  const [dateMode, setDateMode] = useState<'today' | 'last-event' | 'custom'>(() => {
    const saved = localStorage.getItem('dashboard_dateMode')
    if (saved === 'today' || saved === 'last-event' || saved === 'custom') return saved
    return 'today'
  })
  const lastEventDate = useMemo(() => lastTimelineDate(events), [events])
  const [customCardDate, setCustomCardDate] = useState<string>(() => {
    const mode = localStorage.getItem('dashboard_dateMode')
    if (!mode || mode === 'today') return today
    if (mode === 'last-event') return today // dynamic modes derive their date from the current data
    return localStorage.getItem('dashboard_cardDate') ?? today
  })
  const cardDate = dateMode === 'today' ? today : dateMode === 'last-event' ? lastEventDate : customCardDate
  const [snapshotDate, setSnapshotDate] = useState(cardDate)
  useEffect(() => {
    const timer = setTimeout(() => setSnapshotDate(cardDate), 200)
    return () => clearTimeout(timer)
  }, [cardDate])
  const fetchDashboard = useCallback(async () => ({
    ...await (vid ? api.getSharedDashboardSnapshot(vid, snapshotDate) : api.getDashboardSnapshot(snapshotDate)),
    viewId: vid ?? 0,
  }), [vid, snapshotDate])
  const { data: dash, loading: dashLoading, error: dashError, reload: reloadDash } = useApiData<DashboardSnapshot & {viewId: number}>(fetchDashboard)
  const snapshot = !dashLoading && !dashError && dash?.as_of === cardDate && dash.viewId === (vid ?? 0) ? dash : null
  const fetchCharts = useCallback(async () => ({
    ...await (vid ? api.getSharedDashboardCharts(vid) : api.getDashboardCharts()),
    viewId: vid ?? 0,
  }), [vid])
  const { data: chartData, error: chartsError, reload: reloadCharts } = useApiData<DashboardChartsData & {viewId: number}>(fetchCharts)
  const charts = !chartsError && chartData?.viewId === (vid ?? 0) ? chartData : null
  const [earningsOpen, setEarningsOpen] = useState(false)
  const [exitBreakdownOpen, setExitBreakdownOpen] = useState(false)
  const [exitSectionOpen, setExitSectionOpen] = useState(false)
  const [openBreakdowns, setOpenBreakdowns] = useState<Set<string>>(() => {
    try {
      const saved = localStorage.getItem('dashboard_openBreakdowns')
      if (saved) return new Set(JSON.parse(saved) as string[])
    } catch {}
    const initial = new Set<string>()
    if (localStorage.getItem('dashboard_holdingsOpen') === 'true') initial.add('grants')
    if (localStorage.getItem('dashboard_loansOpen') === 'true') initial.add('activeLoans')
    return initial
  })
  const toggleBreakdown = useCallback((key: string) => {
    setOpenBreakdowns(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key); else next.add(key)
      return next
    })
  }, [])
  useEffect(() => {
    if (vid) return // viewer changes are in-memory only
    localStorage.setItem('dashboard_openBreakdowns', JSON.stringify([...openBreakdowns]))
  }, [openBreakdowns, vid])

  // Load an exit preview for the current cardDate (only meaningful for today or later).
  const showExitPreview = cardDate >= today
  const [exitPreview, setExitPreview] = useState<ExitPreview | null | 'loading'>(null)

  useEffect(() => {
    if (!showExitPreview) {
      setExitPreview(null)
      return
    }
    setExitPreview('loading')
    let cancelled = false
    const timer = setTimeout(() => {
      const fetcher = vid ? api.getSharedPreviewExit(vid, cardDate) : api.previewExit(cardDate)
      fetcher
        .then(result => { if (!cancelled) setExitPreview(result) })
        .catch(() => { if (!cancelled) setExitPreview(null) })
    }, 200)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [cardDate, showExitPreview, vid, taxSettings])

  // Investment interest deduction preview
  const [pendingDeduction, setPendingDeduction] = useState<boolean | null>(null)
  const [deductionPreview, setDeductionPreview] = useState<{ key: string; result: DeductionPreview | null } | null>(null)
  const [deductionRetry, setDeductionRetry] = useState(0)
  const [deductionSaveFailed, setDeductionSaveFailed] = useState(false)
  const deductionToggle = useRef<HTMLButtonElement>(null)
  const restoreDeductionFocus = useRef(false)
  const [savingDeduction, setSavingDeduction] = useState(false)

  // Reset pending when saved setting reloads
  useEffect(() => {
    setPendingDeduction(null)
    setDeductionPreview(null)
    setDeductionSaveFailed(false)
  }, [taxSettings, vid])

  const savedDeduction = taxSettings?.deduct_investment_interest ?? false
  const pendingDeductionChanged = pendingDeduction !== null && pendingDeduction !== savedDeduction

  // When toggling on for the first time (no existing exclusions), tell the
  // preview to auto-exclude past years so the number matches what Apply will do.
  const thisYear = Number(today.slice(0, 4))
  const pastYearCutoff = pendingDeduction === true && !savedDeduction && !taxSettings?.deduction_excluded_years?.length
    ? thisYear : undefined

  const previewKey = JSON.stringify([pendingDeduction, cardDate, showExitPreview, pastYearCutoff, deductionRetry])
  const currentPreview = deductionPreview?.key === previewKey ? deductionPreview : null

  useEffect(() => {
    if (restoreDeductionFocus.current && !savingDeduction && !pendingDeductionChanged && deductionToggle.current) {
      restoreDeductionFocus.current = false
      deductionToggle.current.focus()
    }
  }, [snapshot, savingDeduction, pendingDeductionChanged])

  useEffect(() => {
    if (!pendingDeductionChanged || pendingDeduction === null || vid) return
    let cancelled = false
    const timer = setTimeout(() => {
      api.previewDeduction(pendingDeduction, cardDate, showExitPreview, pastYearCutoff)
        .then(result => { if (!cancelled) setDeductionPreview({ key: previewKey, result }) })
        .catch(() => { if (!cancelled) setDeductionPreview({ key: previewKey, result: null }) })
    }, 400)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [pendingDeductionChanged, pendingDeduction, pastYearCutoff, cardDate, showExitPreview, previewKey, vid])

  function changePendingDeduction(enabled: boolean | null) {
    setDeductionPreview(null)
    setDeductionSaveFailed(false)
    setPendingDeduction(enabled)
  }

  async function applyDeduction() {
    if (pendingDeduction === null || !currentPreview?.result || savingDeduction) return
    const enabled = pendingDeduction
    setDeductionSaveFailed(false)
    setSavingDeduction(true)
    try {
      const update: Partial<TaxSettings> = { deduct_investment_interest: enabled }
      // When first enabling and no year customization exists yet,
      // auto-exclude past years (you can't retroactively itemize)
      if (enabled && taxSettings && !taxSettings.deduction_excluded_years?.length) {
        const pastYears = (taxSettings.taxable_years ?? []).filter(y => y < thisYear)
        if (pastYears.length > 0) {
          update.deduction_excluded_years = pastYears
        }
      }
      await api.updateTaxSettings(update)
      restoreDeductionFocus.current = true
      reloadDash()
      reloadCharts()
      reloadEvents()
      reloadTaxSettings()
    } catch {
      setDeductionSaveFailed(true)
    } finally {
      setSavingDeduction(false)
    }
  }

  useEffect(() => {
    if (vid) return
    localStorage.setItem('dashboard_range', JSON.stringify(range))
  }, [range, vid])

  useEffect(() => {
    if (vid) return
    localStorage.setItem('dashboard_dateMode', dateMode)
    if (dateMode === 'custom') localStorage.setItem('dashboard_cardDate', cardDate)
  }, [dateMode, cardDate, vid])

  // Load owner's saved dashboard prefs when viewing — used as the initial state
  // for date-mode / cardDate / range / openBreakdowns. Local changes the viewer
  // makes from here are in-memory only (the gates above prevent persistence).
  // Owner's own dashboard saves to the server too, so the next viewer fetch
  // reflects the owner's latest choice. Runs once per viewing context change.
  const ownerPrefsAppliedRef = useRef<number | null>(null)
  useEffect(() => {
    if (!vid) {
      ownerPrefsAppliedRef.current = null
      return
    }
    if (ownerPrefsAppliedRef.current === vid) return
    api.getSharedDashboardPrefs(vid)
      .then(({ prefs }) => {
        ownerPrefsAppliedRef.current = vid
        const m = (prefs as Record<string, unknown>).dateMode
        if (m === 'today' || m === 'last-event' || m === 'custom') setDateMode(m)
        const cd = (prefs as Record<string, unknown>).cardDate
        if (typeof cd === 'string' && cd.length === 10) setCustomCardDate(cd)
        const rg = (prefs as Record<string, unknown>).range
        if (rg && typeof rg === 'object' && 'mode' in rg) setRange(rg as DateRange)
        const ob = (prefs as Record<string, unknown>).openBreakdowns
        if (Array.isArray(ob)) setOpenBreakdowns(new Set(ob.filter(x => typeof x === 'string') as string[]))
      })
      .catch(() => {})
  }, [vid])

  // Sync owner's dashboard prefs to the server (debounced) so shared viewers
  // see the owner's latest choices. Skipped while viewing (viewer changes don't
  // overwrite the owner's persisted prefs).
  useEffect(() => {
    if (vid) return
    const controller = new AbortController()
    const t = setTimeout(() => {
      api.saveDashboardPrefs({
        dateMode,
        cardDate,
        range,
        openBreakdowns: [...openBreakdowns],
      } as Record<string, unknown>, controller.signal).catch(() => {})
    }, 400)
    return () => { clearTimeout(t); controller.abort() }
  }, [vid, dateMode, cardDate, range, openBreakdowns])

  // Only show projected/dashed styling when a future price actually differs from the current price
  const hasFuturePrices = useMemo(() => hasDivergentFuturePrice(prices), [prices])

  // Last event/price date for default end in range picker
  const maxDate = useMemo(() => maxTimelineDate(events, prices), [events, prices])

  // The newest non-estimated price, when it predates the current year. Estimates
  // are projections the user made themselves, so they do not count as knowing
  // this year's price.
  const stalePrice = useMemo(() => findStalePrice(prices), [prices])

  const [downloading, setDownloading] = useState(false)
  async function downloadReport() {
    setDownloading(true)
    try {
      const exportUrl = vid
        ? `/api/sharing/view/${vid}/export/excel`
        : `/api/export/holdings-report?as_of=${encodeURIComponent(cardDate)}`
      const blob = await apiFetchBlob(exportUrl, 'Export failed')
      await platform.files.saveBlob(blob, `Holdings_Report_${cardDate}.xlsx`)
    } catch { /* silent */ }
    setDownloading(false)
  }

  const hasPosition = snapshot?.account_empty === false
  useEffect(() => {
    if (!readOnly && hasPosition) accountUsage('position')
  }, [readOnly, hasPosition])

  const datedExit = exitPreview && exitPreview !== 'loading' && exitPreview.date === cardDate ? exitPreview : null
  const hasExitResult = datedExit?.liquidation_net_cash != null
  useEffect(() => {
    if (!readOnly && exitSectionOpen && hasExitResult) accountUsage('exit_or_sale')
  }, [readOnly, exitSectionOpen, hasExitResult])

  if (hash === '#annual-summary') return <Navigate to="/events#annual-summary" replace />

  if (dashLoading && !dash) {
    return <p className="p-6 text-center text-sm text-cs-text-2">Loading...</p>
  }

  if (!dash) {
    return <div role="alert" className="p-6 text-center text-sm text-red-500">
      <p>Failed to load dashboard</p>
      <button type="button" onClick={reloadDash} className="mt-2 underline">Retry</button>
    </div>
  }

  const isEmpty = events?.length === 0

  const recordLinks = <div className="flex flex-wrap gap-3 text-sm font-semibold text-cs-brand dark:text-rose-300">
    <Link to="/events" className="inline-flex min-h-11 items-center rounded-lg border border-cs-border-strong px-3">Stock Records</Link>
  </div>

  if (isEmpty && !readOnly) {
    return <>{carryover === 'expired' && <p role="alert" className="mb-4 rounded-xl border border-cs-border p-4 text-sm text-cs-text">Your preview expired after 30 minutes. Import your files again below; your account is ready.</p>}
      {carryover === 'failed' && (carryoverRecoverable
        ? <CarryoverRecovery onRecovered={onCarryoverRecovered} onDiscarded={() => { setCarryoverRecoverable(false); setCarryover('') }} />
        : <p role="alert" className="mb-4 rounded-xl border border-cs-border p-4 text-sm text-cs-text">We couldn’t save your preview automatically. Import your files again below; your account is ready.</p>)}
      {carryover === 'saved' && <p ref={statusRef} tabIndex={-1} role="status" data-carryover-status className="mb-4 rounded-xl border border-cs-border p-4 text-sm text-cs-text">Your import is saved.</p>}
      {carryover === 'partial' && <p ref={statusRef} tabIndex={-1} role="status" data-carryover-status className="mb-4 rounded-xl border border-cs-border p-4 text-sm text-cs-text">New records from your preview were saved. Existing records were preserved; re-import to review any corrections.</p>}
      {carryover === 'review' && <p ref={statusRef} tabIndex={-1} role="status" data-carryover-status className="mb-4 rounded-xl border border-cs-border p-4 text-sm text-cs-text">Your existing records were preserved. Your preview contains corrections that were not saved automatically. <Link to="/import" className="underline">Review those changes in Import</Link>.</p>}
      {carryover === 'matched' && <p ref={statusRef} tabIndex={-1} role="status" data-carryover-status className="mb-4 rounded-xl border border-cs-border p-4 text-sm text-cs-text">Your preview already matches your saved records.</p>}<GetStarted onImported={() => { setCarryoverRecoverable(false); setImportSaved(true); reloadEvents(); reloadPrices(); reloadLoans(); reloadDash(); reloadCharts(); reloadTaxSettings() }} /><div className="mt-4">{recordLinks}</div></>
  }

  if (isEmpty && readOnly) {
    return <p className="py-12 text-center text-sm text-cs-muted">This user has no data yet.</p>
  }

  const cv = snapshot?.cards
  const grantHoldings = snapshot?.grant_holdings ?? null
  const activeLoans = snapshot?.active_loans ?? null
  const breakdowns = snapshot?.breakdowns ?? null
  const hasInterestDeduction = (cv?.interest_deduction_total ?? 0) > 0
  const hasInterestLoans = loans?.some(l => l.loan_type === 'Interest' || l.loan_type === 'Purchase') ?? false
  const showDeductionCard = !!cv && (hasInterestDeduction || hasInterestLoans)
  const hasPrice = cv != null && cv.current_price !== null
  const totalValue = cv?.total_stock_value ?? null
  const outstandingPrincipal = snapshot?.outstanding_loan_balance ?? cv?.total_loan_principal ?? 0
  const hasExitSection = hasPrice && showExitPreview
  const showExitFigure = hasExitSection && (datedExit !== null || exitPreview === 'loading')

  const stockFigure = totalValue === null ? fmtNum(cv?.total_shares) : fmt$(totalValue)
  const exitFigure = datedExit?.liquidation_net_cash == null ? '—' : fmt$(datedExit.liquidation_net_cash)
  const headlineFigureLength = Math.max(stockFigure.length, exitFigure.length)

  const headline = cv && grantHoldings && (
    <section aria-labelledby="dashboard-summary" className="space-y-2">
      <HeroCard className="campus-hero p-4 sm:p-6">
        <img aria-hidden="true" src={campusWatercolor} className="campus-watercolor opacity-20!" alt="" />
        <div className="relative z-10 space-y-3">
          <h2 id="dashboard-summary" className="text-base font-semibold text-white">Your stock at a glance</h2>
          <div className="grid grid-cols-1 gap-3 min-[360px]:grid-cols-2 sm:gap-6">
            <div className="@container">
              <h3 className="min-h-10 text-sm font-semibold text-white sm:min-h-0">
                {totalValue === null ? 'Vested shares' : cardDate === today ? 'Value Today' : `Value on ${fmtFullDate(cardDate)}`}
              </h3>
              <p className="mt-1 text-2xl font-bold tabular-nums sm:text-4xl">
                {totalValue === null ? <Link to="/grants" className="underline underline-offset-2" aria-label={`${stockFigure} vested shares`}><StatFigure value={stockFigure} /></Link> : <StatFigure value={stockFigure} minLength={headlineFigureLength} />}
              </p>
              {totalValue !== null && <p className="mt-1 text-xs text-white">{stockValueLabel}</p>}
            </div>
            {showExitFigure && <div className="@container">
              <h3 className="min-h-10 text-sm font-semibold text-white sm:min-h-0">{exitCashLabel(cardDate === today)}</h3>
              <p className="mt-1 text-2xl font-bold tabular-nums sm:text-4xl">
                <StatFigure value={exitFigure} minLength={headlineFigureLength} />
              </p>
              <p className="mt-1 text-xs text-white">
                {exitPreview === 'loading' ? 'Calculating exit…' : 'After estimated taxes and loan repayment. Excludes earlier sales.'}
              </p>
              {!!datedExit?.liquidation_shortfall && <p className="mt-2 text-xs font-semibold text-white">Additional cash needed to settle: {fmt$(datedExit.liquidation_shortfall)}</p>}
            </div>}
          </div>
          {hasPrice && <p className="text-xs text-white">{sharePriceBasis(datedExit?.price_effective_date ?? snapshot?.price_effective_date,
            datedExit?.price_is_estimate ?? cv.price_is_estimate)}</p>}
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 border-t border-white/35 text-sm">
            {cv.next_event && <Link to={`/events?date=${cv.next_event.date}`} className="inline-flex min-h-11 flex-wrap items-center gap-x-1">
              <span className="font-semibold">Next stock event</span>
              <span>{fmtFullDate(cv.next_event.date)} · {cv.next_event.event_type}</span>
              {cv.next_event_detail?.event_type === 'Share Price' && cv.next_event_detail.price_is_estimate && <span>· estimated price change</span>}
            </Link>}
            <Link to="/events" className="inline-flex min-h-11 items-center underline underline-offset-2">Stock Records</Link>
          </div>
        </div>
      </HeroCard>
      <details className="rounded-xl border border-cs-border bg-cs-surface px-3 text-sm text-cs-text">
        <DisclosureSummary className="font-semibold">How these values are calculated</DisclosureSummary>
        <div className="space-y-2 pb-3">
          {totalValue !== null && <p>Stock value includes vested shares at the applicable share price and unvested purchased shares at their cost.</p>}
          <p className="font-bold tabular-nums">
            {showExitPreview && datedExit ? <>
              {fmt$(datedExit.gross_vested)} vested shares
              {datedExit.unvested_cost_proceeds > 0 && <> + {fmt$(datedExit.unvested_cost_proceeds)} unvested at cost</>}
              {datedExit.outstanding_principal > 0 && <> − {fmt$(datedExit.outstanding_principal)} loans</>}
              {datedExit.outstanding_accrued_interest > 0 && <> − {fmt$(datedExit.outstanding_accrued_interest)} accrued interest</>}
              {(datedExit.outstanding_projected_loans ?? 0) > 0 && <> − {fmt$(datedExit.outstanding_projected_loans!)} projected tax loans</>}
              {(datedExit.projected_payoffs_before_exit ?? 0) > 0 && <> − {fmt$(datedExit.projected_payoffs_before_exit!)} earlier projected payoffs</>}
              <> − {fmt$(datedExit.liquidation_tax)} est. tax</>
            </> : <>
              {totalValue === null ? 'Stock value needs a share price' : cv.net_equity != null && `${fmt$(cv.net_equity)} stock equity before exit taxes`}
            </>}
          </p>
          {!(showExitPreview && datedExit) && (outstandingPrincipal > 0 || cv.accrued_unbooked_interest > 0) && (
            <dl className="space-y-1 text-xs text-cs-text-2">
              {outstandingPrincipal > 0 && <div className="flex justify-between gap-3">
                <dt>Outstanding loan principal</dt>
                <dd className="font-semibold tabular-nums"><Link to="/loans" className="underline underline-offset-2" aria-label={`View outstanding loans, ${fmt$(outstandingPrincipal)} principal`}>{fmt$(outstandingPrincipal)}</Link></dd>
              </div>}
              {cv.accrued_unbooked_interest > 0 && <div className="flex justify-between gap-3">
                <dt>Accrued interest</dt><dd className="font-semibold tabular-nums">{fmt$(cv.accrued_unbooked_interest)}</dd>
              </div>}
            </dl>
          )}
          {(activeLoans?.length ?? 0) > 0 && cv.interest_status && <p className="text-sm text-cs-text-2">Interest: {cv.interest_status}</p>}
        </div>
      </details>
    </section>
  )

  const deductionControl = showDeductionCard && !readOnly && (() => {
    const displayEnabled = pendingDeduction ?? savedDeduction
    const currentSavings = showExitPreview ? datedExit?.deduction_savings : cv?.tax_savings_from_deduction
    const previewSavings = pendingDeductionChanged ? currentPreview?.result?.tax_savings_from_deduction : undefined
    const delta = previewSavings != null
      ? (displayEnabled ? `+${fmt$(previewSavings)}` : currentSavings != null ? `−${fmt$(currentSavings)}` : null)
      : (savedDeduction && currentSavings != null ? fmt$(currentSavings) : null)
    const excludedYears = new Set(taxSettings?.deduction_excluded_years ?? [])
    const allYears = [...(taxSettings?.taxable_years ?? [])].sort((a, b) => a - b)
    const appliedYears = allYears.filter(y => !excludedYears.has(y))
    const appliedLabel = appliedYears.length === 0
      ? 'No years applied.'
      : appliedYears.length === allYears.length
        ? `Applied to all years (${appliedYears[0]}–${appliedYears[appliedYears.length - 1]}).`
        : appliedYears.length <= 4
          ? `Applied to ${appliedYears.join(', ')}.`
          : `Applied to ${appliedYears[0]}–${appliedYears[appliedYears.length - 1]} (${excludedYears.size} yr${excludedYears.size !== 1 ? 's' : ''} excluded).`
    return (
      <div role="group" aria-label="Investment interest deduction" className="rounded-md bg-cs-raised px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-cs-muted">{showExitPreview ? 'Estimated tax savings through exit' : 'Tax savings through this date'}</span>
          <span aria-live="polite" className={`flex-1 font-semibold tabular-nums ${previewSavings != null ? (displayEnabled ? 'text-green-700 dark:text-green-400' : 'text-red-700 dark:text-red-300') : 'text-cs-text-2'}`}>
            {delta ?? '—'}
          </span>
          <button
            ref={deductionToggle}
            type="button"
            role="switch"
            aria-label="Investment interest deduction"
            aria-checked={displayEnabled}
            onClick={() => changePendingDeduction(!displayEnabled)}
            disabled={savingDeduction}
            className={`relative shrink-0 h-6 w-11 rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cs-text disabled:opacity-50 ${displayEnabled ? 'bg-cs-brand' : 'bg-cs-border-strong '}`}
          >
            <span className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform ${displayEnabled ? 'translate-x-5' : 'translate-x-0'}`} />
          </button>
          {pendingDeductionChanged && (
            <>
              <button
                type="button"
                onClick={applyDeduction}
                disabled={savingDeduction || !currentPreview?.result}
                className="rounded bg-rose-700 px-2.5 py-1 font-medium text-white hover:bg-rose-800 disabled:opacity-60"
              >
                {savingDeduction ? '…' : 'Apply'}
              </button>
              <button
                type="button"
                onClick={() => { changePendingDeduction(null); deductionToggle.current?.focus() }}
                disabled={savingDeduction}
                aria-label="Cancel deduction change"
                className="min-h-8 px-1 text-cs-muted hover:text-cs-text-2 disabled:opacity-50"
              >
                Cancel
              </button>
            </>
          )}
        </div>
        {pendingDeductionChanged && !currentPreview && <p role="status" className="mt-1 text-cs-text-2">Calculating deduction preview…</p>}
        {pendingDeductionChanged && currentPreview && !currentPreview.result && (
          <p role="alert" className="mt-1 text-red-700 dark:text-red-300">
            <span>Could not preview the deduction.</span>{' '}
            <button type="button" className="min-h-8 underline" onClick={() => { setDeductionRetry(value => value + 1); deductionToggle.current?.focus() }}>Retry preview</button>
          </p>
        )}
        {pendingDeductionChanged && deductionSaveFailed && (
          <p role="alert" className="mt-1 text-red-700 dark:text-red-300">Could not save the deduction. Try applying it again.</p>
        )}
        {breakdowns?.interest.booked != null && (
          <p className="mt-1 text-cs-muted">Interest booked on statements {fmt$(breakdowns.interest.booked)}</p>
        )}
        {savedDeduction && !pendingDeductionChanged && (
          <p className="mt-1 text-xs text-cs-text-2">
            {appliedLabel}{' '}
            <a href="/settings" className="underline hover:text-cs-text">
              Customize years
            </a>
          </p>
        )}
      </div>
    )
  })()

  return (
    <div className="campus-dashboard space-y-5 sm:space-y-6">
      <h1 className="sr-only">Dashboard</h1>
      {importSaved && (carryover === '' || carryover === 'saved') && <p ref={statusRef} tabIndex={-1} role="status" data-carryover-status className="text-sm text-cs-text">Your import is saved. Here’s your position.</p>}
      {carryover === 'partial' && <p ref={statusRef} tabIndex={-1} role="status" data-carryover-status className="text-sm text-cs-text">New records from your preview were saved. Existing records were preserved; re-import to review any corrections.</p>}
      {carryover === 'review' && <p ref={statusRef} tabIndex={-1} role="status" data-carryover-status className="text-sm text-cs-text">Your existing records were preserved. Your preview contains corrections that were not saved automatically. <Link to="/import" className="underline">Review those changes in Import</Link>.</p>}
      {carryover === 'matched' && <p ref={statusRef} tabIndex={-1} role="status" data-carryover-status className="text-sm text-cs-text">Your preview already matches your saved records. Here’s your position.</p>}
      {carryover === 'expired' && <p role="status" className="text-sm text-cs-text">Your preview expired after 30 minutes. <Link to="/import" className="underline">Import the files again</Link> to review and save them.</p>}
      {carryover === 'failed' && (carryoverRecoverable
        ? <CarryoverRecovery onRecovered={onCarryoverRecovered} onDiscarded={() => { setCarryoverRecoverable(false); setCarryover('') }} />
        : <p role="alert" className="text-sm text-cs-text">We couldn’t save your preview automatically. <Link to="/import" className="underline">Import your files again</Link> to review and save it.</p>)}
      <p aria-live="polite" aria-atomic="true" className="sr-only">
        {cv && grantHoldings && <>
          {fmtFullDate(cardDate)}. {totalValue === null ? `${fmtNum(cv.total_shares)} vested shares. Stock value needs a share price.` : `Stock value ${fmt$(totalValue)}.`}
          {datedExit?.liquidation_net_cash != null && ` Estimated exit cash ${fmt$(datedExit.liquidation_net_cash)}.`}
          {!!datedExit?.liquidation_shortfall && ` Additional cash needed to settle ${fmt$(datedExit.liquidation_shortfall)}.`}
        </>}
      </p>
      {headline}
      {cv && cv.current_price === null && grantHoldings && grantHoldings.length > 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-amber-300 bg-amber-50 px-4 py-3 dark:border-amber-800 dark:bg-amber-950/30">
          <p className="min-w-0 flex-1 text-sm text-amber-900 dark:text-amber-200">Price not entered for this date. Add a share price to value your shares and project your exit.</p>
          {!readOnly && (!config?.epic_mode && cardDate.startsWith(today.slice(0, 4)) ? <button type="button" onClick={openPriceEditor} className="rounded-lg bg-cs-brand px-3 py-2 text-xs font-semibold text-white hover:bg-cs-brand-hover">Add a price</button> : <Link to="/prices" className="rounded-lg bg-cs-brand px-3 py-2 text-xs font-semibold text-white hover:bg-cs-brand-hover">Add a price</Link>)}
        </div>
      )}
      {cardDate === today && hasPrice && stalePrice && <StalePriceBanner key={today.slice(0, 4)} priceYear={today.slice(0, 4)} latest={stalePrice} readOnly={readOnly} onAddPrice={!config?.epic_mode ? openPriceEditor : undefined} />}
      {!readOnly && !config?.epic_mode && priceEditorActive && <details ref={priceEditor} className="scroll-mt-24 rounded-xl border border-cs-border p-4"><DisclosureSummary className="cursor-pointer text-sm font-semibold text-cs-brand">Update the announced price</DisclosureSummary><div className="mt-3"><AnnouncedPrice onSaved={() => { reloadPrices(); reloadEvents(); reloadDash(); reloadCharts(); reloadTaxSettings() }} /></div></details>}
      {/* Date selector for card values */}
      <div className="campus-wayfinder rounded-2xl border border-cs-border bg-cs-surface px-3 py-2.5 shadow-card sm:flex sm:items-center sm:gap-3 sm:px-4">
        <div className="flex min-w-0 items-center gap-2">
          <label htmlFor="dashboard-date" className="shrink-0 text-xs font-medium text-cs-muted">As of</label>
          <DateInput
            id="dashboard-date"
            value={cardDate}
            max={maxDate}
            onChange={e => { if (e.target.value) { setDateMode('custom'); setCustomCardDate(e.target.value) } }}
            className="h-8 w-36 max-w-full rounded border border-cs-border-strong bg-cs-surface px-2 text-xs text-cs-text"
          />
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-1.5 sm:mt-0">
          <span className="shrink-0 text-xs text-cs-muted">Jump to:</span>
          {([
            { label: 'Today', mode: 'today' as const },
            { label: 'Last event', mode: 'last-event' as const, title: 'Jump to your last event, excluding tentative price estimates' },
          ]).map(({ label, mode, title }) => (
            <button
              key={label}
              onClick={() => setDateMode(mode)}
              title={title}
              className={`min-h-11 rounded px-2 py-1 text-xs font-medium transition-colors ${
                dateMode === mode
                  ? 'bg-cs-brand text-white'
                  : 'bg-cs-raised text-cs-text-2 hover:bg-stone-200 dark:hover:bg-stone-700 '
              }`}
            >
              {label}
            </button>
          ))}
          <button
            onClick={downloadReport}
            disabled={downloading}
            title="Download holdings report as Excel"
            className="ml-auto min-h-11 px-2 text-xs text-cs-muted hover:text-cs-text-2 disabled:opacity-50"
          >
            {downloading ? '…' : 'Export'}
          </button>
        </div>
      </div>

      {!snapshot && <div role={dashError ? 'alert' : 'status'} className="text-sm text-cs-muted">
        {dashError ? <>Could not load totals for {fmtFullDate(cardDate)}. <button type="button" onClick={reloadDash} className="underline">Retry</button></> : 'Loading totals…'}
      </div>}

      {importSaved && !readOnly && <OwnerPositionTour />}
      {cv && <section aria-labelledby="dashboard-position" className="space-y-3">
        <h2 id="dashboard-position" className="text-xl font-semibold text-cs-text">Your position</h2>
        <div aria-live="polite" aria-atomic="true">
          <ShareCards cv={cv} cardDate={cardDate} grantHoldings={grantHoldings}
            totalValue={totalValue} headingAs="h3" showValue={false} hideNextEvent openBreakdowns={openBreakdowns} toggleBreakdown={toggleBreakdown} />
        </div>

        {(cv.total_income !== 0 || cv.total_cap_gains !== 0 || cv.cash_received !== 0 || cv.total_tax_paid !== 0 || cv.total_loan_principal !== 0 || cv.total_interest !== 0 || deductionControl) && <div className="relative rounded-xl border border-cs-border bg-cs-surface">
          <details open={earningsOpen} onToggle={event => setEarningsOpen(event.currentTarget.open)}>
            <DisclosureSummary className="cursor-pointer px-4 pt-3 pb-11 text-sm font-semibold text-cs-text sm:py-3 sm:pr-48">Earnings and borrowing costs</DisclosureSummary>
            <div className="space-y-3 px-4 pb-4">
              <EarningsCards cv={cv} breakdowns={breakdowns}
                openBreakdowns={openBreakdowns} toggleBreakdown={toggleBreakdown} />
              <CostCards cv={cv} activeLoans={activeLoans} breakdowns={breakdowns}
                hasInterestDeduction={hasInterestDeduction}
                openBreakdowns={openBreakdowns} toggleBreakdown={toggleBreakdown} />

              {deductionControl}
            </div>
          </details>
          <Link to="/comp-calculator" className="absolute top-9 left-4 inline-flex min-h-9 items-center rounded-md text-sm font-semibold text-cs-brand underline dark:text-rose-300 sm:top-0 sm:right-4 sm:left-auto sm:min-h-11">
            See total compensation <span className="ml-1" aria-hidden="true">→</span>
          </Link>
        </div>}

        {snapshot?.summary_sentences?.length ? <details key={`${vid ?? 0}-${importSaved}`} open={importSaved} className="rounded-xl border border-cs-border bg-cs-surface">
          <DisclosureSummary className="cursor-pointer px-4 py-3 text-sm font-semibold text-cs-text">In plain words</DisclosureSummary>
          <ul className="space-y-2 px-4 pb-4 text-sm leading-relaxed text-cs-text-2">{snapshot.summary_sentences.map(s => <li key={s}>{s}</li>)}</ul>
        </details> : null}
        <EquityTerms terms={['basis', 'loan', 'tax', 'exit', 'price']} />
      </section>}

      {hasExitSection && <section aria-labelledby="dashboard-exit" className="space-y-3">
        <h2 id="dashboard-exit" className="text-xl font-semibold text-cs-text">If you leave</h2>
        {!showExitFigure && <p role="status" className="text-sm text-cs-muted">Estimated exit cash is unavailable for this date.</p>}
        <div id="exit-details" aria-live="polite" aria-atomic="true" className="scroll-mt-28 divide-y divide-cs-border rounded-xl border border-cs-border bg-cs-surface">
          <details onToggle={event => setExitSectionOpen(event.currentTarget.open)}>
            <DisclosureSummary className="cursor-pointer px-4 py-3 text-sm font-semibold text-cs-text">Exit breakdown and earlier cash</DisclosureSummary>
            <div className="space-y-3 px-4 pb-4">
              {exitPreview === 'loading' ? (
                <p className="text-xs text-cs-muted">Calculating…</p>
              ) : exitPreview && exitPreview.date === cardDate ? (
                <>
                  <div className="grid grid-cols-1 gap-3 min-[360px]:grid-cols-2 md:grid-cols-4">
                    <button
                      onClick={() => setExitBreakdownOpen(o => !o)}
                      aria-expanded={exitBreakdownOpen}
                      className={cardClass('md', '@container min-[360px]:col-span-2 text-left transition hover:-translate-y-0.5 hover:shadow-pop')}
                    >
                      <div className="flex items-center justify-between">
                        <IconTile tone="emerald" className="h-8 w-8 rounded-lg">
                          <IconTrendUp className="h-4 w-4" />
                        </IconTile>
                        <span className={`text-cs-muted transition-transform ${exitBreakdownOpen ? 'rotate-180' : ''}`} aria-hidden="true">
                          <svg viewBox="0 0 24 24" fill="none" className="h-3.5 w-3.5"><path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" /></svg>
                        </span>
                      </div>
                      <p className="mt-2.5 text-xs font-medium text-cs-text-2">Cash from exit plus earlier activity</p>
                      <p className="mt-0.5 text-xl font-bold tabular-nums text-cs-text"><StatFigure value={fmt$(exitPreview.net_cash)} /></p>
                      <p className="mt-1 text-xs text-cs-muted">Includes prior sales and modeled deduction savings</p>
                    </button>
                    <Card label="Gross Proceeds" value={fmt$(exitPreview.gross_vested + exitPreview.unvested_cost_proceeds)} variant="gains" explanation="gross_proceeds" subtitle="Liquidated shares × price" />
                    <Card label="Loans Paid Off" value={fmt$(exitPreview.outstanding_principal + exitPreview.outstanding_accrued_interest + (exitPreview.outstanding_projected_loans ?? 0) + (exitPreview.projected_payoffs_before_exit ?? 0))} variant="loans" explanation="debt_settlement" subtitle="Principal + accrued interest" />
                    <Card label="Est. Divest Tax" value={fmt$(exitPreview.liquidation_tax)} variant="tax" explanation="divest_tax" subtitle="Capital gains on liquidation" />
                  </div>
                  {exitBreakdownOpen && <>
                    <p className="text-xs text-cs-muted">Settlement interest includes {taxSettings?.exit_payoff_lag_days ?? 0} extra days after exit. Tax rates and lot selection use your saved settings; the price {cv?.price_is_estimate ? 'is tentative' : 'uses the applicable saved record'}.</p>
                    <ExitBreakdownCard s={exitPreview} />
                  </>}
                </>
              ) : (
                <p className="text-xs text-cs-muted">Exit estimate unavailable for this date</p>
              )}
            </div>
          </details>
          <ExitDateComparison date={cardDate} invitationId={vid} />
        </div>
      </section>}

      {events && <StockJourney events={events} asOf={cardDate} />}
      {!readOnly && cardDate === today && snapshot && <ReminderOffer event={events?.find(e => e.date > today && (e.event_type === 'Vesting' || e.event_type === 'Loan Payoff')) ?? null} />}

      {(charts || chartsError) && <section aria-labelledby="dashboard-trends" className="space-y-3">
        <h2 id="dashboard-trends" className="text-xl font-semibold text-cs-text">Stock over time</h2>
        {chartsError && <p role="alert" className="text-sm text-cs-muted">Could not load charts. <button type="button" onClick={reloadCharts} className="underline">Retry charts</button></p>}
        {charts && <DashboardCharts
          events={events} prices={prices} dash={charts} c={c}
          range={range} setRange={setRange}
          rangeInterest={rangeInterest} setRangeInterest={setRangeInterest}
          rangeLoan={rangeLoan} setRangeLoan={setRangeLoan}
          maxDate={maxDate} hasFuturePrices={hasFuturePrices} />}
      </section>}
      {!headline && recordLinks}
      {!readOnly && snapshot && <div className="flex flex-wrap gap-3 text-sm font-semibold text-cs-brand dark:text-rose-300">
        <Link to="/retirement" className="min-h-11 rounded-lg border border-cs-border-strong px-3 py-2">Will it fund retirement? →</Link>
      </div>}

      {!readOnly && <TipCarousel onApply={() => { reloadDash(); reloadCharts(); reloadEvents(); reloadTaxSettings() }} />}
    </div>
  )
}
