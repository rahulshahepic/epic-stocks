import type { GrantEntry, LoanEntry, LoanPaymentEntry, PriceEntry, SaleEntry } from '../../api.ts'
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
} from './CompCalculator.math.ts'

export interface CompensationData {
  loans: LoanEntry[]
  payments: LoanPaymentEntry[]
  prices: PriceEntry[]
  sales: SaleEntry[]
  grants: GrantEntry[]
}

export interface SalaryEvent {
  id: string
  type: 'salary'
  effective_date: string // YYYY-MM-DD
  amount: number         // annual salary rate effective on this date
}

export interface BonusEvent {
  id: string
  type: 'bonus'
  date: string    // YYYY-MM-DD — determines which year's row it appears in
  amount: number
  note?: string
}

export type CompEvent = SalaryEvent | BonusEvent

/** The oldest bonus rows stored a year rather than a payment date. */
export function normalizeCompEvents(raw: unknown): CompEvent[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((event): event is Record<string, unknown> =>
    event !== null && typeof event === 'object',
  ).map(event => event.type === 'bonus' && typeof event.year === 'number' && !event.date
    ? { ...event, date: `${event.year}-12-31`, year: undefined }
    : event,
  ) as unknown as CompEvent[]
}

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
export function annualSalaryForYear(events: CompEvent[], year: number): number {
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

export function bonusesForYear(events: CompEvent[], year: number): BonusEvent[] {
  return events.filter((e): e is BonusEvent => e.type === 'bonus' && parseInt(e.date.slice(0, 4)) === year)
}

// ── Row types ─────────────────────────────────────────────────────────────────

export interface YearRow {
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

function isYearProjected(prices: PriceEntry[], year: number): boolean {
  const end = priceRecordAt(prices, `${year}-12-31`)
  const start = priceRecordAt(prices, `${year - 1}-12-31`)
  return !!(end?.is_estimate || start?.is_estimate)
}

function computeYearRow(
  data: CompensationData,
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

export function compensationRows(
  data: CompensationData,
  m: number,
  c: number,
  deductOn: boolean,
  exitDate: string | null,
  rawCompEvents: unknown,
  today: string,
): YearRow[] {
  const years = new Set<number>()
  for (const l of data.loans) years.add(l.loan_year)
  for (const p of data.prices) years.add(parseInt(p.effective_date.slice(0, 4)))
  if (!years.size) return []
  const compEvents = normalizeCompEvents(rawCompEvents)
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
}
