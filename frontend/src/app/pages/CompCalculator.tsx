import { accountUsage } from '../productUsage.ts'
import { DisclosureButton } from '../../scaffold/components/ui/Disclosure.tsx'
import { DateInput } from '../../scaffold/components/ui/DateInput.tsx'
import { finishPlanningSave, type PlanningSave } from '../hooks/planningSave.ts'
import { SectionNavigation } from '../../scaffold/components/SectionNavigation.tsx'
import PlanningNavigation from '../components/PlanningNavigation.tsx'
import { Link, useLocation } from 'react-router-dom'
import EquityTerms from '../components/EquityTerms.tsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Bar, Cell, CartesianGrid, ComposedChart, Line, ReferenceLine,
  ResponsiveContainer, Tooltip, XAxis, YAxis,
} from 'recharts'
import { api } from '../../api.ts'
import type { GrantEntry, LoanEntry, LoanPaymentEntry, PriceEntry, SaleEntry, TaxSettings, DashboardData } from '../../api.ts'
import { useApiData } from '../hooks/useApiData.ts'
import { useDark } from '../../scaffold/hooks/useDark.ts'
import { useViewing } from '../../scaffold/contexts/viewing.ts'
import {
  openingPrincipalDate,
  outstandingPrincipalAt,
  averageOutstandingPrincipal,
  averageAdjustedPrincipal,
  averageAnnualInterest,
  annualInterestForYear,
  annualizedAppreciation,
  awardedShareCompByYear,
  type AwardedShareComp,
  unvestedPrincipalAt,
  priceRecordAt,
  computeBase,
  computeWithDeduction,
  computeTaxEquivSalary,
  ordinaryRate,
  capGainsRate,
} from './CompCalculator.math.ts'
import { fmt$, fmtPct } from '../format.ts'
import { Card } from '../../scaffold/components/ui/Card.tsx'
import { localToday, useToday } from '../dateUtils.ts'
import { cardClass } from '../../scaffold/components/ui/cardShell.ts'

const COMP_SECTIONS = [
  { hash: '#results', label: 'Results', description: 'Compare annual compensation and see each year’s breakdown.' },
  { hash: '#pay', label: 'Pay', description: 'Record salary changes and cash bonuses.' },
  { hash: '#stock', label: 'Stock assumptions', description: 'Set the exit date and interest deduction.' },
  { hash: '#guide', label: 'How to read this', description: 'Understand stock compensation and pretax equivalents.' },
] as const

interface AllData {
  loans: LoanEntry[]
  payments: LoanPaymentEntry[]
  prices: PriceEntry[]
  sales: SaleEntry[]
  taxSettings: TaxSettings
  dashboard: DashboardData
  grants: GrantEntry[]
}

// ── Comp event types ──────────────────────────────────────────────────────────

interface SalaryEvent {
  id: string
  type: 'salary'
  effective_date: string // YYYY-MM-DD
  amount: number         // annual salary rate effective on this date
}

interface BonusEvent {
  id: string
  type: 'bonus'
  date: string    // YYYY-MM-DD — determines which year's row it appears in
  amount: number
  note?: string
}

type CompEvent = SalaryEvent | BonusEvent

// ── Salary proration helpers ──────────────────────────────────────────────────

function daysInYear(year: number): number {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 366 : 365
}

// Returns 0-based day index within the year for a YYYY-MM-DD string
// that is guaranteed to fall within that year.
function dayOfYearLocal(year: number, dateStr: string): number {
  const [, m, d] = dateStr.split('-').map(Number)
  const date = new Date(year, m - 1, d)
  const start = new Date(year, 0, 1)
  return Math.round((date.getTime() - start.getTime()) / 86_400_000)
}

// Weighted salary actually earned in `year` given the salary change history.
// Each salary rate is prorated by the fraction of the year it was in effect.
function annualSalaryForYear(events: CompEvent[], year: number): number {
  const salaryEvents = events
    .filter((e): e is SalaryEvent => e.type === 'salary')
    .sort((a, b) => a.effective_date.localeCompare(b.effective_date))
  if (salaryEvents.length === 0) return 0

  const yearStartStr = `${year}-01-01`
  const yearEndStr = `${year}-12-31`

  // All salary records that are on or before Dec 31 of this year
  const relevant = salaryEvents.filter(e => e.effective_date <= yearEndStr)
  if (relevant.length === 0) return 0

  // The rate in effect at start of year = most recent record before Jan 1
  const beforeStart = relevant.filter(e => e.effective_date < yearStartStr)
  const startingSalary = beforeStart.length > 0
    ? beforeStart[beforeStart.length - 1].amount
    : 0

  // Changes that take effect during this year (on or after Jan 1)
  const withinYear = relevant.filter(e => e.effective_date >= yearStartStr)
  if (withinYear.length === 0) return startingSalary

  const total = daysInYear(year)
  // Build breakpoints: (day-of-year, salary-rate)
  const breakpoints: Array<{ day: number; salary: number }> = [
    { day: 0, salary: startingSalary },
    ...withinYear.map(e => ({ day: dayOfYearLocal(year, e.effective_date), salary: e.amount })),
  ]

  let result = 0
  for (let i = 0; i < breakpoints.length; i++) {
    const segStart = breakpoints[i].day
    const segEnd = i < breakpoints.length - 1 ? breakpoints[i + 1].day : total
    const days = segEnd - segStart
    if (days > 0) result += breakpoints[i].salary * (days / total)
  }
  return result
}

function hasSalaryProration(events: CompEvent[], year: number): boolean {
  const yearStartStr = `${year}-01-01`
  const yearEndStr = `${year}-12-31`
  return events.some(
    (e): e is SalaryEvent =>
      e.type === 'salary' &&
      e.effective_date > yearStartStr &&
      e.effective_date <= yearEndStr,
  )
}

function bonusesForYear(events: CompEvent[], year: number): BonusEvent[] {
  return events.filter((e): e is BonusEvent => e.type === 'bonus' && parseInt(e.date.slice(0, 4)) === year)
}

// ── Row types ─────────────────────────────────────────────────────────────────

interface YearRow {
  year: number
  principal: number
  unvestedPrincipal: number
  interest: number
  appreciation: number | null
  awardedShares: number
  comp: number
  comp3y: number | null
  comp5y: number | null
  taxEquiv: number
  taxEquiv3y: number | null
  taxEquiv5y: number | null
  isProjected: boolean
  afterExit: boolean
  salary: number
  salaryIsProrated: boolean
  yearBonuses: Array<{ date: string; amount: number; note?: string }>
  bonus: number
  totalComp: number
  totalTaxEquiv: number
  // Filled in post-processing in the useMemo (requires access to surrounding rows)
  totalComp3y: number | null
  totalComp5y: number | null
  totalTaxEquiv3y: number | null
  totalTaxEquiv5y: number | null
}

const currentYear = () => Number(localToday().slice(0, 4))

interface ChartColors { grid: string; axis: string; tooltipBg: string; tooltipText: string }
function useChartColors(): ChartColors {
  const dark = useDark()
  return dark
    ? { grid: '#252220', axis: '#A8998F', tooltipBg: '#1C1917', tooltipText: '#F2EDE8' }
    : { grid: '#EAE7E3', axis: '#6B5F58', tooltipBg: '#ffffff', tooltipText: '#1A1411' }
}

function isYearProjected(prices: PriceEntry[], year: number): boolean {
  const end = priceRecordAt(prices, `${year}-12-31`)
  const start = priceRecordAt(prices, `${year - 1}-12-31`)
  return !!(end?.is_estimate || start?.is_estimate)
}

