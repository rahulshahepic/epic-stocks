import { accountUsage } from '../productUsage.ts'
import { reportDateErrors } from '../../scaffold/components/ui/dateValidation.ts'
import { RecordListControls } from '../components/RecordListControls.tsx'
import { useRecordList } from '../hooks/useRecordList.ts'
import { Link } from 'react-router-dom'
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { useIsMobile } from '../hooks/useIsMobile.ts'
import { api, ConflictError } from '../../api.ts'
import type { NiitFilingStatus, PriceEntry, SaleEntry, SaleEstimate, TaxBreakdown, TaxSettings, TrancheLine, TrancheAllocation } from '../../api.ts'
import { useApiData } from '../hooks/useApiData.ts'
import { broadcastChange, useDataSync } from '../hooks/useDataSync.ts'
import { useConfig } from '../../scaffold/hooks/useConfig.ts'
import { useViewing } from '../../scaffold/contexts/viewing.ts'
import { fmtFullDate, fmtNum, fmtPct, fmtPrice as fmtUSD } from '../format.ts'
import { Field, FIELD_INPUT_CLASS } from '../../scaffold/components/ui/Field.tsx'
import { ConflictBanner } from '../../scaffold/components/ui/ConflictBanner.tsx'
import { DEFAULT_RATES, ratesFromDefaults, ratesFromSale, type TaxRates } from './salesTaxRates.ts'
import { Card } from '../../scaffold/components/ui/Card.tsx'
import { useToday } from '../dateUtils.ts'
import { annualSalaryForYear, bonusesForYear, normalizeCompEvents, type CompEvent } from './compensation-results.ts'

type SaleMethod = 'fifo' | 'lifo' | 'epic_lifo' | 'manual_tranche'

type SaleForm = {
  date: string
  shares: number
  price_per_share: number
  notes: string
  loan_id: number | null
  is_generated?: boolean
}
type Mode = 'list' | 'add' | 'edit'

function manualShares(line: TrancheLine, allocations: Record<string, number>) {
  const key = `${line.vest_date}|${line.grant_year}|${line.grant_type}`
  return allocations[key] ?? (Object.keys(allocations).length ? 0 : line.allocated_shares)
}

