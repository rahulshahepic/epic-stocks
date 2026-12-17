import { DateInput } from '../../scaffold/components/ui/DateInput.tsx'
import { useEffect, useMemo, useRef, useState } from 'react'
import EurekaFileGuide from '../components/EurekaFileGuide.tsx'
import StockFiles from '../components/StockFiles.tsx'
import { Link, useNavigate } from 'react-router-dom'
import MeasurementChoice from '../../scaffold/components/MeasurementChoice.tsx'
import { resetMeasurement, measurementEvent } from '../../scaffold/onboarding.ts'
import { publicUsage } from '../productUsage.ts'
import type { PriceEntry } from '../../api.ts'
import { trialAnalyze, stashTrialPayload, pingSaveIntent, mintTrialLineage, readTrialLineage, type TrialAnalyzeResponse } from '../trialImport.ts'
import type { TimelineEvent } from '../../api.ts'
import FindingList, { ImportBlockerFeedback, ReportFindingsButton } from '../components/FindingList.tsx'
import { ReportableError, ReportProblemLink } from '../../scaffold/components/ReportProblem.tsx'
import StalePriceNotice from '../components/StalePriceNotice.tsx'
import { StatCard } from '../components/StatCard.tsx'
import { ChartBox, IncomeCapGainsChart, PriceChart, SharesChart } from '../components/charts.tsx'
import { useChartColors, type DateRange } from '../components/chartAxes.ts'
import { useToday } from '../dateUtils.ts'
import { fmt$, fmtFullDate, fmtNum, fmtPrice, sharePriceBasis, stockValueLabel } from '../format.ts'
import { useAppContext } from '../../scaffold/contexts/AppContext.tsx'
import DisclaimerNotice from '../../scaffold/components/DisclaimerNotice.tsx'
import UnofficialBadge from '../../scaffold/components/UnofficialBadge.tsx'
import { Card, HeroCard, Eyebrow, IconTile } from '../../scaffold/components/ui/Card.tsx'
import {
  Sparkline, IconBell, IconMountainFlag, IconPieChart, IconCompass, IconDocument,
  IconChatSpark,
} from '../../scaffold/components/ui/icons.tsx'
import { useConfig } from '../../scaffold/hooks/useConfig.ts'
import { vestedBy } from '../vesting.ts'
import { lastTimelineDate } from './Dashboard.math.ts'
import { platform } from '../../platform/index.ts'
import { bindCarryoverAccount, discardTrialPreview, hasTrialPayload, markCarryoverFailed, pendingCarryoverAccount, saveTrialDraft } from '../trialImport.ts'
import { api, isLoggedIn } from '../../api.ts'

type Stage = 'upload' | 'analyzing' | 'preview'
type Tab = 'dashboard' | 'events'

const EVENT_COLORS: Record<string, string> = {
  'Exercise': 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300',
  'Down payment exchange': 'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-300',
  'Vesting': 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300',
  'Share Price': 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
  'Loan Payoff': 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300',
}

/**
 * Connecting an assistant, which needs an account because it is an account it
 * connects to. Listed first: it is the one thing here that nobody expects to
 * find, and the numbers on screen are exactly what it would be answering from.
 * Only shown when the deployment has AI connections switched on.
 */
const AI_CONNECTION = {
  icon: <IconChatSpark />, tone: 'brand' as const, title: 'Ask ChatGPT or Claude about it',
  body: 'Connect your assistant and ask it directly — "what vests before December?", "how much would I clear after tax?" — with these figures instead of a guess. It can keep your salary and retirement numbers up to date too.',
}

/** What the preview deliberately withholds, and why it needs an account. */
const LOCKED = [
  {
    icon: <IconBell />, tone: 'amber' as const, title: 'Notifications',
    body: 'Push or email before each vesting date and loan payoff — the things that are easy to miss.',
  },
  {
    icon: <IconMountainFlag />, tone: 'emerald' as const, title: 'Retirement simulator',
    body: '100,000 paths over real 1928–2023 market history, using this position plus your other assets.',
  },
  {
    icon: <IconPieChart />, tone: 'violet' as const, title: 'Total comp calculator',
    body: 'Turn the stock-loan program into one number you can hold against a salary offer.',
  },
  {
    icon: <IconCompass />, tone: 'sky' as const, title: 'Sales you have already made',
    body: 'This preview counts every share you were granted — it cannot subtract ones you have sold, so a position with past sales reads high here. An account records sales, their tax, and which shares cover which loan.',
  },
  {
    icon: <IconDocument />, tone: 'slate' as const, title: 'Your own tax rates',
    body: 'This preview assumes default rates. An account uses yours, and keeps your history as prices change.',
  },
]