function computeYearRow(
  data: AllData,
  year: number,
  m: number,
  c: number,
  useDeduction: boolean,
  exitDate: string | null,
  compEvents: CompEvent[],
  awardsByYear: ReadonlyMap<number, AwardedShareComp>,
): YearRow | null {
  const asOf = `${year}-12-31`
  const appreciation = annualizedAppreciation(data.prices, asOf, 1)
  const award = awardsByYear.get(year)
  const awardedShares = award?.amount ?? 0
  if (appreciation == null && !award) return null

  const exitYear = exitDate ? parseInt(exitDate.slice(0, 4)) : null
  const afterExit = exitYear != null && year > exitYear
  const salary = Math.round(annualSalaryForYear(compEvents, year))
  const salaryIsProrated = hasSalaryProration(compEvents, year)
  const yBonuses = bonusesForYear(compEvents, year)
  const bonus = yBonuses.reduce((s, e) => s + e.amount, 0)
  const yearBonuses = yBonuses.map(e => ({ date: e.date, amount: e.amount, note: e.note }))

  if (afterExit) {
    return {
      year,
      principal: 0,
      unvestedPrincipal: 0,
      interest: 0,
      appreciation,
      awardedShares: 0,
      comp: 0,
      comp3y: null,
      comp5y: null,
      taxEquiv: 0,
      taxEquiv3y: null,
      taxEquiv5y: null,
      isProjected: isYearProjected(data.prices, year),
      afterExit: true,
      salary,
      salaryIsProrated,
      yearBonuses,
      bonus,
      totalComp: salary + bonus,
      totalTaxEquiv: salary + bonus,
      totalComp3y: null,
      totalComp5y: null,
      totalTaxEquiv3y: null,
      totalTaxEquiv5y: null,
    }
  }

  const principalDate = openingPrincipalDate(year)
  const rawPrincipal = outstandingPrincipalAt(data.loans, data.payments, data.sales, principalDate)
  const unvestedPrincipal = exitDate
    ? unvestedPrincipalAt(data.loans, data.payments, data.sales, data.grants, principalDate, exitDate)
    : 0
  const principal = Math.max(0, rawPrincipal - unvestedPrincipal)
  const interest = annualInterestForYear(data.loans, data.payments, data.sales, year)
  const financingComp = useDeduction
    ? computeWithDeduction(appreciation ?? 0, principal, interest, m)
    : computeBase(appreciation ?? 0, principal, interest)
  const comp = financingComp + awardedShares

  const rolling = (w: 3 | 5) => {
    const r = annualizedAppreciation(data.prices, asOf, w)
    if (r == null) return null
    const L = exitDate
      ? averageAdjustedPrincipal(data.loans, data.payments, data.sales, data.grants, asOf, w, exitDate)
      : averageOutstandingPrincipal(data.loans, data.payments, data.sales, asOf, w)
    const I = averageAnnualInterest(data.loans, data.payments, data.sales, asOf, w)
    const financing = useDeduction ? computeWithDeduction(r, L, I, m) : computeBase(r, L, I)
    let awardTotal = 0
    for (let y = year - w + 1; y <= year; y++) awardTotal += awardsByYear.get(y)?.amount ?? 0
    const averageAward = awardTotal / w
    return {
      comp: financing + averageAward,
      taxEquiv: computeTaxEquivSalary(financing, c, m) + averageAward,
    }
  }

  const comp3y = rolling(3)
  const comp5y = rolling(5)

  const taxEquiv = computeTaxEquivSalary(financingComp, c, m) + awardedShares
  return {
    year,
    principal,
    unvestedPrincipal,
    interest,
    appreciation,
    awardedShares,
    comp,
    comp3y: comp3y?.comp ?? null,
    comp5y: comp5y?.comp ?? null,
    taxEquiv,
    taxEquiv3y: comp3y?.taxEquiv ?? null,
    taxEquiv5y: comp5y?.taxEquiv ?? null,
    isProjected: isYearProjected(data.prices, year) || !!award?.isProjected,
    afterExit: false,
    salary,
    salaryIsProrated,
    yearBonuses,
    bonus,
    totalComp: comp + salary + bonus,
    totalTaxEquiv: taxEquiv + salary + bonus,
    // Rolling totals filled in post-processing (need sibling rows)
    totalComp3y: null,
    totalComp5y: null,
    totalTaxEquiv3y: null,
    totalTaxEquiv5y: null,
  }
}

// ── Chart tooltip ─────────────────────────────────────────────────────────────

interface ChartTooltipPayload {
  payload: YearRow
}
function ChartTooltip({ active, payload, label, c, useDeduction, m, taxEquivView, showTotal }: {
  active?: boolean
  payload?: ChartTooltipPayload[]
  label?: number
  c: ChartColors
  useDeduction: boolean
  m: number
  taxEquivView: boolean
  showTotal: boolean
}) {
  if (!active || !payload?.length) return null
  const row = payload[0].payload
  const interestCost = useDeduction ? row.interest * (1 - m) : row.interest
  const mainValue = showTotal
    ? (taxEquivView ? row.totalTaxEquiv : row.totalComp)
    : (taxEquivView ? row.taxEquiv : row.comp)
  const mainLabel = showTotal
    ? (taxEquivView ? 'Total pretax equiv' : 'Total comp')
    : (taxEquivView ? 'Tax equiv salary' : 'Net comp')
  return (
    <div
      className="rounded-md border px-2 py-1.5 text-[11px] shadow-sm"
      style={{ background: c.tooltipBg, color: c.tooltipText, borderColor: c.grid }}
    >
      <p className="font-semibold tabular-nums">{label}{row.isProjected ? ' · projected' : ''}</p>
      <p className="tabular-nums">{mainLabel}: {fmt$(mainValue)}</p>
      <p className="tabular-nums opacity-80">Appreciation: {row.appreciation == null ? 'Unavailable' : fmtPct(row.appreciation)}</p>
      <p className="tabular-nums opacity-80">
        Interest{useDeduction ? ' (after deduction)' : ''}: {fmt$(interestCost)}
      </p>
    </div>
  )
}

// ── Year detail panel ─────────────────────────────────────────────────────────

