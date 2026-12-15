// Pure math for the retirement Monte Carlo simulator.
// All dollar amounts are in $M (millions) of retirement-year purchasing power
// unless noted otherwise. Cash earns 0% real return (savings roughly keep pace
// with inflation); no separate nominal interest or inflation drag is applied.
// Spend / health-insurance inputs are in $K/year real.
//
// Returns are sampled by stationary block bootstrap from 1928–2023 monthly US
// stock + 10yr Treasury history (Shiller/Yale data, mean block = 120 months).
// Each block preserves intra-block stock/bond co-movement, autocorrelation, and
// crash/recovery shape that an i.i.d. lognormal model misses. Scenarios
// differ only by a constant shift added to every resampled return — this
// re-locates the distribution without distorting its variance, autocorrelation,
// or tail asymmetry.
//
// Account model: wealth is split into a liquidity buffer (cash) plus six
// sub-buckets (stocks and bonds within each of taxable, traditional, roth).
// The taxable bucket tracks cost basis separately for stocks and bonds.
// Each year's spending need is funded sequentially: cash → taxable → traditional
// → roth (latter two only after 59½). Tax is computed via 2026-indexed federal
// brackets (ordinary + LTCG stacked), NIIT, IRMAA Medicare surcharges, and
// Wisconsin progressive state brackets on traditional withdrawals (this app
// targets Epic, which is in Verona, WI — see computeAnnualTax for the full WI
// assumption list). State LTCG uses a flat rate from the user's TaxSettings
// because WI's 30% LTCG exclusion doesn't translate cleanly into a bracket
// schedule. Brackets are CPI-indexed in real life so they're treated as
// real-dollar throughout the simulation.
//
// Rebalancing: an optional annual rebalancing step can be enabled via
// params.rebalance ('none' | 'tax-advantaged' | 'all'). Tax-advantaged-only
// rebalances within 401(k)/IRA/Roth accounts (no taxable event). All-accounts
// also rebalances the taxable brokerage, realizing capital gains when selling.
//
// Glidepath: params.glidePoints (GlidePoint[]) optionally specifies a target
// stock/bond allocation that changes over time. yearsAfter=0 is at retirement;
// subsequent points are years after retirement. When non-empty, the annual
// rebalance and cash-refill targets use the interpolated allocation for that
// year, allowing a declining-equity glidepath through retirement.

export type Scenario = 'historical' | 'moderate' | 'cautious' | 'custom'

export interface ScenarioParams {
  stockShift: number  // added to every resampled stock return
  bondShift: number   // added to every resampled bond return
}

export interface GlidePoint {
  yearsAfter: number  // years after retirement (0 = at retirement)
  stockPct: number    // fraction of total portfolio (0..1)
  bondPct: number     // fraction of total portfolio (0..1)
  // cashPct = 1 - stockPct - bondPct (derived)
}

// Built-in scenario shifts. 'custom' uses params.customStockShift / customBondShift.
// Moderate ≈ Vanguard 2025 10-yr outlook (raw historical CAGR minus ~2pp on
// equities given current valuations); cautious tightens further.
export const SCENARIOS: Record<Exclude<Scenario, 'custom'>, ScenarioParams> = {
  historical: { stockShift: 0, bondShift: 0 },
  moderate: { stockShift: -0.02, bondShift: -0.005 },
  cautious: { stockShift: -0.035, bondShift: -0.01 },
}

export const SCENARIO_LABELS: Record<Scenario, string> = {
  historical: 'Historical',
  moderate: 'Moderate',
  cautious: 'Cautious',
  custom: 'Custom',
}

// Stationary bootstrap (Politis & Romano 1994): at each month, with
// probability 1/MEAN_BLOCK_LEN start a new random block, otherwise advance
// one month. Block lengths are geometrically distributed with mean L.
// Mean 120 (≈ 10 years) preserves multi-year market cycle autocorrelation
// (crashes stay glued to their recoveries) while giving ~3 independent blocks
// per 30-year path, improving Monte Carlo diversity vs. 20-year blocks which
// yield only ~1.5 blocks per path.
export const MEAN_BLOCK_LEN = 120

// Behavioral spending ramp: when total wealth (equity + cash) falls to this
// fraction of the starting total or below, annual spend is clamped to
// minSpend. At ≥100% of start it's at defaultSpend. Linear interpolation in
// between. Models the empirical reality that retirees cut discretionary
// spend as their portfolio shrinks rather than blindly drawing the same
// dollars regardless of remaining balance.
export const SPEND_RAMP_FLOOR = 0.5

// Given a current wealth ratio (currentTotal / startingTotal), return the
// blended annual spend the simulator would use that year (excluding health
// insurance). Pure function so the UI can show worked examples that match
// the math exactly.
export function projectedSpend(wealthRatio: number, defaultSpend: number, minSpend: number): number {
  minSpend = Math.min(minSpend, defaultSpend)
  const t = Math.max(0, Math.min(1, (wealthRatio - SPEND_RAMP_FLOOR) / (1 - SPEND_RAMP_FLOOR)))
  return minSpend + t * (defaultSpend - minSpend)
}

// Penalty-free retirement-account access age. Pre-59.5, traditional and roth
// buckets are inaccessible — only cash and taxable can be drawn. (We're
// modeling the planning constraint, not the 10% early-withdrawal penalty
// option; users typically don't tap retirement accounts early.)
export const RETIREMENT_ACCESS_AGE = 59.5

// Published 2026 federal schedules: IRS Rev. Proc. 2025-32, §§ 4.01, 4.03 and 4.14.
// The simulator holds these thresholds constant in real dollars over the horizon.
// See the retirement data update checklist in the README.
export type FilingStatus = 'mfj' | 'single'

interface BracketTier {
  // Income above `floor` (and below the next tier's floor) is taxed at `rate`.
  floor: number
  rate: number
}

const FED_ORDINARY_MFJ: ReadonlyArray<BracketTier> = [
  { floor: 0,        rate: 0.10 },
  { floor: 24_800,   rate: 0.12 },
  { floor: 100_800,  rate: 0.22 },
  { floor: 211_400,  rate: 0.24 },
  { floor: 403_550,  rate: 0.32 },
  { floor: 512_450,  rate: 0.35 },
  { floor: 768_700,  rate: 0.37 },
]
const FED_ORDINARY_SINGLE: ReadonlyArray<BracketTier> = [
  { floor: 0,        rate: 0.10 },
  { floor: 12_400,   rate: 0.12 },
  { floor: 50_400,   rate: 0.22 },
  { floor: 105_700,  rate: 0.24 },
  { floor: 201_775,  rate: 0.32 },
  { floor: 256_225,  rate: 0.35 },
  { floor: 640_600,  rate: 0.37 },
]

// LTCG brackets are stacked on top of taxable ordinary income. The threshold
// is the cumulative income (ordinary + LTCG) at which the rate steps up.
const FED_LTCG_MFJ: ReadonlyArray<BracketTier> = [
  { floor: 0,        rate: 0    },
  { floor: 98_900,   rate: 0.15 },
  { floor: 613_700,  rate: 0.20 },
]
const FED_LTCG_SINGLE: ReadonlyArray<BracketTier> = [
  { floor: 0,        rate: 0    },
  { floor: 49_450,   rate: 0.15 },
  { floor: 545_500,  rate: 0.20 },
]

// Published 2026 Wisconsin ordinary income rates from Wisconsin DOR.
const WI_ORDINARY_MFJ: ReadonlyArray<BracketTier> = [
  { floor: 0,        rate: 0.0350 },
  { floor: 20_150,   rate: 0.0440 },
  { floor: 69_260,   rate: 0.0530 },
  { floor: 443_630,  rate: 0.0765 },
]
const WI_ORDINARY_SINGLE: ReadonlyArray<BracketTier> = [
  { floor: 0,        rate: 0.0350 },
  { floor: 15_110,   rate: 0.0440 },
  { floor: 51_950,   rate: 0.0530 },
  { floor: 332_720,  rate: 0.0765 },
]
// WI's standard deduction is a sliding scale that phases out near $135K MFJ /
// $112K Single AGI — Epic retirees almost always exceed that, so we skip it.
// Mild over-tax (~$455/yr max) for low-income years; immaterial.

const STD_DEDUCTION_MFJ = 32_200
const STD_DEDUCTION_SINGLE = 16_100

const NIIT_RATE = 0.038
const NIIT_THRESHOLD_MFJ = 250_000
const NIIT_THRESHOLD_SINGLE = 200_000

// Published 2026 CMS Part B base; Part D premiums vary by plan and are
// modeled with a $50/month estimate. The same plan assumption applies at all tiers.
const MEDICARE_BASE_PER_PERSON = 12 * (202.90 + 50)

// Published 2026 CMS Part B and D monthly surcharges by MAGI threshold.
// The simulator approximates the official two-year lookback with current-year MAGI.
const IRMAA_TIERS = [
  { mfj: 218_000, single: 109_000, monthlySurcharge: 0 },
  { mfj: 274_000, single: 137_000, monthlySurcharge: 81.20 + 14.50 },
  { mfj: 342_000, single: 171_000, monthlySurcharge: 202.90 + 37.50 },
  { mfj: 410_000, single: 205_000, monthlySurcharge: 324.60 + 60.40 },
  { mfj: 750_000, single: 500_000, monthlySurcharge: 446.30 + 83.30 },
] as const
const IRMAA_TOP_MONTHLY_SURCHARGE = 487 + 91

// Apply a progressive bracket schedule to a chunk of taxable income.
function applyBrackets(taxableIncome: number, tiers: ReadonlyArray<BracketTier>): number {
  if (taxableIncome <= 0) return 0
  let tax = 0
  for (let i = 0; i < tiers.length; i++) {
    const lo = tiers[i].floor
    const hi = i + 1 < tiers.length ? tiers[i + 1].floor : Infinity
    if (taxableIncome <= lo) break
    const slabTop = Math.min(taxableIncome, hi)
    tax += (slabTop - lo) * tiers[i].rate
  }
  return tax
}

// Apply LTCG brackets stacked on top of `ordinaryTaxable` (the ordinary
// taxable income, not gross — std deduction already removed). The LTCG sits
// in whatever bracket window remains above ordinary.
function applyLTCGStacked(
  ltcg: number,
  ordinaryTaxable: number,
  tiers: ReadonlyArray<BracketTier>,
): number {
  if (ltcg <= 0) return 0
  let tax = 0
  let remaining = ltcg
  let cursor = ordinaryTaxable
  for (let i = 0; i < tiers.length; i++) {
    if (remaining <= 0) break
    const lo = tiers[i].floor
    const hi = i + 1 < tiers.length ? tiers[i + 1].floor : Infinity
    if (cursor >= hi) continue
    const slabAvailable = hi - Math.max(cursor, lo)
    const taxedHere = Math.min(remaining, slabAvailable)
    if (taxedHere > 0) {
      tax += taxedHere * tiers[i].rate
      remaining -= taxedHere
      cursor += taxedHere
    }
  }
  return tax
}

// Look up the IRMAA surcharge for a given MAGI and filing status.
export function irmaaSurcharge(magi: number, status: FilingStatus): number {
  const topThreshold = IRMAA_TIERS[IRMAA_TIERS.length - 1][status]
  if (magi >= topThreshold) return 12 * IRMAA_TOP_MONTHLY_SURCHARGE
  for (const tier of IRMAA_TIERS) {
    if (magi <= tier[status]) return 12 * tier.monthlySurcharge
  }
  return 0
}

export interface AnnualTaxResult {
  fedOrdinary: number
  fedLTCG: number
  niit: number
  state: number
  total: number
  magi: number
  federalLossCarry: number  // unused modeled capital losses, in dollars
  stateLossCarry: number
}

// Compute one year's federal+state+NIIT tax bill given the year's gross
// income components. All dollar amounts in retirement-year purchasing power ($/yr).
//
// Wisconsin assumptions (this app targets Epic — Verona, WI):
//   1. SS is exempt from state tax. 85% of SS is still taxable federally
//      (per IRS rules) but it doesn't enter the WI bracket calc.
//   2. Ordinary state tax uses progressive WI brackets, not a flat rate.
//      The retirement sim knows every income component each year, so each
//      dollar can land in its actual bracket — same reason we use federal
//      brackets here.
//   3. LTCG state rate stays a flat user input from the Taxes section of Settings,
//      because WI's 30% LTCG exclusion doesn't translate cleanly into a
//      bracket schedule. Set state_lt_cg_rate to your effective rate
//      (top WI bracket × 0.70 ≈ 5.36%).
// If we ever ship to a non-WI userbase, the WI brackets and SS exemption
// should both become per-user toggles.
export function computeAnnualTax({
  traditionalWithdrawal,
  ssTaxable,
  ltcg,
  treasuryInterest = 0,
  federalLossCarry = 0,
  stateLossCarry = 0,
  status,
  stateLTCGRate,
}: {
  traditionalWithdrawal: number  // gross from 401(k)/IRA — taxed as ordinary at fed + state
  ssTaxable: number              // 85% of SS gross — taxed as ordinary at fed only (WI exempts)
  ltcg: number                   // signed long-term capital gains (taxable bucket sales)
  treasuryInterest?: number      // reinvested coupon, federal and NIIT; WI-exempt
  federalLossCarry?: number       // positive prior unused losses
  stateLossCarry?: number
  status: FilingStatus
  stateLTCGRate: number
}): AnnualTaxResult {
  const ordinaryGross = traditionalWithdrawal + ssTaxable + treasuryInterest
  const stdDed = status === 'mfj' ? STD_DEDUCTION_MFJ : STD_DEDUCTION_SINGLE
  const netFederalGain = ltcg - federalLossCarry
  const netStateGain = ltcg - stateLossCarry
  // Only single and MFJ are supported. Keep the statutory annual $3,000
  // amount in model real dollars, like the modeled annual income brackets.
  // The deduction reduces MAGI even when the standard deduction shelters it;
  // carryover is only consumed to the extent taxable income absorbs the loss.
  const fedLoss = Math.max(0, -netFederalGain)
  const fedDed = Math.min(3000, fedLoss)
  const ordinaryAfterLoss = ordinaryGross - fedDed
  const taxableOrd = Math.max(0, ordinaryAfterLoss - stdDed)
  const nextFederalCarry = fedLoss - Math.min(fedDed, Math.max(0, ordinaryGross - stdDed))
  const fedOrdTiers = status === 'mfj' ? FED_ORDINARY_MFJ : FED_ORDINARY_SINGLE
  const ltcgTiers = status === 'mfj' ? FED_LTCG_MFJ : FED_LTCG_SINGLE
  const fedOrdinary = applyBrackets(taxableOrd, fedOrdTiers)
  const taxableGains = Math.max(0, netFederalGain - Math.max(0, stdDed - ordinaryAfterLoss))
  const fedLTCG = applyLTCGStacked(taxableGains, taxableOrd, ltcgTiers)
  const magi = ordinaryAfterLoss + Math.max(0, netFederalGain)
  const niitThr = status === 'mfj' ? NIIT_THRESHOLD_MFJ : NIIT_THRESHOLD_SINGLE
  const netInvestmentIncome = treasuryInterest + Math.max(0, netFederalGain) - fedDed
  const niit = NIIT_RATE * Math.max(0, Math.min(netInvestmentIncome, magi - niitThr))
  // State tax: WI brackets on traditional withdrawals (SS exempt, no std
  // deduction since it phases out for Epic-comp incomes), flat user rate on LTCG.
  const wiTiers = status === 'mfj' ? WI_ORDINARY_MFJ : WI_ORDINARY_SINGLE
  const stateLoss = Math.max(0, -netStateGain)
  const stateDed = Math.min(3000, stateLoss)
  const nextStateCarry = stateLoss - Math.min(stateDed, Math.max(0, traditionalWithdrawal))
  const stateOrdinary = applyBrackets(Math.max(0, traditionalWithdrawal - stateDed), wiTiers)
  const stateLTCG = Math.max(0, netStateGain) * stateLTCGRate
  const state = stateOrdinary + stateLTCG
  return {
    fedOrdinary,
    fedLTCG,
    niit,
    state,
    total: fedOrdinary + fedLTCG + niit + state,
    magi,
    federalLossCarry: nextFederalCarry,
    stateLossCarry: nextStateCarry,
  }
}

// Health-insurance cost for a given year, modelling Medicare + IRMAA after 65.
// Returns the year's HI cost in retirement-year purchasing power ($/yr). When zeroHIPost65 is on, post-65
// cost = base Medicare premium + IRMAA surcharge based on current-year MAGI;
// pre-65 = user's input premium. With a spouse, costs are summed per-person.
export function healthInsuranceCost({
  ownerAge,
  spouseAge,
  hasSpouse,
  preMedicareCost,
  zeroHIPost65,
  magi,
  status,
}: {
  ownerAge: number
  spouseAge: number  // ignored if !hasSpouse
  hasSpouse: boolean
  preMedicareCost: number  // $/yr
  zeroHIPost65: boolean
  magi: number
  status: FilingStatus
}): number {
  if (!zeroHIPost65) return preMedicareCost
  const ownerOnMedicare = ownerAge >= 65
  const spouseOnMedicare = hasSpouse && spouseAge >= 65
  if (hasSpouse) {
    let cost = 0
    if (ownerOnMedicare) {
      cost += MEDICARE_BASE_PER_PERSON + irmaaSurcharge(magi, status)
    } else {
      cost += preMedicareCost / 2  // owner still on private insurance
    }
    if (spouseOnMedicare) {
      cost += MEDICARE_BASE_PER_PERSON + irmaaSurcharge(magi, status)
    } else {
      cost += preMedicareCost / 2  // spouse still on private insurance
    }
    return cost
  }
  if (ownerOnMedicare) {
    return MEDICARE_BASE_PER_PERSON + irmaaSurcharge(magi, status)
  }
  return preMedicareCost
}

export interface HistoricalReturn {
  year: number
  stockReal: number
  bondReal: number
  bondInterestReal: number  // coupon portion, per opening market value
  inflation: number  // raw CPI for the month (used to erode nominal cost basis)
}