interface AsOfValues {
  price: number
  priceBasis?: PriceEntry
  shares: number
  unvestedShares: number
  income: number
  capGains: number
  vestedValue: number
  unvestedValue: number
  value: number
  costBasis: number
  loanBalance: number
  netWorth: number
  estTax: number
  nextEvent: TimelineEvent | null
}

/**
 * The position as of a date, from data held in memory.
 *
 * Shares are valued the way the signed-in dashboard values them: vested shares
 * at the current price, unvested shares at what they cost. Valuing only the
 * vested half while still subtracting every loan understates a real position by
 * the entire unvested book — enough to report a negative net worth to someone
 * whose position is well in the black.
 *
 * The dashboard folds in sales, early loan payments and per-user tax rates too.
 * A preview is a freshly read pair of documents and has none of those, so this
 * is that same walk with the branches that need an account left out.
 */
function valuesAsOf(r: TrialAnalyzeResponse, asOf: string): AsOfValues {
  let last: TimelineEvent | null = null
  for (const e of r.timeline) {
    if (e.date <= asOf) last = e
    else break
  }
  const nextEvent = r.timeline.find(e => e.date > asOf) ?? null
  const priceBasis = r.prices.filter(price => price.effective_date <= asOf)
    .reduce<PriceEntry | undefined>((latest, price) =>
      !latest || price.effective_date >= latest.effective_date ? price : latest, undefined)
  const price = priceBasis?.price ?? 0
  const year = parseInt(asOf.slice(0, 4), 10)

  let shares = 0
  let unvestedShares = 0
  let vestedValue = 0
  let unvestedValue = 0
  let costBasis = 0
  for (const g of r.grants) {
    const vested = vestedBy(g, asOf)
    const unvested = g.shares - vested
    // dp_shares is negative where shares were handed over as a down payment.
    const held = Math.max(0, vested + (g.dp_shares ?? 0))
    shares += held
    unvestedShares += unvested
    vestedValue += held * price
    unvestedValue += unvested * g.price
    costBasis += g.shares * g.price
  }

  const refinanced = new Set(
    r.loans.map(l => l.refinances_loan_id).filter((id): id is number => id != null)
  )
  const loanBalance = r.loans
    .filter(l => l.loan_year <= year && !refinanced.has(l.id))
    .reduce((sum, l) => sum + l.amount, 0)

  const incomeRate = r.tax_defaults.federal_income_rate + r.tax_defaults.state_income_rate
  const estTax =
    r.loans.filter(l => l.loan_type === 'Tax' && l.loan_year <= year)
      .reduce((sum, l) => sum + l.amount, 0)
      + r.timeline.filter(e => e.event_type === 'Vesting' && e.date <= asOf && e.income > 0)
        .reduce((sum, e) => sum + e.income * incomeRate, 0)

  const value = vestedValue + unvestedValue
  return {
    price,
    priceBasis,
    shares,
    unvestedShares,
    income: last?.cum_income ?? 0,
    capGains: last?.cum_cap_gains ?? 0,
    vestedValue,
    unvestedValue,
    value,
    costBasis,
    loanBalance,
    netWorth: value - loanBalance,
    estTax,
    nextEvent,
  }
}