function YearDetailPanel({ row, m, c, useDeduction, year }: {
  row: YearRow | null
  m: number
  c: number
  useDeduction: boolean
  year: number
}) {
  if (!row) {
    return (
      <div className="rounded-xl border border-cs-border bg-cs-raised p-4 text-xs text-cs-text-2 ">
        Not enough price history to compute comp for {year}. Pick a different year on the chart, or add a Dec 31 price for {year - 1} and {year} in <em>More → Prices</em>.
      </div>
    )
  }
  if (row.afterExit) {
    const hasPayAfterExit = row.salary > 0 || row.bonus > 0
    if (!hasPayAfterExit) {
      return (
        <div className="rounded-xl border border-cs-border bg-cs-raised p-4 text-xs text-cs-text-2 ">
          <p className="font-medium text-cs-text-2">After planned exit — no compensation realized in {year}.</p>
          <p className="mt-1">Unvested shares are sold back at cost basis on exit; appreciation after your exit date is not realized.</p>
        </div>
      )
    }
    return (
      <div className="rounded-lg border border-rose-300 bg-rose-50 p-4 dark:border-rose-700 dark:bg-rose-950/30">
        <p className="text-xs font-semibold uppercase tracking-wide text-cs-brand">{row.year}</p>
        <p className="mt-1 text-3xl font-bold tabular-nums text-cs-text">{fmt$(row.totalComp)}</p>
        <p className="mt-0.5 text-xs text-cs-text-2">total cash comp in {row.year} (after exit)</p>
        <dl className="mt-4 space-y-1.5 text-xs">
          {row.salary > 0 && (
            <div className="flex justify-between gap-2">
              <dt className="text-cs-text-2">Base salary{row.salaryIsProrated ? ' (prorated)' : ''}</dt>
              <dd className="tabular-nums text-cs-text">{fmt$(row.salary)}</dd>
            </div>
          )}
          {row.yearBonuses.map((b, i) => (
            <div key={i} className="flex justify-between gap-2">
              <dt className="text-cs-text-2">Bonus {b.date}{b.note ? ` — ${b.note}` : ''}</dt>
              <dd className="tabular-nums text-cs-text">{fmt$(b.amount)}</dd>
            </div>
          ))}
        </dl>
      </div>
    )
  }

  const hasCompEvents = row.salary > 0 || row.bonus > 0
  const gain = (row.appreciation ?? 0) * row.principal
  const taxBenefit = row.interest * m
  const interestCost = useDeduction ? row.interest - taxBenefit : row.interest
  const afterTax = (row.comp - row.awardedShares) * (1 - c) + row.awardedShares * (1 - m)
  return (
    <div className="rounded-lg border border-rose-300 bg-rose-50 p-4 dark:border-rose-700 dark:bg-rose-950/30">
      <div className="flex items-baseline justify-between gap-2">
        <p className="text-xs font-semibold uppercase tracking-wide text-cs-brand">
          {row.year}{row.year === currentYear() ? ' · current year' : ''}
        </p>
        {row.isProjected && (
          <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold uppercase text-amber-800 dark:bg-amber-900/40 dark:text-amber-200">
            Projected
          </span>
        )}
      </div>
      <p className="mt-1 text-3xl font-bold tabular-nums text-cs-text">
        {fmt$(hasCompEvents ? row.totalTaxEquiv : row.comp)}
      </p>
      <p className="mt-0.5 text-xs text-cs-text-2">
        {hasCompEvents ? `pretax-equivalent total comp in ${row.year}` : `net Epic stock comp in ${row.year}`}
      </p>

      {row.appreciation == null && (
        <p className="mt-2 text-xs text-cs-text-2">Partial total. Loan appreciation needs a prior-year share price.</p>
      )}
      <dl className="mt-4 space-y-1.5 text-xs">
        <div className="flex justify-between gap-2">
          <dt className="text-cs-text-2">Stock appreciation in {row.year}</dt>
          <dd className="tabular-nums text-cs-text">{row.appreciation == null ? 'Unavailable' : fmtPct(row.appreciation)}</dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-cs-text-2">
            {row.unvestedPrincipal > 0 ? `Vested loan principal (Dec 31, ${row.year - 1})` : `Loan principal (Dec 31, ${row.year - 1})`}
          </dt>
          <dd className="tabular-nums text-cs-text">{fmt$(row.principal)}</dd>
        </div>
        {row.unvestedPrincipal > 0 && (
          <div className="flex justify-between gap-2 pl-3 text-[11px]">
            <dt className="text-cs-muted">Unvested principal excluded (early exit)</dt>
            <dd className="tabular-nums text-cs-muted">−{fmt$(row.unvestedPrincipal)}</dd>
          </div>
        )}
        <div className="flex justify-between gap-2 border-t border-rose-200 pt-1.5 dark:border-rose-800">
          <dt className="text-cs-text-2">Gain on principal</dt>
          <dd className="tabular-nums text-cs-text">{row.appreciation == null ? 'Unavailable' : fmt$(gain)}</dd>
        </div>
        {useDeduction ? (
          <>
            <div className="flex justify-between gap-2">
              <dt className="text-cs-text-2">Interest paid in {row.year}</dt>
              <dd className="tabular-nums text-cs-text">−{fmt$(row.interest)}</dd>
            </div>
            <div className="flex justify-between gap-2 pl-3 text-[11px]">
              <dt className="text-cs-muted">
                Tax benefit ({fmtPct(m, 1)} × {fmt$(row.interest)})
              </dt>
              <dd className="tabular-nums text-emerald-700 dark:text-emerald-400">+{fmt$(taxBenefit)}</dd>
            </div>
            <div className="flex justify-between gap-2 pl-3 text-[11px]">
              <dt className="text-cs-muted">Net interest cost</dt>
              <dd className="tabular-nums text-cs-text-2">−{fmt$(interestCost)}</dd>
            </div>
          </>
        ) : (
          <div className="flex justify-between gap-2">
            <dt className="text-cs-text-2">Interest paid in {row.year}</dt>
            <dd className="tabular-nums text-cs-text">−{fmt$(interestCost)}</dd>
          </div>
        )}
        {row.awardedShares > 0 && (
          <div className="flex justify-between gap-2">
            <dt className="text-cs-text-2">Awarded shares</dt>
            <dd className="tabular-nums text-cs-text">{fmt$(row.awardedShares)}</dd>
          </div>
        )}
        <div className="flex justify-between gap-2 border-t border-rose-200 pt-1.5 dark:border-rose-800">
          <dt className={hasCompEvents ? 'text-cs-text-2' : 'font-semibold text-cs-text'}>Net stock comp</dt>
          <dd className={`tabular-nums ${hasCompEvents ? 'text-cs-text' : 'font-semibold text-cs-text'}`}>{fmt$(row.comp)}</dd>
        </div>
      </dl>

      <dl className="mt-4 space-y-1.5 border-t border-rose-200 pt-3 text-xs dark:border-rose-800">
        <div className="flex justify-between gap-2">
          <dt className="text-cs-text-2">{row.awardedShares > 0 ? 'Stock comp after taxes' : 'After capital gains tax (' + fmtPct(c, 1) + ')'}</dt>
          <dd className="tabular-nums text-cs-text">{fmt$(afterTax)}</dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-cs-text-2">
            {hasCompEvents
              ? `Stock comp pretax equiv (@ ${fmtPct(m, 1)})`
              : `Equivalent pretax salary (ordinary income ${fmtPct(m, 1)})`}
          </dt>
          <dd className="tabular-nums text-cs-text">{fmt$(row.taxEquiv)}</dd>
        </div>
        {hasCompEvents && (
          <>
            {row.salary > 0 && (
              <div className="flex justify-between gap-2 pl-3 text-[11px]">
                <dt className="text-cs-muted">+ Base salary{row.salaryIsProrated ? ' (prorated)' : ''}</dt>
                <dd className="tabular-nums text-cs-muted">{fmt$(row.salary)}</dd>
              </div>
            )}
            {row.yearBonuses.map((b, i) => (
              <div key={i} className="flex justify-between gap-2 pl-3 text-[11px]">
                <dt className="text-cs-muted">+ Bonus {b.date}{b.note ? ` — ${b.note}` : ''}</dt>
                <dd className="tabular-nums text-cs-muted">{fmt$(b.amount)}</dd>
              </div>
            ))}
            <div className="flex justify-between gap-2 border-t border-rose-200 pt-1.5 font-semibold dark:border-rose-800">
              <dt className="text-cs-text">Total pretax-equivalent</dt>
              <dd className="tabular-nums text-cs-text">{fmt$(row.totalTaxEquiv)}</dd>
            </div>
          </>
        )}
      </dl>

      {(row.comp3y != null || row.comp5y != null) && (
        <dl className="mt-4 space-y-1.5 border-t border-rose-200 pt-3 text-xs dark:border-rose-800">
          <p className="text-xs uppercase tracking-wide text-cs-text-2">Smoothed across recent years</p>
          {row.comp3y != null && (
            <div className="space-y-0.5">
              <p className="font-medium text-cs-text-2">3-year rolling average</p>
              <div className="flex justify-between gap-2 pl-2 text-[11px]">
                <dt className="text-cs-text-2">{hasCompEvents ? 'Total pretax-equiv' : 'Equiv. pretax salary'}</dt>
                <dd className="font-medium tabular-nums text-cs-text">
                  {fmt$(hasCompEvents ? (row.totalTaxEquiv3y ?? 0) : (row.taxEquiv3y ?? 0))} / yr
                </dd>
              </div>
              <div className="flex justify-between gap-2 pl-2 text-[11px]">
                <dt className="text-cs-muted">{hasCompEvents ? 'Total comp (incl. salary)' : 'Net comp'}</dt>
                <dd className="tabular-nums text-cs-muted">
                  {fmt$(hasCompEvents ? (row.totalComp3y ?? 0) : row.comp3y)} / yr
                </dd>
              </div>
            </div>
          )}
          {row.comp5y != null && (
            <div className="space-y-0.5">
              <p className="font-medium text-cs-text-2">5-year rolling average</p>
              <div className="flex justify-between gap-2 pl-2 text-[11px]">
                <dt className="text-cs-text-2">{hasCompEvents ? 'Total pretax-equiv' : 'Equiv. pretax salary'}</dt>
                <dd className="font-medium tabular-nums text-cs-text">
                  {fmt$(hasCompEvents ? (row.totalTaxEquiv5y ?? 0) : (row.taxEquiv5y ?? 0))} / yr
                </dd>
              </div>
              <div className="flex justify-between gap-2 pl-2 text-[11px]">
                <dt className="text-cs-muted">{hasCompEvents ? 'Total comp (incl. salary)' : 'Net comp'}</dt>
                <dd className="tabular-nums text-cs-muted">
                  {fmt$(hasCompEvents ? (row.totalComp5y ?? 0) : row.comp5y)} / yr
                </dd>
              </div>
            </div>
          )}
        </dl>
      )}
    </div>
  )
}