// Monthly US data Jan 1928 – Sep 2026 (1,185 observations): [yyyymm, nomStock, nomBond, inflMonthly].
// Source: Robert J. Shiller, Irrational Exuberance Online Data (shillerdata.com), December 4, 2026 workbook.
// Generated with scripts/generate_retirement_returns.py.
// Stock: (P + D/12) / P_prev – 1 (monthly average price + trailing 12-mo dividend / 12).
// Bond: GS10_prev/12/100 + 8.0 × (GS10_prev – GS10_curr)/100 (constant-maturity duration approx).
// Infl: CPI(t)/CPI(t-1) – 1. Real return = (1 + nominal) / (1 + infl) – 1, computed below.
const HISTORICAL_RAW: ReadonlyArray<readonly [number, number, number, number]> = [
  // 1928
  [192801, 0.007716, 0.002842, 0.0],
  [192802, -0.008256, 0.000975, -0.011561],
  [192803, 0.057496, 0.000994, 0.0],
  [192804, 0.066652, 0.001013, 0.0],
  [192805, 0.034378, 0.001031, 0.005848],
  [192806, -0.045625, 0.00105, -0.005814],
  [192807, 0.010939, 0.001069, 0.0],
  [192808, 0.03594, 0.001088, 0.0],
  [192809, 0.07377, 0.001106, 0.011696],
  [192810, 0.023605, 0.001125, -0.00578],
  [192811, 0.070846, 0.001144, 0.0],
  [192812, 0.006975, 0.001163, -0.005814],
  // 1929
  [192901, 0.076962, 0.001181, 0.0],
  [192902, 0.008146, 0.005067, 0.0],
  [192903, 0.020542, 0.005045, -0.005848],
  [192904, -0.002982, 0.005024, -0.005882],
  [192905, 0.017998, 0.005002, 0.005917],
  [192906, 0.022051, 0.004981, 0.005882],
  [192907, 0.092033, 0.004959, 0.011696],
  [192908, 0.059603, 0.004938, 0.0],
  [192909, 0.04247, 0.004916, 0.0],
  [192910, -0.103222, 0.004894, 0.0],
  [192911, -0.261879, 0.004873, 0.0],
  [192912, 0.043772, 0.004851, -0.00578],
  // 1930
  [193001, 0.018266, 0.00483, -0.005814],
  [193002, 0.066374, 0.002408, -0.005848],
  [193003, 0.041224, 0.002412, -0.005882],
  [193004, 0.06688, 0.002415, 0.005917],
  [193005, -0.056513, 0.002419, -0.005882],
  [193006, -0.097692, 0.002422, -0.005917],
  [193007, -0.017597, 0.002426, -0.011905],
  [193008, -0.008956, 0.002429, -0.006024],
  [193009, 0.003437, 0.002433, 0.006061],
  [193010, -0.133709, 0.002436, -0.006024],
  [193011, -0.067991, 0.00244, -0.006061],
  [193012, -0.061873, 0.002443, -0.018293],
  // 1931
  [193101, 0.035497, 0.002447, -0.012422],
  [193102, 0.081317, 0.000517, -0.012579],
  [193103, 0.02374, 0.00054, -0.006369],
  [193104, -0.09086, 0.000564, -0.00641],
  [193105, -0.09167, 0.000588, -0.012903],
  [193106, -0.026867, 0.000611, -0.013072],
  [193107, 0.038493, 0.000635, 0.0],
  [193108, -0.024928, 0.000658, 0.0],
  [193109, -0.143765, 0.000682, -0.006623],
  [193110, -0.127594, 0.000706, -0.006667],
  [193111, 0.020433, 0.000729, -0.013423],
  [193112, -0.181104, 0.000753, -0.006803],
  // 1932
  [193201, -0.008755, 0.000776, -0.020548],
  [193202, -0.000736, 0.005533, -0.013986],
  [193203, 0.011138, 0.005508, -0.007092],
  [193204, -0.232513, 0.005482, -0.007143],
  [193205, -0.113499, 0.005456, -0.014388],
  [193206, -0.124319, 0.005431, -0.007299],
  [193207, 0.061378, 0.005405, 0.0],
  [193208, 0.513085, 0.005379, -0.007353],
  [193209, 0.103364, 0.005353, -0.007407],
  [193210, -0.132432, 0.005328, -0.007463],
  [193211, -0.003667, 0.005302, -0.007519],
  [193212, -0.026714, 0.005276, -0.007576],
  // 1933
  [193301, 0.045638, 0.005251, -0.015267],
  [193302, -0.112717, 0.004025, -0.015504],
  [193303, 0.003267, 0.004012, -0.007874],
  [193304, 0.11236, 0.003999, 0.0],
  [193305, 0.293118, 0.003985, 0.0],
  [193306, 0.17578, 0.003972, 0.007937],
  [193307, 0.084577, 0.003959, 0.031496],
  [193308, -0.046453, 0.003946, 0.007634],
  [193309, -0.004881, 0.003933, 0.0],
  [193310, -0.093809, 0.003919, 0.0],
  [193311, 0.027967, 0.003906, 0.0],
  [193312, 0.023177, 0.003893, 0.0],
  // 1934
  [193401, 0.060856, 0.00388, 0.0],
  [193402, 0.077496, 0.0048, 0.007576],
  [193403, -0.047979, 0.004777, 0.0],
  [193404, 0.020199, 0.004754, 0.0],
  [193405, -0.098259, 0.004731, 0.0],
  [193406, 0.017032, 0.004708, 0.007519],
  [193407, -0.043546, 0.004685, 0.0],
  [193408, -0.03514, 0.004662, 0.0],
  [193409, -0.020078, 0.00464, 0.014925],
  [193410, 0.01209, 0.004617, -0.007353],
  [193411, 0.032115, 0.004594, 0.0],
  [193412, 0.010598, 0.004571, -0.007407],
  // 1935
  [193501, 0.00405, 0.004548, 0.014925],
  [193502, -0.026188, 0.003258, 0.007353],
  [193503, -0.059298, 0.003249, 0.0],
  [193504, 0.079337, 0.003239, 0.007299],
  [193505, 0.082627, 0.003229, 0.0],
  [193506, 0.041709, 0.003219, -0.007246],
  [193507, 0.055995, 0.00321, 0.0],
  [193508, 0.071049, 0.0032, 0.0],
  [193509, 0.024333, 0.00319, 0.0],
  [193510, 0.029931, 0.003181, 0.0],
  [193511, 0.097176, 0.003171, 0.007299],
  [193512, 0.003004, 0.003161, 0.0],
  // 1936
  [193601, 0.058282, 0.003151, 0.0],
  [193602, 0.06038, 0.002008, 0.0],
  [193603, 0.02417, 0.00201, -0.007246],
  [193604, 0.004243, 0.002013, 0.0],
  [193605, -0.050105, 0.002015, 0.0],
  [193606, 0.045836, 0.002017, 0.007299],
  [193607, 0.062457, 0.002019, 0.007246],
  [193608, 0.023083, 0.002021, 0.007194],
  [193609, 0.014545, 0.002023, 0.0],
  [193610, 0.055694, 0.002025, 0.0],
  [193611, 0.031199, 0.002027, 0.0],
  [193612, -0.013825, 0.002029, 0.0],
  // 1937
  [193701, 0.034633, 0.002031, 0.007143],
  [193702, 0.033068, 0.003033, 0.0],
  [193703, 0.002347, 0.003025, 0.007092],
  [193704, -0.056108, 0.003017, 0.007042],
  [193705, -0.040711, 0.003008, 0.006993],
  [193706, -0.033231, 0.003, 0.0],
  [193707, 0.063814, 0.002992, 0.006944],
  [193708, 0.014249, 0.002983, 0.0],
  [193709, -0.137744, 0.002975, 0.006897],
  [193710, -0.140919, 0.002967, 0.0],
  [193711, -0.082587, 0.002958, -0.006849],
  [193712, -0.010119, 0.00295, -0.006897],
  // 1938
  [193801, 0.032315, 0.002942, -0.013889],
  [193802, -0.018076, 0.003467, -0.007042],
  [193803, -0.060236, 0.003453, 0.0],
  [193804, -0.03454, 0.003439, 0.007092],
  [193805, 0.015448, 0.003425, -0.007042],
  [193806, 0.029225, 0.003411, 0.0],
  [193807, 0.204647, 0.003397, 0.0],
  [193808, 0.010394, 0.003383, 0.0],
  [193809, -0.041024, 0.003369, 0.0],
  [193810, 0.115816, 0.003356, -0.007092],
  [193811, 0.004339, 0.003342, 0.0],
  [193812, -0.025822, 0.003328, 0.0],
  // 1939
  [193901, -0.011601, 0.003314, 0.0],
  [193902, -0.004556, 0.002967, -0.007143],
  [193903, 0.002688, 0.002956, 0.0],
  [193904, -0.122388, 0.002946, -0.007194],
  [193905, 0.040987, 0.002935, 0.0],
  [193906, 0.021742, 0.002925, 0.0],
  [193907, 0.028434, 0.002915, 0.0],
  [193908, -0.010603, 0.002904, 0.0],
  [193909, 0.11063, 0.002894, 0.021739],
  [193910, 0.013965, 0.002883, -0.007092],
  [193911, -0.013953, 0.002873, 0.0],
  [193912, -0.0196, 0.002863, 0.0],
  // 1940
  [194001, -0.00146, 0.002852, -0.007143],
  [194002, -0.002258, 0.003575, 0.007194],
  [194003, -0.001432, 0.003557, 0.0],
  [194004, 0.014243, 0.003539, 0.0],
  [194005, -0.133365, 0.003521, 0.0],
  [194006, -0.080892, 0.003503, 0.007143],
  [194007, 0.038751, 0.003485, -0.007092],
  [194008, 0.026554, 0.003467, 0.0],
  [194009, 0.047631, 0.003449, 0.0],
  [194010, 0.01466, 0.003431, 0.0],
  [194011, 0.028503, 0.003413, 0.0],
  [194012, -0.035899, 0.003394, 0.007143],
  // 1941
  [194101, 0.007228, 0.003376, 0.0],
  [194102, -0.057214, -0.001775, 0.0],
  [194103, 0.011796, -0.00174, 0.007092],
  [194104, -0.025433, -0.001704, 0.007042],
  [194105, -0.015848, -0.001669, 0.006993],
  [194106, 0.041092, -0.001633, 0.020833],
  [194107, 0.057149, -0.001598, 0.0],
  [194108, 0.000785, -0.001562, 0.013605],
  [194109, 0.008652, -0.001527, 0.013423],
  [194110, -0.034315, -0.001492, 0.013245],
  [194111, -0.040805, -0.001456, 0.006536],
  [194112, -0.058787, -0.001421, 0.006494],
  // 1942
  [194201, 0.026097, -0.001385, 0.012903],
  [194202, -0.024854, 0.001983, 0.006369],
  [194203, -0.047688, 0.001984, 0.012658],
  [194204, -0.034637, 0.001985, 0.00625],
  [194205, 0.018601, 0.001985, 0.012422],
  [194206, 0.057377, 0.001986, 0.0],
  [194207, 0.043684, 0.001987, 0.006135],
  [194208, 0.000321, 0.001987, 0.006098],
  [194209, 0.016492, 0.001988, 0.0],
  [194210, 0.079589, 0.001989, 0.012121],
  [194211, 0.021459, 0.00199, 0.005988],
  [194212, 0.010472, 0.00199, 0.005952],
  // 1943
  [194301, 0.065039, 0.001991, 0.0],
  [194302, 0.064338, 0.001992, 0.0],
  [194303, 0.040147, 0.001992, 0.017751],
  [194304, 0.037865, 0.001993, 0.011628],
  [194305, 0.043633, 0.001994, 0.005747],
  [194306, 0.021797, 0.001994, 0.0],
  [194307, 0.024747, 0.001995, -0.005714],
  [194308, -0.045367, 0.001996, -0.005747],
  [194309, 0.025554, 0.001997, 0.00578],
  [194310, -0.004981, 0.001997, 0.0],
  [194311, -0.042041, 0.001998, 0.0],
  [194312, 0.017726, 0.001999, 0.0],
  // 1944
  [194401, 0.036682, 0.001999, 0.0],
  [194402, -0.002414, 0.0028, 0.0],
  [194403, 0.032427, 0.002792, 0.0],
  [194404, -0.013062, 0.002785, 0.005747],
  [194405, 0.022054, 0.002777, 0.0],
  [194406, 0.051446, 0.002769, 0.005714],
  [194407, 0.030211, 0.002762, 0.005682],
  [194408, -0.010534, 0.002754, 0.0],
  [194409, -0.01223, 0.002747, 0.0],
  [194410, 0.028836, 0.002739, 0.0],
  [194411, -0.00284, 0.002731, 0.0],
  [194412, 0.026001, 0.002724, 0.00565],
  // 1945
  [194501, 0.033863, 0.002716, 0.0],
  [194502, 0.037353, 0.003175, 0.0],
  [194503, 0.003168, 0.003162, 0.0],
  [194504, 0.029014, 0.00315, 0.0],
  [194505, 0.041608, 0.003138, 0.005618],
  [194506, 0.021874, 0.003125, 0.011173],
  [194507, -0.016935, 0.003112, 0.0],
  [194508, 0.007085, 0.0031, 0.0],
  [194509, 0.071814, 0.003088, 0.0],
  [194510, 0.045139, 0.003075, 0.0],
  [194511, 0.036061, 0.003063, 0.0],
  [194512, 0.020246, 0.00305, 0.005525],
  // 1946
  [194601, 0.043021, 0.003038, 0.0],
  [194602, 0.005889, 0.001425, -0.005495],
  [194603, -0.026748, 0.001429, 0.01105],
  [194604, 0.067693, 0.001433, 0.005464],
  [194605, 0.00518, 0.001438, 0.005435],
  [194606, -0.003387, 0.001442, 0.010811],
  [194607, -0.02546, 0.001446, 0.058824],
  [194608, -0.01622, 0.00145, 0.020202],
  [194609, -0.144209, 0.001454, 0.009901],
  [194610, -0.018684, 0.001458, 0.019608],
  [194611, -9.4e-05, 0.001462, 0.024038],
  [194612, 0.03398, 0.001467, 0.00939],
  // 1947
  [194701, 0.009216, 0.001471, 0.0],
  [194702, 0.042717, 0.000608, 0.0],
  [194703, -0.036709, 0.000622, 0.018605],
  [194704, -0.032908, 0.000635, 0.0],
  [194705, -0.013546, 0.000648, 0.0],
  [194706, 0.039284, 0.000661, 0.004566],
  [194707, 0.066992, 0.000674, 0.009091],
  [194708, -0.015536, 0.000688, 0.013514],
  [194709, -0.021615, 0.000701, 0.022222],
  [194710, 0.03036, 0.000714, 0.0],
  [194711, -0.00721, 0.000727, 0.004348],
  [194712, -0.011133, 0.00074, 0.012987],
  // 1948
  [194801, -0.008631, 0.000753, 0.012821],
  [194802, -0.044467, 0.0029, -0.008439],
  [194803, 0.019208, 0.002891, -0.004255],
  [194804, 0.081876, 0.002882, 0.017094],
  [194805, 0.053301, 0.002873, 0.004202],
  [194806, 0.045872, 0.002864, 0.008368],
  [194807, -0.019537, 0.002855, 0.012448],
  [194808, -0.024851, 0.002846, 0.004098],
  [194809, -0.006744, 0.002837, 0.0],
  [194810, 0.03199, 0.002828, -0.004082],
  [194811, -0.050906, 0.002819, -0.008197],
  [194812, -0.001472, 0.00281, -0.004132],
  // 1949
  [194901, 0.016385, 0.002801, -0.004149],
  [194902, -0.033185, 0.001858, -0.008333],
  [194903, 0.015008, 0.001859, 0.0],
  [194904, 0.00421, 0.00186, 0.004202],
  [194905, -0.001754, 0.00186, -0.004184],
  [194906, -0.049053, 0.001861, 0.004202],
  [194907, 0.062674, 0.001862, -0.008368],
  [194908, 0.041742, 0.001862, 0.004219],
  [194909, 0.018749, 0.001863, 0.004202],
  [194910, 0.031597, 0.001864, -0.008368],
  [194911, 0.019649, 0.001865, 0.004219],
  [194912, 0.032588, 0.001865, -0.008403],
  // 1950
  [195001, 0.02635, 0.001866, -0.004237],
  [195002, 0.025276, 0.000267, 0.0],
  [195003, 0.0138, 0.000284, 0.004255],
  [195004, 0.03391, 0.000301, 0.0],
  [195005, 0.039191, 0.000319, 0.004237],
  [195006, 0.021692, 0.000336, 0.004219],
  [195007, -0.067043, 0.000353, 0.012605],
  [195008, 0.066584, 0.000371, 0.008299],
  [195009, 0.041282, 0.000388, 0.004115],
  [195010, 0.047417, 0.000406, 0.008197],
  [195011, 0.003956, 0.000423, 0.004065],
  [195012, 0.002143, 0.00044, 0.012146],
  // 1951
  [195101, 0.080197, 0.000458, 0.016],
  [195102, 0.043153, 0.001408, 0.011811],
  [195103, -0.011061, 0.001416, 0.003891],
  [195104, 0.019315, 0.001424, 0.0],
  [195105, 0.006336, 0.001431, 0.003876],
  [195106, -0.0114, 0.001439, 0.0],
  [195107, 0.023614, 0.001447, 0.0],
  [195108, 0.049602, 0.001454, 0.0],
  [195109, 0.031309, 0.001462, 0.007722],
  [195110, 0.000154, 0.001469, 0.003831],
  [195111, -0.022665, 0.001477, 0.007634],
  [195112, 0.035997, 0.001485, 0.003788],
  // 1952
  [195201, 0.03835, 0.001492, 0.0],
  [195202, -0.013309, 0.001233, -0.007547],
  [195203, 0.007509, 0.001244, 0.0],
  [195204, 0.002065, 0.001254, 0.003802],
  [195205, 0.004634, 0.001265, 0.0],
  [195206, 0.032483, 0.001275, 0.003788],
  [195207, 0.033668, 0.001285, 0.007547],
  [195208, 0.008805, 0.001296, 0.0],
  [195209, -0.011087, 0.001306, 0.0],
  [195210, -0.016153, 0.001317, 0.0],
  [195211, 0.036629, 0.001327, 0.0],
  [195212, 0.045046, 0.001338, 0.0],
  // 1953
  [195301, 0.009889, 0.001348, -0.003745],
  [195302, -0.007735, 0.004692, -0.003759],
  [195303, 0.009571, 0.004667, 0.003774],
  [195304, -0.044718, -0.002357, 0.0],
  [195305, 0.010039, -0.015242, 0.003759],
  [195306, -0.031065, -0.002258, 0.003745],
  [195307, 0.019137, 0.016992, 0.0],
  [195308, 0.008989, 0.000842, 0.003731],
  [195309, -0.041069, 0.008858, 0.0],
  [195310, 0.035203, 0.019192, 0.003717],
  [195311, 0.027117, 0.000617, -0.003704],
  [195312, 0.018401, 0.009433, 0.0],
  // 1954
  [195401, 0.030261, 0.010958, 0.0],
  [195402, 0.026785, 0.002867, 0.0],
  [195403, 0.025846, 0.010058, 0.0],
  [195404, 0.044484, 0.008375, -0.003717],
  [195405, 0.044205, -0.004492, 0.003731],
  [195406, 0.012211, 0.001175, 0.0],
  [195407, 0.044592, 0.008383, 0.0],
  [195408, 0.023961, -0.002883, 0.0],
  [195409, 0.027416, 0.000367, -0.003717],
  [195410, 0.027168, -0.002017, 0.0],
  [195411, 0.043082, -0.001975, 0.0],
  [195412, 0.049591, -0.000333, -0.003731],
  // 1955
  [195501, 0.021701, -0.005908, 0.0],
  [195502, 0.037063, -0.001025, 0.0],
  [195503, -0.004349, -0.000192, 0.0],
  [195504, 0.03809, -0.003367, 0.0],
  [195505, -0.00078, 0.001492, 0.0],
  [195506, 0.061458, 0.0007, 0.0],
  [195507, 0.076476, -0.007283, 0.003745],
  [195508, -0.002961, -0.003183, 0.0],
  [195509, 0.048197, 0.002475, 0.003731],
  [195510, -0.047236, 0.009675, 0.0],
  [195511, 0.070675, 0.0016, 0.0],
  [195512, 0.012384, -0.003192, -0.003717],
  // 1956
  [195601, -0.023823, 0.007267, 0.0],
  [195602, 0.009551, 0.007217, 0.0],
  [195603, 0.072117, -0.007233, 0.0],
  [195604, 0.014869, -0.015133, 0.003731],
  [195605, -0.028344, 0.01145, 0.003717],
  [195606, -0.002578, 0.008158, 0.007407],
  [195607, 0.057513, -0.0063, 0.007353],
  [195608, -0.002824, -0.015008, -0.00365],
  [195609, -0.030865, -0.001225, 0.003663],
  [195610, -0.009595, 0.006017, 0.00365],
  [195611, -0.007185, -0.009217, 0.0],
  [195612, 0.018029, -0.005092, 0.003636],
  // 1957
  [195701, -0.018632, 0.013392, 0.0],
  [195702, -0.039964, 0.012483, 0.003623],
  [195703, 0.016199, -0.002817, 0.00361],
  [195704, 0.02644, -0.002758, 0.003597],
  [195705, 0.041602, -0.0067, 0.003584],
  [195706, 0.019542, -0.013, 0.003571],
  [195707, 0.023239, -0.007233, 0.007117],
  [195708, -0.052034, 0.003275, 0.0],
  [195709, -0.037376, 0.004075, 0.0],
  [195710, -0.058947, -0.000733, 0.0],
  [195711, -0.017984, 0.023308, 0.003534],
  [195712, 0.003201, 0.0439, 0.0],
  // 1958
  [195801, 0.023273, 0.012275, 0.007042],
  [195802, 0.007005, 0.005775, 0.0],
  [195803, 0.024176, 0.008142, 0.006993],
  [195804, 0.008938, 0.010483, 0.003472],
  [195805, 0.035552, -0.0008, 0.0],
  [195806, 0.027326, -0.001567, 0.0],
  [195807, 0.030708, -0.015925, 0.00346],
  [195808, 0.040543, -0.024533, -0.003448],
  [195809, 0.029437, -0.01465, 0.0],
  [195810, 0.043601, -6.7e-05, 0.0],
  [195811, 0.033273, 0.007967, 0.00346],
  [195812, 0.021635, -0.006483, -0.003448],
  // 1959
  [195901, 0.042557, -0.009583, 0.00346],
  [195902, -0.01264, 0.00815, -0.003448],
  [195903, 0.028072, 0.0009, 0.0],
  [195904, 0.019374, -0.007075, 0.00346],
  [195905, 0.017664, -0.011767, 0.0],
  [195906, -0.006053, 0.001192, 0.003448],
  [195907, 0.042285, -0.001183, 0.003436],
  [195908, -0.003176, 0.001267, 0.0],
  [195909, -0.037023, -0.016308, 0.003425],
  [195910, 0.001777, 0.0159, 0.003413],
  [195911, 0.006701, 0.003775, 0.0],
  [195912, 0.034641, -0.009025, 0.0],
  // 1960
  [196001, -0.014806, 0.001508, -0.003401],
  [196002, -0.03604, 0.022333, 0.003413],
  [196003, -0.010727, 0.022942, 0.0],
  [196004, 0.015848, 0.001142, 0.003401],
  [196005, -0.00624, -0.002033, 0.0],
  [196006, 0.039886, 0.019625, 0.00339],
  [196007, -0.021961, 0.023458, 0.0],
  [196008, 0.014909, 0.01125, 0.0],
  [196009, -0.027208, 0.003167, 0.0],
  [196010, -0.01674, -0.004033, 0.006757],
  [196011, 0.035409, 4.2e-05, 0.0],
  [196012, 0.026906, 0.010475, 0.0],
  // 1961
  [196101, 0.054264, 0.0032, 0.0],
  [196102, 0.043737, 0.008, 0.0],
  [196103, 0.033966, 0.00635, 0.0],
  [196104, 0.02919, -8.3e-05, 0.0],
  [196105, 0.012634, 0.00875, 0.0],
  [196106, -0.010802, -0.010508, 0.0],
  [196107, -0.000271, 3.3e-05, 0.006711],
  [196108, 0.038398, -0.006333, -0.003333],
  [196109, -0.005409, 0.008167, 0.003344],
  [196110, 0.013455, 0.008117, 0.0],
  [196111, 0.047745, 0.001667, 0.0],
  [196112, 0.011654, -0.006317, 0.0],
  // 1962
  [196201, -0.034864, 0.001783, 0.0],
  [196202, 0.019103, 0.0066, 0.003333],
  [196203, 0.003418, 0.012167, 0.0],
  [196204, -0.029442, 0.010475, 0.003322],
  [196205, -0.071843, 0.0008, 0.0],
  [196206, -0.114119, 2.5e-05, 0.0],
  [196207, 0.027184, -0.004742, 0.003311],
  [196208, 0.03024, 0.005742, 0.0],
  [196209, -0.005924, 0.003317, 0.0033],
  [196210, -0.028539, 0.007317, 0.0],
  [196211, 0.072033, 0.004075, 0.0],
  [196212, 0.046261, 0.008067, 0.0],
  // 1963
  [196301, 0.041476, 0.005617, 0.0],
  [196302, 0.015964, -0.004008, 0.0],
  [196303, -0.001075, 0.002467, 0.003289],
  [196304, 0.049803, 7.5e-05, 0.0],
  [196305, 0.022716, 0.006508, 0.0],
  [196306, 0.002186, -0.001525, 0.003279],
  [196307, -0.012215, 0.000925, 0.003268],
  [196308, 0.030315, 0.00495, 0.0],
  [196309, 0.02894, -0.003067, 0.0],
  [196310, 0.005026, 0.001, 0.003257],
  [196311, -0.003039, 0.002625, 0.0],
  [196312, 0.02396, 0.002633, 0.003247],
  // 1964
  [196401, 0.033321, 0.000242, 0.0],
  [196402, 0.014817, 0.005075, 0.0],
  [196403, 0.020728, -0.002142, 0.0],
  [196404, 0.016949, 0.002717, 0.0],
  [196405, 0.012221, 0.005925, 0.0],
  [196406, -0.003489, 0.0059, 0.003236],
  [196407, 0.039631, 0.001875, 0.003226],
  [196408, -0.012237, 0.003492, -0.003215],
  [196409, 0.019675, 0.002692, 0.003226],
  [196410, 0.019722, 0.0043, 0.0],
  [196411, 0.009389, 0.006692, 0.003215],
  [196412, -0.014884, 0.001058, 0.0],
  // 1965
  [196501, 0.028224, 0.002683, 0.0],
  [196502, 0.009767, 0.001892, 0.0],
  [196503, 0.003372, 0.003508, 0.003205],
  [196504, 0.015596, 0.004308, 0.003195],
  [196505, 0.017345, 0.0027, 0.0],
  [196506, -0.045055, 0.003508, 0.006369],
  [196507, 0.001045, 0.004308, 0.0],
  [196508, 0.021202, -0.0005, 0.0],
  [196509, 0.035977, 0.000342, 0.0],
  [196510, 0.024987, -0.001225, 0.003165],
  [196511, 0.010778, -0.004375, 0.0],
  [196512, -0.002098, -0.009892, 0.003155],
  // 1966
  [196601, 0.019823, 0.00465, 0.0],
  [196602, -0.004286, -0.013758, 0.006289],
  [196603, -0.038605, 0.000825, 0.003125],
  [196604, 0.033225, 0.013658, 0.006231],
  [196605, -0.050061, 0.001558, 0.0],
  [196606, -0.005579, 0.001583, 0.003096],
  [196607, 0.000203, -0.012792, 0.003086],
  [196608, -0.057675, -0.011817, 0.006154],
  [196609, -0.032228, 0.00755, 0.0],
  [196610, -0.005651, 0.017917, 0.006116],
  [196611, 0.053153, -0.007825, 0.0],
  [196612, 0.007151, 0.0299, 0.0],
  // 1967
  [196701, 0.041313, 0.024833, 0.0],
  [196702, 0.03731, -0.000183, 0.0],
  [196703, 0.026347, 0.011058, 0.00304],
  [196704, 0.019925, -0.000217, 0.00303],
  [196705, 0.020577, -0.016975, 0.003021],
  [196706, -0.009918, -0.009558, 0.003012],
  [196707, 0.01993, -0.007017, 0.003003],
  [196708, 0.018522, -0.0053, 0.002994],
  [196709, 0.016545, 0.0028, 0.002985],
  [196710, 0.000974, -0.009983, 0.002976],
  [196711, -0.028817, -0.017033, 0.002967],
  [196712, 0.031117, 0.008792, 0.002959],
  // 1968
  [196801, -0.000166, 0.01835, 0.0059],
  [196802, -0.042561, 0.002208, 0.002933],
  [196803, -0.015583, -0.009767, 0.002924],
  [196804, 0.07663, 0.012783, 0.002915],
  [196805, 0.025589, -0.0137, 0.002907],
  [196806, 0.029418, 0.016892, 0.005797],
  [196807, 0.0005, 0.022367, 0.005764],
  [196808, -0.019328, 0.010983, 0.002865],
  [196809, 0.035088, 0.001317, 0.002857],
  [196810, 0.027183, -0.00505, 0.005698],
  [196811, 0.017868, -0.00495, 0.002833],
  [196812, 0.012864, -0.02165, 0.002825],
  // 1969
  [196901, -0.039844, 0.004225, 0.002817],
  [196902, -0.002377, -0.006967, 0.005618],
  [196903, -0.01913, -0.003642, 0.00838],
  [196904, 0.022751, 0.01565, 0.00554],
  [196905, 0.035143, -0.006858, 0.002755],
  [196906, -0.049705, -0.014733, 0.005495],
  [196907, -0.042048, -0.006525, 0.005464],
  [196908, -0.00283, 0.008, 0.005435],
  [196909, 0.006291, -0.032025, 0.002703],
  [196910, 0.013467, 0.010767, 0.005391],
  [196911, 0.009978, 0.002717, 0.005362],
  [196912, -0.050272, -0.03485, 0.005333],
  // 1970
  [197001, -0.005887, -0.004825, 0.002653],
  [197002, -0.031958, 0.050492, 0.005291],
  [197003, 0.020126, 0.019633, 0.005263],
  [197004, -0.027474, -0.019708, 0.007853],
  [197005, -0.111987, -0.035442, 0.002597],
  [197006, -0.002695, 0.012192, 0.005181],
  [197007, 0.005229, 0.036933, 0.005155],
  [197008, 0.032561, 0.000617, 0.0],
  [197009, 0.063217, 0.017475, 0.005128],
  [197010, 0.024878, 0.010958, 0.005102],
  [197011, 0.002051, 0.045308, 0.005076],
  [197012, 0.071567, 0.0417, 0.005051],
  // 1971
  [197101, 0.041098, 0.017325, 0.0],
  [197102, 0.041502, 0.0156, 0.002513],
  [197103, 0.02831, 0.037892, 0.002506],
  [197104, 0.036736, -0.00565, 0.0025],
  [197105, -0.011081, -0.039942, 0.004988],
  [197106, -0.015961, -0.005075, 0.007444],
  [197107, -0.004632, -0.011367, 0.002463],
  [197108, -0.015174, 0.017608, 0.002457],
  [197109, 0.024861, 0.040683, 0.0],
  [197110, -0.018642, 0.021917, 0.002451],
  [197111, -0.043721, 0.014542, 0.0],
  [197112, 0.07163, -0.004758, 0.00489],
  // 1972
  [197201, 0.044225, 0.003342, 0.0],
  [197202, 0.02087, -0.005442, 0.004866],
  [197203, 0.026196, 0.005867, 0.002421],
  [197204, 0.012589, -0.004542, 0.002415],
  [197205, -0.007759, 0.009958, 0.00241],
  [197206, 0.005161, 0.006708, 0.002404],
  [197207, -0.005036, 0.005092, 0.004796],
  [197208, 0.037839, -0.002908, 0.002387],
  [197209, -0.012102, -0.022025, 0.002381],
  [197210, 0.004192, 0.011058, 0.004751],
  [197211, 0.05256, 0.0214, 0.002364],
  [197212, 0.023132, -0.001167, 0.002358],
  // 1973
  [197301, 0.009898, -0.0027, 0.002353],
  [197302, -0.033247, -0.009017, 0.007042],
  [197303, -0.013449, -6.7e-05, 0.009324],
  [197304, -0.016321, 0.008792, 0.006928],
  [197305, -0.025685, -0.008842, 0.006881],
  [197306, -0.019885, 0.001708, 0.006834],
  [197307, 0.012116, -0.01265, 0.002262],
  [197308, -0.016341, -0.015658, 0.018059],
  [197309, 0.019966, 0.030967, 0.002217],
  [197310, 0.042382, 0.029908, 0.00885],
  [197311, -0.068501, 0.010458, 0.006579],
  [197312, -0.068023, 0.004808, 0.006536],
  // 1974
  [197401, 0.017022, -0.014383, 0.008658],
  [197402, -0.024711, 0.008225, 0.012876],
  [197403, 0.045764, -0.0142, 0.012712],
  [197404, -0.048149, -0.017992, 0.004184],
  [197405, -0.027039, 0.000658, 0.0125],
  [197406, 0.004591, 0.009517, 0.00823],
  [197407, -0.113441, -0.015317, 0.008163],
  [197408, -0.037616, -0.011892, 0.012146],
  [197409, -0.100103, 0.0067, 0.012],
  [197410, 0.023773, 0.0179, 0.009881],
  [197411, 0.037438, 0.024183, 0.007828],
  [197412, -0.060914, 0.0264, 0.007767],
  // 1975
  [197501, 0.086357, 0.000592, 0.003854],
  [197502, 0.108102, 0.01505, 0.007678],
  [197503, 0.049761, -0.021042, 0.00381],
  [197504, 0.014884, -0.033558, 0.003795],
  [197505, 0.067139, 0.020458, 0.005671],
  [197506, 0.028959, 0.022717, 0.007519],
  [197507, 0.00432, -0.00945, 0.011194],
  [197508, -0.069963, -0.020483, 0.001845],
  [197509, -0.008527, 0.0046, 0.005525],
  [197510, 0.049703, 0.030225, 0.005495],
  [197511, 0.020408, 0.013983, 0.007286],
  [197512, -0.011806, 0.010708, 0.003617],
  // 1976
  [197601, 0.095456, 0.027467, 0.001802],
  [197602, 0.041784, 0.00245, 0.003597],
  [197603, 0.008027, 0.011292, 0.001792],
  [197604, 0.010974, 0.020042, 0.003578],
  [197605, -0.003814, -0.0209, 0.00713],
  [197606, 0.009025, 0.009783, 0.00531],
  [197607, 0.026678, 0.00895, 0.005282],
  [197608, -0.005582, 0.011325, 0.005254],
  [197609, 0.024403, 0.020875, 0.003484],
  [197610, -0.031029, 0.020725, 0.005208],
  [197611, -0.003612, 0.015775, 0.001727],
  [197612, 0.03792, 0.039675, 0.003448],
  // 1977
  [197701, -0.005335, -0.021475, 0.005155],
  [197702, -0.023649, -0.008392, 0.010256],
  [197703, -0.000503, 0.000558, 0.006768],
  [197704, -0.01189, 0.013417, 0.008403],
  [197705, 0.000693, -0.001058, 0.005],
  [197706, 0.009045, 0.020617, 0.006633],
  [197707, 0.012864, 0.002067, 0.004942],
  [197708, -0.020747, 0.000508, 0.003279],
  [197709, -0.011714, 0.010967, 0.003268],
  [197710, -0.02193, -0.008283, 0.003257],
  [197711, 0.009862, 0.001467, 0.00487],
  [197712, -0.000751, -0.002483, 0.003231],
  // 1978
  [197801, -0.033865, -0.015192, 0.006441],
  [197802, -0.00968, 0.001033, 0.0064],
  [197803, 0.002697, 0.005892, 0.007949],
  [197804, 0.048334, -0.0021, 0.007886],
  [197805, 0.055076, -0.009208, 0.00939],
  [197806, 0.006767, -0.001842, 0.010853],
  [197807, -0.000592, -0.00735, 0.007669],
  [197808, 0.073313, 0.0256, 0.004566],
  [197809, 0.004026, 0.006208, 0.007576],
  [197810, -0.027722, -0.010583, 0.009023],
  [197811, -0.054363, -0.0064, 0.004471],
  [197812, 0.019243, -0.008658, 0.004451],
  // 1979
  [197901, 0.041891, 0.000308, 0.008863],
  [197902, -0.010533, 0.007583, 0.011713],
  [197903, 0.023448, 0.005983, 0.01013],
  [197904, 0.024348, 0.0028, 0.011461],
  [197905, -0.018892, 0.00205, 0.012748],
  [197906, 0.024215, 0.034908, 0.011189],
  [197907, 0.014255, 0.004225, 0.011065],
  [197908, 0.050189, 0.001058, 0.009576],
  [197909, 0.015448, -0.016475, 0.01084],
  [197910, -0.033489, -0.069825, 0.008043],
  [197911, -0.003187, -0.019417, 0.009309],
  [197912, 0.044077, 0.029675, 0.01054],
  // 1980
  [198001, 0.033163, -0.024142, 0.014342],
  [198002, 0.043996, -0.1198, 0.014139],
  [198003, -0.087742, -0.016858, 0.015209],
  [198004, -0.011583, 0.113025, 0.011236],
  [198005, 0.050399, 0.112758, 0.009877],
  [198006, 0.068663, 0.040483, 0.011002],
  [198007, 0.049726, -0.02945, 0.0],
  [198008, 0.035077, -0.059458, 0.007255],
  [198009, 0.028387, -0.02355, 0.008403],
  [198010, 0.033267, -0.009608, 0.009524],
  [198011, 0.046166, -0.064608, 0.008255],
  [198012, -0.012429, -0.002233, 0.009357],
  // 1981
  [198101, 0.000125, 0.0323, 0.008111],
  [198102, -0.030677, -0.039125, 0.010345],
  [198103, 0.041459, 0.016592, 0.006826],
  [198104, 0.012961, -0.033867, 0.00678],
  [198105, -0.01615, -0.0222, 0.007856],
  [198106, 0.008599, 0.06215, 0.008909],
  [198107, -0.020135, -0.053575, 0.011038],
  [198108, 0.008054, -0.0409, 0.007642],
  [198109, -0.082999, -0.01795, 0.009751],
  [198110, 0.017298, 0.026367, 0.002146],
  [198111, 0.030463, 0.153425, 0.003212],
  [198112, 0.011819, -0.015242, 0.003202],
  // 1982
  [198201, -0.048021, -0.058167, 0.003191],
  [198202, -0.019118, 0.024958, 0.003181],
  [198203, -0.027424, 0.057625, -0.001057],
  [198204, 0.054716, 0.01075, 0.004233],
  [198205, 0.005718, 0.031558, 0.009484],
  [198206, -0.052685, -0.04305, 0.012526],
  [198207, 0.002449, 0.039917, 0.005155],
  [198208, 0.00795, 0.082825, 0.002051],
  [198209, 0.120974, 0.068483, 0.002047],
  [198210, 0.088819, 0.124683, 0.003064],
  [198211, 0.045003, 0.037892, -0.002037],
  [198212, 0.013559, 0.009592, -0.004082],
  // 1983
  [198301, 0.039266, 0.015183, 0.002049],
  [198302, 0.021308, -0.012083, 0.001022],
  [198303, 0.038664, 0.025733, 0.0],
  [198304, 0.041979, 0.017558, 0.00715],
  [198305, 0.044245, 0.010267, 0.006085],
  [198306, 0.01754, -0.02895, 0.003024],
  [198307, 0.007091, -0.033358, 0.00402],
  [198308, -0.024062, -0.028117, 0.003003],
  [198309, 0.033149, 0.025875, 0.00499],
  [198310, 0.006494, 0.018508, 0.002979],
  [198311, -0.011399, -0.002383, 0.00198],
  [198312, -0.001266, -0.001458, 0.000988],
  // 1984
  [198401, 0.015775, 0.022658, 0.005923],
  [198402, -0.051107, -0.003875, 0.004907],
  [198403, 0.004439, -0.028533, 0.001953],
  [198404, 0.005095, -0.014533, 0.004873],
  [198405, -0.002503, -0.051875, 0.00291],
  [198406, -0.01846, -0.000825, 0.002901],
  [198407, -0.009072, 0.0273, 0.003857],
  [198408, 0.092078, 0.062333, 0.003842],
  [198409, 0.014082, 0.0266, 0.004785],
  [198410, -0.004099, 0.039233, 0.002857],
  [198411, 0.012884, 0.057333, 0.0],
  [198412, -0.007051, 0.015242, 0.0],
  // 1985
  [198501, 0.046998, 0.019183, 0.001899],
  [198502, 0.057895, -0.000917, 0.004739],
  [198503, -0.004763, -0.018408, 0.003774],
  [198504, 0.01026, 0.044283, 0.004699],
  [198505, 0.027369, 0.055925, 0.003742],
  [198506, 0.025122, 0.064242, 0.002796],
  [198507, 0.022487, -0.003533, 0.001859],
  [198508, -0.018439, 0.006992, 0.001855],
  [198509, -0.018835, 0.005408, 0.002778],
  [198510, 0.014965, 0.019042, 0.003693],
  [198511, 0.064214, 0.045333, 0.00276],
  [198512, 0.052954, 0.04975, 0.002752],
  // 1986
  [198601, 0.007533, 0.013317, 0.002745],
  [198602, 0.056988, 0.046858, -0.002737],
  [198603, 0.061843, 0.08085, -0.004575],
  [198604, 0.027424, 0.044883, -0.001838],
  [198605, 0.004928, -0.026717, 0.002762],
  [198606, 0.031342, -0.000775, 0.00551],
  [198607, -0.018024, 0.0465, 0.0],
  [198608, 0.022824, 0.016483, 0.001826],
  [198609, -0.024548, -0.016425, 0.004558],
  [198610, -0.000893, 0.007808, 0.000907],
  [198611, 0.035335, 0.020592, 0.000907],
  [198612, 0.017095, 0.017242, 0.000906],
  // 1987
  [198701, 0.06674, 0.008325, 0.006335],
  [198702, 0.064625, -0.0077, 0.003597],
  [198703, 0.04377, 0.006042, 0.00448],
  [198704, -0.008547, -0.055558, 0.005352],
  [198705, 0.001746, -0.040517, 0.003549],
  [198706, 0.045002, 0.023975, 0.003537],
  [198707, 0.031234, 0.003, 0.002643],
  [198708, 0.064553, -0.017758, 0.005272],
  [198709, -0.030292, -0.0455, 0.005245],
  [198710, -0.118526, -0.00015, 0.002609],
  [198711, -0.123019, 0.060733, 0.000867],
  [198712, -0.01333, -0.003017, 0.0],
  // 1988
  [198801, 0.042482, 0.033092, 0.0026],
  [198802, 0.033301, 0.044025, 0.002593],
  [198803, 0.032336, -0.005958, 0.00431],
  [198804, -0.008831, -0.021025, 0.00515],
  [198805, -0.021853, -0.022333, 0.003416],
  [198806, 0.060012, 0.021175, 0.004255],
  [198807, -0.003046, -0.003767, 0.004237],
  [198808, -0.017161, -0.00845, 0.004219],
  [198809, 0.019296, 0.030117, 0.006723],
  [198810, 0.038044, 0.021883, 0.003339],
  [198811, -0.020175, -0.005467, 0.000832],
  [198812, 0.023293, -0.004533, 0.001663],
  // 1989
  [198901, 0.035146, 0.009192, 0.004979],
  [198902, 0.033023, 0.001175, 0.004129],
  [198903, -0.001584, -0.007558, 0.005757],
  [198904, 0.03567, 0.0222, 0.006541],
  [198905, 0.041182, 0.03325, 0.005686],
  [198906, 0.033973, 0.053783, 0.002423],
  [198907, 0.028015, 0.0277, 0.002417],
  [198908, 0.046939, -0.000517, 0.001608],
  [198909, 0.004599, 0.000358, 0.00321],
  [198910, 0.002879, 0.021225, 0.0048],
  [198911, -0.018105, 0.017875, 0.002389],
  [198912, 0.027401, 0.008958, 0.001589],
  // 1990
  [199001, -0.022093, -0.023067, 0.010309],
  [199002, -0.02525, -0.013958, 0.00471],
  [199003, 0.027094, -0.002542, 0.005469],
  [199004, 0.001989, -0.008842, 0.001554],
  [199005, 0.038538, 0.009725, 0.002327],
  [199006, 0.031725, 0.0297, 0.005418],
  [199007, 0.001713, 0.007867, 0.003849],
  [199008, -0.078599, -0.015342, 0.009202],
  [199009, -0.043399, -0.003908, 0.008359],
  [199010, -0.023132, 0.021008, 0.006029],
  [199011, 0.029862, 0.033667, 0.002247],
  [199012, 0.045886, 0.031792, 0.0],
  // 1991
  [199101, -0.006847, 0.005933, 0.005979],
  [199102, 0.116069, 0.025942, 0.001486],
  [199103, 0.030445, -0.014258, 0.001484],
  [199104, 0.022593, 0.012358, 0.001481],
  [199105, -0.001787, 0.0043, 0.002959],
  [199106, 0.003472, -0.010075, 0.00295],
  [199107, 0.007814, 0.0077, 0.001471],
  [199108, 0.026799, 0.036492, 0.002937],
  [199109, -0.003022, 0.026583, 0.004392],
  [199110, 0.001811, 0.015975, 0.001458],
  [199111, 0.000152, 0.015075, 0.002911],
  [199112, 0.009346, 0.032583, 0.000726],
  // 1992
  [199201, 0.073589, 0.010708, 0.00145],
  [199202, -0.006, -0.018942, 0.003621],
  [199203, -0.010116, -0.009883, 0.005051],
  [199204, 0.002643, 0.011083, 0.001436],
  [199205, 0.020684, 0.013433, 0.001434],
  [199206, -0.013291, 0.016558, 0.003579],
  [199207, 0.019126, 0.03965, 0.00214],
  [199208, 0.009422, 0.0257, 0.002847],
  [199209, 0.003789, 0.019092, 0.002839],
  [199210, -0.011823, -0.00825, 0.003539],
  [199211, 0.027568, -0.016908, 0.00141],
  [199212, 0.032713, 0.013725, -0.000704],
  // 1993
  [199301, 0.001433, 0.019242, 0.004933],
  [199302, 0.017249, 0.0327, 0.003506],
  [199303, 0.021508, 0.027617, 0.003494],
  [199304, -0.013415, 0.005783, 0.002786],
  [199305, 0.00725, -0.000625, 0.001389],
  [199306, 0.008654, 0.011433, 0.001387],
  [199307, 0.00061, 0.016967, 0.0],
  [199308, 0.017625, 0.015242, 0.00277],
  [199309, 0.01355, 0.030333, 0.002072],
  [199310, 0.012423, 0.006867, 0.004135],
  [199311, 7.9e-05, -0.026758, 0.000686],
  [199312, 0.008875, 0.000767, 0.0],
  // 1994
  [199401, 0.017367, 0.006408, 0.002743],
  [199402, -0.000749, -0.012808, 0.00342],
  [199403, -0.014231, -0.035825, 0.003408],
  [199404, -0.033456, -0.0338, 0.001359],
  [199405, 0.010591, -0.010992, 0.000678],
  [199406, 0.011089, 0.012383, 0.00339],
  [199407, -0.005183, -0.010083, 0.002703],
  [199408, 0.030826, 0.010883, 0.004043],
  [199409, 0.008178, -0.011567, 0.002685],
  [199410, -0.004423, -0.016183, 0.000669],
  [199411, -0.003684, -0.01115, 0.001338],
  [199412, -0.010244, 0.018633, 0.0],
  // 1995
  [199501, 0.024514, 0.008908, 0.004008],
  [199502, 0.038191, 0.031283, 0.003992],
  [199503, 0.02558, 0.027825, 0.003313],
  [199504, 0.032168, 0.0172, 0.003303],
  [199505, 0.033488, 0.040283, 0.001975],
  [199506, 0.031793, 0.042325, 0.001971],
  [199507, 0.035487, -0.003658, 0.0],
  [199508, 0.005142, -0.011567, 0.002623],
  [199509, 0.037187, 0.028608, 0.001962],
  [199510, 0.009136, 0.017967, 0.003264],
  [199511, 0.023594, 0.013833, -0.000651],
  [199512, 0.033901, 0.022542, -0.000651],
  // 1996
  [199601, 0.00164, 0.009558, 0.005863],
  [199602, 0.059058, -0.008092, 0.003238],
  [199603, -0.001994, -0.031958, 0.005165],
  [199604, 0.001978, -0.013975, 0.003854],
  [199605, 0.023556, -0.012975, 0.001919],
  [199606, 0.012793, -0.007983, 0.000639],
  [199607, -0.034749, 0.008958, 0.001914],
  [199608, 0.030774, 0.024125, 0.001911],
  [199609, 0.020254, -0.009667, 0.003179],
  [199610, 0.041205, 0.029692, 0.003169],
  [199611, 0.05053, 0.031842, 0.001895],
  [199612, 0.011991, -0.002833, 0.0],
  // 1997
  [199701, 0.032581, -0.01715, 0.003153],
  [199702, 0.043617, 0.018283, 0.003143],
  [199703, -0.006231, -0.01625, 0.002506],
  [199704, -0.034049, -0.010425, 0.00125],
  [199705, 0.092182, 0.020142, -0.000624],
  [199706, 0.053372, 0.023192, 0.001249],
  [199707, 0.057365, 0.027008, 0.001248],
  [199708, 0.003483, -0.001217, 0.001869],
  [199709, 0.011925, 0.01245, 0.002488],
  [199710, 0.016459, 0.019575, 0.002481],
  [199711, -0.011515, 0.017025, -0.000619],
  [199712, 0.026351, 0.0105, -0.001238],
  // 1998
  [199801, 0.002375, 0.026442, 0.00186],
  [199802, 0.064026, 0.002217, 0.001856],
  [199803, 0.053132, -0.001758, 0.001853],
  [199804, 0.034065, 0.005508, 0.00185],
  [199805, -0.002211, 0.0039, 0.001846],
  [199806, 0.001172, 0.016708, 0.001229],
  [199807, 0.044682, 0.007783, 0.001227],
  [199808, -0.069705, 0.01415, 0.001225],
  [199809, -0.04898, 0.04685, 0.001224],
  [199810, 0.012911, 0.026408, 0.002445],
  [199811, 0.109745, -0.020225, 0.0],
  [199812, 0.041042, 0.018425, -0.00061],
  // 1999
  [199901, 0.050483, -0.001725, 0.002441],
  [199902, -0.000662, -0.018467, 0.001217],
  [199903, 0.029241, -0.014233, 0.00304],
  [199904, 0.0425, 0.008358, 0.007273],
  [199905, -0.000988, -0.024483, 0.0],
  [199906, -0.006118, -0.024183, 0.0],
  [199907, 0.045228, 0.013717, 0.003008],
  [199908, -0.03774, -0.007175, 0.0024],
  [199909, -0.005976, 0.00655, 0.004788],
  [199910, -0.012724, -0.010267, 0.001787],
  [199911, 0.071061, 0.011492, 0.000595],
  [199912, 0.028088, -0.014975, 0.0],
  // 2000
  [200001, -0.001188, -0.025167, 0.002971],
  [200002, -0.024779, 0.01675, 0.005924],
  [200003, 0.039411, 0.026233, 0.008245],
  [200004, 0.014245, 0.026817, 0.000584],
  [200005, -0.028389, -0.031008, 0.001168],
  [200006, 0.031634, 0.032567, 0.005248],
  [200007, 0.008497, 0.009083, 0.00232],
  [200008, 0.009391, 0.022642, 0.0],
  [200009, -0.010803, 0.007258, 0.005208],
  [200010, -0.052144, 0.009633, 0.001727],
  [200011, -0.007727, 0.006383, 0.000575],
  [200012, -0.033202, 0.043167, -0.000574],
  // 2001
  [200101, 0.004544, 0.010767, 0.006322],
  [200102, -0.021369, 0.0091, 0.003998],
  [200103, -0.090805, 0.02105, 0.002275],
  [200104, 0.00448, -0.015925, 0.003973],
  [200105, 0.068787, -0.015717, 0.004522],
  [200106, -0.023893, 0.013292, 0.001688],
  [200107, -0.026601, 0.0076, -0.002809],
  [200108, -0.020457, 0.025967, 0.0],
  [200109, -0.112472, 0.023342, 0.004507],
  [200110, 0.03184, 0.016742, -0.003365],
  [200111, 0.050531, -0.002592, -0.001688],
  [200112, 0.01466, -0.031325, -0.003946],
  // 2002
  [200201, -0.002977, 0.008242, 0.002264],
  [200202, -0.033528, 0.0146, 0.003953],
  [200203, 0.049452, -0.025508, 0.005624],
  [200204, -0.035137, 0.01, 0.005593],
  [200205, -0.028196, 0.008342, 0.0],
  [200206, -0.059202, 0.0227, 0.000556],
  [200207, -0.107592, 0.026508, 0.001112],
  [200208, 0.011381, 0.035075, 0.003331],
  [200209, -0.047585, 0.03475, 0.00166],
  [200210, -0.013662, -0.002375, 0.001657],
  [200211, 0.066265, -0.005517, 0.0],
  [200212, -0.010342, 0.004975, -0.002206],
  // 2003
  [200301, -0.002221, 0.001758, 0.004422],
  [200302, -0.064144, 0.015375, 0.007705],
  [200303, 0.013084, 0.01045, 0.006008],
  [200304, 0.052857, -0.008825, -0.002172],
  [200305, 0.053121, 0.0345, -0.001632],
  [200306, 0.05704, 0.022175, 0.00109],
  [200307, 0.005971, -0.049225, 0.001089],
  [200308, -0.001651, -0.034283, 0.003806],
  [200309, 0.031624, 0.018108, 0.00325],
  [200310, 0.0203, 0.001958, -0.00108],
  [200311, 0.012127, 0.002775, -0.002703],
  [200312, 0.030659, 0.005983, -0.001084],
  // 2004
  [200401, 0.049366, 0.013158, 0.004883],
  [200402, 0.010882, 0.009058, 0.0054],
  [200403, -0.015637, 0.0234, 0.006445],
  [200404, 0.009696, -0.038408, 0.003202],
  [200405, -0.025628, -0.025975, 0.005851],
  [200406, 0.028591, 0.003133, 0.003173],
  [200407, -0.022374, 0.022342, -0.001581],
  [200408, -0.013862, 0.02135, 0.000528],
  [200409, 0.027841, 0.015567, 0.002111],
  [200410, 0.001033, 0.005842, 0.005266],
  [200411, 0.047746, -0.003783, 0.000524],
  [200412, 0.027281, 0.000292, -0.003665],
  // 2005
  [200501, -0.013474, 0.004325, 0.002102],
  [200502, 0.016831, 0.007517, 0.005768],
  [200503, -0.002538, -0.022925, 0.007821],
  [200504, -0.024073, 0.01655, 0.006725],
  [200505, 0.013375, 0.019617, -0.001028],
  [200506, 0.021823, 0.01465, 0.000514],
  [200507, 0.01809, -0.011067, 0.004627],
  [200508, 0.003112, -0.002917, 0.005118],
  [200509, 0.002809, 0.00835, 0.01222],
  [200510, -0.026225, -0.0173, 0.002012],
  [200511, 0.039633, -0.002683, -0.008032],
  [200512, 0.021458, 0.009383, -0.004049],
  // 2006
  [200601, 0.01468, 0.007725, 0.007622],
  [200602, -0.000154, -0.008317, 0.002017],
  [200603, 0.014874, -0.008192, 0.005536],
  [200604, 0.007997, -0.017667, 0.008509],
  [200605, -0.007852, -0.005442, 0.004963],
  [200606, -0.027044, 0.004258, 0.001975],
  [200607, 0.007215, 0.005858, 0.002957],
  [200608, 0.022932, 0.021042, 0.001966],
  [200609, 0.025326, 0.016867, -0.004904],
  [200610, 0.036176, 0.003133, -0.005421],
  [200611, 0.020032, 0.014342, -0.001487],
  [200612, 0.021498, 0.007033, 0.001489],
  // 2007
  [200701, 0.00694, -0.0122, 0.003053],
  [200702, 0.015972, 0.007167, 0.00535],
  [200703, -0.024727, 0.016733, 0.009106],
  [200704, 0.041816, -0.0066, 0.006496],
  [200705, 0.03393, -0.000892, 0.006111],
  [200706, 0.003462, -0.024042, 0.001938],
  [200707, 0.005761, 0.01225, -0.000254],
  [200708, -0.041996, 0.030567, -0.001834],
  [200709, 0.030763, 0.015892, 0.002756],
  [200710, 0.02993, 0.002967, 0.002139],
  [200711, -0.04805, 0.034175, 0.00594],
  [200712, 0.012396, 0.007458, -0.000671],
  // 2008
  [200801, -0.066341, 0.032217, 0.004971],
  [200802, -0.015628, 0.003117, 0.002904],
  [200803, -0.026255, 0.021517, 0.008668],
  [200804, 0.042447, -0.010675, 0.006065],
  [200805, 0.025634, -0.012933, 0.008421],
  [200806, -0.042458, -0.014367, 0.010077],
  [200807, -0.060782, 0.010617, 0.005251],
  [200808, 0.021108, 0.012942, -0.003992],
  [200809, -0.048472, 0.019242, -0.001383],
  [200810, -0.201946, -0.006525, -0.010101],
  [200811, -0.086067, 0.025575, -0.019153],
  [200812, -0.003527, 0.091742, -0.010342],
  // 2009
  [200901, -0.010991, -0.005983, 0.004352],
  [200902, -0.067061, -0.0259, 0.004973],
  [200903, -0.056913, 0.006392, 0.002432],
  [200904, 0.123156, -0.00645, 0.002496],
  [200905, 0.066544, -0.026358, 0.002889],
  [200906, 0.028637, -0.031658, 0.00859],
  [200907, 0.012726, 0.0159, -0.001586],
  [200908, 0.081157, 0.000567, 0.002243],
  [200909, 0.036457, 0.018192, 0.000625],
  [200910, 0.023991, 0.003633, 0.000963],
  [200911, 0.020904, 0.002025, 0.000708],
  [200912, 0.022221, -0.012367, -0.001761],
  // 2010
  [201001, 0.013557, -0.008208, 0.003417],
  [201002, -0.028997, 0.006308, 0.000249],
  [201003, 0.059417, -0.000125, 0.004106],
  [201004, 0.040883, -0.006492, 0.001737],
  [201005, -0.058821, 0.037608, 0.000775],
  [201006, -0.035432, 0.02045, -0.000976],
  [201007, -0.001583, 0.017867, 0.000211],
  [201008, 0.008644, 0.027308, 0.001381],
  [201009, 0.033719, 0.00625, 0.000582],
  [201010, 0.045784, 0.011008, 0.001245],
  [201011, 0.024918, -0.015483, 0.000421],
  [201012, 0.037146, -0.0401, 0.001718],
  // 2011
  [201101, 0.034638, -0.005258, 0.004763],
  [201102, 0.031524, -0.012375, 0.004931],
  [201103, -0.01111, 0.016583, 0.009751],
  [201104, 0.022229, -0.001158, 0.006439],
  [201105, 0.006611, 0.026083, 0.004704],
  [201106, -0.036607, 0.016242, -0.001071],
  [201107, 0.031035, 0.0025, 0.000886],
  [201108, -0.103989, 0.0585, 0.002758],
  [201109, -0.007873, 0.027517, 0.001518],
  [201110, 0.030219, -0.01195, -0.002063],
  [201111, 0.0177, 0.012992, -0.000844],
  [201112, 0.015576, 0.004075, -0.002467],
  // 2012
  [201201, 0.047846, 0.00245, 0.0044],
  [201202, 0.041646, 0.001642, 0.004403],
  [201203, 0.028857, -0.014358, 0.007595],
  [201204, -0.000363, 0.011408, 0.003021],
  [201205, -0.03089, 0.021708, -0.001173],
  [201206, -0.011504, 0.0159, -0.001466],
  [201207, 0.029238, 0.00855, -0.00163],
  [201208, 0.033903, -0.010725, 0.005565],
  [201209, 0.030237, -0.0018, 0.004462],
  [201210, -0.002139, -0.000967, -0.000389],
  [201211, -0.028343, 0.009458, -0.004738],
  [201212, 0.021788, -0.004225, -0.002693],
  // 2013
  [201301, 0.042704, -0.013767, 0.002957],
  [201302, 0.023346, -0.004008, 0.00819],
  [201303, 0.02724, 0.00325, 0.002615],
  [201304, 0.014559, 0.017633, -0.00104],
  [201305, 0.045763, -0.012133, 0.00178],
  [201306, -0.011158, -0.027992, 0.0024],
  [201307, 0.032564, -0.020483, 0.000394],
  [201308, 0.002544, -0.01065, 0.001203],
  [201309, 0.011943, -0.003317, 0.001163],
  [201310, 0.021185, 0.017542, -0.002575],
  [201311, 0.038609, -0.005817, -0.002042],
  [201312, 0.015226, -0.012133, -8.6e-05],
  // 2014
  [201401, 0.009697, 0.005617, 0.00372],
  [201402, -0.001281, 0.014383, 0.003698],
  [201403, 0.027242, 0.001458, 0.00644],
  [201404, 0.002034, 0.003067, 0.003297],
  [201405, 0.015337, 0.014258, 0.003493],
  [201406, 0.03198, -0.001067, 0.001862],
  [201407, 0.014974, 0.006967, -0.00039],
  [201408, -0.004254, 0.011717, -0.001671],
  [201409, 0.017796, -0.006783, 0.000753],
  [201410, -0.026453, 0.020508, -0.002512],
  [201411, 0.05707, -0.000483, -0.005399],
  [201412, 0.006352, 0.011542, -0.00567],
  // 2015
  [201501, -0.011082, 0.028242, -0.004706],
  [201502, 0.028293, -0.006433, 0.004343],
  [201503, 0.000572, -0.00315, 0.005952],
  [201504, 0.008797, 0.0097, 0.002033],
  [201505, 0.009801, -0.019183, 0.005097],
  [201506, -0.004343, -0.010967, 0.003503],
  [201507, -0.000786, 0.005167, 6.7e-05],
  [201508, -0.024234, 0.013933, -0.001416],
  [201509, -0.04506, 0.001808, -0.001557],
  [201510, 0.043184, 0.009808, -0.00045],
  [201511, 0.029337, -0.013475, -0.002111],
  [201512, -0.011018, 0.003483, -0.003417],
  // 2016
  [201601, -0.06419, 0.013867, 0.001653],
  [201602, -0.005492, 0.026542, 0.000823],
  [201603, 0.063634, -0.007317, 0.004306],
  [201604, 0.028321, 0.007975, 0.004741],
  [201605, -0.003036, 0.001508, 0.004046],
  [201606, 0.010673, 0.015108, 0.003284],
  [201607, 0.032982, 0.012567, -0.001618],
  [201608, 0.012, -0.00355, 0.000918],
  [201609, -0.004379, -0.0043, 0.002404],
  [201610, -0.005051, -0.009042, 0.001247],
  [201611, 0.01202, -0.028933, -0.001555],
  [201612, 0.039468, -0.026217, 0.000327],
  // 2017
  [201701, 0.014385, 0.006875, 0.005828],
  [201702, 0.025773, 0.002825, 0.003146],
  [201703, 0.017501, -0.002783, 0.000813],
  [201704, -0.00153, 0.016467, 0.002966],
  [201705, 0.016934, 0.001917, 0.000855],
  [201706, 0.017774, 0.010717, 0.000907],
  [201707, 0.00989, -0.008575, -0.00069],
  [201708, 0.002489, 0.010733, 0.002994],
  [201709, 0.016543, 0.002642, 0.005295],
  [201710, 0.027356, -0.010967, -0.000632],
  [201711, 0.015904, 0.002767, 2.4e-05],
  [201712, 0.028843, -0.002042, -0.000588],
  // 2018
  [201801, 0.04863, -0.0124, 0.005448],
  [201802, -0.028856, -0.02025, 0.004535],
  [201803, 0.000657, 0.003983, 0.002261],
  [201804, -0.01663, -3.3e-05, 0.003975],
  [201805, 0.019627, -0.006088, 0.004159],
  [201806, 0.02114, 0.00776, 0.001594],
  [201807, 0.015821, 0.004025, 6.7e-05],
  [201808, 0.024521, 0.002408, 0.000556],
  [201809, 0.016811, -0.006392, 0.001162],
  [201810, -0.038476, -0.0095, 0.001767],
  [201811, -0.020747, 0.005025, -0.003349],
  [201812, -0.055611, 0.0258, -0.003194],
  // 2019
  [201901, 0.017369, 0.011958, 0.001907],
  [201902, 0.058302, 0.004658, 0.004227],
  [201903, 0.019492, 0.011033, 0.005641],
  [201904, 0.037243, 0.005342, 0.005295],
  [201905, -0.015307, 0.012508, 0.002129],
  [201906, 0.014059, 0.0292, 0.000199],
  [201907, 0.038284, 0.036117, 0.001671],
  [201908, -0.031334, 0.001358, -5.1e-05],
  [201909, 0.030863, -0.004242, 0.000783],
  [201910, 0.000108, 0.000617, 0.002286],
  [201911, 0.044346, -0.006575, -0.000536],
  [201912, 0.024702, -0.002492, -0.00091],
  // 2020
  [202001, 0.033476, 0.00955, 0.00388],
  [202002, 0.001232, 0.022267, 0.002741],
  [202003, -0.189166, 0.05165, -0.002176],
  [202004, 0.043187, 0.017525, -0.006687],
  [202005, 0.058875, -0.00025, 2e-05],
  [202006, 0.065084, -0.004242, 0.005472],
  [202007, 0.034757, 0.009408, 0.005058],
  [202008, 0.058928, -0.001883, 0.003153],
  [202009, -0.006277, -0.001858, 0.001393],
  [202010, 0.017255, -0.008233, 0.000415],
  [202011, 0.039537, -0.005742, -0.000611],
  [202012, 0.042596, -0.004075, 0.000941],
  // 2021
  [202101, 0.027948, -0.011225, 0.004254],
  [202102, 0.024911, -0.0135, 0.005474],
  [202103, 0.008209, -0.02695, 0.007083],
  [202104, 0.060217, -0.001058, 0.008219],
  [202105, 0.007604, 0.002967, 0.008017],
  [202106, 0.018106, 0.00935, 0.009291],
  [202107, 0.030691, 0.017267, 0.004811],
  [202108, 0.02186, 0.0043, 0.002066],
  [202109, -0.000836, -0.006133, 0.002716],
  [202110, 0.004529, -0.015658, 0.008308],
  [202111, 0.047455, 0.002917, 0.004913],
  [202112, 0.002661, 0.0085, 0.003073],
  // 2022
  [202201, -0.02051, -0.021975, 0.008415],
  [202202, -0.029016, -0.012133, 0.009134],
  [202203, -0.008916, -0.014392, 0.013351],
  [202204, 0.001196, -0.047825, 0.005583],
  [202205, -0.078714, -0.009708, 0.011024],
  [202206, -0.03368, -0.016783, 0.013736],
  [202207, 0.004656, 0.021817, -0.000118],
  [202208, 0.064483, 0.002417, -0.000354],
  [202209, -0.072765, -0.047183, 0.002151],
  [202210, -0.0309, -0.033867, 0.004056],
  [202211, 0.052863, 0.010517, -0.00101],
  [202212, 0.00012, 0.024842, -0.00307],
  // 2023
  [202301, 0.013774, 0.010217, 0.007995],
  [202302, 0.031479, -0.014658, 0.005582],
  [202303, -0.025845, 0.010325, 0.003311],
  [202304, 0.039966, 0.01905, 0.005059],
  [202305, 0.00738, -0.005917, 0.002518],
  [202306, 0.049425, -0.011425, 0.003229],
  [202307, 0.038764, -0.008875, 0.001908],
  [202308, -0.009973, -0.01835, 0.004367],
  [202309, -0.009532, -0.013325, 0.002485],
  [202310, -0.030367, -0.02995, -0.000383],
  [202311, 0.046024, 0.028, -0.002015],
  [202312, 0.051759, 0.04215, -0.000993],
  // 2024
  [202401, 0.029121, 0.00015, 0.005448],
  [202402, 0.041996, -0.008617, 0.00619],
  [202403, 0.032824, 0.003508, 0.006464],
  [202404, -0.010085, -0.022892, 0.003893],
  [202405, 0.025173, 0.008583, 0.001662],
  [202406, 0.035512, 0.017333, 0.000338],
  [202407, 0.023804, 0.008392, 0.001162],
  [202408, -0.009699, 0.033942, 0.000814],
  [202409, 0.027228, 0.015225, 0.001604],
  [202410, 0.031526, -0.0273, 0.001151],
  [202411, 0.024825, -0.017383, -0.000542],
  [202412, 0.01471, 0.001233, 0.000355],
  // 2025
  [202501, -0.004179, -0.015542, 0.006546],
  [202502, 0.010951, 0.018258, 0.004442],
  [202503, -0.057688, 0.017308, 0.002247],
  [202504, -0.054206, 0.003567, 0.003114],
  [202505, 0.083404, -0.007633, 0.002089],
  [202506, 0.038802, 0.006883, 0.003409],
  [202507, 0.045278, 0.00285, 0.00151],
  [202508, 0.018893, 0.014058, 0.002873],
  [202509, 0.028337, 0.01475, 0.002543],
  [202510, 0.024028, 0.008233, 0.001268],
  [202511, 0.001739, 0.000983, -0.003352],
  [202512, 0.017601, -0.000592, -0.00021],
  // 2026
  [202601, 0.012061, -0.00215, 0.003697],
  [202602, -0.004144, 0.009908, 0.004713],
  [202603, -0.033761, -0.006158, 0.01049],
  [202604, 0.046476, -0.002058, 0.008501],
  [202605, 0.066445, -0.0092, 0.006315],
  [202606, 0.005967, 0.004533, -0.003494],
  [202607, 0.005112, -0.006675, -0.000102],
  [202608, 0.031651, -0.002567, 0.00318],
  [202609, -0.004549, -0.0209, 0.005851],
]