function UploadStage({ csv, pdf, setCsv, setPdf, busy, error, onRun, allowAssistant }: {
  csv: File | null; pdf: File | null
  setCsv: (f: File | null) => void; setPdf: (f: File | null) => void
  busy: boolean; error: string; onRun: () => void; allowAssistant?: boolean
}) {
  return (
    <Card className="text-left">
      <Eyebrow className="mb-2">No account needed</Eyebrow>
      <EurekaFileGuide allowAssistant={allowAssistant} />

      <div className="mt-4 space-y-3">
        <StockFiles csv={csv} pdf={pdf} disabled={busy} onFiles={({workbook, statement}) => { if (workbook) setCsv(workbook); if (statement) setPdf(statement) }} />
        <details><summary className="cursor-pointer py-2 text-xs text-cs-text-2">Choose or replace files separately</summary>
          <div>
            <label htmlFor="trial-csv" className="text-xs font-medium text-cs-text-2">
              Data for Stock Workbook (.csv or .xlsx)
            </label>
            <input
              id="trial-csv" type="file" accept=".csv,text/csv,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" disabled={busy}
              onChange={e => setCsv(e.target.files?.[0] ?? null)}
              className="mt-1 block w-full text-xs text-cs-muted file:mr-3 file:rounded-md file:border-0 file:bg-rose-50 file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-cs-brand hover:file:bg-rose-100 disabled:opacity-50 dark:file:bg-rose-900/40 dark:file:text-rose-300"
            />
          </div>
          <div>
            <label htmlFor="trial-pdf" className="text-xs font-medium text-cs-text-2">
              Stock Loan Statement (.pdf)
            </label>
            <input
              id="trial-pdf" type="file" accept=".pdf,application/pdf" disabled={busy}
              onChange={e => setPdf(e.target.files?.[0] ?? null)}
              className="mt-1 block w-full text-xs text-cs-muted file:mr-3 file:rounded-md file:border-0 file:bg-rose-50 file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-cs-brand hover:file:bg-rose-100 disabled:opacity-50 dark:file:bg-rose-900/40 dark:file:text-rose-300"
            />
          </div>
        </details>
        <button
          type="button" onClick={onRun} disabled={(!csv && !pdf) || busy}
          className="w-full rounded-xl bg-cs-brand px-4 py-3 text-sm font-semibold text-white shadow-card hover:bg-cs-brand-hover disabled:opacity-40"
        >
          {busy ? 'Reading your files…' : 'See my numbers'}
        </button>
      </div>

      <MeasurementChoice preview />
      {error && (
        <div className="mt-3 rounded-md bg-red-50 p-3 dark:bg-red-900/30">
          <ReportableError message={error} source="import" documents={[csv, pdf]} workflow="Read files in the pre-sign-in preview" />
        </div>
      )}

      <p className="mt-3 text-[11px] leading-relaxed text-cs-muted">
        Files are sent to the server to be read, then discarded. The preview stays
        in this tab until you close or refresh it. Choosing Save & sign up keeps
        the draft on this device for sign-in. Anonymous daily usage counts are optional.
      </p>
    </Card>
  )
}

function AsOfControl({ asOf, setAsOf, lastEventDate }: {
  asOf: string; setAsOf: (d: string) => void; lastEventDate: string
}) {
  const today = useToday()
  const pill = 'rounded-full px-2.5 py-1 text-xs font-semibold transition-colors'
  return (
    <div className="flex flex-wrap items-center gap-2">
      <label htmlFor="trial-as-of" className="text-xs font-medium text-cs-text-2">As of</label>
      <DateInput
        id="trial-as-of" value={asOf}
        onChange={e => e.target.value && setAsOf(e.target.value)}
        className="h-7 rounded-md border border-cs-border-strong bg-cs-surface px-2 text-xs text-cs-text"
      />
      <button
        type="button" onClick={() => setAsOf(today)} aria-pressed={asOf === today}
        className={`${pill} ${asOf === today ? 'bg-cs-brand text-white' : 'bg-cs-raised text-cs-text-2 hover:bg-cs-border'}`}
      >
        Today
      </button>
      <button
        type="button" onClick={() => setAsOf(lastEventDate)} aria-pressed={asOf === lastEventDate}
        className={`${pill} ${asOf === lastEventDate ? 'bg-cs-brand text-white' : 'bg-cs-raised text-cs-text-2 hover:bg-cs-border'}`}
      >
        Last event
      </button>
    </div>
  )
}