// ── Comp events editor ────────────────────────────────────────────────────────

function parseDollar(raw: string): number | null {
  const cleaned = raw.replace(/[$,\s]/g, '')
  if (cleaned === '' || cleaned === '-') return null
  const n = parseFloat(cleaned)
  return isFinite(n) && n > 0 ? n : null
}

function CompEventsEditor({ events, readOnly, onAdd, onEdit, onDelete }: {
  events: CompEvent[]
  readOnly: boolean
  onAdd: (event: CompEvent) => void
  onEdit: (id: string, updated: CompEvent) => void
  onDelete: (id: string) => void
}) {
  const today = useToday()
  const [open, setOpen] = useState(false)

  // Add-new state
  const [addingSalary, setAddingSalary] = useState(false)
  const [newSalDate, setNewSalDate] = useState(today)
  const [newSalAmt, setNewSalAmt] = useState('')
  const [addingBonus, setAddingBonus] = useState(false)
  const [newBonDate, setNewBonDate] = useState(today)
  const [newBonAmt, setNewBonAmt] = useState('')
  const [newBonNote, setNewBonNote] = useState('')

  // Inline-edit state
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editSalDate, setEditSalDate] = useState('')
  const [editSalAmt, setEditSalAmt] = useState('')
  const [editBonDate, setEditBonDate] = useState('')
  const [editBonAmt, setEditBonAmt] = useState('')
  const [editBonNote, setEditBonNote] = useState('')

  const salaryEvents = events
    .filter((e): e is SalaryEvent => e.type === 'salary')
    .sort((a, b) => a.effective_date.localeCompare(b.effective_date))
  const bonusEvents = events
    .filter((e): e is BonusEvent => e.type === 'bonus')
    .sort((a, b) => b.date.localeCompare(a.date) || b.amount - a.amount)

  const hasAnyData = events.length > 0

  // ── Smart-default openers ─────────────────────────────────────────────────

  function openAddSalary() {
    setEditingId(null)
    const latest = salaryEvents[salaryEvents.length - 1]?.effective_date
    if (latest) {
      const [y, mo, d] = latest.split('-')
      setNewSalDate(`${parseInt(y) + 1}-${mo}-${d}`)
    } else {
      setNewSalDate(today)
    }
    setNewSalAmt('')
    setAddingSalary(true)
  }

  function openAddBonus() {
    setEditingId(null)
    const latestDate = bonusEvents.length > 0 ? bonusEvents[0].date : `${currentYear() - 1}-12-31`
    const [y, mo, d] = latestDate.split('-')
    setNewBonDate(`${parseInt(y) + 1}-${mo}-${d}`)
    setNewBonAmt('')
    setNewBonNote('')
    setAddingBonus(true)
  }

  // ── Add submit ────────────────────────────────────────────────────────────

  function submitSalary() {
    const amount = parseDollar(newSalAmt)
    if (amount == null || !newSalDate) return
    onAdd({ id: crypto.randomUUID(), type: 'salary', effective_date: newSalDate, amount })
    setAddingSalary(false)
  }

  function submitBonus() {
    const amount = parseDollar(newBonAmt)
    if (amount == null || !newBonDate) return
    onAdd({ id: crypto.randomUUID(), type: 'bonus', date: newBonDate, amount, note: newBonNote.trim() || undefined })
    setAddingBonus(false)
  }

  // ── Edit ──────────────────────────────────────────────────────────────────

  function startEditSalary(e: SalaryEvent) {
    setAddingSalary(false)
    setEditingId(e.id)
    setEditSalDate(e.effective_date)
    setEditSalAmt(String(e.amount))
  }

  function startEditBonus(e: BonusEvent) {
    setAddingBonus(false)
    setEditingId(e.id)
    setEditBonDate(e.date)
    setEditBonAmt(String(e.amount))
    setEditBonNote(e.note ?? '')
  }

  function saveEditSalary(id: string) {
    const amount = parseDollar(editSalAmt)
    if (amount == null || !editSalDate) return
    onEdit(id, { id, type: 'salary', effective_date: editSalDate, amount })
    setEditingId(null)
  }

  function saveEditBonus(id: string) {
    const amount = parseDollar(editBonAmt)
    if (amount == null || !editBonDate) return
    onEdit(id, { id, type: 'bonus', date: editBonDate, amount, note: editBonNote.trim() || undefined })
    setEditingId(null)
  }

  const inputCls = 'rounded border border-cs-border-strong bg-cs-surface px-2 py-0.5 text-xs text-cs-text placeholder-cs-muted focus:border-rose-400 focus:outline-none'

  return (
    <div className="rounded-xl border border-cs-border bg-cs-raised">
      <DisclosureButton
        aria-expanded={open}
        onClick={() => setOpen(o => !o)}
        className="w-full px-4 py-2.5 text-sm font-medium text-cs-text-2"
      >
        <span className="flex items-center gap-2">
          Salary & bonus
          {hasAnyData && (
            <span className="rounded-full bg-cs-brand/10 px-1.5 py-0.5 text-[10px] text-cs-brand">
              {events.length} {events.length === 1 ? 'entry' : 'entries'}
            </span>
          )}
        </span>
      </DisclosureButton>

      {open && (
        <div className="space-y-5 border-t border-cs-border px-4 pb-4 pt-3">
          <p className="text-[11px] text-cs-text-2">
            {readOnly
              ? 'Salary changes and bonuses recorded by the data owner. Salary is prorated when it changes mid-year.'
              : 'Track salary changes (effective any date, prorated automatically) and bonuses (any date). When filled in, the year breakdown shows total comp. Saved automatically.'}
          </p>

          {/* Salary history */}
          <div>
            <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-cs-text-2">Salary history</p>
            {salaryEvents.length === 0 ? (
              <p className="text-xs text-cs-muted">No salary changes recorded yet.</p>
            ) : (
              <div className="space-y-1.5">
                {salaryEvents.map(e => (
                  <div key={e.id}>
                    {editingId === e.id ? (
                      <form className="flex flex-wrap items-end gap-2 py-0.5" onSubmit={event => { event.preventDefault(); saveEditSalary(e.id) }}>
                        <label className="flex flex-col gap-0.5">
                          <span className="text-xs text-cs-text-2">Effective date</span>
                          <DateInput
                            value={editSalDate}
                            onChange={ev => setEditSalDate(ev.target.value)}
                            className={inputCls}
                            autoFocus
                          />
                        </label>
                        <label className="flex flex-col gap-0.5">
                          <span className="text-xs text-cs-text-2">Annual salary</span>
                          <input
                            type="text"
                            inputMode="numeric"
                            value={editSalAmt}
                            onChange={ev => setEditSalAmt(ev.target.value)}
                            className={`w-32 ${inputCls}`}
                          />
                        </label>
                        <button
                          type="submit"
                          className="rounded bg-rose-600 px-3 py-0.5 text-xs font-medium text-white hover:bg-rose-700"
                        >
                          Save
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingId(null)}
                          className="text-xs text-cs-muted hover:text-cs-text-2"
                        >
                          Cancel
                        </button>
                      </form>
                    ) : (
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-xs text-cs-text-2">
                          Effective <span className="tabular-nums">{e.effective_date}</span>
                          {' — '}
                          <span className="tabular-nums text-cs-text">{fmt$(e.amount)}/yr</span>
                        </span>
                        {!readOnly && (
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => startEditSalary(e)}
                              className="text-xs text-cs-text-2 hover:text-cs-text-2"
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              onClick={() => onDelete(e.id)}
                              className="text-cs-muted hover:text-red-500"
                              aria-label="Delete"
                            >
                              ×
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
            {!readOnly && (
              addingSalary ? (
                <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={event => { event.preventDefault(); submitSalary() }}>
                  <label className="flex flex-col gap-0.5">
                    <span className="text-xs text-cs-text-2">Effective date</span>
                    <DateInput
                      value={newSalDate}
                      onChange={e => setNewSalDate(e.target.value)}
                      className={inputCls}
                      autoFocus
                    />
                  </label>
                  <label className="flex flex-col gap-0.5">
                    <span className="text-xs text-cs-text-2">Annual salary</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="$0"
                      value={newSalAmt}
                      onChange={e => setNewSalAmt(e.target.value)}
                      className={`w-32 ${inputCls}`}
                    />
                  </label>
                  <button
                    type="submit"
                    className="rounded bg-rose-600 px-3 py-0.5 text-xs font-medium text-white hover:bg-rose-700"
                  >
                    Add
                  </button>
                  <button
                    type="button"
                    onClick={() => setAddingSalary(false)}
                    className="text-xs text-cs-muted hover:text-cs-text-2"
                  >
                    Cancel
                  </button>
                </form>
              ) : (
                <button
                  type="button"
                  onClick={openAddSalary}
                  className="mt-2 text-[11px] text-cs-brand hover:underline"
                >
                  + Add salary change
                </button>
              )
            )}
          </div>

          {/* Bonuses */}
          <div>
            <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-cs-text-2">Bonuses</p>
            {bonusEvents.length === 0 ? (
              <p className="text-xs text-cs-muted">No bonuses recorded yet.</p>
            ) : (
              <div className="space-y-1.5">
                {bonusEvents.map(e => (
                  <div key={e.id}>
                    {editingId === e.id ? (
                      <form className="mt-1 flex flex-wrap items-end gap-2 py-0.5" onSubmit={event => { event.preventDefault(); saveEditBonus(e.id) }}>
                        <label className="flex flex-col gap-0.5">
                          <span className="text-xs text-cs-text-2">Date</span>
                          <DateInput
                            value={editBonDate}
                            onChange={ev => setEditBonDate(ev.target.value)}
                            className={inputCls}
                            autoFocus
                          />
                        </label>
                        <label className="flex flex-col gap-0.5">
                          <span className="text-xs text-cs-text-2">Amount</span>
                          <input
                            type="text"
                            inputMode="numeric"
                            value={editBonAmt}
                            onChange={ev => setEditBonAmt(ev.target.value)}
                            className={`w-32 ${inputCls}`}
                          />
                        </label>
                        <label className="flex flex-col gap-0.5">
                          <span className="text-xs text-cs-text-2">Note (optional)</span>
                          <input
                            type="text"
                            value={editBonNote}
                            onChange={ev => setEditBonNote(ev.target.value)}
                            className={`w-36 ${inputCls}`}
                          />
                        </label>
                        <button
                          type="submit"
                          className="rounded bg-rose-600 px-3 py-0.5 text-xs font-medium text-white hover:bg-rose-700"
                        >
                          Save
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingId(null)}
                          className="text-xs text-cs-muted hover:text-cs-text-2"
                        >
                          Cancel
                        </button>
                      </form>
                    ) : (
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-xs text-cs-text-2">
                          <span className="tabular-nums">{e.date}</span>
                          {' — '}
                          <span className="tabular-nums text-cs-text">{fmt$(e.amount)}</span>
                          {e.note && <span className="text-cs-muted"> · {e.note}</span>}
                        </span>
                        {!readOnly && (
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => startEditBonus(e)}
                              className="text-xs text-cs-text-2 hover:text-cs-text-2"
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              onClick={() => onDelete(e.id)}
                              className="text-cs-muted hover:text-red-500"
                              aria-label="Delete"
                            >
                              ×
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
            {!readOnly && (
              addingBonus ? (
                <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={event => { event.preventDefault(); submitBonus() }}>
                  <label className="flex flex-col gap-0.5">
                    <span className="text-xs text-cs-text-2">Date</span>
                    <DateInput
                      value={newBonDate}
                      onChange={e => setNewBonDate(e.target.value)}
                      className={inputCls}
                      autoFocus
                    />
                  </label>
                  <label className="flex flex-col gap-0.5">
                    <span className="text-xs text-cs-text-2">Amount</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="$0"
                      value={newBonAmt}
                      onChange={e => setNewBonAmt(e.target.value)}
                      className={`w-32 ${inputCls}`}
                    />
                  </label>
                  <label className="flex flex-col gap-0.5">
                    <span className="text-xs text-cs-text-2">Note (optional)</span>
                    <input
                      type="text"
                      placeholder="e.g. performance"
                      value={newBonNote}
                      onChange={e => setNewBonNote(e.target.value)}
                      className={`w-36 ${inputCls}`}
                    />
                  </label>
                  <button
                    type="submit"
                    className="rounded bg-rose-600 px-3 py-0.5 text-xs font-medium text-white hover:bg-rose-700"
                  >
                    Add
                  </button>
                  <button
                    type="button"
                    onClick={() => setAddingBonus(false)}
                    className="text-xs text-cs-muted hover:text-cs-text-2"
                  >
                    Cancel
                  </button>
                </form>
              ) : (
                <button
                  type="button"
                  onClick={openAddBonus}
                  className="mt-2 text-[11px] text-cs-brand hover:underline"
                >
                  + Add bonus
                </button>
              )
            )}
          </div>
        </div>
      )}
    </div>
  )
}

// ── Main component ────────────────────────────────────────────────────────────

export default function CompCalculator() {
  const { viewing } = useViewing()
  return <CompCalculatorAccount key={viewing?.invitationId ?? 'me'} />
}

function CompCalculatorAccount() {
  const { hash } = useLocation()
  const today = useToday()
  const { viewing } = useViewing()
  const vid = viewing?.invitationId
  const fetcher = useCallback(async (): Promise<AllData> => {
    const [loans, prices, sales, taxSettings, dashboard, payments, grants] = await Promise.all([
      vid ? api.getSharedLoans(vid) : api.getLoans(),
      vid ? api.getSharedPrices(vid) : api.getPrices(),
      vid ? api.getSharedSales(vid) : api.getSales(),
      vid ? api.getSharedTaxSettings(vid) : api.getTaxSettings(),
      vid ? api.getSharedDashboard(vid) : api.getDashboard(),
      vid ? Promise.resolve([] as LoanPaymentEntry[]) : api.getLoanPayments(),
      vid ? api.getSharedGrants(vid) : api.getGrants(),
    ])
    return { loans, payments, prices, sales, taxSettings, dashboard, grants }
  }, [vid])
  const { data, loading, error } = useApiData<AllData>(fetcher)

  // The account's setting is the default; a toggle on this page overrides it for
  // this session only. Copying the setting into state with an effect meant the
  // page rendered once with the wrong answer before correcting itself.
  const [deductOverride, setDeductOverride] = useState<boolean | null>(null)
  const [show3y, setShow3y] = useState<boolean>(false)
  const [show5y, setShow5y] = useState<boolean>(false)
  const [taxEquivView, setTaxEquivView] = useState<boolean>(false)
  const [showTotal, setShowTotal] = useState<boolean>(false)
  const [selectedYear, setSelectedYear] = useState<number | null>(null)
  const [exitDate, setExitDate] = useState<string | null>(null)
  const [exitSaveError, setExitSaveError] = useState('')
  const [compSaveError, setCompSaveError] = useState('')
  const pendingPlanningSave = useRef<PlanningSave | null>(null)
  const pendingExitSave = useRef<PlanningSave | null>(null)
  const [compEvents, setCompEvents] = useState<CompEvent[]>([])
  const compEventsDirtyRef = useRef(false)
  const retirementParamsRef = useRef<Record<string, unknown>>({})
  const exitSaveController = useRef<AbortController | null>(null)
  useEffect(() => () => exitSaveController.current?.abort(), [vid])

  const deductOn = deductOverride ?? data?.taxSettings?.deduct_investment_interest ?? false

  useEffect(() => {
    const load = vid
      ? api.getSharedRetirementParams(vid)
      : api.getRetirementParams()
    load.then(r => {
      const params = (r.params ?? {}) as Record<string, unknown>
      retirementParamsRef.current = params
      if (typeof params.retirementDate === 'string' && params.retirementDate) {
        setExitDate(params.retirementDate)
      }
    }).catch(() => {})
  }, [vid])

  useEffect(() => {
    const load = vid ? api.getSharedCompEntries(vid) : api.getCompEntries()
    load.then(r => {
      // Support both old dict format and new array format gracefully
      const raw = r.entries as unknown
      if (Array.isArray(raw)) {
        // Migrate old bonus events that stored `year` (number) instead of `date` (YYYY-MM-DD)
        const migrated = (raw as Array<Record<string, unknown>>).map(e => {
          if (e.type === 'bonus' && typeof e.year === 'number' && !e.date) {
            return { ...e, date: `${e.year}-12-31`, year: undefined }
          }
          return e
        })
        setCompEvents(migrated as unknown as CompEvent[])
      }
      // Old per-year dict format is silently dropped (no real data ever stored in it)
    }).catch(() => {})
  }, [vid])

  useEffect(() => {
    if (vid || !compEventsDirtyRef.current) return
    const controller = new AbortController()
    let pending: Promise<boolean> | undefined
    function save() {
      clearTimeout(timer)
      if (pending) return pending
      setCompSaveError('')
      pending = api.saveCompEntries(compEvents, controller.signal).then(() => {
        if (controller.signal.aborted) return false
        compEventsDirtyRef.current = false
        return true
      }).catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setCompSaveError(error instanceof Error ? error.message : 'Unable to save pay entries')
          pending = undefined
        }
        return false
      })
      return pending
    }
    const timer = setTimeout(save, 500)
    pendingPlanningSave.current = save
    return () => {
      clearTimeout(timer)
      controller.abort()
      pendingPlanningSave.current = null
    }
  }, [compEvents, vid])

  function handleExitDateChange(date: string | null) {
    setExitDate(date)
    if (!vid) {
      const merged = { ...retirementParamsRef.current }
      if (date) {
        merged.retirementDate = date
      } else {
        delete merged.retirementDate
      }
      retirementParamsRef.current = merged
      setExitSaveError('')
      exitSaveController.current?.abort()
      const controller = new AbortController()
      exitSaveController.current = controller
      let pending: Promise<boolean> | undefined
      function save() {
        if (pending) return pending
        setExitSaveError('')
        pending = api.saveRetirementParams(merged, controller.signal).then(() => !controller.signal.aborted).catch((error: unknown) => {
          if (!controller.signal.aborted) {
            setExitSaveError(error instanceof Error ? error.message : 'Unable to save planned exit date')
            pending = undefined
          }
          return false
        })
        return pending
      }
      pendingExitSave.current = save
      void save()
    }
  }

  const m = data ? ordinaryRate(data.taxSettings) : 0
  const c = data ? capGainsRate(data.taxSettings) : 0
  const chartColors = useChartColors()

  const rows: YearRow[] = useMemo(() => {
    if (!data) return []
    const years = new Set<number>()
    for (const l of data.loans) years.add(l.loan_year)
    for (const p of data.prices) years.add(parseInt(p.effective_date.slice(0, 4)))
    if (!years.size) return []
    const awardsByYear = awardedShareCompByYear(data.grants, data.prices, exitDate)
    const horizon = Math.max(Number(today.slice(0, 4)), ...years)
    for (const year of awardsByYear.keys()) {
      if (year <= horizon) years.add(year)
    }
    const min = Math.min(...years)
    const max = Math.max(...years)
    const raw: YearRow[] = []
    for (let y = min; y <= max; y++) {
      const row = computeYearRow(data, y, m, c, deductOn, exitDate, compEvents, awardsByYear)
      if (row) raw.push(row)
    }
    // Post-process: compute rolling averages of salary+bonus and add to stock-comp rolling totals
    return raw.map((row, i) => {
      function sbAvg(w: number): number | null {
        if (i < w - 1) return null
        // Require consecutive years with no gaps
        for (let j = i - w + 1; j < i; j++) {
          if (raw[j + 1].year !== raw[j].year + 1) return null
        }
        let sum = 0
        for (let j = i - w + 1; j <= i; j++) sum += raw[j].salary + raw[j].bonus
        return sum / w
      }
      const sb3 = sbAvg(3)
      const sb5 = sbAvg(5)
      return {
        ...row,
        totalComp3y: row.comp3y != null ? row.comp3y + (sb3 ?? 0) : null,
        totalComp5y: row.comp5y != null ? row.comp5y + (sb5 ?? 0) : null,
        totalTaxEquiv3y: row.taxEquiv3y != null ? row.taxEquiv3y + (sb3 ?? 0) : null,
        totalTaxEquiv5y: row.taxEquiv5y != null ? row.taxEquiv5y + (sb5 ?? 0) : null,
      }
    })
  }, [data, m, c, deductOn, exitDate, compEvents, today])

  // Which year the table is showing. Until the reader picks one — or when the
  // one they picked is no longer in `rows` — this year is shown, or the last.
  // Settling that here rather than in an effect means the first paint already
  // has a row selected instead of correcting itself a frame later.
  const defaultYear = rows.find(r => r.year === currentYear())?.year ?? rows[rows.length - 1]?.year ?? null
  const shownYear = selectedYear != null && rows.some(r => r.year === selectedYear)
    ? selectedYear
    : defaultYear

  const hasComparison = !loading && !error && rows.length > 0
  useEffect(() => {
    if (!vid && hasComparison) accountUsage('compensation')
  }, [vid, hasComparison])

  if (loading) return <p className="text-xs text-cs-muted">Loading…</p>
  if (error) return <p className="text-xs text-red-600 dark:text-red-400">Error: {error}</p>
  if (!data) return null

  const activeSection = COMP_SECTIONS.find(section => section.hash === hash) ?? COMP_SECTIONS[0]
  const selectedRow = shownYear != null ? rows.find(r => r.year === shownYear) ?? null : null
  const selectedMetric = showTotal ? (taxEquivView ? 'totalTaxEquiv' : 'totalComp') : (taxEquivView ? 'taxEquiv' : 'comp')
  const metricLabel = showTotal
    ? (taxEquivView ? 'total pretax-equivalent compensation' : 'total compensation')
    : (taxEquivView ? 'pretax-equivalent stock compensation' : 'stock compensation')
  const hasProjected = rows.some(r => r.isProjected)

  return (
    <div className="campus-study space-y-5">
      <PlanningNavigation view="compensation" beforeNavigate={() => finishPlanningSave(pendingPlanningSave, pendingExitSave)} />
      {compSaveError && <p role="alert" className="text-sm text-cs-text">Pay entries not saved. {compSaveError}</p>}
      <div>
        <p className="text-xs font-semibold uppercase tracking-[0.14em] text-cs-text-2">The arithmetic study</p>
        <h1 className="mt-1 font-serif text-2xl font-semibold text-cs-text">Total Comp Calculator</h1>
        <EquityTerms terms={['vesting', 'grant', 'basis', 'loan', 'tax']} />
      </div>

      <div role="region" aria-label="Selected year compensation" className="sticky top-[calc(var(--app-chrome-height,4rem)+.25rem)] z-20 rounded-xl border border-cs-border bg-cs-surface px-4 py-3 text-sm font-semibold text-cs-text shadow-card">
        {selectedRow ? <>{selectedRow.year} {metricLabel} · {fmt$(selectedRow[selectedMetric])}</> : 'Compensation available when price history is complete'}
      </div>
      <SectionNavigation title="Calculator sections" categories={COMP_SECTIONS} active={activeSection} compact>
        <div className="space-y-3" hidden={activeSection.hash !== '#pay'}>
          <CompEventsEditor
            events={compEvents}
            readOnly={!!vid}
            onAdd={event => {
              setCompEvents(prev => [...prev, event])
              compEventsDirtyRef.current = true
            }}
            onEdit={(id, updated) => {
              setCompEvents(prev => prev.map(e => e.id === id ? updated : e))
              compEventsDirtyRef.current = true
            }}
            onDelete={id => {
              setCompEvents(prev => prev.filter(e => e.id !== id))
              compEventsDirtyRef.current = true
            }}
          />

        </div>
        <div className="space-y-3" hidden={activeSection.hash !== '#stock'}>
          <Card pad="sm" className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-xs font-medium text-cs-text">
              <span>Planned exit date</span>
              <DateInput
                value={exitDate ?? ''}
                onChange={e => handleExitDateChange(e.target.value || null)}
                disabled={!!vid}
                className="rounded border border-cs-border-strong bg-cs-surface px-2 py-0.5 text-xs tabular-nums text-cs-text-2 disabled:opacity-50"
              />
            </label>
            {exitDate && !vid && (
              <button
                type="button"
                onClick={() => handleExitDateChange(null)}
                className="text-xs text-cs-muted hover:text-cs-text-2 "
              >
                Clear
              </button>
            )}
            {exitSaveError && <p role="alert" className="text-xs text-red-600">Exit date not saved: {exitSaveError}</p>}
            <p className="text-xs text-cs-text-2">
              {exitDate
                ? 'Comp reduced for shares that would not vest before this date. Synced with Retirement tab.'
                : 'Optional · synced with Retirement tab · excludes unvested shares from comp calculations'}
            </p>
          </Card>

          {rows.length > 0 && (
            <label className={cardClass('sm', 'flex cursor-pointer items-center gap-2')}>
              <input
                type="checkbox"
                checked={deductOn}
                onChange={e => setDeductOverride(e.target.checked)}
                className="rounded"
              />
              <div>
                <p className="text-xs font-medium text-cs-text">Deduct loan interest as investment-interest expense</p>
                <p className="mt-0.5 text-xs text-cs-text-2">
                  If you itemize and use Form 4952, your interest cost is reduced by your marginal ordinary income rate ({fmtPct(m, 1)}).
                </p>
              </div>
            </label>

          )}
        </div>
        {activeSection.hash === '#results' && (
          rows.length === 0 ? (
            <Card pad="md" className="text-xs text-cs-muted">
              Not enough price history yet. Add Dec 31 prices for at least two consecutive years in <em>More → Prices</em> to see comp by year.
            </Card>
          ) : (
            <>
              <Card pad="md" className="campus-graph-paper">
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  <p className="text-xs font-medium text-cs-text-2">
                    {showTotal
                      ? (taxEquivView ? 'Total pretax-equivalent salary by year' : 'Total comp by year')
                      : (taxEquivView ? 'Tax-equivalent salary by year' : 'Net comp by year')}
                  </p>
                  <label className="ml-auto flex items-center gap-1.5 text-[11px] text-cs-text-2">
                    <span>Year</span>
                    <select
                      value={shownYear ?? ''}
                      onChange={e => {
                        const y = parseInt(e.target.value)
                        if (!isNaN(y)) setSelectedYear(y)
                      }}
                      className="rounded border border-cs-border-strong bg-cs-surface px-1.5 py-0.5 text-[11px] tabular-nums text-cs-text-2 "
                    >
                      {rows.map(r => (
                        <option key={r.year} value={r.year}>
                          {r.year}{r.isProjected ? ' (projected)' : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    onClick={() => setTaxEquivView(s => !s)}
                    title="Show tax-equivalent salary"
                    className={`rounded-full border px-2.5 py-0.5 text-[10px] font-medium ${taxEquivView
                      ? 'border-emerald-400 bg-emerald-100 text-emerald-800 dark:border-emerald-600 dark:bg-emerald-950/40 dark:text-emerald-300'
                      : 'border-cs-border-strong bg-cs-surface text-cs-text-2 '}`}
                  >
                    Pretax salary equivalent
                  </button>
                  {compEvents.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowTotal(s => !s)}
                      title="Include salary and bonuses in chart"
                      className={`rounded-full border px-2.5 py-0.5 text-[10px] font-medium ${showTotal
                        ? 'border-rose-400 bg-rose-100 text-rose-800 dark:border-rose-600 dark:bg-rose-950/40 dark:text-rose-300'
                        : 'border-cs-border-strong bg-cs-surface text-cs-text-2 '}`}
                    >
                      Incl. salary
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setShow3y(s => !s)}
                    title="Toggle 3-year rolling average"
                    className={`rounded-full border px-2.5 py-0.5 text-[10px] font-medium ${show3y
                      ? 'border-sky-400 bg-sky-100 text-sky-800 dark:border-sky-600 dark:bg-sky-950/40 dark:text-sky-300'
                      : 'border-cs-border-strong bg-cs-surface text-cs-text-2 '}`}
                  >
                    3-year average
                  </button>
                  <button
                    type="button"
                    onClick={() => setShow5y(s => !s)}
                    title="Toggle 5-year rolling average"
                    className={`rounded-full border px-2.5 py-0.5 text-[10px] font-medium ${show5y
                      ? 'border-purple-400 bg-purple-100 text-purple-800 dark:border-purple-600 dark:bg-purple-950/40 dark:text-purple-300'
                      : 'border-cs-border-strong bg-cs-surface text-cs-text-2 '}`}
                  >
                    5-year average
                  </button>
                </div>
                <ResponsiveContainer width="100%" height={240}>
                  <ComposedChart
                    data={rows}
                    margin={{ top: 8, right: 8, left: -8, bottom: 0 }}
                    onClick={(state: { activeLabel?: string | number }) => {
                      if (state?.activeLabel != null) {
                        const y = typeof state.activeLabel === 'number' ? state.activeLabel : parseInt(String(state.activeLabel))
                        if (!isNaN(y)) setSelectedYear(y)
                      }
                    }}
                  >
                    <CartesianGrid strokeDasharray="3 3" stroke={chartColors.grid} />
                    <XAxis dataKey="year" tick={{ fontSize: 10, fill: chartColors.axis }} />
                    <YAxis
                      tick={{ fontSize: 10, fill: chartColors.axis }}
                      tickFormatter={(v: number) => v >= 1000 || v <= -1000 ? `${Math.round(v / 1000)}k` : `${v}`}
                    />
                    <Tooltip content={<ChartTooltip c={chartColors} useDeduction={deductOn} m={m} taxEquivView={taxEquivView} showTotal={showTotal} />} cursor={{ fill: 'rgba(225, 29, 72, 0.08)' }} />
                    <ReferenceLine y={0} stroke={chartColors.axis} strokeWidth={1} />
                    {rows.some(r => r.year === currentYear()) && (
                      <ReferenceLine x={currentYear()} stroke="#f59e0b" strokeDasharray="4 4" label={{ value: 'Today', fontSize: 10, fill: '#f59e0b', position: 'top' }} />
                    )}
                    {exitDate && (
                      <ReferenceLine x={parseInt(exitDate.slice(0, 4))} stroke="#6366f1" strokeDasharray="4 4" label={{ value: 'Exit', fontSize: 10, fill: '#6366f1', position: 'insideTopRight' }} />
                    )}
                    <Bar
                      dataKey={selectedMetric}
                      name={showTotal ? (taxEquivView ? 'Total pretax equiv' : 'Total comp') : (taxEquivView ? 'Tax equiv salary' : 'Net comp')}
                      radius={[2, 2, 0, 0]}
                    >
                      {rows.map(r => {
                        const selected = r.year === shownYear
                        const baseFill = r.afterExit ? '#9ca3af' : (selected ? '#9f1239' : '#e11d48')
                        const faded = r.isProjected || r.afterExit
                        return (
                          <Cell
                            key={r.year}
                            fill={baseFill}
                            fillOpacity={faded ? 0.4 : 1}
                            stroke={faded ? baseFill : 'none'}
                            strokeDasharray={faded ? '3 2' : undefined}
                            strokeWidth={faded ? 1 : 0}
                          />
                        )
                      })}
                    </Bar>
                    {show3y && (
                      <Line type="monotone" dataKey={showTotal ? (taxEquivView ? 'totalTaxEquiv3y' : 'totalComp3y') : (taxEquivView ? 'taxEquiv3y' : 'comp3y')} name="3-year average" stroke="#0284c7" strokeWidth={2} dot={false} connectNulls />
                    )}
                    {show5y && (
                      <Line type="monotone" dataKey={showTotal ? (taxEquivView ? 'totalTaxEquiv5y' : 'totalComp5y') : (taxEquivView ? 'taxEquiv5y' : 'comp5y')} name="5-year average" stroke="#7c3aed" strokeWidth={2} dot={false} connectNulls />
                    )}
                  </ComposedChart>
                </ResponsiveContainer>
                <p className="mt-1 text-xs text-cs-text-2">
                  Pick a year above or click a bar to see its breakdown.
                  {hasProjected ? ' Striped, lighter bars use estimated prices.' : ''}
                  {rows.some(r => r.afterExit) ? ' Gray bars are after your planned exit (comp not realized).' : ''}
                </p>
              </Card>

              <YearDetailPanel
                row={selectedRow}
                m={m}
                c={c}
                useDeduction={deductOn}
                year={shownYear ?? currentYear()}
              />

            </>
          )
        )}
        {activeSection.hash === '#guide' && <>
          <div className="rounded-xl border border-cs-border bg-cs-raised p-4 text-xs leading-relaxed text-cs-text-2 ">
            <p className="mb-2">
              Epic's stock purchase program isn't a salary or a free stock grant — it's a low-rate <strong>loan</strong>{' '}
              Epic gives you to buy company stock. That makes it hard to compare with offers structured as cash + RSUs.
            </p>
            <p className="mb-2">In one number, your annual comp from the program is:</p>
            <p className="font-mono text-[11px]">stock comp = (stock appreciation %) × (opening loan principal) − (interest paid) + (awarded shares)</p>
            <p className="mt-2">
              The January 1 price change applies to the loan balance on December 31 of the previous year.
              The Results chart shows that figure for every year we have price data for. Pick a year (or click a bar) to see the breakdown.
              Toggle the rolling-average overlays to smooth out spikes from Epic's annual repricing.
            </p>
            <p className="mt-2">
              Catch-Up, Free, and Developer Bonus Shares are valued at vest, or at exercise with an 83(b) election.
              A planned exit counts only shares vested by that date. Enter year-end bonuses under Pay.
              Award dates need a share price effective on or before that date.
            </p>
          </div>
          <div className="rounded-xl border border-cs-border bg-cs-raised p-4 text-xs leading-relaxed text-cs-text-2 ">
            <p>
              <strong>Equivalent pretax salary</strong> is what you'd need in pretax salary (taxed at your ordinary income rate of{' '}
              <strong>{fmtPct(m, 1)}</strong>) to net the same after-tax dollars. Loan-funded gains use your blended long-term capital gains rate of <strong>{fmtPct(c, 1)}</strong>. Awarded shares use your ordinary income rate. Tweak rates in <Link to="/settings#tax" className="text-cs-brand dark:text-rose-300 underline">tax settings</Link>.
            </p>
            <p className="mt-2 text-cs-muted">
              Estimates only — actual outcomes depend on AMT, state rules, and how your investment-interest deduction interacts with the rest of your return.
            </p>
          </div>
        </>}
      </SectionNavigation>

      <footer className="pt-4 text-center text-xs text-cs-text-2">
        As of {today}. All calculations are local to your browser.
      </footer>
    </div>
  )
}