// Recover opening yields backwards from the published September 2026 GS10
// (4.99%, FRED https://fred.stlouisfed.org/series/GS10). The original return
// tuples are rounded to six decimals. Invert the documented duration formula;
// the backwards recurrence is stable (0.08 / (0.08 + 1/1200) < 1), with
// at most ~0.0006 percentage point of accumulated input rounding error.
const LAST_HISTORICAL_YIELD = 4.99
export const HISTORICAL_RETURNS: ReadonlyArray<HistoricalReturn> = (() => {
  const returns: HistoricalReturn[] = new Array(HISTORICAL_RAW.length)
  let nextYield = LAST_HISTORICAL_YIELD
  for (let i = HISTORICAL_RAW.length - 1; i >= 0; i--) {
    const [period, nomS, nomB, infl] = HISTORICAL_RAW[i]
    const openingYield = (nomB + 0.08 * nextYield) / (0.08 + 1 / 1200)
    returns[i] = {
      year: period,
      stockReal: (1 + nomS) / (1 + infl) - 1,
      bondReal: (1 + nomB) / (1 + infl) - 1,
      bondInterestReal: openingYield / 1200 / (1 + infl),
      inflation: infl,
    }
    nextYield = openingYield
  }
  return returns
})()


// Hypothetical life events live only in retirement scenarios. They never create
// an equity sale, mortgage, or transaction in the owner's actual ledger.
// Values are real $M at the retirement-date purchasing-power anchor.
export type PlannedEventKind = 'home' | 'vehicle' | 'education' | 'wedding' | 'travel' | 'childcare' | 'care' | 'renovation' | 'gift' | 'other'
export interface PurchaseCondition {
  requireFullSpending?: boolean
  minPortfolioM?: number
  minStartingWealthRatio?: number
}
export interface EventOutcome {
  eventId: string
  title: string
  purchaseProbability: number
  skippedProbability: number
  meanPurchases: number
  onTimeProbability: number
  delayedProbability: number
  fundedPurchaseProbability: number
  meanDelayMonths: number
  firstPurchaseByYear: Array<{ year: number; probability: number }>
}
export interface PurchaseSummary {
  paths: number
  pathsWithPurchase: number
  purchaseProbability: number
  fundedPurchaseProbability: number
  meanPurchases: number
  distribution: Array<{ purchases: number; paths: number; probability: number }>
}
// Nominal retained-value planning curves; anchors and limitations in README.
export const DEPRECIATION_PROFILES = {
  collector: { label: 'Collector / investment supercar', retained: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1], tail: 1 },
  strong: { label: 'Strong resale (Toyota / Lexus)', retained: [1, .86, .80, .75, .70, .65, .61, .57, .52, .48, .45], tail: .92 },
  regular: { label: 'Mainstream car', retained: [1, .80, .73, .67, .62, .58, .53, .48, .44, .40, .36], tail: .90 },
  sports: { label: 'Enthusiast sports car', retained: [1, .88, .83, .79, .75, .72, .68, .64, .60, .57, .54], tail: .94 },
  luxury: { label: 'Luxury car', retained: [1, .73, .67, .60, .55, .50, .46, .40, .37, .34, .31], tail: .90 },
} as const
export type DepreciationProfile = keyof typeof DEPRECIATION_PROFILES
export function vehicleResaleFraction(event: Pick<PlannedEvent, 'depreciationProfile' | 'depreciationRate' | 'vehicleAgeYears'>, years: number): number {
  if (!event.depreciationProfile) return Math.pow(1 - (event.depreciationRate ?? 0), years)
  const curve = DEPRECIATION_PROFILES[event.depreciationProfile]
  if (!curve) throw new Error('Unknown depreciation profile')
  const retained = (age: number): number => {
    const last = curve.retained.length - 1
    if (age >= last) return curve.retained[last] * Math.pow(curve.tail, age - last)
    const whole = Math.floor(age)
    return curve.retained[whole] + (curve.retained[whole + 1] - curve.retained[whole]) * (age - whole)
  }
  const age = event.vehicleAgeYears ?? 0
  if (!Number.isFinite(age) || age < 0 || age > 50) throw new Error('Vehicle age must be 0–50 years')
  return retained(age + years) / retained(age)
}
export interface PlannedEvent {
  id: string
  title: string
  kind: PlannedEventKind
  date: string                  // YYYY-MM-DD
  amountM: number               // purchase or one-time expense
  priceBasisDate?: string       // amounts saved without a retirement date use this month's dollars
  annualCostM?: number          // recurring real cost, from date through endDate
  endDate?: string
  durationYears?: number        // recurring non-asset costs, from actual start
  downPaymentPct?: number       // financed home/vehicle: fraction of price paid now
  loanRate?: number             // annual nominal rate, fixed
  inflationRate?: number        // deflate fixed nominal payments
  loanYears?: number
  saleOffsetM?: number          // net cash from selling an existing home / trade-in
  resaleDate?: string           // optional eventual disposal
  resaleValueM?: number         // estimated sale price before remaining debt
  replacementEveryYears?: number // vehicles and other recurring replacements
  replacementCostM?: number
  funding?: 'epic' | 'brokerage' | 'cash' | 'mixed'
  condition?: PurchaseCondition
  conditionFailure?: 'skip' | 'defer' // missing preserves the original one-time check
  deadlineDate?: string             // last month to initiate a conditional purchase
  lifetimeYears?: number        // vehicle ownership period before sale
  depreciationProfile?: DepreciationProfile
  vehicleAgeYears?: number      // age at each purchase; used cars skip the initial new-car drop
  depreciationRate?: number     // annual nominal depreciation; zero = flat nominal resale
}
export interface PlannedCashFlows {
  preRetirementNetM: number
  monthlyNeedM: Float64Array   // positive = outflow, negative = inflow
  warnings: string[]
  preRetirementEpicNeedM: number
  preRetirementSchedule: Array<{ date: string; eventId: string; title: string; funding: string; netCashM: number }>
}
// Month offsets use UTC calendar months so time zones and DST cannot shift a
// planned purchase into a neighboring simulation month.
function monthIndex(date: string): number {
  const y = Number(date.slice(0, 4))
  const m = Number(date.slice(5, 7))
  return y * 12 + m - 1
}
// Expand each ownership period independently so skipped purchases cannot sell
// an asset that was never bought. A replacement starts a fresh decision.
function vehicleOwnershipPeriods(events: PlannedEvent[], retirementDate: string, months: number): Array<PlannedEvent & { sourceEventId?: string }> {
  const lastMonth = monthIndex(retirementDate) + months - 1
  return events.flatMap(input => {
    let event = input
    if (input.priceBasisDate) {
      const months = monthIndex(retirementDate) - monthIndex(input.priceBasisDate)
      const factor = Math.pow(1 + (input.inflationRate ?? 0.025), months / 12)
      event = { ...input, amountM: input.amountM * factor }
      delete event.priceBasisDate
      for (const key of ['annualCostM', 'saleOffsetM', 'resaleValueM', 'replacementCostM'] as const) {
        if (input[key] != null) event[key] = input[key] * factor
      }
    }
    if (event.lifetimeYears == null || event.conditionFailure === 'defer') return [event]
    if (event.kind !== 'vehicle' || !Number.isInteger(event.lifetimeYears) || event.lifetimeYears < 1 || event.lifetimeYears > 50)
      throw new Error('Vehicle lifetime must be a whole number from 1 to 50 years')
    if (event.resaleDate || event.resaleValueM != null) throw new Error('Choose vehicle lifetime or an explicit resale, not both')
    if (event.replacementEveryYears && event.replacementEveryYears < event.lifetimeYears)
      throw new Error('Replacement interval cannot be shorter than vehicle lifetime')
    const depreciation = event.depreciationRate ?? 0
    if (!Number.isFinite(depreciation) || depreciation < 0 || depreciation > 1)
      throw new Error('Depreciation must be between 0% and 100%')
    const dateAt = (month: number) => `${Math.floor(month / 12)}-${String(month % 12 + 1).padStart(2, '0')}-01`
    const first = monthIndex(event.date)
    const cadence = (event.replacementEveryYears ?? 0) * 12
    const periods: Array<PlannedEvent & { sourceEventId?: string }> = []
    for (let purchase = first, cycle = 0; purchase <= Math.max(first, lastMonth); purchase += cadence, cycle++) {
      const sale = purchase + event.lifetimeYears * 12
      const amountM = cycle === 0 ? event.amountM : event.replacementCostM || event.amountM
      const resaleDate = dateAt(sale)
      // Fixed nominal resale loses real purchasing power during ownership.
      const resaleValueM = amountM * vehicleResaleFraction(event, event.lifetimeYears) / Math.pow(1 + (event.inflationRate ?? 0.025), event.lifetimeYears)
      const { lifetimeYears: _life, depreciationRate: _dep, ...rest } = event
      void _life; void _dep
      periods.push({ ...rest, sourceEventId: event.id, id: cycle === 0 ? event.id : `${event.id}:replacement:${cycle}`,
        title: cycle === 0 ? event.title : `${event.title} (replacement ${cycle})`,
        date: cycle === 0 ? event.date : dateAt(purchase), amountM,
        saleOffsetM: cycle === 0 ? event.saleOffsetM : 0,
        endDate: event.endDate && event.endDate < resaleDate ? event.endDate : resaleDate,
        resaleDate, resaleValueM, replacementEveryYears: 0 })
      if (!cadence) break
    }
    return periods
  })
}
export function planCashFlows(
  events: PlannedEvent[], retirementDate: string, months: number,
  asOfDate: string = new Date().toISOString().slice(0, 10),
): PlannedCashFlows {
  const flows = new Float64Array(months + 1)
  const warnings: string[] = []
  const skippedConditions = new Set<string>()
  let preRetirementNetM = 0
  let preRetirementEpicNeedM = 0
  const preRetirementSchedule: PlannedCashFlows['preRetirementSchedule'] = []
  const record = (event: PlannedEvent, month: number, netCashM: number) => {
    if (Math.abs(netCashM) < 1e-12) return
    const absolute = monthIndex(retirementDate) + month - 1
    preRetirementSchedule.push({ date: `${Math.floor(absolute / 12)}-${String(absolute % 12 + 1).padStart(2, '0')}-01`,
      eventId: event.id, title: event.title, funding: event.funding ?? 'mixed', netCashM })
  }
  const start = monthIndex(retirementDate)
  const todayOffset = monthIndex(asOfDate) - start + 1
  for (const event of vehicleOwnershipPeriods(events, retirementDate, months)) {
    const purchase = monthIndex(event.date) - start + 1
    if (event.condition && purchase <= 0) {
      const source = event.sourceEventId ?? event.id
      if (!skippedConditions.has(source)) {
        skippedConditions.add(source)
        const title = events.find(e => e.id === source)?.title ?? event.title
        warnings.push(event.conditionFailure === 'defer'
          ? title + ': deferred purchases scheduled before retirement are skipped. Working-life conditions are not simulated; move the earliest date to retirement or later to retry.'
          : title + ': conditional ownership periods before retirement are skipped, including their later bills and resale. Working-life market paths are not simulated; future lifetime replacements get separate decisions.')
      }
      continue
    }
    const end = event.durationYears != null ? purchase + event.durationYears * 12 - 1
      : event.endDate ? monthIndex(event.endDate) - start + 1 : months
    const down = event.downPaymentPct ?? 1
    const loanMonths = Math.round((event.loanYears ?? 0) * 12)
    const loanPrincipal = loanMonths > 0 ? event.amountM * (1 - down) : 0
    const cashAtPurchase = event.amountM - loanPrincipal - (event.saleOffsetM ?? 0)
    if (purchase <= 0) {
      if (purchase >= todayOffset) {
        preRetirementNetM += cashAtPurchase
        record(event, purchase, cashAtPurchase)
        if (event.funding === 'epic') preRetirementEpicNeedM += Math.max(0, cashAtPurchase)
        warnings.push(event.title + ': future pre-retirement purchase and debt costs reduce projected retirement wealth without modeling wages, returns or sale-lot taxes.')
      } else {
        warnings.push(event.title + ': historical purchase and past payments are excluded; only future costs are modeled.')
      }
    } else if (purchase <= months) flows[purchase] += cashAtPurchase
    const r = (event.loanRate ?? 0) / 12
    const payment = loanPrincipal <= 0 ? 0 : r === 0
      ? loanPrincipal / loanMonths
      : loanPrincipal * r / (1 - Math.pow(1 + r, -loanMonths))
    const resale = event.resaleDate ? monthIndex(event.resaleDate) - start + 1 : null
    // Conservative policy: charge both pre-retirement mortgage payments and
    // incremental recurring costs to projected exit wealth. No salary is
    // assumed to cover one expense category but not the other.
    for (let m = Math.max(purchase, todayOffset); m <= 0; m++) {
      if (resale != null && m > resale) break
      const elapsed = m - purchase
      let cost = 0
      if (elapsed >= 0 && elapsed < loanMonths) cost += payment / Math.pow(1 + (event.inflationRate ?? 0.025), elapsed / 12)
      if (event.annualCostM && m <= end) cost += event.annualCostM / 12
      preRetirementNetM += cost
      record(event, m, cost)
      if (event.funding === 'epic') preRetirementEpicNeedM += cost
    }
    for (let m = Math.max(1, purchase); m <= months; m++) {
      if (resale != null && m > resale) break
      const elapsed = m - purchase
      if (elapsed >= 0 && elapsed < loanMonths) flows[m] += payment / Math.pow(1 + (event.inflationRate ?? 0.025), elapsed / 12)
      if (event.annualCostM && m <= end) flows[m] += event.annualCostM / 12
    }
    if (resale != null && resale >= 1 && resale <= months) {
      const elapsed = Math.max(0, Math.min(loanMonths, resale - purchase + 1))
      const remaining = loanPrincipal <= 0 ? 0 : r === 0
        ? Math.max(0, loanPrincipal - payment * elapsed)
        : Math.max(0, loanPrincipal * Math.pow(1 + r, elapsed) -
          payment * (Math.pow(1 + r, elapsed) - 1) / r)
      // Both the future sale value and debt payoff are expressed in real
      // retirement-year dollars. Deflate the nominal loan balance too.
      const remainingReal = remaining / Math.pow(1 + (event.inflationRate ?? 0.025), elapsed / 12)
      flows[resale] -= (event.resaleValueM ?? 0) - remainingReal
    } else if (resale != null && resale <= 0) {
      warnings.push(event.title + ': resale before retirement is not separately modeled; enter net sale proceeds as saleOffsetM.')
    }
    const repeatCost = event.replacementCostM || event.amountM
    if (event.replacementEveryYears && repeatCost) {
      const cadence = event.replacementEveryYears * 12
      // The recurring-cost endDate does not cancel separately scheduled replacements.
      for (let m = purchase + cadence; m <= months; m += cadence) {
        if (resale != null && m > resale) continue
        if (m >= 1) flows[m] += repeatCost
        else if (m >= todayOffset) {
          preRetirementNetM += repeatCost
          record(event, m, repeatCost)
          if (event.funding === 'epic') preRetirementEpicNeedM += repeatCost
        }
      }
    }
  }
  return { preRetirementNetM, monthlyNeedM: flows, warnings, preRetirementEpicNeedM,
    preRetirementSchedule: preRetirementSchedule.sort((a, b) => a.date.localeCompare(b.date)) }
}