function DashboardTab({ result, asOf, hasLoanStatement }: { result: TrialAnalyzeResponse; asOf: string; hasLoanStatement: boolean }) {
  const c = useChartColors()
  const today = useToday()
  // The preview shows every chart whole. Per-chart range pickers are a second
  // date control next to the as-of one, which is exactly the clutter a first
  // look does not need — an account gets those.
  const range: DateRange = { mode: 'all', start: '', end: '' }
  const v = useMemo(() => valuesAsOf(result, asOf), [result, asOf])
  const priced = v.price > 0
  const hasFuturePrices = result.prices.some(p => p.effective_date > today)

  return (
    <div className="space-y-4">
      <HeroCard watermark={<Sparkline className="h-24 w-40" color="#fff" />}>
        <Eyebrow className="text-white">{priced ? stockValueLabel : 'Vested shares'} · as of {fmtFullDate(asOf)}</Eyebrow>
        <p className="mt-1 text-3xl font-extrabold tabular-nums tracking-tight sm:text-4xl">
          {priced ? fmt$(v.value) : fmtNum(v.shares)}
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 text-sm text-white">
          <span><span className="font-semibold">{fmtNum(v.shares)}</span> vested shares</span>
          <span className="hidden h-1 w-1 rounded-full bg-white/60 sm:inline-block" />
          <span><span className="font-semibold">{fmtNum(v.unvestedShares)}</span> unvested</span>
          <span className="hidden h-1 w-1 rounded-full bg-white/60 sm:inline-block" />
          <span><span className="font-semibold">{priced ? `${fmtPrice(v.price)} / share` : 'Price unavailable'}</span></span>
        </div>
        <p className="mt-1 text-sm text-white">
          {priced && <>{sharePriceBasis(v.priceBasis?.effective_date, v.priceBasis?.is_estimate)} · </>}
          {hasLoanStatement ? `${fmt$(v.loanBalance)} listed loan principal` : 'Loans: not uploaded'}
        </p>
        <p className="mt-3 text-xs text-white">This preview cannot subtract shares you have sold. Vested shares and stock value may be overstated.</p>
      </HeroCard>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        <StatCard variant="price" label="Share price" value={priced ? fmtPrice(v.price) : 'Unavailable'} />
        <StatCard variant="shares" label="Vested shares" value={fmtNum(v.shares)}
          subvalue={priced ? fmt$(v.vestedValue) : undefined} />
        <StatCard variant="unvested" label="Unvested shares" value={fmtNum(v.unvestedShares)}
          subvalue={fmt$(v.unvestedValue)} subtitle="At cost basis" />
        {hasLoanStatement && priced && <StatCard variant="value" label="Stock value less listed loan principal" value={fmt$(v.netWorth)}
          subtitle="Before unrecorded interest and exit taxes" />}
        <StatCard variant="costbasis" label="Cost basis" value={fmt$(v.costBasis)}
          subtitle="All grants, vested or not" />
        <StatCard variant="income" label="Income to date" value={priced ? fmt$(v.income) : 'Unavailable'} />
        <StatCard variant="gains" label="Capital gains" value={priced ? fmt$(v.capGains) : 'Unavailable'} />
        <StatCard variant="loans" label="Loan balance" value={hasLoanStatement ? fmt$(v.loanBalance) : 'Not uploaded'} />
        <StatCard
          variant="tax" label="Est. tax so far" value={priced ? fmt$(v.estTax) : 'Unavailable'}
          subtitle="At default rates — an account uses yours"
        />
      </div>

      {v.nextEvent && (
        <Card className="flex items-center gap-3">
          <IconTile tone="sky"><IconCompass /></IconTile>
          <div className="min-w-0">
            <p className="text-xs font-medium uppercase tracking-wide text-cs-text-2">Next up</p>
            <p className="text-sm font-semibold text-cs-text">
              {v.nextEvent.event_type} on {fmtFullDate(v.nextEvent.date)}
              {v.nextEvent.vested_shares
                ? ` — ${fmtNum(v.nextEvent.vested_shares)} shares vest`
                : ''}
            </p>
          </div>
        </Card>
      )}

      <ChartBox title="Shares over time">
        <SharesChart events={result.timeline} c={c} range={range} hasFuturePrices={hasFuturePrices} />
      </ChartBox>
      <ChartBox title="Income & capital gains">
        <IncomeCapGainsChart events={result.timeline} c={c} range={range} hasFuturePrices={hasFuturePrices} />
      </ChartBox>
      <ChartBox title="Share price">
        <PriceChart prices={result.prices} c={c} range={range} hasFuturePrices={hasFuturePrices} />
      </ChartBox>
    </div>
  )
}