function buildLotOverrides(
  lines: TrancheLine[],
  manualAlloc: Record<string, number>,
): Array<{ vest_date: string; grant_year: number | null; grant_type: string | null; basis_price: number; shares: number }> {
  return lines
    .map(line => {
      const shares = manualShares(line, manualAlloc)
      if (shares <= 0) return null
      return { vest_date: line.vest_date, grant_year: line.grant_year, grant_type: line.grant_type, basis_price: line.basis_price, shares }
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
}

export function TrancheTable({
  lines, loading, manual, manualAlloc, onManualChange, date: saleDate,
}: {
  lines: TrancheLine[]; loading: boolean; manual: boolean
  manualAlloc: Record<string, number>; onManualChange: (key: string, shares: number) => void; date: string
}) {
  if (loading) return <p className="px-1 text-xs text-cs-text-2">Loading lots…</p>
  if (!lines.length) return <p className="px-1 text-xs text-cs-text-2">No vested shares at this date</p>
  const displayLines = manual ? lines : lines.filter(l => l.allocated_shares > 0)
  if (!manual && displayLines.length === 0) return null
  const totalAlloc = lines.reduce((s, l) => {
    return s + (manual ? manualShares(l, manualAlloc) : l.allocated_shares)
  }, 0)
  return (
    <div role="region" aria-label="Lot allocation table" tabIndex={0} className="overflow-x-auto rounded-md border border-cs-border bg-cs-raised/50">
      <div className="border-b border-cs-border px-1 sm:px-3 py-1.5 ">
        <span className="text-[10px] font-semibold uppercase tracking-wide text-cs-muted">
          Lot Allocation{saleDate ? ` at ${saleDate}` : ''}
        </span>
      </div>
      <table className="w-full text-xs">
        <thead>
          <tr className="text-[10px] text-cs-text-2">
            <th className="px-1 sm:px-3 py-1 text-left font-medium">Grant</th>
            <th className="px-1 sm:px-3 py-1 text-right font-medium">Basis</th>
            <th className="px-1 sm:px-3 py-1 text-right font-medium">Avail</th>
            <th className="px-1 sm:px-3 py-1 text-right font-medium">{manual ? 'Sell ✎' : 'Allocated'}</th>
            <th className="px-1 sm:px-3 py-1 text-right font-medium">Type</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
          {displayLines.map(line => {
            const key = `${line.vest_date}|${line.grant_year}|${line.grant_type}`
            const allocated = manual ? manualShares(line, manualAlloc) : line.allocated_shares
            return (
              <tr key={key} className="text-cs-text-2">
                <td className="px-1 sm:px-3 py-1">
                  <span>{line.grant_year ?? '—'} {line.grant_type ?? ''}</span>
                  <span className="ml-1 text-[10px] text-cs-text-2">{line.vest_date}</span>
                </td>
                <td className="px-1 sm:px-3 py-1 text-right tabular-nums">{fmtUSD(line.basis_price)}</td>
                <td className="px-1 sm:px-3 py-1 text-right tabular-nums">{fmtNum(line.available_shares)}</td>
                <td className="px-1 sm:px-3 py-1 text-right">
                  {manual ? (
                    <input
                      aria-label={`Shares from ${line.grant_year} ${line.grant_type} vested ${line.vest_date}`}
                      type="number" min="0" max={line.available_shares}
                      value={allocated}
                      onChange={e => onManualChange(key, Math.min(line.available_shares, Math.max(0, parseInt(e.target.value) || 0)))}
                      className="w-14 sm:w-20 rounded border border-cs-border-strong bg-cs-surface px-1.5 py-0.5 text-right text-xs text-cs-text "
                    />
                  ) : (
                    <span className={allocated > 0 ? 'tabular-nums font-medium' : 'text-cs-muted '}>{fmtNum(allocated)}</span>
                  )}
                </td>
                <td className="px-1 sm:px-3 py-1 text-right">
                  {allocated > 0 ? (
                    <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${line.is_lt ? 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300' : 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300'}`}>
                      {line.is_lt ? 'Long-term' : 'Short-term'}
                    </span>
                  ) : <span className="text-cs-muted ">—</span>}
                </td>
              </tr>
            )
          })}
        </tbody>
        {displayLines.length > 1 && (
          <tfoot>
            <tr className="border-t border-cs-border font-medium ">
              <td className="px-1 sm:px-3 py-1 text-cs-text-2">Total</td>
              <td />
              <td className="px-1 sm:px-3 py-1 text-right tabular-nums text-cs-text-2">{fmtNum(lines.reduce((s, l) => s + l.available_shares, 0))}</td>
              <td className="px-1 sm:px-3 py-1 text-right tabular-nums text-cs-text-2">{fmtNum(totalAlloc)}</td>
              <td />
            </tr>
          </tfoot>
        )}
      </table>
    </div>
  )
}

const emptyForm = (today: string): SaleForm => ({
  date: today,
  shares: 0,
  price_per_share: 0,
  notes: '',
  loan_id: null,
})

function priceAt(date: string, prices: PriceEntry[]): number {
  let last = 0
  for (const p of prices) {
    if (p.effective_date <= date) last = p.price
    else break
  }
  return last
}

function PencilIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-3.5 w-3.5">
      <path d="M2.695 14.763l-1.262 3.154a.5.5 0 00.65.65l3.155-1.262a4 4 0 001.343-.885L17.5 5.5a2.121 2.121 0 00-3-3L3.58 13.42a4 4 0 00-.885 1.343z" />
    </svg>
  )
}

export function TaxCard({ breakdown }: { breakdown: TaxBreakdown }) {
  const hasLT = breakdown.lt_shares > 0
  const hasST = breakdown.st_shares > 0
  const hasUnvested = breakdown.unvested_shares > 0
  const manualShortfall = breakdown.manual_lot_shortfall ?? 0
  const otherUnvested = Math.max(0, breakdown.unvested_shares - manualShortfall)
  const lots = breakdown.lots ?? []
  return (
    <section aria-label="Estimated Tax Breakdown" className="rounded-lg border border-green-200 bg-green-50 p-4 text-xs dark:border-green-800 dark:bg-green-900/20">
      <h3 className="mb-3 text-sm font-semibold text-cs-text">Estimated Tax Breakdown</h3>
      {manualShortfall > 0 && (
        <div role="alert" className="mb-3 rounded-md border border-yellow-300 bg-yellow-50 px-3 py-2 text-yellow-800 dark:border-yellow-700 dark:bg-yellow-900/20 dark:text-yellow-300">
          Warning: {fmtNum(manualShortfall)} {manualShortfall === 1 ? 'share from the manually selected lots is' : 'shares from the manually selected lots are'} no longer available on the sale date. The estimate treats their sale proceeds as ordinary income. Review the sale's lot selection.
        </div>
      )}
      {otherUnvested > 0 && (
        <div className="mb-3 rounded-md border border-yellow-300 bg-yellow-50 px-3 py-2 text-yellow-800 dark:border-yellow-700 dark:bg-yellow-900/20 dark:text-yellow-300">
          Warning: {fmtNum(otherUnvested)} shares may not yet be vested and could be taxed as ordinary income.
        </div>
      )}
      {lots.length > 0 && (
        <div className="mb-3">
          <table className="w-full">
            <thead>
              <tr className="text-cs-text-2">
                <th className="pb-1 text-left font-normal">Grant</th>
                <th className="pb-1 text-right font-normal">Shares</th>
                <th className="pb-1 text-right font-normal">Long-term</th>
                <th className="pb-1 text-right font-normal">Short-term</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-green-100 dark:divide-green-900/40">
              {lots.map((lot, i) => (
                <tr key={i} className="text-cs-text-2">
                  <td className="py-0.5">{lot.grant_year ?? '—'} {lot.grant_type ?? ''}</td>
                  <td className="py-0.5 text-right tabular-nums">{fmtNum(lot.shares)}</td>
                  <td className="py-0.5 text-right tabular-nums">{lot.lt_shares > 0 ? fmtNum(lot.lt_shares) : '—'}</td>
                  <td className="py-0.5 text-right tabular-nums">{lot.st_shares > 0 ? <span className="text-amber-800 dark:text-amber-300">{fmtNum(lot.st_shares)}</span> : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="mt-2 border-t border-green-200 dark:border-green-700" />
        </div>
      )}
      <div className="space-y-1">
        <Row label="Total from sale" value={fmtUSD(breakdown.gross_proceeds)} />
        {(hasLT || hasST) && <Row label="Cost basis" value={fmtUSD(breakdown.cost_basis)} />}
        {(hasLT || hasST) && <Row label="Net gain" value={fmtUSD(breakdown.net_gain)} bold />}
        {hasLT && (
          <VestedTaxRows
            period="Long-term" shares={breakdown.lt_shares} gain={breakdown.lt_gain}
            taxableGain={breakdown.taxable_lt_gain} rate={breakdown.lt_rate} tax={breakdown.lt_tax}
          />
        )}
        {hasST && (
          <VestedTaxRows
            period="Short-term" shares={breakdown.st_shares} gain={breakdown.st_gain}
            taxableGain={breakdown.taxable_st_gain} rate={breakdown.st_rate} tax={breakdown.st_tax}
          />
        )}
        {breakdown.niit_taxable_gain > 0 && (
          <Row
            label={`NIIT (${fmtPct(breakdown.niit_rate)}) on ${fmtUSD(breakdown.niit_taxable_gain)}`}
            value={fmtUSD(breakdown.niit_tax)}
          />
        )}
        {breakdown.net_gain > 0 && breakdown.niit_assumption === 'maximum' && (
          <p className="py-1 text-xs text-amber-800 dark:text-amber-300">
            Quick quote: NIIT assumes the entire net gain is taxable because filing status and pre-sale household MAGI were not provided.
          </p>
        )}
        {breakdown.niit_assumption === 'threshold' && breakdown.niit_threshold != null && (
          <p className="py-1 text-xs text-cs-text-2">
            NIIT uses {fmtUSD(breakdown.niit_pre_sale_magi ?? 0)} pre-sale MAGI and the {fmtUSD(breakdown.niit_threshold)} filing-status threshold.
          </p>
        )}
        {hasUnvested && (
          <Row
            label={` Unvested (${fmtNum(breakdown.unvested_shares)} shares) × ${fmtPct(breakdown.unvested_rate)}`}
            value={fmtUSD(breakdown.unvested_proceeds) + ' → ' + fmtUSD(breakdown.unvested_tax)}
          />
        )}
        <div className="my-2 border-t border-green-200 dark:border-green-700" />
        <Row label="Estimated total tax" value={fmtUSD(breakdown.estimated_tax)} bold />
        {breakdown.actual_tax_paid != null && <Row label="Actual tax paid" value={fmtUSD(breakdown.actual_tax_paid)} bold />}
        <Row label="Net after tax" value={fmtUSD(breakdown.net_proceeds)} bold />
      </div>
    </section>
  )
}

function VestedTaxRows({ period, shares, gain, taxableGain, rate, tax }: {
  period: string; shares: number; gain: number; taxableGain: number; rate: number; tax: number
}) {
  if (gain < 0) return <Row label={`${period} loss`} value={fmtUSD(gain)} />
  const offset = taxableGain < gain
  const label = offset ? `${period} gain after offset` : `${period} (${fmtNum(shares)} shares)`
  return (
    <>
      {offset && <Row label={`${period} gain before offset`} value={fmtUSD(gain)} />}
      <Row label={`${label} × ${fmtPct(rate)}`} value={`${fmtUSD(taxableGain)} → ${fmtUSD(tax)}`} />
    </>
  )
}

function Row({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <div className={`flex justify-between gap-4 ${bold ? 'font-semibold text-cs-text' : 'text-cs-text-2'}`}>
      <span>{label}</span>
      <span className="whitespace-nowrap tabular-nums">{value}</span>
    </div>
  )
}

export function TaxRateFields({ rates, onChange, onReset }: {
  rates: TaxRates
  onChange: (r: TaxRates) => void
  onReset?: () => void
}) {
  function set(key: keyof TaxRates, val: string) {
    onChange({ ...rates, [key]: key === 'lt_holding_days' ? parseInt(val) || 0 : parseFloat(val) || 0 })
  }
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-cs-text-2">Tax rates for this sale</span>
        {onReset && (
          <button type="button" onClick={onReset} className="text-xs min-h-11 text-rose-700 hover:underline dark:text-rose-300">
            Reset to defaults
          </button>
        )}
      </div>
      <div className="grid grid-cols-4 gap-2">
        <RateField label="Federal income" value={rates.federal_income_rate} onChange={v => set('federal_income_rate', v)} />
        <RateField label="Federal long-term gains" value={rates.federal_lt_cg_rate} onChange={v => set('federal_lt_cg_rate', v)} />
        <RateField label="Federal short-term gains" value={rates.federal_st_cg_rate} onChange={v => set('federal_st_cg_rate', v)} />
        <RateField label="Net investment income tax" value={rates.niit_rate} onChange={v => set('niit_rate', v)} />
        <RateField label="State income" value={rates.state_income_rate} onChange={v => set('state_income_rate', v)} />
        <RateField label="State long-term gains" value={rates.state_lt_cg_rate} onChange={v => set('state_lt_cg_rate', v)} />
        <RateField label="State short-term gains" value={rates.state_st_cg_rate} onChange={v => set('state_st_cg_rate', v)} />
        <label className="block">
          <span className="text-[10px] text-cs-muted">Long-term holding (days)</span>
          <input
            type="number"
            value={rates.lt_holding_days}
            onChange={e => set('lt_holding_days', e.target.value)}
            className="mt-0.5 block w-full rounded-md border border-cs-border-strong bg-cs-surface px-1.5 py-1 text-[11px] text-cs-text "
          />
        </label>
      </div>
    </div>
  )
}

function RateField({ label, value, onChange }: { label: string; value: number; onChange: (v: string) => void }) {
  return (
    <label className="block">
      <span className="text-[10px] text-cs-muted">{label}</span>
      <div className="relative mt-0.5">
        <input
          type="number"
          step="0.001"
          value={(value * 100).toFixed(2)}
          onChange={e => onChange(String(parseFloat(e.target.value) / 100))}
          className="block w-full rounded-md border border-cs-border-strong bg-cs-surface py-1 pl-1.5 pr-4 text-[11px] text-cs-text "
        />
        <span className="pointer-events-none absolute inset-y-0 right-1 flex items-center text-[10px] text-cs-text-2">%</span>
      </div>
    </label>
  )
}

function MoneyField({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return (
    <label className="block">
      <span className="text-xs text-cs-muted">{label}</span>
      <div className="relative mt-0.5">
        <span className="pointer-events-none absolute inset-y-0 left-2 flex items-center text-xs text-cs-text-2">$</span>
        <input
          aria-label={label}
          type="number"
          min="0"
          step="100"
          value={value}
          onChange={event => onChange(event.target.value)}
          className="block w-full rounded-md border border-cs-border-strong bg-cs-surface py-1.5 pl-5 pr-2 text-xs text-cs-text"
        />
      </div>
    </label>
  )
}

export default function Sales() {
  const records = useRecordList()
  const { viewing } = useViewing()
  const vid = viewing?.invitationId
  const readOnly = !!viewing
  const today = useToday()

  const config = useConfig()
  const epicMode = !!config?.epic_mode || readOnly
  const isMobile = useIsMobile()
  const fetchSales = useCallback(() => vid ? api.getSharedSales(vid) : api.getSales(), [vid])
  const { data: sales, loading, reload } = useApiData<SaleEntry[]>(fetchSales)
  const fetchTaxSettings = useCallback(() => vid ? api.getSharedTaxSettings(vid) : api.getTaxSettings(), [vid])
  const { data: taxSettings } = useApiData<TaxSettings>(fetchTaxSettings)
  const fetchPrices = useCallback(() => vid ? api.getSharedPrices(vid) : api.getPrices(), [vid])
  const { data: prices } = useApiData<PriceEntry[]>(fetchPrices)

  const [compEvents, setCompEvents] = useState<CompEvent[]>([])
  useEffect(() => {
    if (readOnly) return
    let active = true
    api.getCompEntries()
      .then(result => { if (active) setCompEvents(normalizeCompEvents(result.entries)) })
      .catch(() => {})
    return () => { active = false }
  }, [readOnly])

  const [expenseFunding, setExpenseFunding] = useState<Awaited<ReturnType<typeof api.getExpenseFundingPlans>>>({})
  useEffect(() => {
    if (readOnly) return
    let active = true
    api.getExpenseFundingPlans().then(plans => { if (active) setExpenseFunding(plans) }).catch(() => {})
    return () => { active = false }
  }, [readOnly])
  const tentativeSales = Object.values(expenseFunding).sort((a, b) => a.due_date.localeCompare(b.due_date))

  const [mode, setMode] = useState<Mode>('list')
  const [form, setForm] = useState<SaleForm>(() => emptyForm(today))
  const [taxRates, setTaxRates] = useState<TaxRates>(DEFAULT_RATES)
  const [editId, setEditId] = useState<number | null>(null)
  const [editVersion, setEditVersion] = useState(1)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)

  // Per-row tax state: cached breakdowns and expanded/loading sets
  const [breakdowns, setBreakdowns] = useState<Map<number, TaxBreakdown>>(new Map())
  const [expanded, setExpanded] = useState<Set<number>>(new Set())
  const [loadingTaxIds, setLoadingTaxIds] = useState<Set<number>>(new Set())
  // Fetch all tax breakdowns in one request when sales load (own data only)
  useEffect(() => {
    if (!sales || readOnly) return
    api.getAllSaleTaxes()
      .then(all => setBreakdowns(new Map(Object.entries(all).map(([k, v]) => [Number(k), v]))))
      .catch(() => {})
  }, [sales, readOnly])

  useDataSync('sales', reload)

  type InputMode = 'dollars' | 'shares'
  const [inputMode, setInputMode] = useState<InputMode>('dollars')
  const [dollarTarget, setDollarTarget] = useState('')
  const [estimate, setEstimate] = useState<SaleEstimate | null>(null)
  const [estimateLoading, setEstimateLoading] = useState(false)

  // Lot selection method + tranche allocation
  const [method, setMethod] = useState<SaleMethod>('epic_lifo')
  const [trancheAlloc, setTrancheAlloc] = useState<TrancheAllocation | null>(null)
  const [trancheLoading, setTrancheLoading] = useState(false)
  const [manualAlloc, setManualAlloc] = useState<Record<string, number>>({})

  // Actual tax paid (recording mode only)
  const [actualTaxPaid, setActualTaxPaid] = useState('')
  const [niitMode, setNiitMode] = useState<'compensation' | 'direct'>('compensation')
  const [storedNiitSource, setStoredNiitSource] = useState<'compensation' | 'direct' | null>(null)
  const [niitFilingStatus, setNiitFilingStatus] = useState<NiitFilingStatus | ''>('')
  const [spouseIncome, setSpouseIncome] = useState('')
  const [otherIncome, setOtherIncome] = useState('')
  const [pretaxDeductions, setPretaxDeductions] = useState('')
  const [directMagi, setDirectMagi] = useState('')

  const saleYear = Number(form.date.slice(0, 4))
  const savedSalary = Number.isFinite(saleYear) ? Math.round(annualSalaryForYear(compEvents, saleYear)) : 0
  const savedBonus = Number.isFinite(saleYear)
    ? bonusesForYear(compEvents, saleYear).reduce((total, bonus) => total + bonus.amount, 0)
    : 0
  const hasSavedSalary = Number.isFinite(saleYear) && compEvents.some(event =>
    event.type === 'salary' && event.effective_date <= `${saleYear}-12-31`,
  )
  const inputAmount = (value: string) => value === '' ? 0 : Number(value)
  const componentMagi = savedSalary + savedBonus + inputAmount(spouseIncome)
    + inputAmount(otherIncome) - inputAmount(pretaxDeductions)
  const niitInputsValid = (niitMode === 'direct' ? [directMagi] : [spouseIncome, otherIncome, pretaxDeductions])
    .every(value => value === '' || (Number.isFinite(Number(value)) && Number(value) >= 0))
  const niitPreSaleMagi = niitFilingStatus && niitInputsValid
    ? (niitMode === 'direct'
      ? (directMagi === '' ? null : Number(directMagi))
      : (hasSavedSalary ? Math.max(0, componentMagi) : null))
    : null
  const niitReady = niitPreSaleMagi != null

  // In Epic mode, price per share is always derived from the prices table
  useEffect(() => {
    if (!epicMode || !prices || mode === 'list') return
    setForm(f => ({ ...f, price_per_share: priceAt(f.date, prices) }))
  }, [form.date, epicMode, prices, mode])

  const actual = actualTaxPaid === '' || form.date > today ? null : Number(actualTaxPaid)
  const invalidTax = actual != null && (!Number.isFinite(actual) || actual < 0 || actual > 100_000_000)
  const [methodChanged, setMethodChanged] = useState(false)
  const automatic = method === 'manual_tranche' || (form.loan_id != null && !methodChanged)
    ? null : method
  const manualLots = useMemo(() => method === 'manual_tranche' && trancheAlloc
    ? buildLotOverrides(trancheAlloc.lines, manualAlloc) : null, [method, trancheAlloc, manualAlloc])
  const allocated = manualLots?.reduce((total, lot) => total + lot.shares, 0)
  const incomplete = method === 'manual_tranche' && form.shares > 0 && (
    allocated !== form.shares || trancheAlloc?.lines.some(line => manualShares(line, manualAlloc) > line.available_shares)
  )
  const [previewError, setPreviewError] = useState(false)

  useEffect(() => {
    setTrancheAlloc(null)
    setTrancheLoading(false)
    if (mode === 'list' || !form.date || form.shares <= 0) return
    let active = true
    setTrancheLoading(true)
    const timer = setTimeout(async () => {
      try {
        const result = await api.getTrancheAllocation({
          sale_date: form.date, shares: form.shares, method,
          loan_id: form.loan_id ?? undefined, use_payoff_default: form.loan_id != null && !methodChanged,
          exclude_sale_id: editId ?? undefined, lt_holding_days: taxRates.lt_holding_days,
        })
        if (active) setTrancheAlloc(result)
      } catch {
        if (active) setTrancheAlloc(null)
      } finally {
        if (active) setTrancheLoading(false)
      }
    }, 300)
    return () => { active = false; clearTimeout(timer) }
  }, [form.date, form.shares, method, mode, editId, taxRates.lt_holding_days, form.loan_id, methodChanged])

  useEffect(() => {
    setEstimate(null)
    setEstimateLoading(false)
    setPreviewError(false)
    if (mode === 'list' || !form.date || form.price_per_share <= 0 || invalidTax) return
    const target = inputMode === 'dollars' ? Number(dollarTarget) : null
    if (target != null ? !(target > 0) : !(form.shares > 0)) return
    if (method === 'manual_tranche' && form.shares > 0 && !manualLots) return
    if (target == null && incomplete) return
    let active = true
    setEstimateLoading(true)
    const timer = setTimeout(async () => {
      try {
        const result = await api.previewSale({
          ...taxRates, price_per_share: form.price_per_share, date: form.date,
          loan_id: form.loan_id, exclude_sale_id: editId ?? undefined,
          ...(target == null ? { shares: form.shares } : { target_net_cash: target }),
          lot_selection_method: automatic, lot_overrides: manualLots, actual_tax_paid: actual,
          niit_filing_status: niitReady && niitFilingStatus ? niitFilingStatus : null,
          niit_pre_sale_magi: niitPreSaleMagi,
          niit_income_source: niitReady ? (storedNiitSource ?? niitMode) : null,
        })
        if (!active) return
        setEstimate(result)
        if (!readOnly) accountUsage('exit_or_sale')
        if (target != null && form.shares !== result.shares_needed) {
          setForm(f => ({ ...f, shares: result.shares_needed }))
        }
      } catch {
        if (active) setPreviewError(true)
      } finally {
        if (active) setEstimateLoading(false)
      }
    }, 400)
    return () => { active = false; clearTimeout(timer) }
  }, [dollarTarget, form.shares, form.price_per_share, form.date, form.loan_id, inputMode, mode,
    method, automatic, actual, invalidTax, taxRates, editId, manualLots, incomplete, readOnly,
    niitFilingStatus, niitMode, niitPreSaleMagi, niitReady, storedNiitSource])

  function resetForm() {
    setForm(emptyForm(today))
    setTaxRates(ratesFromDefaults(taxSettings))
    setEditId(null)
    setEditVersion(1)
    setError('')
    setConflict(false)
    setDollarTarget('')
    setEstimate(null)
    setTrancheAlloc(null)
    setManualAlloc({})
    setActualTaxPaid('')
    setNiitMode('compensation')
    setStoredNiitSource(null)
    setNiitFilingStatus('')
    setSpouseIncome('')
    setOtherIncome('')
    setPretaxDeductions('')
    setDirectMagi('')
    setInputMode('dollars')
  }

  function openAdd() {
    resetForm()
    setTaxRates(ratesFromDefaults(taxSettings))
    const m = taxSettings?.lot_selection_method
    setMethod(m && ['fifo', 'lifo', 'epic_lifo', 'manual_tranche'].includes(m) ? m as SaleMethod : 'epic_lifo')
    setMethodChanged(false)
    setMode('add')
  }

  function openEdit(s: SaleEntry) {
    const {
      id, version,
      federal_income_rate, federal_lt_cg_rate, federal_st_cg_rate,
      niit_rate, state_income_rate, state_lt_cg_rate, state_st_cg_rate, lt_holding_days,
      lot_overrides, lot_selection_method, actual_tax_paid, sale_plan_id: _sp,
      niit_filing_status, niit_pre_sale_magi, niit_income_source,
      ...rest
    } = s
    setForm(rest as SaleForm)
    setTaxRates(ratesFromSale(s, taxSettings))
    setEditId(id)
    setEditVersion(version)
    setError('')
    setConflict(false)
    // Determine method from lot_overrides
    if (lot_overrides && lot_overrides.length > 0) {
      setMethod('manual_tranche')
      const alloc: Record<string, number> = {}
      for (const ov of lot_overrides) {
        alloc[`${ov.vest_date}|${ov.grant_year}|${ov.grant_type}`] = ov.shares
      }
      setManualAlloc(alloc)
    } else {
      const isPayoffSale = (rest as SaleForm).loan_id != null
      const m = isPayoffSale && taxSettings?.flexible_payoff_enabled
        ? lot_selection_method ?? taxSettings?.loan_payoff_method
        : lot_selection_method ?? taxSettings?.lot_selection_method
      setMethod(m && ['fifo', 'lifo', 'epic_lifo', 'manual_tranche'].includes(m) ? m as SaleMethod : 'epic_lifo')
      setManualAlloc({})
    }
    setActualTaxPaid(actual_tax_paid != null ? String(actual_tax_paid) : '')
    setNiitFilingStatus(niit_filing_status ?? '')
    setNiitMode(niit_pre_sale_magi != null ? 'direct' : 'compensation')
    setStoredNiitSource(niit_pre_sale_magi != null ? (niit_income_source ?? 'direct') : null)
    setDirectMagi(niit_pre_sale_magi != null ? String(niit_pre_sale_magi) : '')
    setSpouseIncome('')
    setOtherIncome('')
    setPretaxDeductions('')
    setInputMode('shares')
    setMethodChanged(lot_selection_method != null)
    setMode('edit')
  }

  async function toggleTax(id: number) {
    // If already loaded, just toggle visibility
    if (breakdowns.has(id)) {
      setExpanded(prev => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
      return
    }
    // Load then expand
    setLoadingTaxIds(prev => new Set(prev).add(id))
    try {
      const tax = await (vid ? api.getSharedSaleTax(vid, id) : api.getSaleTax(id))
      setBreakdowns(prev => new Map(prev).set(id, tax))
      setExpanded(prev => new Set(prev).add(id))
    } catch {
      // silently ignore — cell stays as "—"
    } finally {
      setLoadingTaxIds(prev => { const next = new Set(prev); next.delete(id); return next })
    }
  }

  async function handleSave() {
    setSaving(true)
    setError('')
    try {
      let saved: SaleEntry
      const payload = {
        ...form,
        ...taxRates,
        lot_selection_method: automatic,
        lot_overrides: manualLots,
        actual_tax_paid: actual,
        niit_filing_status: niitReady && niitFilingStatus ? niitFilingStatus : null,
        niit_pre_sale_magi: niitPreSaleMagi,
        niit_income_source: niitReady ? (storedNiitSource ?? niitMode) : null,
      }
      if (mode === 'add') {
        saved = await api.createSale(payload)
      } else if (mode === 'edit' && editId != null) {
        saved = await api.updateSale(editId, { ...payload, version: editVersion })
      } else {
        return
      }
      broadcastChange('sales')
      setBreakdowns(prev => { const next = new Map(prev); next.delete(saved.id); return next })
      try {
        const tax = await api.getSaleTax(saved.id)
        setBreakdowns(prev => new Map(prev).set(saved.id, tax))
        setExpanded(prev => new Set(prev).add(saved.id))
      } catch {
        // silently ignore — breakdown won't auto-expand
      }
      reload()
      setMode('list')
      resetForm()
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
    if (saving || !confirm('Delete this sale?')) return
    setSaving(true)
    setError('')
    try {
      await api.deleteSale(id)
      broadcastChange('sales')
      setBreakdowns(prev => { const next = new Map(prev); next.delete(id); return next })
      setExpanded(prev => { const next = new Set(prev); next.delete(id); return next })
      reload()
      setMode('list')
      resetForm()
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Could not delete sale. Try again.')
    } finally {
      setSaving(false)
    }
  }

  if (loading) return <p className="p-6 text-center text-sm text-cs-text-2">Loading...</p>
  if (!sales) return <p className="p-6 text-center text-sm text-red-500">Failed to load sales</p>

  if (mode !== 'list') {
    const isPayoff = form.loan_id != null
    const isRecording = !epicMode && form.date < today
    const title = mode === 'add' ? (isRecording ? 'Record Sale' : 'Plan Sale') : 'Edit Sale'
    const showMethodSelector = !isPayoff || (isPayoff && taxSettings?.flexible_payoff_enabled === true)
    const showTranche = (trancheAlloc !== null || trancheLoading) && form.shares > 0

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

        {/* Date + price */}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Sale Date" type="date" value={form.date} min={epicMode ? today : undefined}
            onChange={v => setForm(f => ({ ...f, date: v }))} />
          <label className="block">
            <span className="text-xs text-cs-muted">Price per Share</span>
            {epicMode ? (
              <div className="mt-0.5 rounded-md border border-cs-border bg-cs-raised px-2 py-1.5 text-xs text-cs-text-2 ">
                {form.price_per_share > 0 ? fmtUSD(form.price_per_share) : <span className="text-cs-text-2">No price for this date</span>}
              </div>
            ) : (
              <input type="number" step="0.01" value={form.price_per_share}
                onChange={e => setForm(f => ({ ...f, price_per_share: +e.target.value }))}
                className={FIELD_INPUT_CLASS} />
            )}
          </label>
        </div>

        {/* Lot selection method */}
        {showMethodSelector && (
          <label className="block">
            <span className="text-xs text-cs-muted">Which shares to sell first</span>
            <select
              value={method}
              onChange={e => { setMethodChanged(true); setMethod(e.target.value as SaleMethod); setManualAlloc({}) }}
              className={FIELD_INPUT_CLASS}
            >
              <option value="epic_lifo">Epic default — keep long-held shares for the lower tax rate</option>
              <option value="fifo">Oldest shares first</option>
              <option value="lifo">Newest shares first</option>
              <option value="manual_tranche">Let me pick each batch</option>
            </select>
            {isPayoff && (
              <p className="mt-1 text-[11px] text-cs-muted">
                This sale repays a loan. If you don't have enough shares, the app will pull from the matching grant no matter what you pick here.
              </p>
            )}
          </label>
        )}

        <InlineTerm term="lot_selection" />
        <InlineTerm term="tranche" />
        <InlineTerm term="capital_gains" />
        {/* Input mode toggle (add mode only) */}
        {mode === 'add' && (
          <div className="flex gap-1 rounded-md border border-cs-border bg-cs-raised p-0.5 ">
            {(['dollars', 'shares'] as const).map(m => (
              <button key={m} onClick={() => { setInputMode(m); setEstimate(null) }}
                className={`flex-1 rounded py-1 text-xs font-medium transition-colors ${inputMode === m ? 'bg-cs-surface shadow-sm text-cs-text ' : 'text-cs-muted'}`}>
                {m === 'dollars' ? '$ Target' : '# Shares'}
              </button>
            ))}
          </div>
        )}

        {/* Amount input */}
        {mode === 'add' && inputMode === 'dollars' ? (
          <label className="block">
            <span className="text-xs text-cs-muted">Target net cash (post-tax)</span>
            <div className="relative mt-0.5">
              <span className="pointer-events-none absolute inset-y-0 left-2 flex items-center text-xs text-cs-text-2">$</span>
              <input type="number" step="100" min="0" value={dollarTarget}
                onChange={e => setDollarTarget(e.target.value)}
                placeholder="0"
                className="block w-full rounded-md border border-cs-border-strong bg-cs-surface pl-5 pr-2 py-1.5 text-xs text-cs-text " />
            </div>
          </label>
        ) : (
          <Field label="Shares to sell" type="number" value={form.shares}
            onChange={v => setForm(f => ({ ...f, shares: +v }))} />
        )}

        {/* Tranche table */}
        {showTranche && (
          <TrancheTable
            lines={trancheAlloc?.lines ?? []}
            loading={trancheLoading && !trancheAlloc}
            manual={method === 'manual_tranche'}
            manualAlloc={manualAlloc}
            onManualChange={(key, shares) => setManualAlloc(prev => ({
              ...Object.fromEntries((trancheAlloc?.lines ?? []).map(line =>
                [`${line.vest_date}|${line.grant_year}|${line.grant_type}`, manualShares(line, prev)])),
              [key]: shares,
            }))}
            date={form.date}
          />
        )}

        {incomplete && !trancheLoading && (
          <p role="alert" className="text-xs text-cs-text">Allocate exactly {fmtNum(form.shares)} shares before saving.</p>
        )}
        {previewError && <p role="alert" className="text-xs text-cs-text">Could not calculate the sale. Check the amounts and try again.</p>}
        {/* Live estimate */}
        {(estimate || estimateLoading) && (
          <div role="status" className="rounded-md border border-indigo-100 bg-rose-50 px-3 py-2.5 dark:border-indigo-900 dark:bg-rose-950/30">
            {estimateLoading ? (
              <p className="text-xs text-cs-text">Calculating…</p>
            ) : estimate && (
              <div className="space-y-1 text-xs">
                {inputMode === 'dollars' && (
                  <Row label="Shares needed" value={fmtNum(estimate.shares_needed)} />
                )}
                <Row label="Total from sale" value={fmtUSD(estimate.gross_proceeds)} />
                <Row label="Est. tax" value={fmtUSD(estimate.estimated_tax)} />
                {estimate.niit_tax > 0 && <Row label="NIIT" value={fmtUSD(estimate.niit_tax)} />}
                {actual != null && form.date <= today && <Row label="Actual tax paid" value={fmtUSD(actual)} />}
                <Row label="Net cash" value={fmtUSD(estimate.net_proceeds)} bold />
                {estimate.niit_assumption === 'maximum' && (
                  <p className="pt-1 text-xs text-amber-800 dark:text-amber-300">
                    Quick NIIT quote assumes the entire net gain is taxable.
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        <fieldset className="space-y-3 rounded-lg border border-cs-border p-3">
          <legend className="px-1 text-xs font-semibold text-cs-text">Tax assumptions</legend>
          <label className="block">
            <span className="text-xs text-cs-muted">Federal filing status</span>
            <select
              aria-label="Federal filing status"
              value={niitFilingStatus}
              onChange={event => setNiitFilingStatus(event.target.value as NiitFilingStatus | '')}
              className={FIELD_INPUT_CLASS}
            >
              <option value="">Choose filing status</option>
              <option value="single">Single</option>
              <option value="married_filing_jointly">Married filing jointly</option>
              <option value="married_filing_separately">Married filing separately</option>
              <option value="head_of_household">Head of household</option>
              <option value="qualifying_surviving_spouse">Qualifying surviving spouse</option>
            </select>
          </label>

          <div className="flex gap-1 rounded-md border border-cs-border bg-cs-raised p-0.5" role="group" aria-label="Household income input">
            <button
              type="button"
              aria-pressed={niitMode === 'compensation'}
              onClick={() => { setNiitMode('compensation'); setStoredNiitSource(null) }}
              className={`min-h-11 flex-1 rounded px-2 py-1 text-xs font-medium ${niitMode === 'compensation' ? 'bg-cs-surface text-cs-text shadow-sm' : 'text-cs-muted'}`}
            >
              Use saved pay
            </button>
            <button
              type="button"
              aria-pressed={niitMode === 'direct'}
              onClick={() => { setNiitMode('direct'); setStoredNiitSource(null) }}
              className={`min-h-11 flex-1 rounded px-2 py-1 text-xs font-medium ${niitMode === 'direct' ? 'bg-cs-surface text-cs-text shadow-sm' : 'text-cs-muted'}`}
            >
              Enter MAGI directly
            </button>
          </div>

          {niitMode === 'compensation' ? (
            <div className="space-y-3">
              <div className="rounded-md bg-cs-raised px-3 py-2 text-xs text-cs-text-2">
                <div className="flex justify-between gap-3"><span>Saved {saleYear || 'sale-year'} salary</span><span className="tabular-nums">{hasSavedSalary ? fmtUSD(savedSalary) : 'Not available'}</span></div>
                <div className="flex justify-between gap-3"><span>Saved cash bonus</span><span className="tabular-nums">{fmtUSD(savedBonus)}</span></div>
                <Link to="/comp-calculator#pay" className="mt-1 inline-flex min-h-11 items-center font-medium underline">
                  Source: Compensation Calculator
                </Link>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <MoneyField label="Spouse income" value={spouseIncome} onChange={setSpouseIncome} />
                <MoneyField label="Other household income" value={otherIncome} onChange={setOtherIncome} />
                <MoneyField label="Pretax deductions" value={pretaxDeductions} onChange={setPretaxDeductions} />
              </div>
              <p className="text-xs text-cs-text-2">Include investment income and gains from earlier sales in this tax year.</p>
              {hasSavedSalary && (
                <p className="text-xs text-cs-text-2">Projected household MAGI before this sale: {fmtUSD(Math.max(0, componentMagi))}</p>
              )}
            </div>
          ) : (
            <div className="space-y-2">
              <MoneyField label="Projected household MAGI before this sale" value={directMagi} onChange={value => {
                setStoredNiitSource(null)
                setDirectMagi(value)
              }} />
              {storedNiitSource === 'compensation' && (
                <p className="text-xs text-cs-text-2">Saved from the Compensation Calculator; this edit keeps that recorded snapshot.</p>
              )}
            </div>
          )}

          {!niitInputsValid && <p role="alert" className="text-xs text-red-700 dark:text-red-300">Income adjustments must be zero or greater.</p>}
          {!niitReady && (
            <p className="text-xs text-amber-800 dark:text-amber-300">
              Quick quote: until filing status and pre-sale household MAGI are available, NIIT assumes the entire net investment gain is taxable.
            </p>
          )}
          {niitReady && (
            <p className="text-xs text-cs-text-2">
              The estimate applies the filing-status NIIT threshold to {fmtUSD(niitPreSaleMagi ?? 0)} before this sale, then adds this sale's net investment gain once.
            </p>
          )}
        </fieldset>

        {/* Tax rates (non-epic mode) */}
        {!epicMode && (
          <TaxRateFields
            rates={taxRates}
            onChange={setTaxRates}
            onReset={() => setTaxRates(ratesFromDefaults(taxSettings))}
          />
        )}

        {/* Actual tax paid — recording only */}
        {isRecording && (
          <label className="block">
            <span className="text-xs text-cs-muted">Actual tax paid (optional — overrides estimate)</span>
            <div className="relative mt-0.5">
              <span className="pointer-events-none absolute inset-y-0 left-2 flex items-center text-xs text-cs-text-2">$</span>
              <input type="number" step="0.01" min="0" value={actualTaxPaid}
                onChange={e => setActualTaxPaid(e.target.value)}
                placeholder="Leave blank to use estimate"
                className="block w-full rounded-md border border-cs-border-strong bg-cs-surface pl-5 pr-2 py-1.5 text-xs text-cs-text " />
            </div>
          </label>
        )}

        {invalidTax && <p role="alert" className="text-xs text-cs-text">Enter tax between $0 and $100,000,000 or leave it blank.</p>}
        <Field label="Notes (optional)" type="text" value={form.notes}
          onChange={v => setForm(f => ({ ...f, notes: v }))} />

        <div className="flex items-center justify-between pt-2">
          <button
            onClick={event => { if (!reportDateErrors(event.currentTarget.closest('[role="dialog"], main'))) void handleSave() }}
            disabled={saving || form.shares <= 0 || invalidTax || incomplete || (inputMode === 'dollars' && (!estimate || estimate.net_proceeds < Number(dollarTarget)))}
            className="min-h-11 rounded-md bg-cs-brand px-3 py-1.5 text-xs font-medium text-white hover:bg-cs-brand-hover disabled:opacity-50 dark:bg-red-700 dark:hover:bg-red-800"
          >
            {saving ? 'Saving…' : mode === 'add' ? (isRecording ? 'Record sale' : 'Plan sale') : 'Save'}
          </button>
          {mode === 'edit' && editId != null && (
            <button
              onClick={() => handleDelete(editId)}
              disabled={saving}
              className="text-xs text-red-700 hover:text-red-800 dark:text-red-400 dark:hover:text-red-300 disabled:opacity-50"
            >
              Delete sale
            </button>
          )}
        </div>
      </div>
    )
  }

  const visibleRows = records.select(sales, row => row.date, row => row.shares, row => [row.date, fmtFullDate(row.date), row.notes, row.loan_id ? 'repayment' : 'cash sale'])

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold text-cs-text">Sales</h2>
        {!readOnly && (
          <button onClick={openAdd} className="rounded-full bg-cs-brand px-3 py-1 text-xs font-semibold text-white hover:bg-cs-brand-hover dark:bg-red-700 dark:hover:bg-red-800">
            + Sale
          </button>
        )}
      </div>

      {!readOnly && tentativeSales.some(plan => plan.sale) && <section className="space-y-2 rounded-xl border border-cs-border p-4 text-sm text-cs-text">
        <h3 className="font-semibold">Tentative sales for planned expenses</h3>
        <ul className="space-y-2">
          {tentativeSales.map(({ event_id, title, sale }) => sale && <li key={event_id} className="text-xs text-cs-text-2">
            <strong className="text-cs-text">{title}</strong> · {fmtFullDate(sale.date)}{sale.date <= today ? ' (date passed)' : ''} · {fmtNum(sale.shares)} shares · {fmtUSD(sale.net_proceeds)} after estimated tax
          </li>)}
        </ul>
        <Link to="/retirement?view=expenses" className="inline-flex min-h-11 items-center text-sm font-semibold underline">Review in Planned Expenses</Link>
      </section>}

      {sales.length > 0 && <RecordListControls name="sales" controls={records} count={visibleRows.length} total={sales.length} />}

      {/* Mobile card layout */}
      {isMobile ? <div className="record-list space-y-2">
        {visibleRows.map(s => {
          const bd = breakdowns.get(s.id)
          const isExpanded = expanded.has(s.id)
          const isLoading = loadingTaxIds.has(s.id)
          const hasST = bd && bd.st_shares > 0
          return (
            <div key={s.id} className="rounded-xl border border-cs-border bg-cs-surface p-3 text-xs shadow-card">
              {/* Line 1: Date + Type + Edit */}
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="text-cs-text-2">{fmtFullDate(s.date)}</span>
                  {s.loan_id != null ? (
                    <span className="rounded-full bg-rose-50 px-2 py-0.5 text-[10px] font-medium text-rose-800 dark:bg-rose-900/40 dark:text-rose-300">Repayment</span>
                  ) : (
                    <span className="rounded-full bg-green-100 px-2 py-0.5 text-[10px] font-medium text-green-800 dark:bg-green-900/40 dark:text-green-300">Cash sale</span>
                  )}
                  {s.loan_id != null && !s.is_generated && (
                    <span
                      title="Regenerating repayment sales will leave this one alone. Delete it to have the app compute it again."
                      className="rounded-full px-2 py-0.5 text-[10px] font-medium text-cs-muted ring-1 ring-cs-border-strong"
                    >Yours</span>
                  )}
                </div>
                {!readOnly && (
                  <button onClick={() => openEdit(s)} className="grid size-11 shrink-0 place-items-center rounded-lg text-cs-brand hover:bg-cs-raised dark:text-rose-300" aria-label="Edit sale">
                    <PencilIcon />
                  </button>
                )}
              </div>
              {/* Line 2: Shares + Price */}
              <div className="mt-1 text-cs-text-2">
                {s.is_generated && s.date > today && <p className="mt-1 text-xs font-normal text-cs-muted">Planned by the app for loan repayment — not a recorded sale. <Link to="/settings#loans" className="text-cs-brand underline">Repayment settings</Link></p>}<span className="tabular-nums">{fmtNum(s.shares)}</span> shares @ <span className="tabular-nums">{fmtUSD(s.price_per_share)}</span>
              </div>
              {/* Line 3: Gross + Tax */}
              <div className="mt-1 space-y-2">
                <span className="tabular-nums font-medium text-cs-text">Gross: {fmtUSD(s.shares * s.price_per_share)}</span>
                <button
                  onClick={() => toggleTax(s.id)}
                  aria-expanded={isExpanded}
                  aria-label={`${isExpanded ? 'Hide' : 'Show'} tax breakdown`}
                  className="flex w-full items-center justify-between gap-1 rounded-lg bg-cs-raised px-3 text-left"
                >
                  {isLoading ? (
                    <span className="text-cs-text-2">...</span>
                  ) : bd ? (
                    <>
                      <span className="text-cs-muted">Tax:</span>
                      {hasST && <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">Short-term</span>}
                      <span className={`tabular-nums font-medium underline decoration-dotted ${hasST ? 'text-amber-800 dark:text-amber-300' : 'text-cs-text'}`}>{fmtUSD(bd.actual_tax_paid ?? bd.estimated_tax)}</span>
                    </>
                  ) : (
                    <>
                      <span className="text-cs-muted">Tax:</span>
                      <span className="text-cs-text-2 underline decoration-dotted">&mdash;</span>
                    </>
                  )}
                  <span className="text-cs-muted">{isExpanded ? '\u25B2' : '\u25BC'}</span>
                </button>
              </div>
              {/* Expanded tax breakdown */}
              {isExpanded && bd && (
                <div className="mt-2 border-t border-cs-border pt-2 ">
                  {s.notes && <p className="mb-2 text-xs text-cs-muted">Note: {s.notes}</p>}
                  <TaxCard breakdown={bd} />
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
                <th className="px-3 py-2">Date</th>
                <th className="px-3 py-2">Type</th>
                <th className="px-3 py-2 text-right">Shares</th>
                <th className="px-3 py-2 text-right">Price/Share</th>
                <th className="px-3 py-2 text-right">Total from sale</th>
                <th className="px-3 py-2 text-right">Tax</th>
                {!readOnly && <th className="px-3 py-2"></th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {visibleRows.map(s => {
                const bd = breakdowns.get(s.id)
                const isExpanded = expanded.has(s.id)
                const isLoading = loadingTaxIds.has(s.id)
                const hasST = bd && bd.st_shares > 0
                return (
                  <Fragment key={s.id}>
                    <tr className="bg-cs-surface">
                      <td className="px-3 py-2 text-cs-text-2">{fmtFullDate(s.date)}{s.is_generated && s.date > today && <p className="mt-1 text-xs font-normal text-cs-muted">Planned by the app for loan repayment — not a recorded sale. <Link to="/settings#loans" className="text-cs-brand underline">Repayment settings</Link></p>}</td>
                      <td className="px-3 py-2">
                        {s.loan_id != null ? (
                          <span className="inline-block rounded-full bg-rose-50 px-2 py-0.5 text-[10px] font-medium text-rose-800 dark:bg-rose-900/40 dark:text-rose-300">
                            Repayment
                          </span>
                        ) : (
                          <span className="inline-block rounded-full bg-green-100 px-2 py-0.5 text-[10px] font-medium text-green-800 dark:bg-green-900/40 dark:text-green-300">
                            Cash sale
                          </span>
                        )}
                        {s.loan_id != null && !s.is_generated && (
                          <span
                            title="Regenerating repayment sales will leave this one alone. Delete it to have the app compute it again."
                            className="ml-1 inline-block rounded-full px-2 py-0.5 text-[10px] font-medium text-cs-muted ring-1 ring-cs-border-strong"
                          >Yours</span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right text-cs-text-2">{fmtNum(s.shares)}</td>
                      <td className="px-3 py-2 text-right text-cs-text-2">{fmtUSD(s.price_per_share)}</td>
                      <td className="px-3 py-2 text-right font-medium text-cs-text">
                        {fmtUSD(s.shares * s.price_per_share)}
                      </td>
                      <td className="px-3 py-2 text-right">
                        <button
                          onClick={() => toggleTax(s.id)}
                          aria-expanded={isExpanded}
                          aria-label={`${isExpanded ? 'Hide' : 'Show'} tax breakdown`}
                          className="inline-flex items-center gap-1 text-right"
                        >
                          {isLoading ? (
                            <span className="text-cs-text-2">...</span>
                          ) : bd ? (
                            <>
                              {hasST && (
                                <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
                                  Short-term
                                </span>
                              )}
                              <span className={`font-medium underline decoration-dotted ${hasST ? 'text-amber-800 dark:text-amber-300' : 'text-cs-text'}`}>
                                {fmtUSD(bd.actual_tax_paid ?? bd.estimated_tax)}
                              </span>
                            </>
                          ) : (
                            <span className="text-cs-text-2 underline decoration-dotted">&mdash;</span>
                          )}
                        </button>
                      </td>
                      {!readOnly && (
                        <td className="px-3 py-2 text-right">
                          <button
                            onClick={() => openEdit(s)}
                            className="text-rose-400 hover:text-cs-brand dark:hover:text-rose-300"
                            aria-label="Edit sale"
                          >
                            <PencilIcon />
                          </button>
                        </td>
                      )}
                    </tr>
                    {isExpanded && bd && (
                      <tr key={`${s.id}-tax`} className="bg-cs-surface">
                        <td colSpan={readOnly ? 6 : 7} className="px-3 pb-3 pt-0">
                          {s.notes && (
                            <p className="mb-2 text-xs text-cs-muted">Note: {s.notes}</p>
                          )}
                          <TaxCard breakdown={bd} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </Card>}
      {sales.length === 0 && (
        <p className="px-3 py-6 text-center text-xs text-cs-text-2">
          {readOnly
            ? 'No sales yet.'
            : <>No sales yet. Tap <span className="font-medium">+ Sale</span> above to plan or record one.</>}
        </p>
      )}
      {!records.query.trim() && <p className="text-xs text-cs-text-2">{sales.length} sales</p>}
    </div>
  )
}
import { InlineTerm } from '../components/EquityTerms.tsx'