export interface SimParams {
  // Account buckets (all $M, real). Epic exit is its own field so the UI can
  // surface it separately and so we can cleanly fold its full basis (it was
  // just sold) into the taxable bucket. Advanced inputs are taxableAdditional
  // (pre-existing brokerage), additionalBasis (cost basis of that brokerage),
  // traditional (401k/Trad IRA, locked until 59½, ordinary tax), and roth
  // (locked until 59½, tax-free).
  epicExit: number
  plannedEvents?: PlannedEvent[]
  taxableAdditional: number
  additionalBasis: number
  traditional: number
  roth: number

  stockPct: number       // 0..1, % of total portfolio
  bondPct: number        // 0..1, % of total portfolio (cash = 1 - stockPct - bondPct)
  defaultSpend: number   // $K/yr (excluding health insurance)
  minSpend: number       // $K/yr floor (excluding health insurance)
  healthInsurance: number // $K/yr — pre-Medicare premium estimate
  zeroHIPost65: boolean  // when on, replaces post-65 HI with Medicare base + IRMAA
  scenario: Scenario
  customStockShift: number  // applied when scenario === 'custom'
  customBondShift: number   // applied when scenario === 'custom'
  ssMonthly: number      // $/month at FRA
  claimAge: number       // 62-70
  currentAge: number     // age at simulation start
  endAge: number         // simulate to this age
  paths: number
  fra: number            // 67
  // Spouse extension. When includeSpouse is false the rest are ignored.
  includeSpouse: boolean
  spouseCurrentAge: number  // age at simulation start (derived from spouse DOB + retirement date)
  simulationStartDate?: string // exact calendar anchor for FRA-year rules
  asOfDate?: string // date for excluding already-paid pre-retirement costs
  spouseBirthDate?: string     // exact calendar anchor for FRA-year rules
  spouseSsMonthly: number   // $/month at FRA (0 = no spouse SS)
  spouseClaimAge: number    // 62-70
  spouseFra: number         // spouse's full retirement age (66 or 67 depending on birth year)
  spouseWorkIncome: number  // $K/yr gross W-2 while spouse is working (0 = not working)
  spouseStopWorkAge: number // spouse age at which employment ends (last working year)
  spouseHasEmployerHI: boolean // spouse's employer covers health insurance while working
  // State LTCG rate pulled from TaxSettings; state ordinary income tax uses
  // hard-coded WI brackets (see computeAnnualTax). The user's state_income_rate
  // is no longer consulted for the retirement sim.
  stateLTCGRate: number      // 0..1, applied to LTCG
  // Annual rebalancing. 'none' = let drift; 'tax-advantaged' = rebalance only
  // within 401(k)/IRA/Roth (no taxable event); 'all' = also rebalance taxable
  // brokerage, realizing capital gains.
  rebalance: 'none' | 'tax-advantaged' | 'all'
  // Optional glidepath: target stock/bond allocations at specific ages. When
  // non-empty, allocations interpolate between entries; the cash refill and
  // annual rebalance use the interpolated target for the current age.
  glidePoints: GlidePoint[]
  // UI flag — toggles the advanced bucket inputs. Math ignores it.
  advanced: boolean
  seed?: number
}

