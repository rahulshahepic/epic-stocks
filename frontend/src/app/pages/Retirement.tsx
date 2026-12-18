import { accountUsage } from '../productUsage.ts'
import { DisclosureButton, DisclosureSummary } from '../../scaffold/components/ui/Disclosure.tsx'
import { DateInput } from '../../scaffold/components/ui/DateInput.tsx'
import { finishPlanningSave, type PlanningSave } from '../hooks/planningSave.ts'
import { SectionNavigation } from '../../scaffold/components/SectionNavigation.tsx'
import PlanningNavigation from '../components/PlanningNavigation.tsx'
import { Link, useLocation, useSearchParams } from 'react-router-dom'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import financialTerms from '../../../../backend/app/financial_terms.json'
import EquityTerms from '../components/EquityTerms.tsx'

function moneyParamsValid(params: object) {
  return [
    [['epicExit', 'taxableAdditional', 'additionalBasis', 'traditional', 'roth'], financialTerms.limits.portfolio_millions],
    [['defaultSpend', 'minSpend', 'healthInsurance', 'spouseWorkIncome'], financialTerms.limits.spending_thousands],
  ].every(([keys, limit]) => (keys as string[]).every(key => {
    const value = (params as Record<string, unknown>)[key]
    return value === undefined || (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number(limit))
  }))
}
import {
  Area,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ComposedChart,
  Line,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { api, type ExitPreview, type ExpenseFundingPlan } from '../../api.ts'
import { useDark } from '../../scaffold/hooks/useDark.ts'
import { useViewing } from '../../scaffold/contexts/viewing.ts'
import { useMe, updateMeCache } from '../../scaffold/hooks/useMe.ts'
import { Card, HeroCard, IconTile, Eyebrow, type TileTone } from '../../scaffold/components/ui/Card.tsx'
import { IconCompass, IconTrendUp } from '../../scaffold/components/ui/icons.tsx'
import campusWatercolor from '../../assets/campus-watercolor.webp'
import { addCalendarYears, localToday, useToday } from '../dateUtils.ts'
import { suggestedRetirementDate } from '../retirementDate.ts'
import {
  computeFanPercentiles,
  computeRiskOfRuinTable,
  computeSpousePayrollTax,
  DEFAULT_PARAMS,
  finalPercentiles,
  fraFromBirthDate,
  HISTORICAL_RETURNS,
  histogram,
  migrateLoadedParams,
  projectedSpend,
  resolveScenarioShifts,
  RETIREMENT_ACCESS_AGE,
  SCENARIO_LABELS,
  simulate,
  SPEND_RAMP_FLOOR,
  SS_EARNINGS_EXEMPT_BEFORE_FRA,
  SS_WAGE_BASE_REAL,
  ssAdjustment,
  type FanPercentiles,
  type GlidePoint,
  type RiskOfRuinTable,
  type Scenario,
  type PlannedEvent,
  type SimParams,
  type SimResult,
} from './Retirement.math.ts'
import { fmt$M, fmtPct, fmtFullDate, sharePriceBasis } from '../format.ts'
import LifeEventsPlanner from './LifeEventsPlanner.tsx'
import PurchaseResults from './PurchaseResults.tsx'
import BeforeRetirement from './BeforeRetirement.tsx'

const SCENARIO_ORDER: Scenario[] = ['historical', 'moderate', 'cautious', 'custom']
// .year is yyyymm — extract just the calendar year for display.
const HISTORY_FIRST_YEAR = Math.floor(HISTORICAL_RETURNS[0].year / 100)
const HISTORY_LAST_YEAR = Math.floor(HISTORICAL_RETURNS[HISTORICAL_RETURNS.length - 1].year / 100)

// Input is in $M. Renders dynamically across the full range so a $80K p10 reads
// "$80K" rather than "$0.08M" — every label on this page goes through here.

interface ChartColors {
  grid: string
  axis: string
  tooltipBg: string
  tooltipText: string
  median: string
  start: string
  good: string
  bad: string
  band: [string, string, string]
}

function useChartColors(): ChartColors {
  const dark = useDark()
  return dark
    ? {
      grid: '#252220',
      axis: '#A8998F',
      tooltipBg: '#1C1917',
      tooltipText: '#F2EDE8',
      median: '#fde68a',
      start: '#fbbf24',
      good: '#34d399',
      bad: '#f87171',
      band: ['#1e3a8a', '#2563eb', '#60a5fa'],
    }
    : {
      grid: '#EAE7E3',
      axis: '#6B5F58',
      tooltipBg: '#ffffff',
      tooltipText: '#1A1411',
      median: '#b45309',
      start: '#d97706',
      good: '#059669',
      bad: '#dc2626',
      band: ['#bfdbfe', '#60a5fa', '#1d4ed8'],
    }
}

function StatCard({
  label,
  value,
  sub,
  variant,
}: {
  label: string
  value: string
  sub?: string
  variant?: 'good' | 'bad' | 'neutral'
}) {
  const tone: TileTone = variant === 'good' ? 'emerald' : variant === 'bad' ? 'brand' : 'slate'
  return (
    <Card pad="md">
      <IconTile tone={tone} className="h-8 w-8 rounded-lg">
        <IconTrendUp className="h-4 w-4" />
      </IconTile>
      <p className="mt-2.5 text-xs font-semibold uppercase tracking-wider text-cs-text-2">
        {label}
      </p>
      <p className="mt-0.5 text-xl font-bold tabular-nums text-cs-text">{value}</p>
      {sub && <p className="mt-1 text-xs leading-tight text-cs-text-2">{sub}</p>}
    </Card>
  )
}

// Info popover for the min-spend control. Shows a worked-examples table so
// the user can see exactly what spending the sim will use at different
// portfolio levels, given their actual default/min/starting numbers.
function SpendRampInfo({
  defaultSpend,
  minSpend,
  startingTotal,
}: {
  defaultSpend: number
  minSpend: number
  startingTotal: number // $M
}) {
  const floorPct = Math.round(SPEND_RAMP_FLOOR * 100)
  const ratios = [1.0, 0.9, 0.75, 0.6, 0.5, 0.4]
  const rows = ratios.map(r => ({
    ratio: r,
    portfolio: startingTotal * r,
    spend: projectedSpend(r, defaultSpend, minSpend),
  }))
  const flat = defaultSpend > 0 && minSpend >= defaultSpend
  return (
    <>
      <p className="mb-1">
        Most people spend less when their savings shrink — fewer vacations, skip the renovation, eat out less. This models that. When your portfolio is at <strong>100%+</strong> of where you started, you spend the <strong>default</strong>. Once it drops to <strong>{floorPct}%</strong>, you're at the <strong>floor</strong>. It scales smoothly in between.
      </p>
      <p className="mb-1">
        The bigger the gap between your default and floor, the more flexibility you're telling the simulator you have.
      </p>
      {startingTotal > 0 && defaultSpend > 0 && (
        <table className="my-2 w-full border-collapse text-[11px]">
          <thead>
            <tr className="border-b border-cs-border-strong">
              <th className="py-1 text-left font-semibold">If your wealth is</th>
              <th className="py-1 text-right font-semibold">% of start</th>
              <th className="py-1 text-right font-semibold">You'd spend</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.ratio} className="border-b border-cs-border/50">
                <td className="py-0.5">{fmt$M(r.portfolio)}</td>
                <td className="py-0.5 text-right">{Math.round(r.ratio * 100)}%</td>
                <td className="py-0.5 text-right tabular-nums">${Math.round(r.spend)}K</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p>
        Want to assume you'd never cut back? Set the floor equal to your default — spending then stays flat no matter what the markets do.
        {flat && <span className="ml-1 italic">(That's what you've set right now.)</span>}
      </p>
    </>
  )
}

function InfoButton({ open, onToggle, label }: { open: boolean; onToggle: () => void; label: string }) {
  return (
    <button
      type="button"
      onClick={e => {
        // Stop the click from bubbling to the surrounding <label>, which would
        // refocus the associated input.
        e.stopPropagation()
        onToggle()
      }}
      aria-label={`Show ${label} explanation`}
      aria-expanded={open}
      className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full border border-cs-border-strong text-[9px] font-bold leading-none text-cs-muted hover:bg-cs-raised hover:text-cs-text-2 "
    >
      ?
    </button>
  )
}

interface NumInputProps {
  label: string
  value: number
  onChange: (n: number) => void
  step?: number
  min?: number
  max?: number
  suffix?: string
  hint?: string
  info?: ReactNode
}
function NumInput({ label, value, onChange, step, min, max, suffix, hint, info }: NumInputProps) {
  // While the field has focus its own text drives it, so leading zeros (e.g.
  // "025") survive rather than being collapsed by parseFloat into the same
  // numeric prop, which React's controlled input would refuse to redraw. The
  // rest of the time the prop drives, so a value changed elsewhere shows up
  // without an effect copying it across.
  const [text, setText] = useState('')
  const [focused, setFocused] = useState(false)
  const [infoOpen, setInfoOpen] = useState(false)
  const [moneyError, setMoneyError] = useState('')
  const inputId = useId()
  const scale = suffix === '$M' ? 1_000_000 : suffix === '$K/yr' ? 1000 : 1
  const money = scale !== 1
  const ceiling = scale === 1_000_000 ? financialTerms.limits.portfolio_millions * scale : financialTerms.limits.spending_thousands * scale
  const asText = (n: number) => (Number.isFinite(n) ? String(Number((n * scale).toFixed(2))) : money ? '' : '0')
  const shown = focused || moneyError ? text : asText(value)
  const dollars = Number(shown).toLocaleString('en-US', {style: 'currency', currency: 'USD', minimumFractionDigits: 0, maximumFractionDigits: 2})
  const invalidMoney = moneyError || (money && (!Number.isFinite(value) || value < 0 || value * scale > ceiling) ? 'This saved dollar amount is outside the supported range. Correct it before simulating.' : '')

  // Note: the InfoButton lives OUTSIDE the <label> so testing-library doesn't
  // associate it with the input via label-contains-control matching (that
  // would make getByLabelText return the button instead of the input).
  return (
    <div className="flex flex-col gap-1" data-money-pending={!!invalidMoney || undefined}>
      <div className="flex items-center gap-1">
        <label htmlFor={inputId} className="text-[11px] font-medium text-cs-text-2">
          {label}
          {suffix && <span className="ml-1 text-cs-muted">({money ? scale === 1000 ? '$/year' : '$' : suffix})</span>}
        </label>
        {info && <InfoButton open={infoOpen} onToggle={() => setInfoOpen(o => !o)} label={label} />}
      </div>
      <input
        id={inputId}
        type="number"
        step={money ? 'any' : step ?? 'any'}
        min={min == null ? undefined : min * scale}
        max={money ? ceiling : max}
        value={shown}
        aria-invalid={!!invalidMoney}
        aria-describedby={money ? `${inputId}-money` : undefined}
        onFocus={() => { setText(shown); setFocused(true) }}
        onChange={e => {
          setText(e.target.value)
          const v = parseFloat(e.target.value)
          if (money && (!Number.isFinite(v) || v < 0 || v > ceiling)) {
            setMoneyError(`Enter a dollar amount between $0 and ${ceiling.toLocaleString('en-US', {style: 'currency', currency: 'USD', maximumFractionDigits: 0})}.`)
            return
          }
          setMoneyError('')
          onChange(Number.isFinite(v) ? v / scale : 0)
        }}
        onBlur={() => setFocused(false)}
        className="rounded border border-cs-border-strong bg-cs-surface px-2 py-1 text-sm tabular-nums text-cs-text focus:border-rose-400 focus:outline-none "
      />
      {money && <span id={`${inputId}-money`} role={invalidMoney ? 'alert' : undefined} className={`text-xs ${invalidMoney ? 'text-red-700 dark:text-red-300' : 'text-cs-text-2'}`}>{invalidMoney || `= ${dollars}${scale === 1000 ? ' per year' : ''} · enter dollars`}</span>}
      {hint && <span className="text-xs text-cs-text-2">{hint}</span>}
      {info && infoOpen && (
        <div className="rounded border border-amber-200 bg-amber-50 px-2 py-1.5 text-xs leading-snug text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100">
          {info}
        </div>
      )}
    </div>
  )
}

interface SliderInputProps {
  label: string
  value: number
  onChange: (n: number) => void
  min: number
  max: number
  step?: number
  suffix?: string
  hint?: string
  formatValue?: (n: number) => string
}
function SliderInput({ label, value, onChange, min, max, step = 1, suffix, hint, formatValue }: SliderInputProps) {
  return (
    <label className="flex flex-col gap-1">
      <span className="flex items-baseline justify-between gap-2 text-[11px] font-medium text-cs-text-2">
        <span>
          {label}
          {suffix && <span className="ml-1 text-cs-muted">({suffix})</span>}
        </span>
        <span className="tabular-nums text-cs-text">
          {formatValue ? formatValue(value) : value}
        </span>
      </span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={e => onChange(parseFloat(e.target.value))}
        className="h-2 w-full cursor-pointer appearance-none rounded-lg bg-cs-raised accent-rose-600 "
      />
      {hint && <span className="text-xs text-cs-text-2">{hint}</span>}
    </label>
  )
}

interface FanRow {
  year: number
  age: number
  base: number
  b1: number
  b2: number
  b3: number
  b4: number
  b5: number
  b6: number
  p50: number
  pct: FanPercentiles
}

function buildFanData(rows: FanPercentiles[]): FanRow[] {
  return rows.map(p => ({
    year: p.year,
    age: p.age,
    base: p.p5,
    b1: p.p10 - p.p5,
    b2: p.p25 - p.p10,
    b3: p.p50 - p.p25,
    b4: p.p75 - p.p50,
    b5: p.p90 - p.p75,
    b6: p.p95 - p.p90,
    p50: p.p50,
    pct: p,
  }))
}

/** One "best 5% … worst 5%" line of the fan tooltip. */
function FanRowLine({ k, v }: { k: string; v: number }) {
  return (
    <div className="flex justify-between gap-4 tabular-nums">
      <span className="text-cs-muted">{k}</span>
      <span>{fmt$M(v)}</span>
    </div>
  )
}

function FanTooltip({
  active,
  payload,
  c,
}: {
  active?: boolean
  payload?: Array<{ payload: FanRow }>
  c: ChartColors
}) {
  if (!active || !payload?.length) return null
  const row = payload[0].payload
  return (
    <div
      className="rounded-md border px-2.5 py-2 text-[11px] shadow-md"
      style={{ background: c.tooltipBg, color: c.tooltipText, borderColor: c.grid }}
    >
      <p className="mb-1 font-semibold tabular-nums">Age {row.age} (year {row.year})</p>
      <FanRowLine k="best 5%" v={row.pct.p95} />
      <FanRowLine k="best 10%" v={row.pct.p90} />
      <FanRowLine k="best 25%" v={row.pct.p75} />
      <FanRowLine k="typical" v={row.pct.p50} />
      <FanRowLine k="worst 25%" v={row.pct.p25} />
      <FanRowLine k="worst 10%" v={row.pct.p10} />
      <FanRowLine k="worst 5%" v={row.pct.p5} />
    </div>
  )
}

function HistogramTooltip({
  active,
  payload,
  c,
}: {
  active?: boolean
  payload?: Array<{ payload: { x0: number; x1: number; count: number; aboveStart: boolean } }>
  c: ChartColors
}) {
  if (!active || !payload?.length) return null
  const b = payload[0].payload
  return (
    <div
      className="rounded-md border px-2.5 py-1.5 text-[11px] shadow-md"
      style={{ background: c.tooltipBg, color: c.tooltipText, borderColor: c.grid }}
    >
      <p className="font-semibold">{fmt$M(b.x0, 1)} – {fmt$M(b.x1, 1)}</p>
      <p className="tabular-nums">{b.count.toLocaleString()} retirements ended in this range ({b.aboveStart ? 'above' : 'below'} starting wealth)</p>
    </div>
  )
}

function ageFromDOB(dob: string | null | undefined, asOf: string = localToday()): number | null {
  if (!dob) return null
  const a = new Date(dob)
  const b = new Date(asOf)
  if (isNaN(a.getTime()) || isNaN(b.getTime())) return null
  let years = b.getUTCFullYear() - a.getUTCFullYear()
  const m = b.getUTCMonth() - a.getUTCMonth()
  if (m < 0 || (m === 0 && b.getUTCDate() < a.getUTCDate())) years--
  return years
}

// A submitted expense can still be saving after the user leaves Planning.
let retirementSaveQueue = Promise.resolve()

const ASSUMPTION_SECTIONS = [
  { hash: '#who', label: 'Who & when', description: 'Set your birth date and when you plan to retire.' },
  { hash: '#money', label: 'Your money', description: 'Review Epic exit cash and your other savings.' },
  { hash: '#spending', label: 'Spending', description: 'Set your annual spending target.' },
  { hash: '#advanced', label: 'Advanced assumptions', description: 'Edit account types, allocation, Social Security, health and market assumptions.' },
] as const

const ADVANCED_ASSUMPTIONS = [
  { hash: '#advanced', panel: '#money', label: 'Accounts & allocation' },
  { hash: '#advanced-timing', panel: '#timing', label: 'Timing & spouse' },
  { hash: '#advanced-spending', panel: '#spending', label: 'Spending & health' },
  { hash: '#advanced-social-security', panel: '#social-security', label: 'Social Security' },
  { hash: '#advanced-market', panel: '#market', label: 'Market' },
] as const

export default function Retirement() {
  const { viewing } = useViewing()
  return <RetirementAccount key={viewing?.invitationId ?? 'me'} />
}

function RetirementAccount() {
  const { viewing } = useViewing()
  const c = useChartColors()
  const today = useToday()
  const me = useMe()
  const [retirementDate, setRetirementDate] = useState<string>(() => suggestedRetirementDate(today))
  const dateChosen = useRef(false)
  const [retirementEdited, setRetirementEdited] = useState(false)
  const autoRan = useRef(false)
  const workerRef = useRef<Worker | null>(null)
  const comparisonWorker = useRef<Worker | null>(null)
  const comparisonRequest = useRef<AbortController | null>(null)
  const inputsRef = useRef<HTMLDivElement>(null)
  const pendingPlanningSave = useRef<PlanningSave | null>(null)
  const pendingDOBSave = useRef<PlanningSave | null>(null)
  const [dobSaveError, setDOBSaveError] = useState('')
  const editVersion = useRef(0)
  const [editInputs, setEditInputs] = useState(true)
  const [exitPreviewLoading, setExitPreviewLoading] = useState(false)
  const [paramsLoaded, setParamsLoaded] = useState(false)
  // Distinct from `!paramsLoaded`: a failed load must not read as "still
  // loading" forever. The autosave below refuses to write until the saved
  // params have been read, so proceeding with defaults after a failure would
  // overwrite them — but leaving the page inert with no message and no retry
  // just moves the damage to the user.
  const [paramsError, setParamsError] = useState(false)
  const [paramsReloadNonce, setParamsReloadNonce] = useState(0)
  const [exitMode, setExitMode] = useState<'auto' | 'manual'>('auto')
  const [legacyExitDate, setLegacyExitDate] = useState<string | null>(null)
  const legacyExitHeld = legacyExitDate === retirementDate
  const [exitQuote, setExitQuote] = useState<ExitPreview | null>(null)
  const [exitError, setExitError] = useState('')
  const [emptyEquity, setEmptyEquity] = useState(false)
  const [missingPrice, setMissingPrice] = useState(false)
  const [exitRetry, setExitRetry] = useState(0)
  const { pathname, search, hash } = useLocation()
  const advancedSection = ADVANCED_ASSUMPTIONS.find(section => section.hash === hash)
  const advancedView = !!advancedSection
  const assumptionSection = ASSUMPTION_SECTIONS.find(section => section.hash === (advancedView ? '#advanced' : hash)) ?? ASSUMPTION_SECTIONS[0]
  const assumptionPanel = advancedSection?.panel ?? assumptionSection.hash
  const defaultSpendOverriddenRef = useRef(false)
  const minSpendOverriddenRef = useRef(false)
  const paramsLoadedRef = useRef(false)
  const [params, setParams] = useState<SimParams>(() => ({ ...DEFAULT_PARAMS }))
  const [running, setRunning] = useState(false)
  const [completedRun, setCompletedRun] = useState<{
    result: SimResult
    params: SimParams
    retirementDate: string
    spouseDOB: string | null
    seed: number
    exitMode: 'auto' | 'manual'
    legacyExitHeld: boolean
    exitQuote: ExitPreview | null
  } | null>(null)
  const [scenarioDate, setScenarioDate] = useState('')
  const [appreciationPct, setAppreciationPct] = useState('')
  const [dateComparison, setDateComparison] = useState<{
    base: NonNullable<typeof completedRun>
    date: string
    result?: SimResult
    appreciation?: number
    quote?: ExitPreview
    exit?: number
    error?: string
  } | null>(null)
  const [runError, setRunError] = useState('')
  const [searchParams, setSearchParams] = useSearchParams()
  const showExpenses = searchParams.get('view') === 'expenses'
  const expenseRetirementDate = (dateChosen.current || retirementEdited) && retirementDate ? retirementDate : undefined
  function setPlanningView(expenses: boolean) {
    const next = new URLSearchParams(searchParams)
    if (expenses) next.set('view', 'expenses')
    else next.delete('view')
    setSearchParams(next)
  }
  const resultHeading = useRef<HTMLDivElement>(null)
  const [lifeEventComparison, setLifeEventComparison] = useState<{ baseline: SimResult; withEvents: SimResult } | null>(null)
  const result = completedRun?.result ?? null
  const resultEndAge = completedRun?.params.endAge
  const resultDollarYear = completedRun?.retirementDate.slice(0, 4)
  const runTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [explainerOpen, setExplainerOpen] = useState(false)
  const [sigmaOpen, setSigmaOpen] = useState(false)
  const [hasRun, setHasRun] = useState(false)
  const [ownerDOB, setOwnerDOB] = useState<string | null>(null)
  const [ownerName, setOwnerName] = useState<string | null>(null)
  const [savingDOB, setSavingDOB] = useState(false)
  const dobSaveController = useRef<AbortController | null>(null)
  const [spouseDOB, setSpouseDOB] = useState<string | null>(null)
  const resultsStale = completedRun != null && (
    completedRun.retirementDate !== retirementDate ||
    completedRun.spouseDOB !== spouseDOB ||
    completedRun.exitMode !== exitMode ||
    JSON.stringify(completedRun.params) !== JSON.stringify(params)
  )
  const expenseSaveRequest = useRef(0)
  const fundingVersion = useRef(0)
  const [fundingPlans, setFundingPlans] = useState<Record<string, ExpenseFundingPlan>>({})
  const [expenseSaveStatus, setExpenseSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const [expenseSaveError, setExpenseSaveError] = useState('')
  const [saveRetry, setSaveRetry] = useState(0)
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const [saveError, setSaveError] = useState('')
  const saveRequestRef = useRef(0)
  const [showRuinTable, setShowRuinTable] = useState(false)

  const vid = viewing?.invitationId
  useEffect(() => () => dobSaveController.current?.abort(), [vid])

  // Resolve who's DOB we're showing. When viewing, fetch the owner's profile;
  // otherwise use the cached /me data.
  useEffect(() => {
    if (vid) {
      api.getSharedProfile(vid)
        .then(p => {
          setOwnerDOB(p.date_of_birth)
          setOwnerName(p.name)
        })
        .catch(() => {})
    } else if (me) {
      setOwnerDOB(me.date_of_birth ?? null)
      setOwnerName(me.name)
    }
  }, [vid, me])

  // Load saved sim params (owner's, viewer-readonly when sharing). Run once
  // per (vid) change so a manually-edited param isn't snapped back later.
  useEffect(() => {
    paramsLoadedRef.current = false
    setParamsLoaded(false)
    setParamsError(false)
    setCompletedRun(null)
    setLifeEventComparison(null)
    setHasRun(false)
    setRunning(false)
    autoRan.current = false
    dateChosen.current = false
    setRetirementEdited(false)
    setEditInputs(true)
    workerRef.current?.terminate()
    workerRef.current = null
    if (runTimer.current) clearTimeout(runTimer.current)
    const fetcher = vid ? api.getSharedRetirementParams(vid) : retirementSaveQueue.then(() => api.getRetirementParams())
    fetcher
      .then(result => {
        const { params: saved } = result
        setFundingPlans(result.funding_plans ?? {})
        if (saved && typeof saved === 'object') {
          const rawSaved = saved as Record<string, unknown>
          const savedDate = rawSaved.retirementDate
          const savedSpouseDOB = rawSaved.spouseDOB
          const migrated = migrateLoadedParams(rawSaved)
          // Strip non-SimParams sidecar fields before merging.
          delete (migrated as Record<string, unknown>).retirementDate
          delete (migrated as Record<string, unknown>).epicExitMode
          delete (migrated as Record<string, unknown>).spouseDOB
          setParams(prev => ({ ...prev, ...migrated }))
          if (typeof savedDate === 'string' && savedDate) {
            dateChosen.current = true
            setRetirementDate(savedDate)
          } else if ('epicExit' in rawSaved && !('epicExitMode' in rawSaved)) {
            dateChosen.current = true
            setRetirementDate(today)
          }
          if (typeof savedSpouseDOB === 'string') {
            setSpouseDOB(savedSpouseDOB || null)
          }
          // Treat saved values as user choices: don't auto-overwrite them.
          setExitMode(rawSaved.epicExitMode === 'manual' ? 'manual' : 'auto')
          setLegacyExitDate(!('epicExitMode' in rawSaved) && 'epicExit' in rawSaved
            ? (typeof savedDate === 'string' && savedDate ? savedDate : today) : null)
          if ('defaultSpend' in rawSaved) defaultSpendOverriddenRef.current = true
          if ('minSpend' in rawSaved) minSpendOverriddenRef.current = true
        }
        paramsLoadedRef.current = true
        setParamsLoaded(true)
      })
      .catch(() => {
        paramsLoadedRef.current = false
        setParamsLoaded(false)
        setParamsError(true)
      })
  }, [vid, paramsReloadNonce, today])

  useEffect(() => {
    if (paramsLoaded && !dateChosen.current) setRetirementDate(suggestedRetirementDate(today, ownerDOB))
  }, [paramsLoaded, today, ownerDOB])

  // Push the age-at-retirement-date into params as the simulation start age.
  // The exit-preview seeds wealth as of `retirementDate`, so the horizon must
  // also start there — otherwise the simulation grants free pre-retirement
  // compounding on top of an already-projected balance.
  useEffect(() => {
    if (!paramsLoaded) return
    const age = ageFromDOB(ownerDOB, retirementDate)
    if (ownerDOB && age != null && age > 0) {
      const fra = fraFromBirthDate(ownerDOB)
      setParams(prev => (prev.currentAge === age && prev.fra === fra ? prev : { ...prev, currentAge: age, fra }))
    }
  }, [ownerDOB, retirementDate, paramsLoaded])

  // Mirror of currentAge for the spouse — drives spouse SS start year and the
  // Medicare step-down for health insurance.
  useEffect(() => {
    if (!paramsLoaded || !params.includeSpouse) return
    const age = ageFromDOB(spouseDOB, retirementDate)
    if (spouseDOB && age != null && age > 0) {
      const fra = fraFromBirthDate(spouseDOB)
      setParams(prev => {
        const ageOk = prev.spouseCurrentAge === age
        const fraOk = prev.spouseFra === fra
        return ageOk && fraOk ? prev : { ...prev, spouseCurrentAge: age, spouseFra: fra }
      })
    }
  }, [spouseDOB, retirementDate, params.includeSpouse, paramsLoaded])

  // Pre-fill Epic exit value from previewExit at the chosen retirement date.
  // Uses the shared variant when viewing someone else's account.
  // Only runs after saved params are loaded so we don't fetch (and show the
  // loading indicator) when the user already has a saved epicExit value.
  useEffect(() => {
    if (!paramsLoaded) return
    if (exitMode === 'manual' || legacyExitHeld) { setExitError(''); setExitPreviewLoading(false); return }
    let cancelled = false
    setExitPreviewLoading(true)
    setExitError('')
    setEmptyEquity(false)
    setMissingPrice(false)
    setExitQuote(null)
    const fetcher = vid ? api.getSharedPreviewExit(vid, retirementDate) : api.previewExit(retirementDate)
    fetcher
      .then(async p => {
        if (cancelled) return
        if (!p) {
          const grants = await (vid ? api.getSharedGrants(vid) : api.getGrants())
          if (cancelled) return
          if (grants.length === 0) {
            setEmptyEquity(true)
            setParams(prev => ({ ...prev, epicExit: 0 }))
            return
          }
          const prices = await (vid ? api.getSharedPrices(vid) : api.getPrices())
          if (cancelled) return
          if (!prices.some(price => price.effective_date <= retirementDate)) {
            setMissingPrice(true)
            setParams(prev => ({ ...prev, epicExit: 0 }))
            return
          }
        }
        if (!p || p.date !== retirementDate) throw new Error('No exit projection is available for this date. Retry, or choose a manual exit amount.')
        setExitQuote(p)
        const m = Number((p.net_cash / 1_000_000).toFixed(3))
        setParams(prev => ({ ...prev, epicExit: Math.max(0, m) }))
      })
      .catch((error: unknown) => { if (!cancelled) setExitError(error instanceof Error ? error.message : 'Could not project your exit. Retry or choose a manual amount.') })
      .finally(() => {
        if (!cancelled) setExitPreviewLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [paramsLoaded, retirementDate, vid, exitMode, exitRetry, legacyExitHeld])

  // Pull state tax rates from the user's TaxSettings — federal is bracket-based
  // in the simulator (no user input needed), state is a flat rate from settings.
  // Always synced; the user adjusts state rates in the Taxes section of Settings.
  useEffect(() => {
    const fetcher = vid ? api.getSharedTaxSettings(vid) : api.getTaxSettings()
    fetcher
      .then(ts => {
        // State ordinary income tax uses hard-coded WI brackets in the sim;
        // we only need the LTCG rate from TaxSettings (set this to your
        // post-30%-exclusion effective rate, ~5.36% at the WI top bracket).
        setParams(prev => ({
          ...prev,
          stateLTCGRate: Number.isFinite(ts.state_lt_cg_rate) ? ts.state_lt_cg_rate : 0,
        }))
      })
      .catch(() => {})
  }, [vid])

  // Default spend / min spend auto-derive from total portfolio (3% / 2%).
  // Stops auto-deriving once the user (or saved params) has touched the field.
  useEffect(() => {
    const totalK = (params.epicExit + params.taxableAdditional + params.traditional + params.roth) * 1000
    if (totalK <= 0) return
    const wantDefault = Math.round(totalK * 0.03)
    const wantMin = Math.round(totalK * 0.02)
    setParams(prev => {
      let next = prev
      if (!defaultSpendOverriddenRef.current && prev.defaultSpend !== wantDefault) {
        next = { ...next, defaultSpend: wantDefault }
      }
      if (!minSpendOverriddenRef.current && prev.minSpend !== wantMin) {
        next = { ...next, minSpend: wantMin }
      }
      return next
    })
  }, [params.epicExit, params.taxableAdditional, params.traditional, params.roth])

  const update = useCallback(<K extends keyof SimParams>(key: K, value: SimParams[K]) => {
    editVersion.current++
    if (key !== 'plannedEvents') setRetirementEdited(true)
    setParams(prev => ({ ...prev, [key]: value }))
  }, [])

  const saveDOB = useCallback(async (newDOB: string) => {
    if (vid) return // viewer can't edit owner's DOB
    dobSaveController.current?.abort()
    const controller = new AbortController()
    dobSaveController.current = controller
    setSavingDOB(true)
    try {
      const result = await api.updateProfile({ date_of_birth: newDOB || '' }, controller.signal)
      if (!controller.signal.aborted) {
        setOwnerDOB(result.date_of_birth)
        updateMeCache({ date_of_birth: result.date_of_birth })
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error
    } finally {
      if (dobSaveController.current === controller) setSavingDOB(false)
    }
  }, [vid])

  function saveBirthDate(date: string) {
    let pending: Promise<boolean> | undefined
    function save() {
      if (pending) return pending
      setDOBSaveError('')
      pending = saveDOB(date).then(() => true).catch((error: unknown) => {
        setDOBSaveError(error instanceof Error ? error.message : 'Unable to save date of birth')
        pending = undefined
        return false
      })
      return pending
    }
    pendingDOBSave.current = save
    void save()
  }

  function saveExpenses(events: PlannedEvent[]) {
    if (vid || !paramsLoadedRef.current) return
    const request = ++expenseSaveRequest.current
    const fundingAtSave = fundingVersion.current
    setExpenseSaveStatus('saving')
    setExpenseSaveError('')
    retirementSaveQueue = retirementSaveQueue.then(() => api.savePlannedExpenses(events)).then(result => {
      if (request === expenseSaveRequest.current) {
        if (fundingAtSave === fundingVersion.current) setFundingPlans(result.funding_plans ?? {})
        setExpenseSaveStatus('saved')
      }
    }).catch((err: unknown) => {
      if (request !== expenseSaveRequest.current) return
      setExpenseSaveStatus('error')
      setExpenseSaveError(err instanceof Error ? err.message : 'Unable to save planned expenses')
    })
  }

  useEffect(() => {
    if (vid || !paramsLoadedRef.current || !retirementEdited) return
    const request = ++saveRequestRef.current
    const controller = new AbortController()
    setSaveStatus('saving')
    setSaveError('')
    let pending: Promise<boolean> | undefined
    function save() {
      clearTimeout(timer)
      if (pending) return pending
      const savedParams: Record<string, unknown> = { ...params }
      delete savedParams.plannedEvents
      // Do not persist an outdated exit projection as the new date's amount.
      if (exitMode === 'auto' && !legacyExitHeld && (exitPreviewLoading || exitError)) delete savedParams.epicExit
      const payload = {
        ...savedParams,
        ...(expenseRetirementDate ? { retirementDate: expenseRetirementDate } : {}),
        ...(legacyExitHeld ? {} : { epicExitMode: exitMode }),
        spouseDOB,
      }
      const fundingAtSave = fundingVersion.current
      pending = retirementSaveQueue.then(() => {
        if (!controller.signal.aborted) return api.saveRetirementParams(payload, controller.signal)
      }).then(result => {
        if (!controller.signal.aborted && request === saveRequestRef.current) {
          if (result && fundingAtSave === fundingVersion.current) setFundingPlans(result.funding_plans ?? {})
          setSaveStatus('saved')
          return true
        }
        return false
      }).catch((err: unknown) => {
        if (!controller.signal.aborted && request === saveRequestRef.current) {
          setSaveError(err instanceof Error ? err.message : 'Unable to save retirement inputs')
          setSaveStatus('error')
          pending = undefined
        }
        return false
      })
      retirementSaveQueue = pending.then(() => {})
      return pending
    }
    const timer = setTimeout(save, 500)
    pendingPlanningSave.current = save
    return () => {
      clearTimeout(timer)
      controller.abort()
      pendingPlanningSave.current = null
    }
  }, [params, expenseRetirementDate, retirementEdited, spouseDOB, vid, exitMode, exitPreviewLoading, exitError, legacyExitHeld, saveRetry])

  const totalPortfolio = params.epicExit + params.taxableAdditional + params.traditional + params.roth
  const annualSpending = typeof params.defaultSpend === 'number' && Number.isFinite(params.defaultSpend)
    ? `$${params.defaultSpend.toLocaleString()}K/year spending`
    : 'Spending pending'
  const taxableTotal = params.epicExit + params.taxableAdditional
  const cashPct = Math.max(0, 1 - params.stockPct - params.bondPct)
  const cashTargetRaw = totalPortfolio * cashPct
  const startingCash = Math.min(taxableTotal, cashTargetRaw)
  const cashUnderfunded = cashTargetRaw - startingCash > 0.001
  const allocOver = params.stockPct + params.bondPct > 1
  const ssAdj = ssAdjustment(params.claimAge, params.fra)
  const ssAnnualK = (params.ssMonthly * 12 / 1000) * ssAdj
  const ssStartYear = Math.max(0, params.claimAge - params.currentAge)
  const years = Math.max(1, Math.round(params.endAge - params.currentAge))
  const dobMissing = !ownerDOB
  const ageAtRetirement = ageFromDOB(ownerDOB, retirementDate) ?? params.currentAge
  const bridgeYears = Math.max(0, RETIREMENT_ACCESS_AGE - ageAtRetirement)
  const hasLockedAssets = params.traditional + params.roth > 0

  useEffect(() => () => {
    if (runTimer.current) clearTimeout(runTimer.current)
    workerRef.current?.terminate()
    workerRef.current = null
    comparisonRequest.current?.abort()
    comparisonWorker.current?.terminate()
  }, [])

  const run = useCallback((userInitiated = true) => {
    autoRan.current = true
    if (!moneyParamsValid(params) || inputsRef.current?.querySelector('[data-money-pending="true"]')) {
      setRunError('Check the highlighted dollar amounts before simulating.')
      return
    }
    if (params.epicExit + params.taxableAdditional + params.traditional + params.roth <= 0) {
      setRunError('Add your stock or savings to see a result.')
      return
    }
    if (exitMode === 'auto' && (exitPreviewLoading || exitError)) {
      setRunError('Resolve the exit projection or choose a manual amount before simulating.')
      return
    }
    if (userInitiated) setRetirementEdited(true)
    comparisonRequest.current?.abort()
    comparisonWorker.current?.terminate()
    setDateComparison(null)
    const seed = params.seed ?? Math.floor(Math.random() * 2 ** 32)
    const runParams = {
      ...params,
      simulationStartDate: retirementDate,
      spouseBirthDate: spouseDOB ?? undefined,
      glidePoints: params.glidePoints.map(point => ({ ...point })),
    }
    setRunError('')
    setRunning(true)
    const version = editVersion.current
    const complete = (simulated: SimResult, baseline: SimResult | null) => {
      if (userInitiated && !vid) {
        accountUsage('retirement')
        if (baseline) accountUsage('planned_expense')
      }
      setLifeEventComparison(baseline ? { baseline, withEvents: simulated } : null)
      setCompletedRun({
        result: simulated,
        params: { ...params, glidePoints: params.glidePoints.map(point => ({ ...point })) },
        retirementDate,
        spouseDOB,
        seed,
        exitMode,
        legacyExitHeld,
        exitQuote: exitMode === 'auto' && !legacyExitHeld && exitQuote?.date === retirementDate ? exitQuote : null,
      })
      setHasRun(true)
      const unchanged = editVersion.current === version
      if (unchanged) setEditInputs(false)
      setRunning(false)
      if (unchanged) requestAnimationFrame(() => resultHeading.current?.focus())
    }
    const fail = (error: unknown) => {
      setCompletedRun(null)
      setLifeEventComparison(null)
      setHasRun(false)
      setRunError(error instanceof Error ? error.message : 'Unable to run the retirement simulation.')
      setRunning(false)
      runTimer.current = null
    }
    workerRef.current?.terminate()
    if (typeof Worker !== 'undefined') {
      const worker = new Worker(new URL('../workers/retirementSimulation.ts', import.meta.url), { type: 'module' })
      workerRef.current = worker
      worker.onmessage = event => {
        if (workerRef.current !== worker) return
        if (event.data.error) fail(new Error(event.data.error))
        else complete(event.data.result, event.data.baseline)
        worker.terminate(); workerRef.current = null
      }
      worker.onerror = () => { if (workerRef.current === worker) { fail(new Error('The simulation could not run. Please retry.')); worker.terminate(); workerRef.current = null } }
      worker.postMessage({ params: runParams, marketPathSeed: seed })
    } else {
      runTimer.current = setTimeout(() => {
        try { complete(simulate(runParams, seed), runParams.plannedEvents?.length ? simulate({ ...runParams, plannedEvents: [] }, seed) : null) }
        catch (error) { fail(error) }
        finally { runTimer.current = null }
      }, 30)
    }
  }, [params, retirementDate, spouseDOB, exitMode, exitPreviewLoading, exitError, legacyExitHeld, exitQuote, vid])

  async function compareRetirement(date: string, appreciation?: number) {
    if (!completedRun || resultsStale || running) return
    const base = completedRun
    const pending = { base, date, appreciation }
    comparisonRequest.current?.abort()
    const request = new AbortController()
    comparisonRequest.current = request
    setDateComparison(pending)
    const finish = (outcome: { result?: SimResult; exit?: number; quote?: ExitPreview; error?: string }) => {
      if (!request.signal.aborted) {
        if (!vid && outcome.result) accountUsage('retirement')
        setDateComparison(current => current === pending ? { ...pending, ...outcome } : current)
      }
    }
    try {
      const yearChange = Number(date.slice(0, 4)) - Number(base.retirementDate.slice(0, 4))
      const age = ageFromDOB(ownerDOB, date) ?? base.params.currentAge + yearChange
      if (age >= base.params.endAge) throw new Error('The comparison date is outside the plan’s simulation horizon.')
      let exit = base.params.epicExit
      let quote: ExitPreview | undefined
      if (base.exitMode === 'auto' && !emptyEquity) {
        const projection = await (appreciation !== undefined
          ? api.previewExitPriceScenario(date, appreciation)
          : vid ? api.getSharedPreviewExit(vid, date) : api.previewExit(date))
        if (request.signal.aborted) return
        if (!projection || projection.date !== date) throw new Error('No Epic exit projection is available for the comparison date.')
        quote = projection
        exit = Math.max(0, Number((projection.net_cash / 1_000_000).toFixed(3)))
      }
      const laterParams: SimParams = {
        ...base.params,
        currentAge: age,
        spouseCurrentAge: base.params.includeSpouse
          ? ageFromDOB(base.spouseDOB, date) ?? base.params.spouseCurrentAge + yearChange
          : base.params.spouseCurrentAge,
        epicExit: exit,
        simulationStartDate: date,
        spouseBirthDate: base.spouseDOB ?? undefined,
      }
      if (typeof Worker === 'undefined') {
        finish({ result: simulate(laterParams, base.seed), exit, quote })
        return
      }
      comparisonWorker.current?.terminate()
      const worker = new Worker(new URL('../workers/retirementSimulation.ts', import.meta.url), { type: 'module' })
      comparisonWorker.current = worker
      const close = () => {
        worker.terminate()
        if (comparisonWorker.current === worker) comparisonWorker.current = null
      }
      worker.onmessage = event => {
        if (event.data.error) finish({ error: event.data.error })
        else finish({ result: event.data.result, exit, quote })
        close()
      }
      worker.onerror = () => { finish({ error: 'The comparison could not run. Please retry.' }); close() }
      worker.postMessage({ params: laterParams, marketPathSeed: base.seed, compareOnly: true })
    } catch (error) {
      finish({ error: error instanceof Error ? error.message : 'The comparison could not run. Please retry.' })
    }
  }

  function changeAssumptionsView(edit: boolean) {
    setEditInputs(edit)
    requestAnimationFrame(() => (edit ? inputsRef : resultHeading).current?.focus())
  }

  const showingResults = !!result && result.preRetirementFundingGapM <= 1e-9 && !editInputs && !showExpenses
  const comparison = !resultsStale && dateComparison?.base === completedRun ? dateComparison : null
  const comparisonExitNote = completedRun?.exitMode === 'manual' ? 'Epic cash stays fixed.'
    : completedRun?.legacyExitHeld ? 'The first date uses your saved Epic cash. The later date uses a new projection.'
      : emptyEquity ? 'No Epic holdings are included.' : 'Epic cash is projected for each date.'


  useEffect(() => {
    if (showExpenses || autoRan.current || !paramsLoaded || !ownerDOB || running || allocOver || totalPortfolio <= 0 || ageAtRetirement >= params.endAge || exitError || exitPreviewLoading || (exitMode === 'auto' && !legacyExitHeld && (emptyEquity || missingPrice))) return
    const timer = setTimeout(() => {
      if (inputsRef.current?.contains(document.activeElement) && document.activeElement?.matches('input,select,textarea')) return
      autoRan.current = true; run(false)
    }, 300)
    return () => clearTimeout(timer)
  }, [run, showExpenses, paramsLoaded, ownerDOB, running, allocOver, totalPortfolio, ageAtRetirement, params.endAge, exitError, exitPreviewLoading, exitMode, legacyExitHeld, emptyEquity, missingPrice])

  const fanData = useMemo(() => (result ? buildFanData(computeFanPercentiles(result)) : []), [result])
  const histData = useMemo(() => (result ? histogram(result, 30) : null), [result])
  const finalRows = useMemo(() => (result ? finalPercentiles(result) : []), [result])
  const ruinTable = useMemo(() => (result ? computeRiskOfRuinTable(result) : null), [result])

  const dataMaxY = useMemo(() => {
    if (!fanData.length) return 0
    return Math.max(...fanData.map(r => r.base + r.b1 + r.b2 + r.b3 + r.b4 + r.b5 + r.b6))
  }, [fanData])

  return (
    <div className="campus-observatory space-y-5" onChangeCapture={() => {
      editVersion.current++
      if (!showExpenses) setRetirementEdited(true)
    }} onClickCapture={() => { editVersion.current++ }}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <IconTile tone="brand" className="h-9 w-9 rounded-xl">
            <IconCompass className="h-5 w-5" />
          </IconTile>
          <div>
            <h1 className="font-serif text-2xl font-semibold text-cs-text">Planning</h1>
          </div>
        </div>
        {(!showExpenses || expenseSaveStatus !== 'idle' || vid) && <span aria-live="polite" className="text-xs text-cs-text-2">
          {vid
            ? `Viewing ${viewing?.name ?? 'owner'}’s plan — your edits aren’t saved`
            : showExpenses
              ? { idle: '', saving: 'Saving expenses…', saved: 'Expenses saved', error: 'Save failed' }[expenseSaveStatus]
              : exitMode === 'auto' && !legacyExitHeld && (exitError || exitPreviewLoading)
                ? (saveStatus === 'saved' ? 'Inputs saved — exit projection pending' : saveStatus === 'error' ? 'Save failed' : 'Saving inputs — exit projection pending')
                : saveStatus === 'saving'
                  ? 'Saving…'
                  : saveStatus === 'saved'
                    ? 'All inputs saved'
                    : saveStatus === 'error'
                      ? 'Save failed'
                      : 'Inputs save automatically'}
        </span>}
      </div>

      {!vid && (showExpenses ? expenseSaveStatus : saveStatus) === 'error' && (
        <p role="alert" className="rounded-lg border border-red-500 p-3 text-sm text-red-700 dark:text-red-300">
          {showExpenses ? 'Planned expenses could not be saved.' : 'Retirement inputs could not be saved.'} {showExpenses ? expenseSaveError : saveError}{' '}
          <button type="button" className="font-semibold underline" onClick={() => {
            if (showExpenses) saveExpenses(params.plannedEvents ?? [])
            else setSaveRetry(n => n + 1)
          }}>Try saving again</button>
        </p>
      )}
      {!vid && dobSaveError && <p role="alert" className="rounded-lg border border-cs-border p-3 text-sm text-cs-text">
        Date of birth was not saved. {dobSaveError}{' '}
        <button type="button" className="font-semibold underline" onClick={() => void finishPlanningSave(pendingDOBSave)}>Try saving date of birth again</button>
      </p>}
      <PlanningNavigation view={showExpenses ? 'expenses' : 'retirement'} onViewChange={setPlanningView} beforeNavigate={() => finishPlanningSave(pendingDOBSave, pendingPlanningSave)} />
      {!showExpenses && paramsLoaded && !moneyParamsValid(params) && (
        <p role="alert" className="rounded-lg border border-cs-border p-3 text-sm text-cs-text">
          This saved plan has a blank or out-of-range dollar amount. Open the advanced assumptions if needed and correct the highlighted amount before running a simulation. Other edits can still save.
        </p>
      )}

      {!showingResults && !showExpenses && (
        <div className="rounded-xl border border-cs-border bg-cs-raised ">
          <DisclosureButton
            aria-expanded={explainerOpen}
            onClick={() => setExplainerOpen(o => !o)}
            className="w-full px-4 py-2.5 text-sm font-medium text-cs-text-2"
          >
            How the simulation works
          </DisclosureButton>
          {explainerOpen && (
            <div className="border-t border-cs-border px-4 py-3 text-xs leading-relaxed text-cs-text-2 ">
              <p className="mb-2">
                We simulate your retirement {params.paths.toLocaleString()} times — from age {params.currentAge} to {params.endAge} — and show you how often things turn out well vs. badly.
                Every run uses real U.S. stock and bond returns from history ({HISTORY_FIRST_YEAR}–{HISTORY_LAST_YEAR}), borrowing multi-year stretches at a time so a 2008-style crash stays glued to the 2009 recovery (instead of cherry-picking only good or bad years).
                Your money is split into stocks, bonds, and cash based on the percentages you set.
              </p>
              <p className="mb-2">
                We track four account types because they're taxed differently:
                {' '}<strong>cash</strong> (spend it freely, no tax),
                {' '}<strong>brokerage</strong> (you only owe tax on the gains — not the money you originally put in),
                {' '}<strong>401(k) / IRA</strong> (locked until age {RETIREMENT_ACCESS_AGE}, then taxed like regular income when you withdraw), and
                {' '}<strong>Roth</strong> (locked until age {RETIREMENT_ACCESS_AGE}, then completely tax-free).
                We pull from cash first, then brokerage, then 401(k), then Roth — and calculate your tax bill each year.
                If you retire before {RETIREMENT_ACCESS_AGE}, the 401(k) and Roth are off-limits, so those early years have to run on cash and brokerage.
              </p>
              <p className="mb-2">
                Your <strong>spending</strong> number is what you actually spend — groceries, housing, travel, everything. Think of it as your annual take-home needs, not a gross salary. Taxes are figured out separately and added on top.
                Health insurance is tracked separately too — your estimated premium before 65, then Medicare after.
                All dollar amounts use <strong>purchasing power in your retirement year</strong>, so "$150K in year 20" means what $150K buys when you retire.
                Cash earns 0% after inflation — an approximation for savings keeping pace with prices.
                Got a spouse? Their Social Security is added and your tax brackets switch to the married rate.
              </p>
              <p>
                Automatic Epic cash includes the estimated exit cash, cash from earlier sales, and modeled tax savings from investment interest. State tax rates come from <Link to="/settings#tax" className="text-cs-brand dark:text-rose-300 underline">tax settings</Link>.
              </p>
            </div>
          )}
        </div>
      )}

      {!showExpenses && runError && <p role="alert" className="rounded-lg border border-cs-border p-3 text-sm text-cs-text">{runError}</p>}
      {result && !showingResults && !showExpenses && <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => changeAssumptionsView(!editInputs)} className="min-h-11 rounded-lg border border-cs-border-strong px-4 py-2 text-sm font-semibold text-cs-text">{editInputs ? 'Back to results' : 'Edit plan assumptions'}</button>
      </div>}
      {showExpenses && <div className="space-y-4">
        {paramsError ? <p role="alert" className="rounded-lg border border-cs-border p-3 text-sm text-cs-text">
          Couldn&rsquo;t load your planned expenses.{' '}
          <button type="button" className="font-semibold underline" onClick={() => setParamsReloadNonce(n => n + 1)}>Try again</button>
        </p> : !paramsLoaded ? <p role="status" className="text-sm text-cs-muted">Loading your planned expenses…</p> : <>
          <LifeEventsPlanner
            events={params.plannedEvents ?? []}
            retirementDate={expenseRetirementDate}
            onChange={events => {
              update('plannedEvents', events)
              saveExpenses(events)
              setLifeEventComparison(null)
            }}
            comparison={null}
            onRun={() => { setPlanningView(false); run() }}
            running={running}
            showRun={!!expenseRetirementDate}
            funding={vid ? undefined : {
              ready: expenseSaveStatus === 'idle' || expenseSaveStatus === 'saved',
              plans: fundingPlans,
              onPlan: (id, plan) => {
                fundingVersion.current++
                setFundingPlans(previous => {
                  if (plan) return { ...previous, [id]: plan }
                  const next = { ...previous }
                  delete next[id]
                  return next
                })
              },
            }}
          />
          {expenseRetirementDate && !!params.plannedEvents?.length && <BeforeRetirement events={params.plannedEvents} retirementDate={expenseRetirementDate} fundingPlans={fundingPlans} />}
        </>}
      </div>}
      <div hidden={showExpenses} className="space-y-4">
        {running && <p role="status" className="text-sm text-cs-text">Exploring possible retirements… You can keep using the page while we calculate.</p>}
        <div ref={inputsRef} role="region" aria-label="Retirement plan inputs" tabIndex={-1} hidden={!!result && !editInputs} className="space-y-4 scroll-mt-28 outline-none">
          <div role="region" aria-label="Retirement plan summary" className="sticky top-[calc(var(--app-chrome-height,4rem)+.25rem)] z-20 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-cs-border bg-cs-surface p-3 shadow-card">
            <p className="text-xs text-cs-text-2">
              <span className="font-semibold">{retirementDate || 'Retirement date pending'}</span>
              {' · '}{fmt$M(totalPortfolio)} portfolio{' · '}{annualSpending}
            </p>
            <button
              type="button"
              onClick={() => run()}
              disabled={running || allocOver || !paramsLoaded || totalPortfolio <= 0 || (exitMode === 'auto' && (exitPreviewLoading || !!exitError))}
              className="min-h-11 rounded-md bg-rose-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-rose-700 disabled:opacity-50 dark:bg-rose-700 dark:hover:bg-rose-800"
            >
              {running ? 'Running…' : hasRun ? 'Re-run simulation' : `Simulate ${params.paths.toLocaleString()} retirements × ${years} years`}
            </button>
          </div>
          <SectionNavigation title="Retirement assumptions" categories={ASSUMPTION_SECTIONS} active={assumptionSection} panelLabel={advancedSection?.label} compact>
            {advancedSection && <nav aria-label="Advanced assumption sections" className="flex flex-wrap gap-2">
              {ADVANCED_ASSUMPTIONS.map(section => (
                <Link
                  key={section.hash}
                  to={{ pathname, search, hash: section.hash }}
                  aria-current={advancedSection.hash === section.hash ? 'location' : undefined}
                  className="inline-flex min-h-11 items-center rounded-lg border border-cs-border-strong px-3 text-xs font-semibold text-cs-text hover:bg-cs-raised aria-[current=location]:border-cs-brand aria-[current=location]:bg-cs-brand-subtle"
                >
                  {section.label}
                </Link>
              ))}
            </nav>}
            <div hidden={assumptionPanel !== '#who'}>
              <Card pad="md">
                <h2 className="mb-3 text-xs font-semibold text-cs-text-2">
                  {vid ? `${ownerName ?? 'Owner'}'s details` : 'Who & when'}
                </h2>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] font-medium text-cs-text-2">
                      Date of birth
                    </span>
                    <DateInput
                      value={ownerDOB ?? ''}
                      disabled={!!vid || savingDOB}
                      onChange={e => {
                        setOwnerDOB(e.target.value || null)
                      }}
                      onBlur={e => {
                        if (!vid) saveBirthDate(e.target.value)
                      }}
                      className="rounded border border-cs-border-strong bg-cs-surface px-2 py-1 text-sm tabular-nums text-cs-text focus:border-rose-400 focus:outline-none disabled:bg-cs-raised disabled:text-cs-muted "
                    />
                    <span className="text-xs text-cs-text-2">
                      {vid
                        ? 'Set by the data owner'
                        : dobMissing
                          ? `Add your birthday for age, Social Security and Medicare timing. Until then, a manual run assumes age ${params.currentAge} at retirement.`
                          : `Age ${ageFromDOB(ownerDOB) ?? '—'} today, ${ageFromDOB(ownerDOB, retirementDate) ?? '—'} at retirement`}
                    </span>
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] font-medium text-cs-text-2">
                      Retirement date
                    </span>
                    <DateInput
                      value={retirementDate}
                      onChange={e => {
                        setLegacyExitDate(null)
                        dateChosen.current = true
                        setRetirementDate(e.target.value)
                      }}
                      className="rounded border border-cs-border-strong bg-cs-surface px-2 py-1 text-sm tabular-nums text-cs-text focus:border-rose-400 focus:outline-none "
                    />
                    <span className="text-xs text-cs-text-2">
                      {exitPreviewLoading
                        ? 'Fetching exit preview…'
                        : vid
                          ? 'Change to simulate a different exit date (not saved)'
                          : 'Sets your exit amount and how old you\'ll be when retirement starts'}
                    </span>
                  </label>
                </div>
              </Card>
            </div>
            <div hidden={assumptionPanel !== '#timing'}>
              <Card pad="md">
                <h2 className="mb-3 text-sm font-semibold text-cs-text">Timing &amp; spouse</h2>
                <label className="mt-3 inline-flex cursor-pointer items-center gap-2 rounded border border-cs-border bg-cs-raised px-3 py-2 text-[11px] ">
                  <input
                    type="checkbox"
                    checked={params.includeSpouse}
                    disabled={!!vid}
                    onChange={e => update('includeSpouse', e.target.checked)}
                    className="rounded"
                  />
                  <span className="text-cs-text-2">
                    Include spouse <span className="text-cs-muted">(adds their Social Security, switches to married-filing-jointly tax brackets, and counts each person's health insurance separately)</span>
                  </span>
                </label>
                {params.includeSpouse && (
                  <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] font-medium text-cs-text-2">
                        Spouse date of birth
                      </span>
                      <DateInput
                        value={spouseDOB ?? ''}
                        disabled={!!vid}
                        onChange={e => setSpouseDOB(e.target.value || null)}
                        className="rounded border border-cs-border-strong bg-cs-surface px-2 py-1 text-sm tabular-nums text-cs-text focus:border-rose-400 focus:outline-none disabled:bg-cs-raised disabled:text-cs-muted "
                      />
                      <span className="text-xs text-cs-text-2">
                        {spouseDOB
                          ? `Age ${ageFromDOB(spouseDOB) ?? '—'} today, ${ageFromDOB(spouseDOB, retirementDate) ?? '—'} at retirement`
                          : 'Used to time their Social Security and Medicare (kicks in at 65)'}
                      </span>
                    </label>
                  </div>
                )}
                <div className="mt-4 border-t border-cs-border pt-3 ">
                  <SliderInput
                    label="Plan until you're"
                    value={params.endAge}
                    onChange={v => update('endAge', Math.max(params.currentAge + 1, Math.min(110, Math.round(v))))}
                    min={Math.min(params.currentAge + 1, 110)}
                    max={110}
                    step={1}
                    formatValue={v => `age ${v}`}
                    hint={`Retire at ${params.currentAge}, plan ${years} years of retirement (set this past your likely lifespan to be safe)`}
                  />
                  {dobMissing && (
                    <p className="mt-2 text-[10px] text-amber-800 dark:text-amber-300">
                      Add your date of birth in <Link className="underline" to={{ pathname, search, hash: '#who' }}>Who &amp; when</Link> to calculate your age. The plan currently assumes age 50.
                    </p>
                  )}
                </div>
              </Card>

            </div>
            <div hidden={assumptionPanel !== '#money'}>
              <Card pad="md">
                <p className="mb-3 text-xs font-semibold text-cs-text-2">{advancedView ? 'Accounts & allocation' : 'Your money'}</p>
                <div className="mb-3 space-y-2">
                  <p className="text-xs text-cs-text-2">{legacyExitHeld ? 'Saved exit amount kept for this date. Changing the date will project a new amount; choose manual to keep a fixed override.' : exitMode === 'auto' ? 'Epic cash is projected for the retirement date. It includes estimated exit cash, earlier sale cash, and modeled tax savings from investment interest. Future share prices come from your saved price estimates.' : 'Epic cash is a fixed amount you entered. Changing the date keeps it.'}</p>
                  <button type="button" onClick={() => {
                    setRetirementEdited(true)
                    setLegacyExitDate(null)
                    setExitMode(m => m === 'auto' ? 'manual' : 'auto')
                  }} className="min-h-10 rounded-lg border border-cs-border-strong px-3 py-2 text-xs font-medium text-cs-text">{exitMode === 'auto' ? 'Enter a manual exit amount' : 'Use automatic exit projection'}</button>
                  {legacyExitHeld && <button type="button" onClick={() => {
                    setRetirementEdited(true)
                    setLegacyExitDate(null)
                  }} className="min-h-10 rounded-lg border border-cs-border-strong px-3 py-2 text-xs font-medium text-cs-text">Refresh exit projection now</button>}
                  {exitMode === 'auto' && emptyEquity && <p className="text-xs text-cs-text-2">No stock imported yet. Epic exit is $0; you can save your other inputs. Import your stock to project an exit, or enter a manual amount.</p>}
                  {exitMode === 'auto' && missingPrice && <p className="text-xs text-cs-text-2">Add a share price to project your exit. Epic exit is temporarily $0; your other inputs still save. {!vid && <Link to="/prices" className="font-semibold underline">Add a price</Link>}</p>}
                  {exitMode === 'auto' && exitError && <p role="alert" className="text-xs text-amber-800 dark:text-amber-200">{exitError} <button type="button" onClick={() => {
                    setRetirementEdited(true)
                    setExitRetry(n => n + 1)
                  }} className="underline">Retry exit projection</button></p>}
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3">
                  <NumInput
                    label="Epic cash in retirement plan"
                    value={params.epicExit}
                    onChange={v => {
                      setLegacyExitDate(null)
                      setExitMode('manual')
                      update('epicExit', v)
                    }}
                    min={0}
                    step={0.1}
                    suffix="$M"
                    hint={legacyExitHeld ? 'Saved amount for this date; refresh or change date to project.' : exitMode === 'manual' ? 'Manual amount; changing the date keeps it.' : exitError ? 'Last successful amount; paused until projection is resolved.' : 'Date-specific projection; editing this amount switches to manual mode.'}
                  />
                  {!params.advanced && (
                    <NumInput
                      label="Taxable brokerage at retirement"
                      value={params.taxableAdditional}
                      onChange={v => {
                        setParams(prev => ({
                          ...prev,
                          taxableAdditional: v,
                        }))
                      }}
                      min={0}
                      step={0.1}
                      suffix="$M"
                      hint="Taxable assets only. Existing 401(k), Roth and cost basis remain in your plan; open advanced assumptions to edit them."
                    />
                  )}
                </div>

                <div hidden={!advancedView}>
                  <DisclosureButton
                    aria-expanded={params.advanced}
                    onClick={() => update('advanced', !params.advanced)}
                    className="mt-3 w-full rounded-lg border border-cs-border px-3 text-left text-xs font-medium text-cs-brand dark:text-rose-300"
                  >
                    {params.advanced ? 'Hide account breakdown' : 'Break out by account type (more accurate taxes)'}
                  </DisclosureButton>
                  {params.advanced && (
                    <div className="mt-3 rounded border border-cs-border bg-cs-raised p-3 ">
                      <p className="mb-2 text-xs leading-snug text-cs-text-2">
                        Different account types are taxed very differently — splitting them out makes the simulation match what you'd actually owe each year.
                        {' '}<strong>401(k) and Roth are off-limits until age {RETIREMENT_ACCESS_AGE}</strong> (the IRS hits early withdrawals with a 10% penalty), so if you retire earlier, those years have to be funded from your taxable brokerage and cash.
                        When you sell from your <strong>brokerage</strong>, you only owe tax on the growth — the original money you put in (your "cost basis") comes back tax-free. Your Epic exit money has full basis because it was just sold.
                        <strong> 401(k)</strong> withdrawals are taxed like a paycheck. <strong>Roth</strong> withdrawals are completely tax-free.
                      </p>
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <NumInput
                          label="Taxable brokerage"
                          value={params.taxableAdditional}
                          onChange={v => update('taxableAdditional', Math.max(0, v))}
                          min={0}
                          step={0.1}
                          suffix="$M"
                          hint="Pre-existing brokerage account"
                        />
                        <NumInput
                          label="What you originally paid (basis)"
                          value={params.additionalBasis}
                          onChange={v => update('additionalBasis', Math.max(0, v))}
                          min={0}
                          step={0.1}
                          suffix="$M"
                          hint={params.taxableAdditional > 0
                            ? `Of $${params.taxableAdditional.toFixed(2)}M brokerage. Default = $0 (assumes it's all grown from much less).`
                            : 'What you originally paid for your brokerage assets · default = $0'}
                        />
                        <NumInput
                          label="401(k) / Traditional IRA"
                          value={params.traditional}
                          onChange={v => update('traditional', Math.max(0, v))}
                          min={0}
                          step={0.1}
                          suffix="$M"
                          hint={`Locked until age ${RETIREMENT_ACCESS_AGE} · taxed as income`}
                        />
                        <NumInput
                          label="Roth IRA / Roth 401(k)"
                          value={params.roth}
                          onChange={v => update('roth', Math.max(0, v))}
                          min={0}
                          step={0.1}
                          suffix="$M"
                          hint={`Locked until age ${RETIREMENT_ACCESS_AGE} · withdrawals are tax-free`}
                        />
                      </div>
                      <div className="mt-2 flex justify-end text-[11px] text-cs-text-2">
                        Total: <strong className="ml-1 text-cs-text">${(params.taxableAdditional + params.traditional + params.roth).toFixed(2)}M</strong>
                      </div>
                      {bridgeYears > 0 && hasLockedAssets && (
                        <p className="mt-2 text-[10px] text-amber-800 dark:text-amber-300">
                          ⚠ You'd retire {bridgeYears.toFixed(1)} years before you can touch your 401(k)/Roth. Those bridge years have to come from your cash and brokerage — make sure they can cover it.
                        </p>
                      )}
                    </div>
                  )}

                  <p className="mt-4 mb-2 text-[11px] font-semibold text-cs-text-2">
                    How your money is invested
                  </p>
                  {/* Single unified allocation table. One row = fixed allocation; more rows = shifts over time. */}
                  {(() => {
                    const isVirtual = params.glidePoints.length === 0
                    const displayRows: Array<{ yearsAfter: number; stockPct: number; bondPct: number }> = isVirtual
                      ? [{ yearsAfter: 0, stockPct: params.stockPct, bondPct: params.bondPct }]
                      : [...params.glidePoints].sort((a, b) => a.yearsAfter - b.yearsAfter)
                    const inputCls = (invalid: boolean) =>
                      `w-16 rounded border px-1 py-0.5 tabular-nums focus:outline-none focus:border-rose-400 ${invalid ? 'border-rose-400 bg-rose-50 dark:bg-rose-950/20' : 'border-cs-border-strong bg-cs-surface '} text-cs-text`
                    return (
                      <div>
                        <table className="w-full text-[11px]">
                          <thead>
                            <tr className="border-b border-cs-border">
                              <th className="pb-1 pr-2 text-left font-medium text-cs-text-2">Years after</th>
                              <th className="pb-1 pr-2 text-left font-medium text-cs-text-2">Stocks %</th>
                              <th className="pb-1 pr-2 text-left font-medium text-cs-text-2">Bonds %</th>
                              <th className="pb-1 pr-2 text-left font-medium text-cs-text-2">Cash %</th>
                              <th className="pb-1" />
                            </tr>
                          </thead>
                          <tbody>
                            {displayRows.map((pt, idx) => {
                              const cashD = Math.max(0, 100 - Math.round(pt.stockPct * 100) - Math.round(pt.bondPct * 100))
                              const invalid = Math.round(pt.stockPct * 100) + Math.round(pt.bondPct * 100) > 100
                              if (isVirtual) {
                                return (
                                  <tr key="v" className="border-b border-cs-border">
                                    <td className="py-1 pr-2 text-cs-muted">At retirement</td>
                                    <td className="py-1 pr-2">
                                      <input type="number" aria-label="Stocks" value={Math.round(pt.stockPct * 100)} min={0} max={100} step={1}
                                        onChange={e => update('stockPct', Math.max(0, Math.min(100, Number(e.target.value))) / 100)}
                                        className={inputCls(invalid)} />
                                    </td>
                                    <td className="py-1 pr-2">
                                      <input type="number" aria-label="Bonds" value={Math.round(pt.bondPct * 100)} min={0} max={100} step={1}
                                        onChange={e => update('bondPct', Math.max(0, Math.min(100, Number(e.target.value))) / 100)}
                                        className={inputCls(invalid)} />
                                    </td>
                                    <td className={`py-1 pr-2 tabular-nums ${invalid ? 'text-rose-600 ' : 'text-cs-muted'}`}>
                                      {invalid ? 'Over 100%' : `${cashD}%`}
                                    </td>
                                    <td />
                                  </tr>
                                )
                              }
                              return (
                                <tr key={idx} className="border-b border-cs-border">
                                  <td className="py-1 pr-2">
                                    {pt.yearsAfter === 0
                                      ? <span className="tabular-nums text-cs-muted text-[11px]">At retirement</span>
                                      : (
                                        <input
                                          type="number" value={pt.yearsAfter} min={1}
                                          max={Math.round(params.endAge - params.currentAge)} step={1}
                                          onChange={e => {
                                            const newPts = [...params.glidePoints]
                                            const ri = params.glidePoints.indexOf(pt)
                                            if (ri >= 0) newPts[ri] = { ...pt, yearsAfter: Math.max(1, Number(e.target.value)) }
                                            update('glidePoints', newPts)
                                          }}
                                          className="w-16 rounded border border-cs-border-strong bg-cs-surface px-1 py-0.5 tabular-nums text-cs-text focus:border-rose-400 focus:outline-none "
                                        />
                                      )
                                    }
                                  </td>
                                  <td className="py-1 pr-2">
                                    <input type="number" value={Math.round(pt.stockPct * 100)} min={0} max={100} step={1}
                                      onChange={e => {
                                        const newPts = [...params.glidePoints]
                                        const ri = params.glidePoints.indexOf(pt)
                                        if (ri >= 0) newPts[ri] = { ...pt, stockPct: Math.max(0, Math.min(100, Number(e.target.value))) / 100 }
                                        update('glidePoints', newPts)
                                      }}
                                      className={inputCls(invalid)} />
                                  </td>
                                  <td className="py-1 pr-2">
                                    <input type="number" value={Math.round(pt.bondPct * 100)} min={0} max={100} step={1}
                                      onChange={e => {
                                        const newPts = [...params.glidePoints]
                                        const ri = params.glidePoints.indexOf(pt)
                                        if (ri >= 0) newPts[ri] = { ...pt, bondPct: Math.max(0, Math.min(100, Number(e.target.value))) / 100 }
                                        update('glidePoints', newPts)
                                      }}
                                      className={inputCls(invalid)} />
                                  </td>
                                  <td className={`py-1 pr-2 tabular-nums ${invalid ? 'text-rose-600 ' : 'text-cs-muted'}`}>
                                    {invalid ? 'Over 100%' : `${cashD}%`}
                                  </td>
                                  <td className="py-1">
                                    {params.glidePoints.length > 1 && (
                                      <button type="button"
                                        onClick={() => {
                                          const newPts = params.glidePoints.filter(p => p !== pt)
                                          update('glidePoints', newPts)
                                        }}
                                        className="text-cs-muted hover:text-rose-600 dark:hover:text-rose-400"
                                        aria-label="Remove">×</button>
                                    )}
                                  </td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                        <button type="button"
                          onClick={() => {
                            const base: GlidePoint[] = isVirtual
                              ? [{ yearsAfter: 0, stockPct: params.stockPct, bondPct: params.bondPct }]
                              : [...params.glidePoints]
                            const sorted = [...base].sort((a, b) => a.yearsAfter - b.yearsAfter)
                            const last = sorted[sorted.length - 1]
                            const maxYears = Math.round(params.endAge - params.currentAge)
                            const newYearsAfter = Math.min(last.yearsAfter + 10, maxYears)
                            update('glidePoints', [
                              ...base,
                              { yearsAfter: newYearsAfter, stockPct: Math.max(last.stockPct - 0.1, 0.3), bondPct: Math.min(last.bondPct + 0.1, 0.6) },
                            ])
                          }}
                          className="mt-2 text-[11px] font-medium text-cs-brand hover:text-cs-brand-hover dark:text-rose-300 dark:hover:text-rose-200"
                        >
                          + Add reallocation
                        </button>
                      </div>
                    )
                  })()}

                  <p className="mt-3 text-xs text-cs-text-2">
                    Total portfolio: <strong className="tabular-nums text-cs-text">{fmt$M(totalPortfolio)}</strong>
                    {' '}→ stocks {fmt$M(totalPortfolio * params.stockPct)} ·
                    {' '}bonds {fmt$M(totalPortfolio * params.bondPct)} ·
                    {' '}cash {fmt$M(startingCash)}
                  </p>
                  <p className="mt-1 text-xs leading-snug text-cs-text-2">
                    We assume your cash sits outside your retirement accounts (checking, savings, money market) — your 401(k) and Roth are treated as fully invested in stocks and bonds.
                    If you actually keep stable-value funds inside a 401(k), the simulator will treat that as invested rather than spendable cash.
                    {cashUnderfunded && params.advanced && (
                      <span className="ml-1 text-amber-800 dark:text-amber-300">
                        ⚠ You've asked for more cash than fits in your taxable accounts — the rest stays invested in your 401(k)/Roth.
                      </span>
                    )}
                  </p>

                  <div className="mt-4">
                    <label className="mb-1 block text-[11px] font-semibold text-cs-text-2">
                      Annual rebalancing
                    </label>
                    <div className="flex flex-wrap gap-1.5">
                      {(['none', 'tax-advantaged', 'all'] as const).map(opt => (
                        <button
                          key={opt}
                          type="button"
                          onClick={() => update('rebalance', opt)}
                          className={`rounded-full border px-3 py-1 text-[11px] font-medium transition-colors ${
                            params.rebalance === opt
                              ? 'border-rose-500 bg-rose-100 text-rose-800 dark:border-rose-400 dark:bg-rose-950/40 dark:text-rose-300'
                              : 'border-cs-border-strong bg-cs-surface text-cs-text-2 hover:bg-cs-raised '
                          }`}
                        >
                          {opt === 'none' ? 'None' : opt === 'tax-advantaged' ? 'Tax-advantaged only' : 'All accounts'}
                        </button>
                      ))}
                    </div>
                    <p className="mt-1 text-xs text-cs-text-2">
                      Tax-advantaged-only rebalances within 401(k)/IRA accounts (no taxable event).
                      All-accounts also rebalances taxable brokerage, realizing capital gains.
                    </p>
                  </div>
                </div>
                {!advancedView && <p className="mt-3 text-xs text-cs-muted">Other assets at retirement: {fmt$M(params.taxableAdditional + params.traditional + params.roth)}. Stocks {fmtPct(params.stockPct)}, bonds {fmtPct(params.bondPct)}, remainder cash. Open advanced assumptions to edit account types and allocation.</p>}
              </Card>

            </div>
            <div hidden={assumptionPanel !== '#spending'}>
              <Card pad="md">
                <p className="mb-3 text-xs font-semibold text-cs-text-2">{advancedView ? 'Spending & health' : 'Spending'}</p>
                {!advancedView && <p className="mb-3 text-xs text-cs-muted">Assumptions still in use: spending floor ${Math.min(params.minSpend, params.defaultSpend)}K/year{params.minSpend > params.defaultSpend ? ' (capped at your spending target; your saved floor is unchanged)' : ''}, health insurance ${params.healthInsurance}K/year before Medicare, {params.scenario} market scenario{params.includeSpouse ? ', spouse included' : ''}. Open advanced assumptions to review or change these.</p>}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3">
                  <NumInput
                    label="Default spend"
                    value={params.defaultSpend}
                    onChange={v => {
                      defaultSpendOverriddenRef.current = true
                      update('defaultSpend', v)
                    }}
                    min={0}
                    step={5}
                    suffix="$K/yr"
                    hint="Your actual annual expenses — housing, food, travel, etc. (not counting health insurance) · auto-set to 3% of your portfolio"
                  />
                  <div hidden={!advancedView} className="space-y-3 sm:col-span-2">
                    <NumInput
                      label="Minimum spend (floor)"
                      value={params.minSpend}
                      onChange={v => {
                        minSpendOverriddenRef.current = true
                        update('minSpend', v)
                      }}
                      min={0}
                      step={5}
                      suffix="$K/yr"
                      hint={params.minSpend > params.defaultSpend
                        ? `Effective floor is capped at your $${params.defaultSpend}K spending target.`
                        : "What you'd cut down to in a bad year · auto-set to 2% of your portfolio"}
                      info={
                        <SpendRampInfo
                          defaultSpend={params.defaultSpend}
                          minSpend={params.minSpend}
                          startingTotal={totalPortfolio}
                        />
                      }
                    />
                    <NumInput
                      label="Health insurance"
                      value={params.healthInsurance}
                      onChange={v => update('healthInsurance', v)}
                      min={0}
                      step={1}
                      suffix="$K/yr"
                      hint="What you pay before Medicare kicks in (premium + out-of-pocket)"
                    />
                  </div>
                </div>
                <label className="mt-3 inline-flex cursor-pointer items-center gap-2 rounded border border-cs-border bg-cs-raised px-3 py-2 text-[11px] ">
                  <input
                    type="checkbox"
                    checked={params.zeroHIPost65}
                    onChange={e => update('zeroHIPost65', e.target.checked)}
                    className="rounded"
                  />
                  <span className="text-cs-text-2">
                    Switch to Medicare costs at age 65 <span className="text-cs-muted">(replaces your premium with standard Medicare; higher earners pay extra)</span>
                  </span>
                </label>
                <p className="mt-3 text-xs leading-snug text-cs-text-2">
                  Your spending number is what you actually keep and spend — taxes are handled automatically on top.
                  Each year the simulator calculates federal income tax, capital gains tax on investment growth, and any Medicare surcharges (for higher incomes after 65), then pulls that from your accounts separately.
                  Your capital gains rate is {fmtPct(params.stateLTCGRate, 2)} (from <Link to="/settings#tax" className="text-cs-brand dark:text-rose-300 underline">tax settings</Link>).
                  <br /><span className="text-cs-muted">Wisconsin-specific: Social Security isn't taxed at the state level. 401(k) withdrawals use WI's progressive income brackets.</span>
                </p>
              </Card>

            </div>
            <div id="retirement-social-security" hidden={assumptionPanel !== '#social-security'}>
              <Card pad="md">
                <p className="mb-3 text-xs font-semibold text-cs-text-2">Social Security</p>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <NumInput
                    label="Monthly benefit at full retirement age"
                    value={params.ssMonthly}
                    onChange={v => update('ssMonthly', v)}
                    min={0}
                    step={50}
                    suffix="$/mo"
                    hint='Use the monthly amount shown at your full retirement age in "my Social Security".'
                  />
                  <SliderInput
                    label="When you claim"
                    value={params.claimAge}
                    onChange={v => update('claimAge', Math.max(62, Math.min(70, Math.round(v))))}
                    min={62}
                    max={70}
                    step={1}
                    formatValue={v => `age ${v}`}
                    hint="Claim at 62 = ~30% smaller checks · wait until 70 = ~24% bigger checks"
                  />
                </div>
                <div className="mt-2 grid grid-cols-1 gap-2 text-[11px] sm:grid-cols-2 sm:gap-3">
                  <p className="text-cs-muted">
                    Claiming at {params.claimAge} → you get <strong className="text-cs-text">{(ssAdj * 100).toFixed(1)}%</strong> of your full retirement age benefit
                  </p>
                  <p className="text-cs-muted">
                    That's <strong className="text-cs-text tabular-nums">${(params.ssMonthly * ssAdj).toFixed(0)}/mo</strong>
                    {' · '}or <strong className="text-cs-text tabular-nums">${ssAnnualK.toFixed(1)}K/yr</strong>
                  </p>
                  <p className="text-cs-muted sm:col-span-2">
                    {params.currentAge >= params.claimAge ? 'Starts immediately (you\'ll be past claim age at retirement).' : `Starts ${ssStartYear} years into retirement (when you turn ${params.claimAge}).`}
                  </p>
                </div>
                {params.includeSpouse && (
                  <div className="mt-4 border-t border-cs-border pt-3 ">
                    <p className="mb-2 text-[11px] font-medium text-cs-text-2">Spouse</p>
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      <NumInput
                        label="Spouse's monthly benefit at full retirement age"
                        value={params.spouseSsMonthly}
                        onChange={v => update('spouseSsMonthly', v)}
                        min={0}
                        step={50}
                        suffix="$/mo"
                        hint="0 if no Social Security · if claiming the spousal benefit, use half of the higher earner's amount"
                      />
                      <SliderInput
                        label="When spouse claims"
                        value={params.spouseClaimAge}
                        onChange={v => update('spouseClaimAge', Math.max(62, Math.min(70, Math.round(v))))}
                        min={62}
                        max={70}
                        step={1}
                        formatValue={v => `age ${v}`}
                        hint="Claim at 62 = ~30% smaller checks · wait until 70 = ~24% bigger checks"
                      />
                    </div>
                    <div className="mt-2 grid grid-cols-1 gap-2 text-[11px] sm:grid-cols-2 sm:gap-3">
                      <p className="text-cs-muted">
                        Claiming at {params.spouseClaimAge} → spouse gets <strong className="text-cs-text">{(ssAdjustment(params.spouseClaimAge, params.spouseFra) * 100).toFixed(1)}%</strong> of their full retirement age benefit
                      </p>
                      <p className="text-cs-muted">
                        That's <strong className="text-cs-text tabular-nums">${(params.spouseSsMonthly * ssAdjustment(params.spouseClaimAge, params.spouseFra)).toFixed(0)}/mo</strong>
                      </p>
                    </div>

                    {/* Spouse employment */}
                    <div className="mt-4 border-t border-cs-border pt-3 ">
                      <p className="mb-2 text-[11px] font-medium text-cs-text-2">Spouse employment</p>
                      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                        <NumInput
                          label="Annual gross income"
                          value={params.spouseWorkIncome}
                          onChange={v => update('spouseWorkIncome', v)}
                          min={0}
                          step={5}
                          suffix="$K/yr"
                          hint="Leave at 0 if spouse is already retired"
                        />
                        <NumInput
                          label="Stops working at age"
                          value={params.spouseStopWorkAge}
                          onChange={v => update('spouseStopWorkAge', Math.max(params.spouseCurrentAge, Math.round(v)))}
                          min={params.spouseCurrentAge}
                          max={80}
                          step={1}
                          suffix="yrs"
                          hint="Age when spouse's W-2 income ends"
                        />
                      </div>
                      <label className="mt-3 flex cursor-pointer items-center gap-2 text-[11px] text-cs-text-2 ">
                        <input
                          type="checkbox"
                          checked={params.spouseHasEmployerHI}
                          onChange={e => update('spouseHasEmployerHI', e.target.checked)}
                          className="h-3.5 w-3.5 rounded border-cs-border-strong text-rose-600 "
                        />
                        Spouse's employer covers health insurance while working
                        {params.spouseHasEmployerHI && (
                          <span className="text-cs-muted">
                            · saves ~${params.healthInsurance.toFixed(0)}K/yr until age {params.spouseStopWorkAge}
                          </span>
                        )}
                      </label>
                      {params.spouseWorkIncome > 0 && (() => {
                        const annualGross = params.spouseWorkIncome * 1_000
                        const payroll = computeSpousePayrollTax(annualGross, params.includeSpouse ? 'mfj' : 'single')
                        const earningsTestActive = params.spouseClaimAge < params.spouseFra
 && params.spouseWorkIncome * 1_000 > SS_EARNINGS_EXEMPT_BEFORE_FRA
                        return (
                          <div className="mt-2 grid grid-cols-1 gap-2 text-[11px] sm:grid-cols-2 sm:gap-3">
                            <p className="text-cs-muted">
                              Payroll taxes (SS + Medicare): <strong className="text-cs-text tabular-nums">${(payroll / 1_000).toFixed(1)}K/yr</strong>
                              {annualGross > SS_WAGE_BASE_REAL && (
                                <> · SS capped at ${(SS_WAGE_BASE_REAL / 1_000).toFixed(0)}K wage base</>
                              )}
                            </p>
                            {earningsTestActive && (
                              <p className="text-amber-600 dark:text-amber-400">
                                SS earnings test applies — claiming before FRA while earning &gt;${(SS_EARNINGS_EXEMPT_BEFORE_FRA / 1_000).toFixed(0)}K/yr reduces spouse SS benefits until age {params.spouseFra}
                              </p>
                            )}
                          </div>
                        )
                      })()}
                    </div>
                  </div>
                )}
              </Card>

            </div>
            <div hidden={assumptionPanel !== '#market'}>
              <Card pad="md">
                <div className="mb-3 flex items-center gap-1.5">
                  <p className="text-xs font-semibold text-cs-text-2">Market outlook</p>
                  <InfoButton open={sigmaOpen} onToggle={() => setSigmaOpen(o => !o)} label="Market outlook" />
                </div>
                {sigmaOpen && (
                  <div className="mb-3 rounded border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] leading-relaxed text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100">
                    <p className="mb-1">
                      For each simulated retirement, we replay actual stretches of U.S. market history ({HISTORY_FIRST_YEAR}–{HISTORY_LAST_YEAR}) instead of making up returns from a formula.
                      We pick a random starting month, walk forward month by month (so Oct 1929 is followed by Nov 1929, Sep 2008 by Oct 2008 — crashes stay glued to their actual recoveries), and occasionally jump to a different starting month to mix things up across the {params.paths.toLocaleString()} simulations.
                      This is more honest than the usual "average return ± noise" approach, which can quietly invent stretches of bad years that never actually happened together.
                    </p>
                    <p className="mb-1">
                      The four scenarios shift the historical returns up or down to reflect different views on the future:
                      <strong> Historical</strong> — exactly what happened {HISTORY_FIRST_YEAR}–{HISTORY_LAST_YEAR}.
                      <strong> Moderate</strong> — knock 2 percentage points off stock returns and 0.5pp off bonds (roughly Vanguard's 2025 10-year forecast given today's high valuations).
                      <strong> Cautious</strong> — bigger haircut: stocks −3.5pp, bonds −1pp.
                      <strong> Custom</strong> — set your own.
                    </p>
                  </div>
                )}
                <select
                  aria-label="Market outlook scenario"
                  value={params.scenario}
                  onChange={event => update('scenario', event.target.value as Scenario)}
                  className="min-h-11 w-full rounded-lg border border-cs-border-strong bg-cs-surface px-3 text-cs-text sm:max-w-xs"
                >
                  {SCENARIO_ORDER.map(scenario => <option key={scenario} value={scenario}>{SCENARIO_LABELS[scenario]}</option>)}
                </select>
                {params.scenario === 'custom' && (
                  <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <NumInput
                      label="Stocks return shift"
                      value={Math.round(params.customStockShift * 1000) / 10}
                      onChange={v => update('customStockShift', v / 100)}
                      step={0.1}
                      suffix="pp"
                      hint="Added to every resampled stock return. e.g. −2 trims ~2pp/yr off historical"
                    />
                    <NumInput
                      label="Bonds return shift"
                      value={Math.round(params.customBondShift * 1000) / 10}
                      onChange={v => update('customBondShift', v / 100)}
                      step={0.1}
                      suffix="pp"
                      hint="Added to every resampled bond return"
                    />
                  </div>
                )}
                <p className="mt-1.5 text-xs text-cs-text-2">
                  Stationary block bootstrap of U.S. {HISTORY_FIRST_YEAR}&ndash;{HISTORY_LAST_YEAR} real returns ({HISTORICAL_RETURNS.length} months, ~10yr mean block).
                  {' '}Stocks shift {fmtPct(resolveScenarioShifts(params).stockShift, 1)}, bonds shift {fmtPct(resolveScenarioShifts(params).bondShift, 1)}.
                </p>
              </Card>

            </div>
            {paramsError && (
              <p role="alert" className="rounded-lg border border-amber-500/40 bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
                Couldn&rsquo;t load your saved settings, so the simulator is paused rather
                than running on defaults and saving those over them.{' '}
                <button
                  type="button"
                  onClick={() => setParamsReloadNonce(n => n + 1)}
                  className="font-semibold underline underline-offset-2"
                >
                  Try again
                </button>
              </p>
            )}

            {totalPortfolio <= 0 && paramsLoaded && <p role="status" className="rounded-xl border border-cs-border p-4 text-sm text-cs-text">Add your stock or savings to see a result. <Link to="/import" className="font-semibold text-cs-brand underline dark:text-rose-300">Import your stock files</Link>, or enter a brokerage or retirement balance above.</p>}
          </SectionNavigation>
        </div>

        <div ref={resultHeading} role="region" aria-label="Retirement results" tabIndex={-1} className="scroll-mt-28" />
        {result && resultsStale && (
          <p role="status" className="rounded-lg border border-amber-500/40 bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
            Inputs changed. Re-run to update these results; the figures below belong to the previous run.
          </p>
        )}
        {result && result.preRetirementFundingGapM > 1e-9 && (
          <p role="alert" className="rounded-lg border border-amber-500/40 bg-amber-50 p-4 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
            <strong>Purchase plan cannot be funded as entered.</strong> The planned pre-retirement
            expenses exceed projected taxable funds by {fmt$M(result.preRetirementFundingGapM)}.
            Retirement-account withdrawals, working-life wages and financing are not modeled.
            No retirement probability, wealth chart or purchase affordability result is valid
            until this gap is funded. Reduce the purchase or add a documented funding source,
            then re-run the simulation.
          </p>
        )}
        {result && result.preRetirementFundingGapM <= 1e-9 && (
          <>
            <HeroCard
              className="campus-observatory-hero"
              watermark={<img src={campusWatercolor} alt="" aria-hidden="true" className="h-36 w-72 object-cover object-right" />}
            >
              <div className="flex items-center justify-between gap-2">
                <Eyebrow className="text-white">Will the money last?</Eyebrow>
                <IconTile tone="brand" className="h-9 w-9 rounded-lg bg-white/15 text-white"><IconCompass className="h-4 w-4" /></IconTile>
              </div>
              <p className="mt-1 text-2xl font-extrabold tabular-nums tracking-tight sm:text-3xl">{fmtPct(1 - result.pctRuin, 1)} fully funded</p>
              <p className="mt-2 text-sm text-white">Retire {completedRun && fmtFullDate(completedRun.retirementDate)}</p>
              {completedRun?.exitQuote?.price_effective_date && <p className="mt-1 text-xs text-white">{sharePriceBasis(completedRun.exitQuote.price_effective_date, completedRun.exitQuote.price_is_estimate)} for the Epic cash in this plan.</p>}
              <p className="mt-2 text-xs text-white">Through age {resultEndAge} · {result.finalWealth.length.toLocaleString()} simulations · amounts in {resultDollarYear} dollars</p>
            </HeroCard>
            {(showingResults || (!resultsStale && completedRun)) && <Card pad="md">
              <div className="flex flex-wrap gap-2">
                {showingResults && <button type="button" onClick={() => changeAssumptionsView(true)} className="min-h-11 rounded-lg border border-cs-border-strong px-3 py-2 text-sm font-semibold text-cs-text">Edit plan assumptions</button>}
                {!resultsStale && completedRun && (
                  <button type="button" onClick={() => void compareRetirement(addCalendarYears(completedRun.retirementDate, 1))}
                    disabled={running || !!comparison && !comparison.result && !comparison.error}
                    className="min-h-11 rounded-lg border border-cs-border-strong px-3 py-2 text-sm font-semibold text-cs-text disabled:opacity-50">
                    {comparison && !comparison.result && !comparison.error ? 'Comparing…' : 'Compare retiring one year later'}
                  </button>
                )}
              </div>
              {!vid && !resultsStale && completedRun?.exitMode === 'auto' && !emptyEquity && (
                <details id="retirement-appreciation" className="mt-3">
                  <summary className="min-h-11 cursor-pointer py-2 text-sm font-semibold text-cs-text">Compare with hypothetical Epic appreciation</summary>
                  <form aria-label="Hypothetical Epic appreciation" className="flex flex-wrap items-end gap-3" onSubmit={event => {
                    event.preventDefault()
                    void compareRetirement(scenarioDate || completedRun.retirementDate, Number(appreciationPct) / 100)
                  }}>
                    <label className="flex flex-col text-sm text-cs-text">
                      Comparison retirement date
                      <DateInput required value={scenarioDate || completedRun.retirementDate}
                        onChange={event => setScenarioDate(event.target.value)}
                        className="min-h-11 rounded border border-cs-border-strong bg-cs-surface px-2" />
                    </label>
                    <label className="flex flex-col text-sm text-cs-text">
                      Annual Epic appreciation (%)
                      <input required type="number" min={-99} max={100} step="any" value={appreciationPct}
                        onChange={event => setAppreciationPct(event.target.value)}
                        className="min-h-11 w-32 rounded border border-cs-border-strong bg-cs-surface px-2" />
                    </label>
                    <button type="submit" disabled={!!comparison && !comparison.result && !comparison.error}
                      className="min-h-11 rounded-lg border border-cs-border-strong px-3 text-sm font-semibold text-cs-text disabled:opacity-50">
                      Run comparison
                    </button>
                  </form>
                </details>
              )}
              <p className="sr-only" role="status">
                {comparison?.result ? 'Retirement comparison ready.' : comparison && !comparison.error ? 'Comparing retirement plans.' : ''}
              </p>
              <p role="alert" id="retirement-comparison-error" className={comparison?.error ? 'mt-2 text-sm text-cs-brand dark:text-rose-300' : 'sr-only'}>
                {comparison?.error}
              </p>
              {!resultsStale && completedRun && comparison?.result && <div id="retirement-comparison" className="mt-3">
                {comparison.result.preRetirementFundingGapM > 1e-9
                  ? <p className="text-sm text-cs-text">The comparison plan has a pre-retirement funding gap of {fmt$M(comparison.result.preRetirementFundingGapM)}. Fund the gap to compare retirement outcomes.</p>
                  : <>
                    <p className="mb-3 text-sm font-semibold text-cs-text">
                      {fmtPct(result.pctRuin, 1) === fmtPct(comparison.result.pctRuin, 1)
                        ? `Funding shortfall risk rounds to ${fmtPct(result.pctRuin, 1)} ${comparison.appreciation === undefined ? 'at both dates' : 'in both plans'}.`
                        : `${comparison.appreciation === undefined ? 'Waiting a year' : 'The appreciation scenario'} ${comparison.result.pctRuin < result.pctRuin ? 'lowers' : 'raises'} modeled funding shortfall risk from ${fmtPct(result.pctRuin, 1)} to ${fmtPct(comparison.result.pctRuin, 1)}.`}
                    </p>
                    <p className="mb-3 text-xs text-cs-text-2">{comparison.appreciation === undefined ? comparisonExitNote : `Comparison uses ${fmtPct(comparison.appreciation, 2)} annual Epic appreciation.`}</p>
                    <table className="w-full table-fixed text-left text-xs tabular-nums">
                      <caption className="sr-only">Comparison of retirement dates</caption>
                      <thead><tr>
                        <th className="w-2/5 pb-2 pr-2" scope="col">Measure</th>
                        <th className="pb-2 pr-2" scope="col">{fmtFullDate(completedRun.retirementDate)}</th>
                        <th className="pb-2" scope="col">{fmtFullDate(comparison.date)}</th>
                      </tr></thead>
                      <tbody>{[
                        ['Epic cash in retirement plan', fmt$M(completedRun.params.epicExit), fmt$M(comparison.exit ?? 0)],
                        ['Starting portfolio', fmt$M(result.startingTotal), fmt$M(comparison.result.startingTotal)],
                        ['Any funding shortfall', fmtPct(result.pctRuin, 1), fmtPct(comparison.result.pctRuin, 1)],
                        ['Assets exhausted', fmtPct(result.pctExhausted, 1), fmtPct(comparison.result.pctExhausted, 1)],
                        ...(result.purchaseSummary || comparison.result.purchaseSummary ? [[
                          'Any optional purchase',
                          fmtPct(result.purchaseSummary?.purchaseProbability ?? 0, 1),
                          fmtPct(comparison.result.purchaseSummary?.purchaseProbability ?? 0, 1),
                        ], [
                          'Buy and fully fund retirement',
                          fmtPct(result.purchaseSummary?.fundedPurchaseProbability ?? 0, 1),
                          fmtPct(comparison.result.purchaseSummary?.fundedPurchaseProbability ?? 0, 1),
                        ]] : []),
                      ].map(([label, first, later]) => <tr key={label} className="border-t border-cs-border">
                        <th scope="row" className="py-2 pr-2 font-medium">{label}</th>
                        <td className="py-2 pr-2">{first}</td><td className="py-2">{later}</td>
                      </tr>)}</tbody>
                    </table></>}
                {!!comparison.quote?.price_path?.length && (
                  <details className="mt-2 text-sm text-cs-text">
                    <summary className="min-h-11 cursor-pointer py-2 font-semibold">Scenario share prices</summary>
                    <ul className="space-y-1">
                      {comparison.quote.price_path.map(row => (
                        <li key={row.price_effective_date}>
                          {fmtFullDate(row.price_effective_date)} · ${row.price.toFixed(2)}
                          {row.price_is_estimate ? ' projected' : ' confirmed'}
                          {row.announced_date && ` · Announced ${fmtFullDate(row.announced_date)}`}
                          {row.expected_announcement_date && ` · Expected announcement ${fmtFullDate(row.expected_announcement_date)}`}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                {comparison.result.eventWarnings?.map(warning => <p key={warning} className="mt-2 text-xs text-cs-text-2">{warning}</p>)}
                <p className="mt-2 text-xs text-cs-muted">Same market samples, spending and savings inputs. {completedRun.exitMode === 'auto' && !emptyEquity && 'Projected Epic cash includes earlier sale cash and modeled tax savings from investment interest. '}Amounts use each retirement year’s purchasing power. Your saved plan stays as entered.</p>
              </div>}
            </Card>}
            <EquityTerms terms={['percentiles', 'funding_shortfall', 'exhausted']} />
            <div className="grid grid-cols-2 gap-3">
              <StatCard
                label="Ended richer than you started"
                value={fmtPct(result.pctAboveStart, 1)}
                sub="ending wealth exceeds starting wealth"
                variant={result.pctAboveStart >= 0.5 ? 'good' : 'neutral'}
              />
              <StatCard label="Starting portfolio" value={fmt$M(result.startingTotal)} sub="after planned pre-retirement costs" />
              <StatCard
                label="Typical ending wealth"
                value={fmt$M(result.medianFinalM)}
                sub="half of simulations end above this"
              />
              <StatCard
                label="Bad-case ending wealth"
                value={fmt$M(result.p10FinalM)}
                sub="10% of retirements end below this"
                variant={result.p10FinalM >= result.startingTotal ? 'good' : 'neutral'}
              />
            </div>

            <details className="rounded-xl border border-cs-border p-4">
              <DisclosureSummary className="cursor-pointer text-sm font-semibold text-cs-text">Funding risk details</DisclosureSummary>
              <p className="mt-3 text-xs text-cs-text-2">Fully funded means every modeled spending and tax bill is paid. It includes any spending reductions and optional purchase rules in your plan.</p>
              <div className="mt-3 grid gap-3 sm:grid-cols-3">
                <StatCard
                  label="Any funding shortfall"
                  value={fmtPct(result.pctRuin, 2)}
                  sub="spending or taxes went unfunded at least once"
                  variant={result.pctRuin <= 0.1 ? 'good' : result.pctRuin >= 0.3 ? 'bad' : 'neutral'}
                />
                <StatCard
                  label="Shortfall with assets remaining"
                  value={fmtPct(result.pctLiquidityShortfall, 2)}
                  sub="at the first shortfall, money remained in locked accounts"
                />
                <StatCard
                  label="Shortfall with assets exhausted"
                  value={fmtPct(result.pctExhausted, 2)}
                  sub="at the first shortfall, no assets remained"
                />
              </div>
              <p className="mt-3 text-xs text-cs-muted">The two shortfall categories describe the first funding shortfall in each simulation. Remaining assets continue to be simulated; ending wealth is net of unpaid taxes.</p>
            </details>
            <Card pad="md">
              <p className="mb-2 text-xs font-semibold text-cs-text-2">
                How your wealth could play out over time ({resultDollarYear} purchasing power)
              </p>
              <ResponsiveContainer width="100%" height={300}>
                <ComposedChart data={fanData} margin={{ top: 8, right: 8, left: -8, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke={c.grid} />
                  <XAxis
                    dataKey="age"
                    tick={{ fontSize: 10, fill: c.axis }}
                    tickFormatter={(v: number) => `${v}`}
                  />
                  <YAxis
                    domain={[0, dataMaxY > 0 ? Math.ceil(dataMaxY * 1.05) : 'auto']}
                    tick={{ fontSize: 10, fill: c.axis }}
                    tickFormatter={(v: number) => fmt$M(v, 0)}
                  />
                  <Tooltip content={<FanTooltip c={c} />} />
                  <Area dataKey="base" stackId="fan" stroke="none" fill="transparent" isAnimationActive={false} />
                  <Area dataKey="b1" stackId="fan" stroke="none" fill={c.band[0]} fillOpacity={0.5} isAnimationActive={false} />
                  <Area dataKey="b2" stackId="fan" stroke="none" fill={c.band[1]} fillOpacity={0.5} isAnimationActive={false} />
                  <Area dataKey="b3" stackId="fan" stroke="none" fill={c.band[2]} fillOpacity={0.55} isAnimationActive={false} />
                  <Area dataKey="b4" stackId="fan" stroke="none" fill={c.band[2]} fillOpacity={0.55} isAnimationActive={false} />
                  <Area dataKey="b5" stackId="fan" stroke="none" fill={c.band[1]} fillOpacity={0.5} isAnimationActive={false} />
                  <Area dataKey="b6" stackId="fan" stroke="none" fill={c.band[0]} fillOpacity={0.5} isAnimationActive={false} />
                  <Line dataKey="p50" type="monotone" stroke={c.median} strokeWidth={2} dot={false} isAnimationActive={false} />
                  <ReferenceLine y={result.startingTotal} stroke={c.start} strokeDasharray="4 4" label={{ value: 'start', fontSize: 10, fill: c.start, position: 'right' }} />
                </ComposedChart>
              </ResponsiveContainer>
              <div className="mt-1.5 flex flex-wrap items-center gap-3 text-xs text-cs-text-2">
                <Legend swatch={c.band[2]} label="middle 50% of outcomes" />
                <Legend swatch={c.band[1]} label="middle 80%" />
                <Legend swatch={c.band[0]} label="middle 90%" />
                <Legend swatch={c.median} label="typical (median) outcome" thickLine />
                <Legend swatch={c.start} label={`starting wealth (${fmt$M(result.startingTotal)})`} dashed />
                <span className="ml-auto">your age →</span>
              </div>
            </Card>
            {(result.eventWarnings ?? []).map((warning, index) => <p key={index} role="note" className="rounded-lg border border-cs-border p-3 text-sm text-cs-text">{warning}</p>)}
            {lifeEventComparison && !resultsStale && <PurchaseResults events={params.plannedEvents ?? []} comparison={lifeEventComparison} />}


            {histData && (
              <Card pad="md">
                <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
                  <p className="text-xs font-semibold text-cs-text-2">
                    Where you end up at age {resultEndAge} ({resultDollarYear} purchasing power)
                  </p>
                  <p className="text-xs text-cs-text-2">
                    {histData.excluded.toLocaleString()} runs with funding shortfalls not shown ({fmtPct(histData.excluded / histData.total, 1)})
                    {histData.scale === 'log' && <> · log scale</>}
                  </p>
                </div>
                <ResponsiveContainer width="100%" height={220}>
                  <BarChart data={histData.bins.map(b => ({ ...b, mid: (b.x0 + b.x1) / 2 }))} margin={{ top: 8, right: 8, left: -8, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke={c.grid} />
                    <XAxis
                      dataKey="mid"
                      type="number"
                      scale={histData.scale === 'log' ? 'log' : 'auto'}
                      domain={
                        histData.scale === 'log' && histData.bins.length > 0
                          ? [histData.bins[0].x0, histData.bins[histData.bins.length - 1].x1]
                          : ['dataMin', 'dataMax']
                      }
                      tick={{ fontSize: 10, fill: c.axis }}
                      tickFormatter={(v: number) => fmt$M(v, 0)}
                    />
                    <YAxis tick={{ fontSize: 10, fill: c.axis }} />
                    <Tooltip content={<HistogramTooltip c={c} />} cursor={{ fill: 'rgba(0,0,0,0.04)' }} />
                    <ReferenceLine x={result.startingTotal} stroke={c.start} strokeDasharray="4 4" />
                    <Bar dataKey="count" isAnimationActive={false}>
                      {histData.bins.map((b, i) => (
                        <Cell key={i} fill={b.aboveStart ? c.good : c.bad} fillOpacity={0.85} />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
                <div className="mt-1.5 flex flex-wrap items-center gap-3 text-xs text-cs-text-2">
                  <Legend swatch={c.good} label="ended richer than they started" />
                  <Legend swatch={c.bad} label="ended poorer" />
                  <Legend swatch={c.start} label={`starting wealth (${fmt$M(result.startingTotal)})`} dashed />
                </div>
              </Card>
            )}

            <Card pad="md">
              <p className="mb-2 text-xs font-semibold text-cs-text-2">
                Range of final outcomes at age {resultEndAge} ({resultDollarYear} purchasing power)
              </p>
              <details>
                <DisclosureSummary className="min-h-8 cursor-pointer text-xs font-semibold text-cs-text">Show all wealth percentiles</DisclosureSummary>
                <dl className="grid grid-cols-2 gap-2 text-xs tabular-nums sm:grid-cols-3">
                  {finalRows.map(({ q, value }) => {
                    const percentile = Math.round(q * 100)
                    const label = percentile < 50 ? `Worst ${percentile}%` : percentile > 50 ? `Best ${100 - percentile}%` : 'Middle (typical)'
                    return <div key={q} className="rounded-lg border border-cs-border p-2">
                      <dt className="text-cs-text-2">{label}</dt>
                      <dd className={value >= result.startingTotal ? 'text-emerald-700 dark:text-emerald-400' : 'text-cs-brand dark:text-rose-300'}>{fmt$M(value)}</dd>
                    </div>
                  })}
                </dl>
              </details>
              <p className="mt-1.5 text-xs text-cs-text-2">
                Includes all runs, with remaining assets preserved after a funding shortfall.
              </p>
            </Card>

            {ruinTable && (
              <div>
                <DisclosureButton
                  aria-expanded={showRuinTable}
                  onClick={() => setShowRuinTable(v => !v)}
                  className="flex w-full items-center justify-between rounded-xl border border-cs-border bg-cs-surface px-4 py-3 text-xs font-medium text-cs-text-2 shadow-card hover:bg-cs-raised "
                >
                  <span>Funding shortfall — conditional analysis</span>
                </DisclosureButton>
                {showRuinTable && <RiskOfRuinPanel table={ruinTable} />}
              </div>
            )}
          </>
        )}

        {!hasRun && (
          <div className="rounded-xl border border-cs-border bg-cs-raised p-4 text-xs leading-relaxed text-cs-text-2 ">
            Set your numbers above and hit <strong>Run simulation</strong>. We'll simulate your retirement 100,000 times in your browser — takes a few seconds.
          </div>
        )}

      </div>
      {!showExpenses && <footer className="pt-4 text-center text-xs text-cs-text-2">
        Simulation calculations run in your browser; your inputs are saved to your account. All amounts use purchasing power in the retirement year. Cash is held constant after inflation.
      </footer>}
    </div>
  )
}

function ruinCellBg(p: number): string {
  if (p < 0.05) return 'bg-emerald-50 dark:bg-emerald-900/20'
  if (p < 0.10) return 'bg-lime-50 dark:bg-lime-900/20'
  if (p < 0.20) return 'bg-amber-50 dark:bg-amber-900/20'
  if (p < 0.30) return 'bg-orange-50 dark:bg-orange-900/20'
  return 'bg-rose-50 dark:bg-rose-900/20'
}

function ruinCellText(p: number): string {
  if (p < 0.05) return 'text-emerald-700 dark:text-emerald-400'
  if (p < 0.10) return 'text-lime-700 dark:text-lime-400'
  if (p < 0.20) return 'text-amber-700 dark:text-amber-400'
  if (p < 0.30) return 'text-orange-700 dark:text-orange-400'
  return 'text-cs-brand dark:text-rose-300'
}

function RiskOfRuinPanel({ table }: { table: RiskOfRuinTable }) {
  const refAge = table.ages[Math.min(1, table.ages.length - 1)]
  return (
    <div className="mt-px rounded-b-lg border border-t-0 border-cs-border bg-cs-surface p-4 ">
      <p className="mb-1 text-xs text-cs-text-2">
        Each cell: <strong className="font-medium text-cs-text-2 ">chance of reaching that wealth at that age without a prior shortfall</strong> (top) ·{' '}
        <strong className="font-medium text-cs-text-2 ">chance of a later funding shortfall if you do</strong> (bottom, color-coded).
        Wealth rows are percentiles of all simulated portfolios at age {refAge}.
      </p>
      <div className="overflow-x-auto" role="region" aria-label="Conditional funding shortfalls" tabIndex={0}>
        <table className="w-full text-xs tabular-nums">
          <thead>
            <tr className="text-[10px] uppercase tracking-wider text-cs-text-2">
              <th className="px-2 py-1 text-left font-medium">If I have at least…</th>
              {table.ages.map(age => (
                <th key={age} className="px-2 py-1 text-center font-medium">Age {age}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.thresholds.map((threshold, ri) => (
              <tr key={ri} className="border-t border-cs-border">
                <td className="whitespace-nowrap px-2 py-1.5 font-medium text-cs-text-2">
                  {fmt$M(threshold)}
                  <span className="ml-1 text-xs font-normal text-cs-text-2">
                    p{table.thresholdPctiles[ri]}
                  </span>
                </td>
                {table.cells[ri].map((cell, ci) => (
                  <td key={ci} className={`px-2 py-1.5 text-center ${cell.n > 0 ? ruinCellBg(cell.pRuinGiven) : ''}`}>
                    <div className="text-xs text-cs-text-2">
                      {fmtPct(cell.pReach, 0)} reach
                    </div>
                    <div className={`text-xs font-semibold ${cell.n > 0 ? ruinCellText(cell.pRuinGiven) : ''}`}>
                      {cell.n > 0 ? `${fmtPct(cell.pRuinGiven, 1)} shortfall` : 'No matching runs'}
                    </div>
                    {cell.n < 50 && (
                      <div className="mt-0.5 text-[9px] text-cs-muted">
                        n={cell.n}
                      </div>
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function Legend({ swatch, label, dashed, thickLine }: { swatch: string; label: string; dashed?: boolean; thickLine?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {thickLine ? (
        <span className="inline-block h-0.5 w-4 rounded" style={{ background: swatch }} />
      ) : (
        <span
          className="inline-block h-2.5 w-2.5 rounded-sm"
          style={{ background: dashed ? 'transparent' : swatch, border: dashed ? `1.5px dashed ${swatch}` : undefined }}
        />
      )}
      <span>{label}</span>
    </span>
  )
}