function EventsTab({ result, asOf }: { result: TrialAnalyzeResponse; asOf: string }) {
  const future = result.timeline.filter(e => e.date > asOf).length
  return (
    <Card pad="none">
      <div className="flex flex-wrap items-baseline justify-between gap-2 px-4 pt-4 sm:px-5 sm:pt-5">
        <h2 className="text-sm font-semibold text-cs-text">
          {result.timeline.length} computed events
        </h2>
        {future > 0 && (
          <p className="text-xs text-cs-muted">
            {future} after {fmtFullDate(asOf)} — shown dimmed
          </p>
        )}
      </div>
      <div className="overflow-x-auto p-4 sm:p-5">
        <table className="w-full min-w-[620px] text-left text-xs">
          <thead>
            <tr className="text-cs-muted">
              <th className="pb-2 pr-3 font-medium">Date</th>
              <th className="pb-2 pr-3 font-medium">Event</th>
              <th className="pb-2 pr-3 font-medium">Grant</th>
              <th className="pb-2 pr-3 text-right font-medium">Shares</th>
              <th className="pb-2 pr-3 text-right font-medium">Price</th>
              <th className="pb-2 pr-3 text-right font-medium">Cum. shares</th>
              <th className="pb-2 pr-3 text-right font-medium">Cum. income</th>
              <th className="pb-2 text-right font-medium">Cum. gains</th>
            </tr>
          </thead>
          <tbody>
            {result.timeline.map((e, i) => (
              <tr key={i} className={`border-t border-cs-border ${e.date > asOf ? 'opacity-50' : ''}`}>
                <td className="whitespace-nowrap py-1.5 pr-3 text-cs-text-2">{fmtFullDate(e.date)}</td>
                <td className="py-1.5 pr-3">
                  <span className={`whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-medium ${EVENT_COLORS[e.event_type] ?? 'bg-cs-raised text-cs-text-2'}`}>
                    {e.event_type}
                  </span>
                </td>
                <td className="py-1.5 pr-3 whitespace-nowrap text-cs-text-2">
                  {e.grant_year ? `${e.grant_year} ${e.grant_type ?? ''}`.trim() : '—'}
                </td>
                <td className="py-1.5 pr-3 text-right tabular-nums text-cs-text-2">
                  {e.vested_shares != null ? fmtNum(e.vested_shares) : '—'}
                </td>
                <td className="py-1.5 pr-3 text-right tabular-nums text-cs-text-2">{fmtPrice(e.share_price)}</td>
                <td className="py-1.5 pr-3 text-right tabular-nums text-cs-text">{fmtNum(e.cum_shares)}</td>
                <td className="py-1.5 pr-3 text-right tabular-nums text-cs-text">{fmt$(e.cum_income)}</td>
                <td className="py-1.5 text-right tabular-nums text-cs-text">{fmt$(e.cum_cap_gains)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  )
}

function WhyAnAccount({ onSave, saving, aiConnections }: {
  onSave: () => void
  saving: boolean
  aiConnections: boolean
}) {
  const reasons = aiConnections ? [AI_CONNECTION, ...LOCKED] : LOCKED
  return (
    <Card>
      <Eyebrow className="mb-1">Keep this</Eyebrow>
      <p className="text-sm text-cs-text-2">
        Everything above was computed in this tab and is gone when you close it.
        An account keeps it, and adds the parts a one-off read can't do:
      </p>
      <div className="mt-4 space-y-2.5">
        {reasons.map(f => (
          <div key={f.title} className="flex items-center gap-3">
            <IconTile tone={f.tone}>{f.icon}</IconTile>
            <div className="min-w-0">
              <p className="text-sm font-semibold text-cs-text">{f.title}</p>
              <p className="text-xs leading-snug text-cs-text-2">{f.body}</p>
            </div>
          </div>
        ))}
      </div>
      <button
        type="button" onClick={onSave} disabled={saving}
        className="mt-4 w-full rounded-xl bg-cs-brand px-4 py-3 text-sm font-semibold text-white shadow-card hover:bg-cs-brand-hover disabled:opacity-50"
      >
        {saving ? 'One moment…' : 'Save my numbers — sign up'}
      </button>
      <p className="mt-2 text-center text-[11px] text-cs-muted">
        Signing in carries these numbers straight into your account — no second upload.
      </p>
    </Card>
  )
}

export default function Try() {
  const navigate = useNavigate()
  const { appName } = useAppContext()
  const config = useConfig()
  const today = useToday()
  const [csv, setCsv] = useState<File | null>(null)
  const [pdf, setPdf] = useState<File | null>(null)
  const [stage, setStage] = useState<Stage>('upload')
  const [result, setResult] = useState<TrialAnalyzeResponse | null>(null)
  const [tab, setTab] = useState<Tab>('dashboard')
  const [asOf, setAsOf] = useState(today)
  const [error, setError] = useState('')
  const [failedWorkflow, setFailedWorkflow] = useState('')
  const [saving, setSaving] = useState(false)
  const [repricing, setRepricing] = useState(false)
  const [pricedAt, setPricedAt] = useState<number | null>(null)
  const countedLoad = useRef(false)
  const restoredRef = useRef(false)
  const lineageRef = useRef<string | null>(null)
  useEffect(() => {
    if (countedLoad.current) return
    countedLoad.current = true
    publicUsage('preview_load')
  }, [])
  useEffect(() => {
    let active = true
    void (async () => {
      if (!await hasTrialPayload()) return
      // A stash bound to an account is that account's private work: it
      // is restored here only for the same established account. Bound
      // to someone else — or bound while the current account cannot be
      // established — it stays untouched and unrestored.
      const pending = await pendingCarryoverAccount()
      if (pending) {
        let accountId: string | null = null
        try { accountId = String((await api.getMe()).id) } catch { /* identity unestablished */ }
        if (!accountId || accountId !== pending) return
      }
      const raw = await platform.storage.get('trial_preview')
      if (!raw || !active) return
      try { const cached = JSON.parse(raw) as TrialAnalyzeResponse; if (cached.draft && cached.timeline) { restoredRef.current = true; lineageRef.current = await readTrialLineage(); setResult(cached); setStage('preview') } } catch { /* damaged local draft */ }
    })()
    return () => { active = false }
  }, [])
  useEffect(() => { if (stage === 'preview' && result) void measurementEvent('preview_viewed', result.measurementSequence) }, [stage, result])

  async function run(currentPrice?: number) {
    setStage('analyzing')
    setError('')
    try {
      const r = await trialAnalyze(csv, pdf, currentPrice)
      restoredRef.current = false
      lineageRef.current = mintTrialLineage()
      setResult(r)
      setTab('dashboard')
      setAsOf(today)
      setStage('preview')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not read those files')
      setStage('upload')
    }
  }

  /** Re-read the same files with today's price folded in as a price point. */
  async function applyCurrentPrice(price: number) {
    setRepricing(true)
    setError('')
    try {
      if (!csv && !pdf) throw new Error('Choose New files to change this saved preview’s price. Your existing preview is still available to save.')
      const r = await trialAnalyze(csv, pdf, price)
      setResult(r)
      setPricedAt(price)
    } catch (e) {
      setFailedWorkflow(`Preview with current price override: ${price}`)
      setError(e instanceof Error ? e.message : 'Could not apply that price')
    } finally {
      setRepricing(false)
    }
  }

  async function startOver() {
    restoredRef.current = false
    lineageRef.current = null
    await discardTrialPreview()
    void resetMeasurement()
    setCsv(null)
    setPdf(null)
    setResult(null)
    setError('')
    setPricedAt(null)
    setStage('upload')
  }

  async function saveAndSignUp() {
    if (!result) return
    publicUsage('preview_save_clicked')
    setSaving(true)
    setError('')
    let attemptBound = false
    try {
      await measurementEvent('save_intent', result.measurementSequence)
      pingSaveIntent()
      // The binding a restored preview already carries is its owner's
      // claim on it. Read it before anything is stashed or written: a
      // session that changed accounts in another tab must not be able
      // to rebind or submit the previous owner's draft.
      const priorBinding = await pendingCarryoverAccount()
      if (isLoggedIn()) {
        // Establish the account and bind this attempt to it BEFORE any
        // write. If the account cannot be established, the save is not
        // attempted at all — an unverified identity never gets a write.
        const me = await api.getMe().catch(() => { throw new Error('We could not verify your account just now. Your preview is still here; try saving again in a moment.') })
        if (priorBinding && priorBinding !== String(me.id)) {
          throw new Error('This preview belongs to a different account. It is still saved on this device for that account; sign in with it to save the preview.')
        }
        // Keep the durable copy until the save lands: stash first, and
        // saveTrialDraft clears the stash only on success, so a failed
        // save leaves this exact draft recoverable instead of losing it.
        await stashTrialPayload(result.draft, lineageRef.current ?? undefined)
        await bindCarryoverAccount(String(me.id))
        attemptBound = true
        await saveTrialDraft(result.draft, String(me.id))
        navigate('/')
      } else {
        await stashTrialPayload(result.draft, lineageRef.current ?? undefined)
        // The detour must not strip the owner's claim: stashTrialPayload
        // preserves the binding and stamps when the payload is the same
        // draft, fresh or restored, and the line below re-asserts the
        // binding for a restored preview regardless.
        if (restoredRef.current && priorBinding) await bindCarryoverAccount(priorBinding)
        await platform.storage.set('trial_preview', JSON.stringify(result))
        navigate('/login')
      }
    } catch (e) {
      setSaving(false)
      publicUsage('preview_save_failed')
      setFailedWorkflow('Save the pre-sign-in import preview')
      setError(e instanceof Error ? e.message : 'Could not save your preview. Your preview is still here; retry or import from your account.')
      if (attemptBound) {
        // The attempt was bound to this account before the write; stamp
        // it failed so it is never replayed silently. This does not
        // depend on the session still looking alive here: a 401 will
        // already have expired the hint, and the failure is a fact
        // about the attempt, not about the current session. The
        // dashboard offers its owner the explicit retry/discard choice.
        await markCarryoverFailed()
        await platform.storage.set('trial_carryover_result', 'failed')
      }
    }
  }

  // ── Upload: a plain, focused page of its own ───────────────────────────────
  if (stage !== 'preview' || !result) {
    return (
      <div className="flex min-h-screen flex-col items-center bg-cs-base px-4 py-10">
        <div className="w-full max-w-sm">
          <div className="text-center">
            <Link to="/demo" className="mb-3 block text-sm font-semibold text-cs-text underline">Explore with fictional data →</Link>
            <h1 className="text-2xl font-extrabold tracking-tight text-cs-text">
              Try <span className="text-cs-brand">{appName}</span> with your own files
            </h1>
            <UnofficialBadge className="mt-2" />
            <p className="mx-auto mt-2 max-w-[26rem] text-sm leading-relaxed text-cs-text-2">
              No sign-up, no email. Upload your Eureka files
              and get your dashboard and full vesting timeline in this tab.
            </p>
          </div>

          <DisclaimerNotice className="mt-6" />

          <div className="mt-6">
            <UploadStage
              csv={csv} pdf={pdf}
              setCsv={file => { setCsv(file); setError('') }}
              setPdf={file => { setPdf(file); setError('') }}
              allowAssistant={!!config?.ai_connections && !config?.epic_mode}
              busy={stage === 'analyzing'} error={error} onRun={run}
            />
          </div>

          <p className="mt-4 text-center text-xs text-cs-text-2">
            Already have an account?{' '}
            <Link
              to="/login"
              className="font-medium text-cs-brand underline decoration-cs-brand/40 underline-offset-2 hover:text-cs-brand-hover"
            >
              Sign in
            </Link>
            .
          </p>

          <p className="mt-2 text-center text-xs text-cs-text-2">
            Something look wrong?{' '}
            <ReportProblemLink className="font-medium text-cs-brand hover:text-cs-brand-hover" />
          </p>
        </div>
      </div>
    )
  }

  // ── Preview: the app itself, on data that only exists in this tab ──────────
  const lastEventDate = lastTimelineDate(result.timeline)
  const errors = result.findings.filter(f => f.severity === 'error').length
  const tabClass = (active: boolean) =>
    `rounded-full px-3.5 py-1.5 text-sm font-semibold transition-colors ${
      active ? 'bg-cs-brand text-white' : 'bg-cs-raised text-cs-text-2 hover:bg-cs-border'}`

  return (
    <div className="min-h-screen bg-cs-base">
      <header className="sticky top-0 z-20 border-b border-cs-border bg-cs-surface/95 backdrop-blur">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-base font-extrabold tracking-tight text-cs-brand">{appName}</span>
            <UnofficialBadge />
          </div>
          <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
            Preview · nothing saved
          </span>
          <div className="ml-auto flex items-center gap-2">
            <button
              type="button" onClick={startOver}
              className="rounded-lg px-2.5 py-1.5 text-xs font-medium text-cs-text-2 hover:bg-cs-raised"
            >
              New files
            </button>
            <button
              type="button" onClick={saveAndSignUp} disabled={saving}
              className="rounded-lg bg-cs-brand px-3 py-1.5 text-xs font-semibold text-white hover:bg-cs-brand-hover disabled:opacity-50"
            >
              {saving ? 'One moment…' : 'Save & sign up'}
            </button>
          </div>
        </div>
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-2 px-4 pb-3">
          <nav className="flex gap-2" aria-label="Preview sections">
            <button type="button" onClick={() => setTab('dashboard')}
              aria-pressed={tab === 'dashboard'} className={tabClass(tab === 'dashboard')}>
              Dashboard
            </button>
            <button type="button" onClick={() => setTab('events')}
              aria-pressed={tab === 'events'} className={tabClass(tab === 'events')}>
              Events
            </button>
          </nav>
          <AsOfControl asOf={asOf} setAsOf={setAsOf} lastEventDate={lastEventDate} />
        </div>
      </header>

      <main className="mx-auto max-w-5xl space-y-4 px-4 py-5">
        {error && (
          <div className="rounded-md bg-red-50 p-3 dark:bg-red-900/30">
            <ReportableError message={error} source="import" documents={[csv, pdf]} workflow={failedWorkflow} />
          </div>
        )}
        {(!csv || !pdf) && (
          <Card>
            <p className="text-sm text-cs-text-2">
              {!csv
                ? 'Partial preview: no stock workbook was uploaded. Grant and share details need checking.'
                : 'No loan statement uploaded. If you have loans, this preview may understate debt. If you have none, no statement is needed.'}
            </p>
          </Card>
        )}
        {(result.blocked || errors > 0) && (
          <Card>
            <p className={`text-xs font-medium ${result.blocked ? 'text-red-600 dark:text-red-400' : 'text-amber-700 dark:text-amber-400'}`}>
              {result.blocked
                ? 'Epic Stocks couldn’t verify the totals in your document. The preview may be incomplete.'
                : `${errors} figure(s) do not agree between your two files.`}
            </p>
            {result.blocked && (
              <ImportBlockerFeedback findings={result.findings} blocked documents={[csv, pdf]}
                workflow={pricedAt == null ? 'Read files in the pre-sign-in preview' : `Preview using current price override: ${pricedAt}`} />
            )}
            <FindingList findings={result.findings} />
            <p className="mt-3 text-xs text-cs-muted">
              You can also sign up and use the Import page to try repairing the mismatch with
              your AI assistant.
            </p>
            {!result.blocked && (
              <p className="mt-2">
                <ReportFindingsButton findings={result.findings} documents={[csv, pdf]}
                  workflow={pricedAt == null ? 'Read files in the pre-sign-in preview' : `Preview using current price override: ${pricedAt}`} />
              </p>
            )}
          </Card>
        )}

        {result.price_is_stale && pricedAt == null && result.prices.length > 0 && (
          <StalePriceNotice
            latestPrice={result.prices[result.prices.length - 1].price}
            latestDate={result.prices[result.prices.length - 1].effective_date}
            onApply={applyCurrentPrice}
            busy={repricing}
          />
        )}
        {pricedAt != null && (
          <p className="text-xs text-cs-muted">
            Added {fmtPrice(pricedAt)} as this year’s announced price, effective January 1.
          </p>
        )}

        {tab === 'dashboard'
          ? <DashboardTab result={result} asOf={asOf} hasLoanStatement={!!pdf} />
          : <EventsTab result={result} asOf={asOf} />}

        <WhyAnAccount
          onSave={saveAndSignUp}
          saving={saving}
          aiConnections={!!config?.ai_connections}
        />

        <DisclaimerNotice />

        <p className="text-center text-xs text-cs-text-2">
          Already have an account?{' '}
          <Link
            to="/login"
            className="font-medium text-cs-brand underline decoration-cs-brand/40 underline-offset-2 hover:text-cs-brand-hover"
          >
            Sign in
          </Link>
          .
        </p>

        {/* The preview is a whole app's worth of numbers computed from someone's
            own files, with no account behind it. If it gets them wrong, this is
            the only way they can say so. */}
        <p className="pb-4 text-center text-xs text-cs-text-2">
          Numbers look wrong?{' '}
          <ReportProblemLink className="font-medium text-cs-brand hover:text-cs-brand-hover" />
        </p>
      </main>
    </div>
  )
}