export const DEFAULT_PARAMS: SimParams = {
  epicExit: 0,
  plannedEvents: [],
  taxableAdditional: 0,
  additionalBasis: 0,
  traditional: 0,
  roth: 0,
  stockPct: 0.7,
  bondPct: 0.2,
  // Spend defaults are auto-derived from total portfolio (3% / 2%) by the UI
  // once the exit-preview / saved params land. 0 here is just a placeholder.
  defaultSpend: 0,
  minSpend: 0,
  healthInsurance: 25,
  zeroHIPost65: true,
  scenario: 'historical',
  customStockShift: 0,
  customBondShift: 0,
  ssMonthly: 2500,
  claimAge: 67,
  currentAge: 50,
  endAge: 95,
  paths: 100_000,
  fra: 67,
  includeSpouse: false,
  spouseCurrentAge: 50,
  spouseSsMonthly: 0,
  spouseClaimAge: 67,
  spouseFra: 67,
  spouseWorkIncome: 0,
  spouseStopWorkAge: 65,
  spouseHasEmployerHI: false,
  stateLTCGRate: 0,
  rebalance: 'tax-advantaged',
  glidePoints: [],
  advanced: false,
}

// Migrate a saved params blob from the legacy schema (single `additional`
// number + `refillTaxDrag`) into the new bucket model. Treats a legacy
// `additional` value as taxable with **zero basis** (fully appreciated) —
// the conservative assumption for non-Epic wealth that the user hadn't
// broken down. They can override basis explicitly in the advanced view.
// `refillTaxDrag` is dropped (replaced by the bracket-based tax engine).
export function migrateLoadedParams(saved: Record<string, unknown>): Partial<SimParams> {
   
  const { additional, refillTaxDrag, ...rest } = saved as Record<string, unknown>
  const out: Record<string, unknown> = { ...rest }
  for (const [key, min, max] of [
    ['claimAge', 62, 70], ['spouseClaimAge', 62, 70], ['fra', 65, 67], ['spouseFra', 65, 67],
  ] as const) {
    const value = out[key]
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = Math.max(min, Math.min(max, value))
  }
  if (typeof additional === 'number') {
    if (out.taxableAdditional == null) out.taxableAdditional = additional
    if (out.additionalBasis == null) out.additionalBasis = 0
  }
  // Migrate old glidePoints that stored absolute `age` to `yearsAfter`.
  if (Array.isArray(out.glidePoints) && out.glidePoints.length > 0 && 'age' in (out.glidePoints[0] as object)) {
    const baseAge = typeof out.currentAge === 'number' ? out.currentAge : 0
    out.glidePoints = (out.glidePoints as Array<Record<string, unknown>>).map(pt => ({
      yearsAfter: Math.max(0, Math.round((pt.age as number) - baseAge)),
      stockPct: pt.stockPct,
      bondPct: pt.bondPct,
    }))
  }
  return out as Partial<SimParams>
}

// Interpolate stock/bond/cash weights from a glidepath at a given yearsAfter value.
// If points is empty, derives weights from defaultStockPct/defaultBondPct the
// same way the simulation does: wS = stockPct / equityPct, wB = 1 - wS,
// cashPct = 1 - equityPct.
// If points has entries, sorts by yearsAfter, clamps to first/last, and linearly
// interpolates stockPct/bondPct between surrounding entries.
// Duplicate years keep their saved order. At an interior duplicate year, the
// first point applies and is the target when approaching from earlier years.
// Immediately afterward, interpolation starts from the last duplicate.
// At the endpoints, the existing first/last clamps apply, in that order.
// Returns wS (stock fraction of equity), wB (bond fraction of equity), and
// cashPct (fraction of total portfolio held as cash).
export function interpolateGlide(
  yearsAfter: number,
  points: GlidePoint[],
  defaultStockPct: number,
  defaultBondPct: number,
): { wS: number; wB: number; cashPct: number } {
  if (points.length === 0) {
    const equityPct = defaultStockPct + defaultBondPct
    const wS = equityPct > 0 ? defaultStockPct / equityPct : 0
    const wB = 1 - wS
    const cashPct = Math.max(0, 1 - equityPct)
    return { wS, wB, cashPct }
  }
  const sorted = [...points].sort((a, b) => a.yearsAfter - b.yearsAfter)
  if (yearsAfter <= sorted[0].yearsAfter) {
    const sp = sorted[0].stockPct
    const bp = sorted[0].bondPct
    const wS = (sp + bp) > 0 ? sp / (sp + bp) : 0
    return { wS, wB: 1 - wS, cashPct: Math.max(0, 1 - sp - bp) }
  }
  if (yearsAfter >= sorted[sorted.length - 1].yearsAfter) {
    const sp = sorted[sorted.length - 1].stockPct
    const bp = sorted[sorted.length - 1].bondPct
    const wS = (sp + bp) > 0 ? sp / (sp + bp) : 0
    return { wS, wB: 1 - wS, cashPct: Math.max(0, 1 - sp - bp) }
  }
  let lo = sorted[0], hi = sorted[1]
  for (let i = 0; i < sorted.length - 1; i++) {
    if (sorted[i].yearsAfter <= yearsAfter && sorted[i + 1].yearsAfter >= yearsAfter) {
      lo = sorted[i]; hi = sorted[i + 1]; break
    }
  }
  const t = (yearsAfter - lo.yearsAfter) / (hi.yearsAfter - lo.yearsAfter)
  const sp = lo.stockPct + t * (hi.stockPct - lo.stockPct)
  const bp = lo.bondPct + t * (hi.bondPct - lo.bondPct)
  const wS = (sp + bp) > 0 ? sp / (sp + bp) : 0
  return { wS, wB: 1 - wS, cashPct: Math.max(0, 1 - sp - bp) }
}

// Mulberry32 — small, fast, deterministic PRNG (used for seedable tests).
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// Resolve the (stockShift, bondShift) pair for a given params object.
export function resolveScenarioShifts(params: Pick<SimParams, 'scenario' | 'customStockShift' | 'customBondShift'>): ScenarioParams {
  if (params.scenario === 'custom') {
    return { stockShift: params.customStockShift, bondShift: params.customBondShift }
  }
  return SCENARIOS[params.scenario]
}

// Full retirement age (FRA) from birth year, per SSA schedule.
// Born 1960+: 67. Born 1955-1959: 66 + 2 months per year past 1954.
// Born 1943–1954: 66. Returns fractional years (e.g. 66.5 for 1957).
export function fraFromBirthYear(birthYear: number): number {
  if (birthYear < 1943) return 65 + Math.max(0, birthYear - 1937) / 6
  if (birthYear <= 1954) return 66
  if (birthYear >= 1960) return 67
  return 66 + ((birthYear - 1954) * 2) / 12
}

export function fraFromBirthDate(birthDate: string): number {
  // SSA uses the previous birth cohort for January 1. Parse the date as written.
  return fraFromBirthYear(Number(birthDate.slice(0, 4)) - (birthDate.endsWith('-01-01') ? 1 : 0))
}

/** Calendar year in which a person reaches a fractional full-retirement age. */
export function fraCalendarYear(birthDate: string, fra: number): number {
  const birthYear = Number(birthDate.slice(0, 4))
  const birthMonth = Number(birthDate.slice(5, 7))
  return birthYear + Math.floor((birthMonth - 1 + Math.round(fra * 12)) / 12)
}

// SS benefit adjustment factor at claim age. FRA default 67.
//   Early: 5/9 of 1% per month for first 36, 5/12 of 1% per month beyond.
//   Late: 8% per year delayed retirement credit, capped at age 70.
export function ssAdjustment(claimAge: number, fra: number = 67): number {
  claimAge = Math.max(62, Math.min(70, Number.isFinite(claimAge) ? claimAge : 67))
  fra = Math.max(65, Math.min(67, Number.isFinite(fra) ? fra : 67))
  if (claimAge === fra) return 1
  if (claimAge < fra) {
    const monthsEarly = (fra - claimAge) * 12
    const first36 = Math.min(monthsEarly, 36)
    const beyond = Math.max(0, monthsEarly - 36)
    const reduction = first36 * (5 / 9) / 100 + beyond * (5 / 12) / 100
    return 1 - reduction
  }
  const yearsLate = Math.min(claimAge - fra, 70 - fra)
  return 1 + 0.08 * yearsLate
}

// 2026 SSA COLA fact sheet. Hold the wage base and earnings-test thresholds
// fixed in real dollars over the simulation horizon.
export const SS_WAGE_BASE_REAL = 184_500

// Before FRA, benefits are reduced $1 for each $2 above the lower threshold.
// In the FRA calendar year, the reduction is $1 per $3 above the higher threshold.
export const SS_EARNINGS_EXEMPT_BEFORE_FRA = 24_480
export const SS_EARNINGS_EXEMPT_FRA_YEAR = 65_160

// Employee-side payroll taxes (SS + Medicare) on a single person's gross W-2 wages.
// For MFJ the additional-Medicare threshold is $250K combined; since the user is
// retired and has no W-2 income, combined household wages equal the spouse's wages.
// Returns total annual employee payroll tax in dollars.
export function computeSpousePayrollTax(annualGrossWages: number, status: FilingStatus): number {
  const ss = 0.062 * Math.min(annualGrossWages, SS_WAGE_BASE_REAL)
  const medicare = 0.0145 * annualGrossWages
  const addlMedicareThreshold = status === 'mfj' ? 250_000 : 200_000
  const addlMedicare = 0.009 * Math.max(0, annualGrossWages - addlMedicareThreshold)
  return ss + medicare + addlMedicare
}

// Reduce monthly SS benefit by the SSA earnings test while spouse is working
// before FRA. Amounts withheld before FRA are credited back as a higher benefit
// after FRA (the SSA does this automatically), but modeling that recapture
// requires tracking cumulative withheld amounts; omitted here as a known
// conservative simplification — it slightly understates lifetime SS income for
// early claimers who work past FRA.
export function spouseSsAfterEarningsTest(
  ssMonthlyM: number,       // $M/month, already claiming
  spouseGrossWorkM: number, // $M/month gross wages
  spouseAge: number,
  spouseFra: number,
  inFraCalendarYear = false,
): number {
  if (spouseGrossWorkM <= 0 || spouseAge >= spouseFra) return ssMonthlyM
  const annualWages = spouseGrossWorkM * 12 * 1_000_000  // → $
  const annualSs = ssMonthlyM * 12 * 1_000_000           // → $
  let withheld: number
  if (inFraCalendarYear) {
    withheld = Math.max(0, annualWages - SS_EARNINGS_EXEMPT_FRA_YEAR) / 3
  } else {
    withheld = Math.max(0, annualWages - SS_EARNINGS_EXEMPT_BEFORE_FRA) / 2
  }
  return Math.max(0, annualSs - withheld) / 12 / 1_000_000  // → $M/month
}

// Linear interpolation quantile on a sorted ascending array.
export function quantile(sorted: ArrayLike<number>, q: number): number {
  const n = sorted.length
  if (n === 0) return 0
  const idx = q * (n - 1)
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  if (lo === hi) return sorted[lo]
  return sorted[lo] * (hi - idx) + sorted[hi] * (idx - lo)
}

export interface SimResult {
  eventOutcomes?: EventOutcome[]
  purchaseSummary?: PurchaseSummary
  eventWarnings?: string[]
  fanYears: number[]
  fanAges: number[]
  fanWealth: Float64Array[]
  finalWealth: Float64Array
  ruined: Uint8Array  // any funding shortfall, not necessarily exhausted assets
  firstShortfallMonth: Int32Array  // 0 = no shortfall; otherwise 1-based month
  pctLiquidityShortfall: number
  pctExhausted: number
  startingEquity: number
  startingCash: number
  startingTotal: number
  preRetirementFundingGapM: number // unfunded working-life outlay; not modeled as an IRA withdrawal
  years: number
  pctAboveStart: number
  pctRuin: number
  medianFinalM: number
  p10FinalM: number
}

export function simulate(params: SimParams, marketPathSeed?: number): SimResult {
  const rand = params.seed != null ? mulberry32(params.seed) : Math.random
  const { stockShift, bondShift } = resolveScenarioShifts(params)
  const data = HISTORICAL_RETURNS
  const dataLen = data.length

  // Bucket totals (in $M, real).
  const startDate = params.simulationStartDate ?? '2030-01-01'
  const months = Math.max(1, Math.round(params.endAge - params.currentAge)) * 12
  const events = vehicleOwnershipPeriods(params.plannedEvents ?? [], startDate, months)
  const planned = planCashFlows(events.filter(e => !e.condition), startDate, months, params.asOfDate)
  const eventWarnings = planCashFlows(params.plannedEvents ?? [], startDate, months, params.asOfDate).warnings
  const purchaseCounts = new Map<number, number>()
  let fundedPurchasePaths = 0
  const outcomeGroups = (params.plannedEvents ?? []).filter(e => e.condition).map(event => ({
    eventId: event.id, title: event.title, boughtPaths: 0, totalPurchases: 0,
    onTime: 0, delayed: 0, funded: 0, delayMonths: 0, firstYears: new Map<number, number>(),
    intendedMonth: monthIndex(event.date) - monthIndex(startDate) + 1,
    inHorizon: events.some(e => (e.sourceEventId ?? e.id) === event.id &&
      monthIndex(e.date) >= monthIndex(startDate) && monthIndex(e.date) < monthIndex(startDate) + months),
  }))
  const monthlyConditional: Array<Array<{ index: number; decision: boolean }>> = Array.from({ length: months + 1 }, () => [])
  const conditional = events.filter(e => e.condition && monthIndex(e.date) >= monthIndex(startDate)).map(event => {
    const purchase = monthIndex(event.date) - monthIndex(startDate) + 1
    const flows = planCashFlows([{ ...event, replacementEveryYears: 0 }], startDate, months, params.asOfDate).monthlyNeedM
    const repeatMonths = (event.replacementEveryYears ?? 0) * 12
    const resale = event.resaleDate ? monthIndex(event.resaleDate) - monthIndex(startDate) + 1 : months
    const group = outcomeGroups.findIndex(g => g.eventId === (event.sourceEventId ?? event.id))
    const laterFlows = repeatMonths ? planCashFlows([{ ...event, amountM: 0, saleOffsetM: 0,
      loanYears: 0, replacementEveryYears: 0 }], startDate, months, params.asOfDate).monthlyNeedM : flows
    const waiting = event.conditionFailure === 'defer'
    // Relative ownership templates are built once, never once per path or retry.
    // Shifting them moves debt, maintenance, depreciation and sale together.
    const shiftedDate = (value: string) => {
      const month = monthIndex(value) - monthIndex(event.date) + monthIndex(startDate)
      return `${Math.floor(month / 12)}-${String(month % 12 + 1).padStart(2, '0')}-01`
    }
    const template = (replacement: boolean) => planCashFlows([{
      ...event, date: startDate, condition: undefined, conditionFailure: undefined,
      deadlineDate: undefined, replacementEveryYears: 0,
      amountM: replacement ? event.replacementCostM || event.amountM : event.amountM,
      saleOffsetM: replacement ? 0 : event.saleOffsetM,
      annualCostM: 0, endDate: undefined,
      resaleDate: event.resaleDate ? shiftedDate(event.resaleDate) : undefined,
    }], startDate, months, params.asOfDate).monthlyNeedM
    return { event, purchase, flows, laterFlows, repeatMonths, resale, group, waiting,
      deadline: event.deadlineDate ? monthIndex(event.deadlineDate) - monthIndex(startDate) + 1 : months,
      annualEnd: event.endDate ? monthIndex(event.endDate) - monthIndex(startDate) + 1 : months,
      ownershipMonths: event.lifetimeYears != null ? event.lifetimeYears * 12 : event.resaleDate ? resale - purchase : months,
      firstTemplate: waiting ? template(false) : flows,
      repeatTemplate: waiting && event.lifetimeYears ? template(true) : laterFlows }

  })
  conditional.forEach((c, index) => {
    for (let m = Math.max(1, c.purchase); m <= months; m++) {
      const decision = m === c.purchase || (c.repeatMonths > 0 && m <= c.resale && (m - c.purchase) % c.repeatMonths === 0)
      if (c.waiting || decision || c.flows[m] !== 0 || c.laterFlows[m] !== 0) monthlyConditional[m].push({ index, decision })
    }
  })
  const preRetirementFundingGapM = Math.max(0, planned.preRetirementNetM - Math.max(0, params.epicExit + params.taxableAdditional))
  const taxableTotal = Math.max(0, params.epicExit + params.taxableAdditional - planned.preRetirementNetM)
  const tradTotal = Math.max(0, params.traditional)
  const rothTotal = Math.max(0, params.roth)
  // Epic exit always carries full basis (just sold). Pre-existing taxable
  // additional carries user-supplied basis (capped to its value).
  const baselineBasis = Math.min(taxableTotal, Math.max(0, params.epicExit - planned.preRetirementNetM) +
    Math.min(Math.max(0, params.additionalBasis), Math.max(0, params.taxableAdditional)))
  const totalPortfolio = taxableTotal + tradTotal + rothTotal

  const stockPct = Math.max(0, params.stockPct)
  const bondPct = Math.max(0, params.bondPct)
  const equityPct = stockPct + bondPct
  const cashPct = Math.max(0, 1 - equityPct)

  // Cash buffer is funded from the taxable bucket.
  const cashTarget0 = totalPortfolio * cashPct
  const startingCash = Math.min(taxableTotal, cashTarget0)
  const taxableEquity0 = taxableTotal - startingCash
  const taxableBasis0 = taxableTotal > 0 ? baselineBasis * (taxableEquity0 / taxableTotal) : 0
  const startingEquity = taxableEquity0 + tradTotal + rothTotal
  const startingTotal = startingEquity + startingCash

  // Within equity, weights for stock vs. bond.
  const wS = equityPct > 0 ? stockPct / equityPct : 0
  const wB = 1 - wS

  const defaultSpendK = params.defaultSpend
  // Saved/auto-derived floors can exceed an edited target. Both the browser
  // and MCP runtime must use the target as the maximum effective floor.
  const minSpendK = Math.min(params.minSpend, defaultSpendK)
  const hiK = params.healthInsurance

  const ssAdj = ssAdjustment(params.claimAge, params.fra)
  const ssAnnual = (params.ssMonthly * 12) * ssAdj  // $/yr real

  const hasSpouse = params.includeSpouse
  const spouseSsAdj = hasSpouse ? ssAdjustment(params.spouseClaimAge, params.spouseFra) : 1
  const spouseSsAnnual = hasSpouse ? (params.spouseSsMonthly * 12) * spouseSsAdj : 0

  const status: FilingStatus = hasSpouse ? 'mfj' : 'single'

  // Spouse work income. Precompute monthly figures (constant salary assumption).
  const spouseAnnualGross = hasSpouse && params.spouseWorkIncome > 0
    ? params.spouseWorkIncome * 1_000  // $K → $
    : 0
  // Annual payroll tax amortized monthly. Computed once — constant real salary assumption.
  const spousePayrollMonthM = spouseAnnualGross > 0
    ? computeSpousePayrollTax(spouseAnnualGross, status) / 12 / 1_000_000
    : 0
  const spouseWorkMonthM = spouseAnnualGross / 12 / 1_000_000  // $M/month gross
  const stateLTCGRate = Math.max(0, params.stateLTCGRate)

  const cashTarget = startingCash
  const Y = Math.max(1, Math.round(params.endAge - params.currentAge))
  const M = Y * 12  // total months in simulation
  const N = Math.max(1, Math.round(params.paths))

  // Fan years: 0, 5, 10, ... up to Y (in years, not months).
  const fanYears: number[] = []
  for (let y = 0; y <= Y; y += 5) fanYears.push(y)
  if (fanYears[fanYears.length - 1] !== Y) fanYears.push(Y)
  const fanAges = fanYears.map(y => params.currentAge + y)

  const yearToFanIdx = new Map<number, number>()
  fanYears.forEach((y, idx) => yearToFanIdx.set(y, idx))

  const fanWealth: Float64Array[] = fanYears.map(() => new Float64Array(N))
  const finalWealth = new Float64Array(N)
  const ruined = new Uint8Array(N)
  const firstShortfallMonth = new Int32Array(N)
  let liquidityShortfalls = 0
  let exhaustedPaths = 0

  const fan0Idx = yearToFanIdx.get(0)
  if (fan0Idx != null) fanWealth[fan0Idx].fill(startingTotal)

  const jumpProb = 1 / MEAN_BLOCK_LEN
  const simulationStartYear = params.simulationStartDate
    ? Number(params.simulationStartDate.slice(0, 4)) : null
  const simulationStartMonth = params.simulationStartDate
    ? Number(params.simulationStartDate.slice(5, 7)) - 1 : null
  const spouseFraCalendarYear = params.spouseBirthDate
    ? fraCalendarYear(params.spouseBirthDate, params.spouseFra)
    : null

  // Initial HI estimate (zero MAGI) — seeds the first year's monthly
  // amortization. IRMAA is updated annually at year-end using the year's
  // actual MAGI (a one-year approximation of the IRMAA lookback).
  const spouseEHIAtStart = hasSpouse && params.spouseHasEmployerHI
    && params.spouseCurrentAge <= params.spouseStopWorkAge
  const initialHIM = healthInsuranceCost({
    ownerAge: params.currentAge,
    spouseAge: params.spouseCurrentAge,
    hasSpouse,
    preMedicareCost: spouseEHIAtStart ? 0 : hiK * 1000,
    zeroHIPost65: params.zeroHIPost65,
    magi: 0,
    status,
  }) / 1_000_000

  for (let i = 0; i < N; i++) {
    // Each path starts its own stream so two horizons can share the same markets.
    const marketRandom = marketPathSeed == null ? rand : mulberry32(marketPathSeed + Math.imul(i, 0x9e3779b9))
    let pathPurchases = 0
    const owned = new Uint8Array(conditional.length)
    const boughtAt = new Int32Array(conditional.length)
    const nextDue = Int32Array.from(conditional, c => c.purchase)
    const purchasedGroups = new Uint8Array(outcomeGroups.length)
    let cash = startingCash
    // Separate stock/bond sub-buckets per account type.
    // txS/txB: taxable stocks and bonds ($M); txSb/txBb: their cost bases.
    // trdS/trdB: traditional stocks and bonds ($M, no basis — all withdrawals are ordinary income).
    // rthS/rthB: roth stocks and bonds ($M, no basis — withdrawals are tax-free).
    let txS = taxableEquity0 * wS
    let txSb = taxableBasis0 * wS
    let txB = taxableEquity0 * wB
    let txBb = taxableBasis0 * wB
    let trdS = tradTotal * wS
    let trdB = tradTotal * wB
    let rthS = rothTotal * wS
    let rthB = rothTotal * wB
    const preRetirementShortfall = preRetirementFundingGapM > 1e-9
    let hadLiquidityShortfall = preRetirementShortfall && (tradTotal + rothTotal > 1e-9)
    let hadExhaustion = preRetirementShortfall && !(tradTotal + rothTotal > 1e-9)
    let taxArrears = 0
    let dataIdx = Math.floor(marketRandom() * dataLen)

    // Annual income accumulators — reset each simulation year.
    let yearTradWithdrawal = 0
    let yearLTCG = 0  // signed realized gains and losses
    let yearTreasuryInterest = 0
    let federalLossCarry = 0
    let stateLossCarry = 0
    let yearSSTaxable = 0
    let yearSpouseWorkGross = 0  // $M, spouse gross W-2 — added to ordinary income at year-end
    // Prior-year annual HI in $M — amortized 1/12 per month.
    let pathHIM = initialHIM
    // Taxable total (stocks + bonds) at the start of each simulation year (for refill check).
    let yearStartTaxableTotal = txS + txB

    const assets = () => cash + txS + txB + trdS + trdB + rthS + rthB
    // Classified once, at the first shortfall. The UI shows these two beside
    // pctRuin as its breakdown, so a path has to land in exactly one: judging
    // every shortfall separately let one path count as both and the two
    // percentages add up to more than the total they are splitting.
    if (preRetirementShortfall) firstShortfallMonth[i] = 1  // unaffordable pre-retirement outlay
    const recordShortfall = (month: number) => {
      if (firstShortfallMonth[i]) return
      firstShortfallMonth[i] = month
      if (assets() > 1e-9) hadLiquidityShortfall = true
      else hadExhaustion = true
    }
    // Returns the unfunded amount; every taxable withdrawal enters the same
    // annual ledger, including withdrawals made to pay the ledger's tax bill.
    const withdraw = (amount: number, age: number): number => {
      let need = amount
      const fromCash = Math.min(cash, need)
      cash -= fromCash; need -= fromCash
      const txEq = txS + txB
      // Sell the same fraction of market value and basis, even underwater.
      if (need > 0 && txEq > 0) {
        const pulled = Math.min(txEq, need)
        const pS = pulled * txS / txEq
        const pB = pulled * txB / txEq
        const sBF = txS > 0 ? txSb / txS : 0
        const bBF = txB > 0 ? txBb / txB : 0
        yearLTCG += pS * (1 - sBF) + pB * (1 - bBF)
        txS = Math.max(0, txS - pS); txSb = Math.max(0, txSb - pS * sBF)
        txB = Math.max(0, txB - pB); txBb = Math.max(0, txBb - pB * bBF)
        need -= pulled
      }
      if (need > 0 && age >= RETIREMENT_ACCESS_AGE) {
        const trad = trdS + trdB
        if (trad > 0) {
          const pulled = Math.min(trad, need)
          const fraction = trdS / trad
          trdS = Math.max(0, trdS - pulled * fraction)
          trdB = Math.max(0, trdB - pulled * (1 - fraction))
          yearTradWithdrawal += pulled
          need -= pulled
        }
        const roth = rthS + rthB
        if (need > 0 && roth > 0) {
          const pulled = Math.min(roth, need)
          const fraction = rthS / roth
          rthS = Math.max(0, rthS - pulled * fraction)
          rthB = Math.max(0, rthB - pulled * (1 - fraction))
          need -= pulled
        }
      }
      return need
    }

    for (let m = 1; m <= M; m++) {
      const monthOfYear = ((m - 1) % 12) + 1  // 1..12
      const y = Math.ceil(m / 12)              // simulation year 1..Y
      const isYearEnd = monthOfYear === 12 || m === M
      const age = params.currentAge + m / 12
      const spouseAge = params.spouseCurrentAge + m / 12

      // Stationary bootstrap: each month, with probability 1/L jump to a
      // new uniformly-random historical month; otherwise advance one month.
      if (m > 1) {
        if (marketRandom() < jumpProb) dataIdx = Math.floor(marketRandom() * dataLen)
        else dataIdx = (dataIdx + 1) % dataLen
      }
      const sample = data[dataIdx]
      // Scenario shifts are defined as annual return adjustments (e.g. -3.5%/yr
      // for cautious). Divide by 12 to apply correctly to monthly returns.
      const stockR = sample.stockReal + stockShift / 12
      const bondR = sample.bondReal + bondShift / 12

      // Erode taxable bases by this month's CPI. Cost basis is fixed in
      // nominal $ in real life, but the simulator tracks everything in real
      // $ — so basis loses purchasing power each month. Using the sampled
      // month's actual CPI keeps each path internally consistent.
      taxArrears /= 1 + sample.inflation
      federalLossCarry /= 1 + sample.inflation
      stateLossCarry /= 1 + sample.inflation
      if (txSb > 0) txSb = Math.max(0, txSb / (1 + sample.inflation))
      if (txBb > 0) txBb = Math.max(0, txBb / (1 + sample.inflation))

      // Treasury coupons are already part of the sampled total return.
      // Reinvest them, raising basis by exactly that amount; only the remaining
      // price change becomes a gain/loss on sale. Scenario shifts change price
      // return, not the historical coupon. Tax-deferred buckets stay untouched.
      const coupon = txB * sample.bondInterestReal
      yearTreasuryInterest += coupon
      txBb += coupon

      // Apply monthly growth directly to each sub-bucket.
      txS = Math.max(0, txS * (1 + stockR))
      txB = Math.max(0, txB * (1 + bondR))
      trdS = Math.max(0, trdS * (1 + stockR))
      trdB = Math.max(0, trdB * (1 + bondR))
      rthS = Math.max(0, rthS * (1 + stockR))
      rthB = Math.max(0, rthB * (1 + bondR))

      // Monthly SS income — each spouse claims at their own age.
      const ownerSsM = age >= params.claimAge ? ssAnnual / 12 / 1_000_000 : 0
      const spouseWorking = hasSpouse
        && spouseAnnualGross > 0
        && spouseAge <= params.spouseStopWorkAge
      // Employer HI is independent of whether income is tracked — it just requires
      // the spouse to still be employed (age ≤ stop-work age).
      const spouseHasEHI = hasSpouse && params.spouseHasEmployerHI
        && spouseAge <= params.spouseStopWorkAge
      const spouseSsRawM = hasSpouse && spouseAge >= params.spouseClaimAge
        ? spouseSsAnnual / 12 / 1_000_000 : 0
      const simulationCalendarYear = simulationStartYear != null && simulationStartMonth != null
        ? simulationStartYear + Math.floor((simulationStartMonth + m) / 12)
        : null
      const inFraCalendarYear = simulationCalendarYear != null
        && spouseFraCalendarYear != null
        && simulationCalendarYear === spouseFraCalendarYear
        && spouseAge < params.spouseFra
      // Apply SSA earnings test: benefits are reduced while claiming before FRA + working.
      const spouseSsM = spouseSsAfterEarningsTest(
        spouseSsRawM, spouseWorking ? spouseWorkMonthM : 0, spouseAge,
        params.spouseFra, inFraCalendarYear)
      const ssGrossM = ownerSsM + spouseSsM
      const ssTaxableMonthM = ssGrossM * 0.85

      // Spouse work income net of payroll tax (income tax settled annually).
      const spouseNetWorkMonthM = spouseWorking
        ? spouseWorkMonthM - spousePayrollMonthM
        : 0

      // Monthly behavioral spending ramp (same formula as annual, scaled 1/12).
      const wealthRatio = startingTotal > 0
        ? Math.max(0, assets() - taxArrears) / startingTotal : 0
      const spendT = Math.max(0, Math.min(1,
        (wealthRatio - SPEND_RAMP_FLOOR) / (1 - SPEND_RAMP_FLOOR)))
      const baseSpendMonthly = (minSpendK + spendT * (defaultSpendK - minSpendK)) / 1000 / 12

      // Monthly HI: amortize prior year's annual HI 1/12 per month.
      const hiMonthly = pathHIM / 12

      // Monthly net need from portfolio. SS and spouse's net work income (gross minus
      // payroll taxes; income tax on gross is handled at year-end) reduce the draw.
      // Decide after this month's return, before withdrawals, with no future data.
      let eventNeed = planned.monthlyNeedM[m]
      for (const { index: j, decision } of monthlyConditional[m]) {
        const c = conditional[j]
        const initial = m === c.purchase
        if (c.waiting && boughtAt[j]) {
          const relative = m - boughtAt[j] + 1
          eventNeed += (owned[j] === 1 ? c.firstTemplate : c.repeatTemplate)[relative] ?? 0
          if (m <= c.annualEnd && relative <= Math.min(c.ownershipMonths + 1, (c.event.durationYears ?? Infinity) * 12)) eventNeed += (c.event.annualCostM ?? 0) / 12
        }
        const due = c.waiting ? m >= nextDue[j] && m <= c.deadline &&
          (!boughtAt[j] || c.event.lifetimeYears != null || !c.event.resaleDate || m <= c.resale + boughtAt[j] - c.purchase) : decision
        if (due) {
          const rule = c.event.condition!
          const netWealth = Math.max(0, assets() - taxArrears - Math.max(0, eventNeed))
          const ratio = startingTotal > 0 ? netWealth / startingTotal : 0
          const fullSpending = defaultSpendK <= minSpendK || ratio >= 1 - 1e-12
          const buy = (!rule.requireFullSpending || fullSpending) &&
            netWealth + 1e-12 >= (rule.minPortfolioM ?? 0) &&
            ratio + 1e-12 >= (rule.minStartingWealthRatio ?? 0) && !firstShortfallMonth[i]
          if (buy) {
            pathPurchases++
            outcomeGroups[c.group].totalPurchases++
            const g = outcomeGroups[c.group]
            if (!purchasedGroups[c.group]) {
              purchasedGroups[c.group] = 1; g.boughtPaths++
              const delay = m - g.intendedMonth
              if (delay === 0) g.onTime++; else g.delayed++
              g.delayMonths += delay
              const year = Math.floor((monthIndex(startDate) + m - 1) / 12)
              g.firstYears.set(year, (g.firstYears.get(year) ?? 0) + 1)
            }
            if (c.waiting) {
              if (!boughtAt[j] || c.event.lifetimeYears) {
                const replacement = !!boughtAt[j]
                boughtAt[j] = m; owned[j] = replacement ? 2 : 1
                eventNeed += (replacement ? c.repeatTemplate : c.firstTemplate)[1]
                if (m <= c.annualEnd) eventNeed += (c.event.annualCostM ?? 0) / 12
              } else eventNeed += c.event.replacementCostM || c.event.amountM
              // Replacements follow actual ownership. A missed cycle never
              // accumulates purchases to catch up later.
              nextDue[j] = c.repeatMonths && (!c.event.resaleDate || m + c.repeatMonths <= c.resale + boughtAt[j] - c.purchase)
                ? m + c.repeatMonths : months + 1
            } else if (initial) owned[j] = 1
            else {
              eventNeed += c.event.replacementCostM || c.event.amountM
              if (!owned[j]) owned[j] = 2 // cash replacement; no phantom initial loan
            }
          }
        }
        if (!c.waiting && owned[j]) eventNeed += owned[j] === 1 ? c.flows[m] : c.laterFlows[m]
      }
      const need = baseSpendMonthly + hiMonthly + eventNeed - ssGrossM - spouseNetWorkMonthM
      if (need <= 0) cash -= need
      else if (withdraw(need, age) > 1e-9) recordShortfall(m)

      yearSSTaxable += ssTaxableMonthM
      if (spouseWorking) yearSpouseWorkGross += spouseWorkMonthM

      if (isYearEnd) {
        // Refill cash buffer from this year's net positive equity gain in the
        // taxable bucket. Refill gains enter the same annual tax ledger as
        // spending and rebalancing; tax settlement follows both operations.
        const equityChangeTaxable = (txS + txB) - yearStartTaxableTotal
        // Determine cash target: use glidepath if points are defined.
        let cashTargetNow = cashTarget
        if (params.glidePoints.length > 0) {
          const glide = interpolateGlide(age - params.currentAge, params.glidePoints, params.stockPct, params.bondPct)
          cashTargetNow = glide.cashPct * (cash + txS + txB + trdS + trdB + rthS + rthB)
        }
        if (equityChangeTaxable > 0 && cash < cashTargetNow && (txS + txB) > 0) {
          const refillRoom = cashTargetNow - cash
          const grossSell = Math.min(refillRoom, equityChangeTaxable)
          if (grossSell > 0) {
            const txEqR = txS + txB
            const pS = grossSell * txS / txEqR
            const pB = grossSell * txB / txEqR
            const sBF = txS > 0 ? txSb / txS : 0
            const bBF = txB > 0 ? txBb / txB : 0
            const refillGainM = pS * (1 - sBF) + pB * (1 - bBF)
            yearLTCG += refillGainM
            txS = Math.max(0, txS - pS); txSb = Math.max(0, txSb - pS * sBF)
            txB = Math.max(0, txB - pB); txBb = Math.max(0, txBb - pB * bBF)
            cash += grossSell
            if (cash < 0) cash = 0
          }
        }

        if (cash < 0) cash = 0
        if (txS < 0) txS = 0; if (txB < 0) txB = 0
        if (trdS < 0) trdS = 0; if (trdB < 0) trdB = 0
        if (rthS < 0) rthS = 0; if (rthB < 0) rthB = 0

        // Annual rebalancing: snap stock/bond allocation back to target.
        if (params.rebalance !== 'none') {
          const { wS: wST } = interpolateGlide(age - params.currentAge, params.glidePoints, params.stockPct, params.bondPct)
          const equity = txS + txB + trdS + trdB + rthS + rthB
          const targetStocks = wST * equity
          const currentStocks = txS + trdS + rthS
          const stockExcess = currentStocks - targetStocks

          if (Math.abs(stockExcess) > equity * 1e-9) {
            if (stockExcess > 0) {
              // Too many stocks: sell stocks, buy bonds in tax-advantaged accounts first.
              const taxAdvS = trdS + rthS
              const taxAdvSell = Math.min(stockExcess, taxAdvS)
              if (taxAdvSell > 0 && taxAdvS > 0) {
                const trdFrac = trdS / taxAdvS
                trdS -= taxAdvSell * trdFrac; trdB += taxAdvSell * trdFrac
                rthS -= taxAdvSell * (1 - trdFrac); rthB += taxAdvSell * (1 - trdFrac)
              }
              const residual = stockExcess - taxAdvSell
              if (residual > equity * 1e-9 && params.rebalance === 'all' && txS > 0) {
                const sell = Math.min(residual, txS)
                const sBF = txS > 0 ? txSb / txS : 0
                const rebalLTCG = sell * (1 - sBF)
                yearLTCG += rebalLTCG
                txS = Math.max(0, txS - sell); txSb = Math.max(0, txSb - sell * sBF)
                txB += sell; txBb += sell  // buy bonds at cost basis = purchase price
              }
            } else {
              // Too many bonds: sell bonds, buy stocks in tax-advantaged accounts first.
              const bondExcess = -stockExcess
              const taxAdvB = trdB + rthB
              const taxAdvSell = Math.min(bondExcess, taxAdvB)
              if (taxAdvSell > 0 && taxAdvB > 0) {
                const trdFrac = trdB / taxAdvB
                trdB -= taxAdvSell * trdFrac; trdS += taxAdvSell * trdFrac
                rthB -= taxAdvSell * (1 - trdFrac); rthS += taxAdvSell * (1 - trdFrac)
              }
              const residual = bondExcess - taxAdvSell
              if (residual > equity * 1e-9 && params.rebalance === 'all' && txB > 0) {
                const sell = Math.min(residual, txB)
                const bBF = txB > 0 ? txBb / txB : 0
                const rebalLTCG = sell * (1 - bBF)
                yearLTCG += rebalLTCG
                txB = Math.max(0, txB - sell); txBb = Math.max(0, txBb - sell * bBF)
                txS += sell; txSb += sell  // buy stocks at cost basis = purchase price
              }
            }
          }
        }

        // Refill and rebalancing gains share the year's brackets. Iteratively
        // fund the bill until tax on the funding withdrawals is also paid.
        // Retain any unpaid tax as a liability; never silently clamp it away.
        const priorTax = taxArrears
        let paid = 0
        // Keep the opening carry unchanged through all tax-funding iterations.
        // Apply its use once, to the final ledger after funding sales.
        const annualTax = () => computeAnnualTax({
          traditionalWithdrawal: (yearTradWithdrawal + yearSpouseWorkGross) * 1_000_000,
          ssTaxable: yearSSTaxable * 1_000_000,
          ltcg: yearLTCG * 1_000_000,
          treasuryInterest: yearTreasuryInterest * 1_000_000,
          federalLossCarry: federalLossCarry * 1_000_000,
          stateLossCarry: stateLossCarry * 1_000_000,
          status, stateLTCGRate,
        })
        for (let step = 0; step < 64; step++) {
          const bill = annualTax().total / 1_000_000 + priorTax
          taxArrears = Math.max(0, bill - paid)
          if (taxArrears <= 1e-9) { taxArrears = 0; break }
          const unfunded = withdraw(taxArrears, age)
          const payment = taxArrears - unfunded
          paid += payment
          if (payment <= 1e-12) break
        }
        // Funding sales can also lower the bill. Return any excess payment
        // to cash while keeping the sales in the year's realized gains.
        const settledTax = annualTax()
        const finalTaxDue = settledTax.total / 1_000_000 + priorTax
        federalLossCarry = settledTax.federalLossCarry / 1_000_000
        stateLossCarry = settledTax.stateLossCarry / 1_000_000
        cash += Math.max(0, paid - finalTaxDue)
        taxArrears = Math.max(0, finalTaxDue - paid)
        if (taxArrears > 1e-9) recordShortfall(m)
        else taxArrears = 0

        // Use all of this year's income, including sales and tax funding,
        // for the next year's healthcare estimate (one-year approximation).
        pathHIM = healthInsuranceCost({
          ownerAge: age, spouseAge, hasSpouse,
          preMedicareCost: spouseHasEHI ? 0 : hiK * 1000,
          zeroHIPost65: params.zeroHIPost65,
          magi: settledTax.magi,
          status,
        }) / 1_000_000

        const fanIdx = yearToFanIdx.get(y)
        if (fanIdx != null) fanWealth[fanIdx][i] = Math.max(0, assets() - taxArrears)

        // Reset annual accumulators and advance year-start snapshot.
        yearTradWithdrawal = 0
        yearLTCG = 0
        yearTreasuryInterest = 0
        yearSSTaxable = 0
        yearSpouseWorkGross = 0
        yearStartTaxableTotal = txS + txB
      }
    }

    if (!firstShortfallMonth[i]) {
      if (pathPurchases) fundedPurchasePaths++
      purchasedGroups.forEach((purchased, index) => { if (purchased) outcomeGroups[index].funded++ })
    }
    purchaseCounts.set(pathPurchases, (purchaseCounts.get(pathPurchases) ?? 0) + 1)
    finalWealth[i] = Math.max(0, assets() - taxArrears)
    ruined[i] = firstShortfallMonth[i] ? 1 : 0
    if (hadLiquidityShortfall) liquidityShortfalls++
    if (hadExhaustion) exhaustedPaths++
  }

  const sortedFinal = Float64Array.from(finalWealth)
  sortedFinal.sort()
  const medianFinalM = quantile(sortedFinal, 0.5)
  const p10FinalM = quantile(sortedFinal, 0.10)

  let above = 0
  let ruin = 0
  for (let i = 0; i < N; i++) {
    if (finalWealth[i] > startingTotal) above++
    if (ruined[i]) ruin++
  }

  return {
    fanYears,
    fanAges,
    fanWealth,
    finalWealth,
    ruined,
    firstShortfallMonth,
    pctLiquidityShortfall: liquidityShortfalls / N,
    pctExhausted: exhaustedPaths / N,
    startingEquity,
    startingCash,
    startingTotal,
    preRetirementFundingGapM,
    years: Y,
    pctAboveStart: above / N,
    pctRuin: ruin / N,
    medianFinalM,
    p10FinalM,
    eventWarnings,
    purchaseSummary: outcomeGroups.some(g => g.inHorizon) ? {
      paths: N,
      pathsWithPurchase: N - (purchaseCounts.get(0) ?? 0),
      purchaseProbability: 1 - (purchaseCounts.get(0) ?? 0) / N,
      fundedPurchaseProbability: fundedPurchasePaths / N,
      meanPurchases: [...purchaseCounts].reduce((sum, [count, paths]) => sum + count * paths, 0) / N,
      distribution: [...purchaseCounts].sort(([a], [b]) => a - b).map(([purchases, paths]) => ({
        purchases, paths, probability: paths / N,
      })),
    } : undefined,
    eventOutcomes: outcomeGroups.filter(g => g.inHorizon).map(g => ({
      eventId: g.eventId, title: g.title,
      purchaseProbability: g.boughtPaths / N,
      skippedProbability: 1 - g.boughtPaths / N,
      meanPurchases: g.totalPurchases / N,
      onTimeProbability: g.onTime / N, delayedProbability: g.delayed / N,
      fundedPurchaseProbability: g.funded / N,
      meanDelayMonths: g.boughtPaths ? g.delayMonths / g.boughtPaths : 0,
      firstPurchaseByYear: [...g.firstYears].sort(([a], [b]) => a - b).map(([year, paths]) => ({ year, probability: paths / N })),
    })),
  }
}


export interface FanPercentiles {
  year: number
  age: number
  p5: number
  p10: number
  p25: number
  p50: number
  p75: number
  p90: number
  p95: number
}

export interface RiskOfRuinCell {
  pReach: number      // fraction of all N paths funded through this age with wealth >= threshold
  pRuinGiven: number  // fraction of qualifying paths that eventually ruined
  n: number           // qualifying path count (low → low-confidence)
}

export interface RiskOfRuinTable {
  ages: number[]
  thresholds: number[]        // in $M, ascending
  thresholdPctiles: number[]  // e.g. [10, 25, 50, 75, 90]
  cells: RiskOfRuinCell[][]   // [thresholdIdx][ageIdx]
}

const RUIN_PCTILES = [10, 25, 50, 75, 90]

export function computeRiskOfRuinTable(result: SimResult): RiskOfRuinTable {
  const { fanAges, fanWealth, ruined } = result
  const N = ruined.length

  const currentAge = fanAges[0]
  const endAge = fanAges[fanAges.length - 1]
  const candidates = [
    currentAge,
    currentAge + 5,
    currentAge + 10,
    currentAge + 15,
    currentAge + 20,
    endAge,
  ]
  const fanAgeSet = new Set(fanAges)
  const seen = new Set<number>()
  const ages: number[] = []
  for (const a of candidates) {
    if (fanAgeSet.has(a) && !seen.has(a)) {
      seen.add(a)
      ages.push(a)
    }
  }

  // Use first fan year with variance (index 1) as reference for threshold percentiles.
  const refFanIdx = Math.min(1, fanAges.length - 1)
  const refSorted = Float64Array.from(fanWealth[refFanIdx])
  refSorted.sort()
  const thresholds = RUIN_PCTILES.map(p => quantile(refSorted, p / 100))

  const ageIndices = ages.map(a => fanAges.indexOf(a))
  const cells: RiskOfRuinCell[][] = thresholds.map(threshold =>
    ageIndices.map(fanIdx => {
      const w = fanWealth[fanIdx]
      let qualifying = 0
      let ruinedAfter = 0
      for (let i = 0; i < N; i++) {
        if (w[i] >= threshold && (!result.firstShortfallMonth[i] || result.firstShortfallMonth[i] > result.fanYears[fanIdx] * 12)) {
          qualifying++
          if (ruined[i]) ruinedAfter++
        }
      }
      return {
        pReach: qualifying / N,
        pRuinGiven: qualifying > 0 ? ruinedAfter / qualifying : 0,
        n: qualifying,
      }
    })
  )

  return { ages, thresholds, thresholdPctiles: RUIN_PCTILES, cells }
}

export function computeFanPercentiles(result: SimResult): FanPercentiles[] {
  return result.fanWealth.map((arr, idx) => {
    const sorted = Float64Array.from(arr)
    sorted.sort()
    return {
      year: result.fanYears[idx],
      age: result.fanAges[idx],
      p5: quantile(sorted, 0.05),
      p10: quantile(sorted, 0.10),
      p25: quantile(sorted, 0.25),
      p50: quantile(sorted, 0.50),
      p75: quantile(sorted, 0.75),
      p90: quantile(sorted, 0.90),
      p95: quantile(sorted, 0.95),
    }
  })
}

export interface PercentileRow {
  q: number
  value: number
}

export const FINAL_PERCENTILES = [0.01, 0.05, 0.10, 0.25, 0.50, 0.75, 0.90, 0.95, 0.99]

export function finalPercentiles(result: SimResult): PercentileRow[] {
  const sorted = Float64Array.from(result.finalWealth)
  sorted.sort()
  return FINAL_PERCENTILES.map(q => ({ q, value: quantile(sorted, q) }))
}

export interface HistogramResult {
  bins: { x0: number; x1: number; count: number; aboveStart: boolean }[]
  excluded: number
  total: number
  startingTotal: number
  scale: 'linear' | 'log'
}

// Switch to log-binning when the spread between min and max non-ruined wealth
// crosses this multiplier. Linear bins squash long-tailed distributions into
// the leftmost 1–2 bars; log bins reveal the tail.
export const HISTOGRAM_LOG_THRESHOLD = 10

export function histogram(result: SimResult, binCount: number = 30): HistogramResult {
  const start = result.startingTotal
  let excluded = 0
  let lo = Infinity
  let hi = -Infinity
  for (let i = 0; i < result.finalWealth.length; i++) {
    if (result.ruined[i]) {
      excluded++
      continue
    }
    const v = result.finalWealth[i]
    if (v < lo) lo = v
    if (v > hi) hi = v
  }
  const kept = result.finalWealth.length - excluded
  if (kept === 0) {
    return { bins: [], excluded, total: result.finalWealth.length, startingTotal: start, scale: 'linear' }
  }
  if (hi === lo) hi = lo + 1

  const useLog = lo > 0 && hi / lo > HISTOGRAM_LOG_THRESHOLD
  const counts = new Array<number>(binCount).fill(0)

  if (useLog) {
    // A single surviving outlier ($10 of wealth in a portfolio that's mostly
    // $1M–$1B) would otherwise drag the visible range across 9 decades and
    // fill the left axis with rounded-to-zero ticks. Trim the visible range
    // to the central 99% of survivors, but always keep `start` in view so
    // the reference line renders. Out-of-range values still count — they
    // land in the first or last bin.
    const sortedKept = new Float64Array(kept)
    let j = 0
    for (let i = 0; i < result.finalWealth.length; i++) {
      if (!result.ruined[i]) sortedKept[j++] = result.finalWealth[i]
    }
    sortedKept.sort()
    const trimLo = quantile(sortedKept, 0.005)
    const trimHi = quantile(sortedKept, 0.995)
    let loEff = trimLo > 0 ? trimLo : lo
    let hiEff = trimHi > loEff ? trimHi : hi
    if (start > 0) {
      if (start < loEff) loEff = start
      if (start > hiEff) hiEff = start
    }
    if (hiEff <= loEff) hiEff = loEff * 1.0001
    const loLog = Math.log(loEff)
    const hiLog = Math.log(hiEff)
    const widthLog = (hiLog - loLog) / binCount
    for (let i = 0; i < result.finalWealth.length; i++) {
      if (result.ruined[i]) continue
      const v = result.finalWealth[i]
      let b = v <= 0 ? 0 : Math.floor((Math.log(v) - loLog) / widthLog)
      if (b >= binCount) b = binCount - 1
      if (b < 0) b = 0
      counts[b]++
    }
    const bins = counts.map((count, i) => {
      const x0 = Math.exp(loLog + i * widthLog)
      const x1 = Math.exp(loLog + (i + 1) * widthLog)
      return { x0, x1, count, aboveStart: (x0 + x1) / 2 >= start }
    })
    return { bins, excluded, total: result.finalWealth.length, startingTotal: start, scale: 'log' }
  }

  const width = (hi - lo) / binCount
  for (let i = 0; i < result.finalWealth.length; i++) {
    if (result.ruined[i]) continue
    let b = Math.floor((result.finalWealth[i] - lo) / width)
    if (b >= binCount) b = binCount - 1
    if (b < 0) b = 0
    counts[b]++
  }
  const bins = counts.map((count, i) => {
    const x0 = lo + i * width
    const x1 = lo + (i + 1) * width
    return { x0, x1, count, aboveStart: (x0 + x1) / 2 >= start }
  })
  return { bins, excluded, total: result.finalWealth.length, startingTotal: start, scale: 'linear' }
}
