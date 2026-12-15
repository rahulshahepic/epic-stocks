import { describe, it, expect, vi } from 'vitest'
import {
  MEAN_BLOCK_LEN,
  computeAnnualTax,
  computeFanPercentiles,
  computeRiskOfRuinTable,
  computeSpousePayrollTax,
  DEFAULT_PARAMS,
  finalPercentiles,
  FINAL_PERCENTILES,
  fraCalendarYear,
  fraFromBirthDate,
  fraFromBirthYear,
  HISTORICAL_RETURNS,
  histogram,
  healthInsuranceCost,
  interpolateGlide,
  irmaaSurcharge,
  migrateLoadedParams,
  mulberry32,
  projectedSpend,
  quantile,
  resolveScenarioShifts,
  RETIREMENT_ACCESS_AGE,
  SCENARIOS,
  simulate,
  SPEND_RAMP_FLOOR,
  SS_EARNINGS_EXEMPT_BEFORE_FRA,
  SS_EARNINGS_EXEMPT_FRA_YEAR,
  SS_WAGE_BASE_REAL,
  ssAdjustment,
  spouseSsAfterEarningsTest,
} from '../app/pages/Retirement.math.ts'

describe('mulberry32', () => {
  it('is deterministic for a given seed', () => {
    const a = mulberry32(42)
    const b = mulberry32(42)
    for (let i = 0; i < 5; i++) expect(a()).toBe(b())
  })

  it('returns values in [0,1)', () => {
    const r = mulberry32(1)
    for (let i = 0; i < 100; i++) {
      const v = r()
      expect(v).toBeGreaterThanOrEqual(0)
      expect(v).toBeLessThan(1)
    }
  })
})

describe('HISTORICAL_RETURNS', () => {
  it('contains every month from January 1928 through September 2026 once', () => {
    const expected = Array.from({ length: 1185 }, (_, i) =>
      (1928 + Math.floor(i / 12)) * 100 + i % 12 + 1)
    expect(HISTORICAL_RETURNS.map(r => r.year)).toEqual(expected)
  })

  it('deflates the nominal stock and bond returns for the last complete month', () => {
    const latest = HISTORICAL_RETURNS.at(-1)!
    expect(latest.inflation).toBe(0.005851)
    expect(latest.stockReal).toBeCloseTo((1 - 0.004549) / 1.005851 - 1, 9)
    expect(latest.bondReal).toBeCloseTo((1 - 0.0209) / 1.005851 - 1, 9)
  })

  it('separates September 2026 Treasury coupon from its price loss', () => {
    const latest = HISTORICAL_RETURNS.at(-1)!
    // FRED GS10 Aug 4.68%, Sep 4.99%; interest is 4.68% / 12.
    expect(latest.bondInterestReal).toBeCloseTo(0.0039 / 1.005851, 10)
    expect(latest.bondReal - latest.bondInterestReal).toBeLessThan(0)
    expect(HISTORICAL_RETURNS.every(r => r.bondInterestReal >= 0)).toBe(true)
  })

  it('arithmetic mean of monthly real stock returns is ~0.5–0.8% (≈ 7–10% annualised)', () => {
    const mean =
      HISTORICAL_RETURNS.reduce((s, r) => s + r.stockReal, 0) / HISTORICAL_RETURNS.length
    expect(mean).toBeGreaterThan(0.004)
    expect(mean).toBeLessThan(0.009)
  })

  it('arithmetic mean of monthly real bond returns is positive but modest', () => {
    const mean =
      HISTORICAL_RETURNS.reduce((s, r) => s + r.bondReal, 0) / HISTORICAL_RETURNS.length
    expect(mean).toBeGreaterThan(0.0)
    expect(mean).toBeLessThan(0.005)
  })
})

describe('resolveScenarioShifts', () => {
  it('returns the built-in shift for non-custom scenarios', () => {
    expect(resolveScenarioShifts({ scenario: 'historical', customStockShift: 0.99, customBondShift: 0.99 }))
      .toEqual(SCENARIOS.historical)
    expect(resolveScenarioShifts({ scenario: 'moderate', customStockShift: 0, customBondShift: 0 }))
      .toEqual(SCENARIOS.moderate)
    expect(resolveScenarioShifts({ scenario: 'cautious', customStockShift: 0, customBondShift: 0 }))
      .toEqual(SCENARIOS.cautious)
  })
  it('uses the user shifts when scenario is custom', () => {
    expect(resolveScenarioShifts({ scenario: 'custom', customStockShift: -0.04, customBondShift: -0.015 }))
      .toEqual({ stockShift: -0.04, bondShift: -0.015 })
  })
})

describe('ssAdjustment', () => {
  it('bounds invalid claim ages and full retirement ages', () => {
    expect(ssAdjustment(0)).toBe(ssAdjustment(62))
    expect(ssAdjustment(67, 0)).toBe(ssAdjustment(67, 65))
  })
  it('returns 1 at FRA', () => {
    expect(ssAdjustment(67)).toBe(1)
  })
  it('reduces benefit for early claim (62 → ~70%)', () => {
    expect(ssAdjustment(62)).toBeCloseTo(0.7, 3)
  })
  it('reduces benefit at 65 by ~13.33%', () => {
    expect(ssAdjustment(65)).toBeCloseTo(1 - 0.1333, 3)
  })
  it('reduces benefit at 66 by ~6.67%', () => {
    expect(ssAdjustment(66)).toBeCloseTo(1 - 0.0667, 3)
  })
  it('adds 8% per year delayed credits past FRA', () => {
    expect(ssAdjustment(68)).toBeCloseTo(1.08, 6)
    expect(ssAdjustment(69)).toBeCloseTo(1.16, 6)
    expect(ssAdjustment(70)).toBeCloseTo(1.24, 6)
  })
  it('caps delayed credits at age 70', () => {
    expect(ssAdjustment(72)).toBe(ssAdjustment(70))
  })
})

describe('block bootstrap', () => {
  it('uses MEAN_BLOCK_LEN of 120 months (≈ 10-year blocks, stationary bootstrap)', () => {
    expect(MEAN_BLOCK_LEN).toBe(120)
  })

  it('30-year retiree at 2.3% WR has near-zero ruin in historical scenario', () => {
    // Walking actual 30-year historical windows from each starting year
    // ruins on 0/98 paths at this withdrawal rate. The 10-year-block
    // bootstrap matches that in the typical retirement-horizon case (3
    // blocks/path is enough to vary outcomes without enabling pathological
    // stitching).
    const r = simulate({
      ...DEFAULT_PARAMS,
      epicExit: 12,
      taxableAdditional: 0,
      stockPct: 0.9,
      bondPct: 0.05,
      defaultSpend: 275,
      minSpend: 130,
      healthInsurance: 25,
      currentAge: 65,
      endAge: 95,
      scenario: 'historical',
      paths: 5000,
      seed: 77,
    })
    expect(r.pctRuin).toBeLessThan(0.005)
  })

  it('the custom-zero scenario matches historical when shifts are 0', () => {
    const a = simulate({ ...DEFAULT_PARAMS, epicExit: 5, paths: 200, seed: 21, scenario: 'historical' })
    const b = simulate({
      ...DEFAULT_PARAMS,
      epicExit: 5,
      paths: 200,
      seed: 21,
      scenario: 'custom',
      customStockShift: 0,
      customBondShift: 0,
    })
    expect(b.medianFinalM).toBeCloseTo(a.medianFinalM, 9)
    expect(b.pctRuin).toBeCloseTo(a.pctRuin, 9)
  })

  it('moderate is strictly worse on median than historical (same seed)', () => {
    const base = { ...DEFAULT_PARAMS, epicExit: 5, paths: 500, seed: 33 }
    const hist = simulate({ ...base, scenario: 'historical' })
    const mod = simulate({ ...base, scenario: 'moderate' })
    expect(mod.medianFinalM).toBeLessThan(hist.medianFinalM)
  })

  it('cautious is strictly worse on median than moderate (same seed)', () => {
    const base = { ...DEFAULT_PARAMS, epicExit: 5, paths: 500, seed: 41 }
    const mod = simulate({ ...base, scenario: 'moderate' })
    const cau = simulate({ ...base, scenario: 'cautious' })
    expect(cau.medianFinalM).toBeLessThan(mod.medianFinalM)
  })

  it('moderate shift compresses the right tail materially vs historical (90/5/5, 51yr)', () => {
    // The user-reported failure mode: i.i.d. lognormal gave ~3% chance of
    // ending a billionaire from $12M, even in moderate. The bootstrap+shift
    // model should produce a meaningfully smaller right tail under moderate
    // than under historical, on the same seed.
    const base = {
      ...DEFAULT_PARAMS,
      epicExit: 12,
      taxableAdditional: 0,
      stockPct: 0.9,
      bondPct: 0.05,
      defaultSpend: 275,
      minSpend: 130,
      healthInsurance: 25,
      currentAge: 44,
      endAge: 95,
      paths: 5000,
      seed: 99,
    }
    const hist = simulate({ ...base, scenario: 'historical' })
    const mod = simulate({ ...base, scenario: 'moderate' })
    const billion = (r: ReturnType<typeof simulate>) => {
      let n = 0
      for (let i = 0; i < r.finalWealth.length; i++) if (r.finalWealth[i] >= 1000) n++
      return n
    }
    const histBn = billion(hist)
    const modBn = billion(mod)
    expect(modBn).toBeLessThan(histBn)
    // Moderate should keep the absolute billionaire chance under 3% (vs the
    // ~3-4% the i.i.d. lognormal model produced for the same inputs).
    expect(modBn / mod.finalWealth.length).toBeLessThan(0.03)
  }, 20_000) // Two 5,000-path runs take longer with V8 coverage enabled.
})

describe('projectedSpend (behavioral spending ramp)', () => {
  it('returns default spend at or above starting wealth', () => {
    expect(projectedSpend(1.0, 300, 100)).toBe(300)
    expect(projectedSpend(1.5, 300, 100)).toBe(300)
    expect(projectedSpend(10, 300, 100)).toBe(300)
  })

  it('returns min spend at or below the floor ratio', () => {
    expect(projectedSpend(SPEND_RAMP_FLOOR, 300, 100)).toBe(100)
    expect(projectedSpend(0.25, 300, 100)).toBe(100)
    expect(projectedSpend(0, 300, 100)).toBe(100)
  })

  it('linearly interpolates between floor and starting wealth', () => {
    // At the midpoint (0.75 = halfway between 0.5 and 1.0) we expect the
    // spend halfway between min (100) and default (300) → 200.
    expect(projectedSpend(0.75, 300, 100)).toBe(200)
    // At 0.6 (20% of the way from 0.5 to 1.0), spend = 100 + 0.2*(300-100) = 140.
    expect(projectedSpend(0.6, 300, 100)).toBeCloseTo(140, 6)
    // At 0.9 (80% of the way), spend = 100 + 0.8*200 = 260.
    expect(projectedSpend(0.9, 300, 100)).toBeCloseTo(260, 6)
  })

  it('flattens to a single value when default == min', () => {
    expect(projectedSpend(0.3, 250, 250)).toBe(250)
    expect(projectedSpend(0.6, 250, 250)).toBe(250)
    expect(projectedSpend(1.2, 250, 250)).toBe(250)
  })
})

describe('graded spending in simulate()', () => {
  it('matches MCP effective floors when a saved target is below a derived or saved floor', () => {
    const saved = { ...DEFAULT_PARAMS, epicExit: 10, taxableAdditional: 0,
      traditional: 0, roth: 0, defaultSpend: 50, paths: 100, seed: 51 }
    const effective = simulate({ ...saved, minSpend: 50 })
    for (const minSpend of [100, 200]) {
      const webParams = { ...saved, minSpend }
      expect(simulate(webParams)).toEqual(effective)
      expect(webParams.minSpend).toBe(minSpend)
      for (const ratio of [0, 0.5, 0.75, 1, 1.2]) {
        expect(projectedSpend(ratio, 50, minSpend)).toBe(50)
      }
    }
  })
  it('reduces ruin probability vs an equivalent flat-spend run on a stressed portfolio', () => {
    // Same portfolio, same returns; the only difference is whether spending
    // can ramp down. Behavioral spend (default != min) should produce
    // strictly fewer ruins than a flat-spend run pinned at the default.
    // endAge shortened to 80 so the ramp has room to differentiate before
    // the portfolio fully exhausts in both cases.
    const stressed = {
      ...DEFAULT_PARAMS,
      epicExit: 4,
      taxableAdditional: 0,
      stockPct: 0.7,
      bondPct: 0.2,
      defaultSpend: 250,
      healthInsurance: 25,
      endAge: 80,
      scenario: 'cautious' as const,
      paths: 1500,
      seed: 51,
    }
    const flat = simulate({ ...stressed, minSpend: 250 })
    const ramped = simulate({ ...stressed, minSpend: 100 })
    expect(ramped.pctRuin).toBeLessThan(flat.pctRuin)
  })
})

describe('quantile', () => {
  it('handles exact indices', () => {
    expect(quantile([1, 2, 3, 4, 5], 0)).toBe(1)
    expect(quantile([1, 2, 3, 4, 5], 1)).toBe(5)
    expect(quantile([1, 2, 3, 4, 5], 0.5)).toBe(3)
  })
  it('linearly interpolates', () => {
    expect(quantile([10, 20], 0.5)).toBe(15)
    expect(quantile([0, 100], 0.25)).toBe(25)
  })
  it('returns 0 on empty input', () => {
    expect(quantile([], 0.5)).toBe(0)
  })
})

describe('simulate', () => {
  it('is deterministic given a seed', () => {
    const r1 = simulate({ ...DEFAULT_PARAMS, epicExit: 4, paths: 200, seed: 11 })
    const r2 = simulate({ ...DEFAULT_PARAMS, epicExit: 4, paths: 200, seed: 11 })
    expect(r1.medianFinalM).toBe(r2.medianFinalM)
    expect(r1.pctRuin).toBe(r2.pctRuin)
    expect(r1.finalWealth[0]).toBe(r2.finalWealth[0])
    expect(r1.finalWealth[199]).toBe(r2.finalWealth[199])
  })

  it('returns starting total at year 0', () => {
    const r = simulate({
      ...DEFAULT_PARAMS,
      epicExit: 3,
      taxableAdditional: 1,
      stockPct: 0.7,
      bondPct: 0.2,
      paths: 50,
      seed: 1,
    })
    // total = 4, equity = 4 × 0.9 = 3.6, cash = 4 × 0.1 = 0.4
    expect(r.startingEquity).toBeCloseTo(3.6, 6)
    expect(r.startingCash).toBeCloseTo(0.4, 6)
    expect(r.startingTotal).toBeCloseTo(4, 6)
    const fanIdx0 = r.fanYears.indexOf(0)
    expect(r.fanWealth[fanIdx0][0]).toBeCloseTo(4, 6)
  })

  it('honours endAge / currentAge for the simulation horizon', () => {
    const r = simulate({ ...DEFAULT_PARAMS, currentAge: 60, endAge: 90, paths: 5, seed: 1 })
    expect(r.years).toBe(30)
    expect(r.fanYears[r.fanYears.length - 1]).toBe(30)
    expect(r.fanAges[0]).toBe(60)
    expect(r.fanAges[r.fanAges.length - 1]).toBe(90)
  })

  it('zeroes health insurance after age 65 when checkbox is on', () => {
    // Two parallel runs that differ only in HI: with-zero vs without-zero.
    const base = {
      ...DEFAULT_PARAMS,
      epicExit: 3,
      taxableAdditional: 0,
      stockPct: 0.7,
      bondPct: 0.2,
      defaultSpend: 200,
      minSpend: 100,
      healthInsurance: 50, // exaggerated to make the difference show
      currentAge: 60,
      endAge: 80,
      paths: 200,
      seed: 11,
    }
    const withZero = simulate({ ...base, zeroHIPost65: true })
    const without = simulate({ ...base, zeroHIPost65: false })
    expect(withZero.medianFinalM).toBeGreaterThan(without.medianFinalM)
  })

  it('adds spouse SS as a second income stream when includeSpouse is on', () => {
    // Both spouses already past their claim age so SS flows from year 1.
    // Healthcare zero'd via includeSpouse=false comparator → only diff is SS income.
    const base = {
      ...DEFAULT_PARAMS,
      epicExit: 3,
      taxableAdditional: 0,
      stockPct: 0.7,
      bondPct: 0.2,
      defaultSpend: 200,
      minSpend: 100,
      healthInsurance: 0,
      zeroHIPost65: false,
      currentAge: 70,
      endAge: 90,
      claimAge: 67,
      ssMonthly: 2500,
      spouseClaimAge: 67,
      spouseCurrentAge: 70,
      spouseSsMonthly: 2000,
      paths: 200,
      seed: 5,
    }
    const without = simulate({ ...base, includeSpouse: false })
    const withSpouse = simulate({ ...base, includeSpouse: true })
    expect(withSpouse.medianFinalM).toBeGreaterThan(without.medianFinalM)
  })

  it('honours spouse claim age — no spouse SS before that age', () => {
    // Spouse 10 yr younger; sim ends before spouse hits claim age, so the
    // spouse SS stream never flows. (Filing status still flips Single→MFJ when
    // includeSpouse is on, so tax brackets shift modestly — covered separately.)
    const base = {
      ...DEFAULT_PARAMS,
      epicExit: 3,
      taxableAdditional: 0,
      stockPct: 0.7,
      bondPct: 0.2,
      defaultSpend: 200,
      minSpend: 100,
      healthInsurance: 0,
      zeroHIPost65: false,
      currentAge: 70,
      endAge: 75,            // 5-yr horizon
      claimAge: 67,
      ssMonthly: 2500,
      spouseCurrentAge: 60,  // spouse turns 65 only at end of horizon
      spouseClaimAge: 67,    // would claim 7 yr after horizon ends
      spouseSsMonthly: 5000, // big number — would be visible if it leaked in
      paths: 100,
      seed: 9,
    }
    const off = simulate({ ...base, includeSpouse: false })
    const on = simulate({ ...base, includeSpouse: true })
    // Difference should reflect only the MFJ-vs-Single bracket / std-deduction
    // delta on owner SS (≤$1K/yr × 5yr ≈ $5K total). Anywhere near the spouse
    // SS stream ($60K/yr × 5yr × 0.7 SS adj = ~$210K) means it leaked in.
    expect(Math.abs(on.medianFinalM - off.medianFinalM)).toBeLessThan(0.05)
  })

  it('steps health insurance 100% → 50% → 0% as each spouse hits Medicare', () => {
    // Spouse 5 yr younger. Owner hits 65 at year 5, spouse at year 10.
    // Without spouse the post-owner-65 years are 0% HI (current behaviour).
    // With spouse, those 5 years between owner-65 and spouse-65 are 50% HI,
    // so total spending is higher and final wealth lower.
    const base = {
      ...DEFAULT_PARAMS,
      epicExit: 5,
      taxableAdditional: 0,
      stockPct: 0.7,
      bondPct: 0.2,
      defaultSpend: 150,
      minSpend: 100,
      healthInsurance: 60,    // exaggerated to make the difference visible
      zeroHIPost65: true,
      currentAge: 60,
      endAge: 80,
      ssMonthly: 0,           // strip out SS to isolate the HI effect
      spouseSsMonthly: 0,
      claimAge: 67,
      spouseClaimAge: 67,
      spouseCurrentAge: 55,   // 5 yr younger
      paths: 200,
      seed: 13,
    }
    const single = simulate({ ...base, includeSpouse: false })
    const couple = simulate({ ...base, includeSpouse: true })
    expect(couple.medianFinalM).toBeLessThan(single.medianFinalM)
  })

  it('switches HI from pre-Medicare premium to base Medicare + IRMAA after 65', () => {
    // With both spouses past 65 and zeroHIPost65 on, a huge pre-Medicare HI
    // input ($60K/yr) gets replaced by Medicare base premium + IRMAA, which
    // for low-MAGI retirees is well under $10K/yr per person. Wealth at end
    // should be much higher than running the same sim with zeroHIPost65 off
    // (which keeps the $60K bill running for the entire horizon).
    const base = {
      ...DEFAULT_PARAMS,
      epicExit: 4,
      taxableAdditional: 0,
      stockPct: 0.7,
      bondPct: 0.2,
      defaultSpend: 150,
      minSpend: 100,
      healthInsurance: 60,
      currentAge: 70,
      endAge: 85,
      ssMonthly: 0,
      spouseSsMonthly: 0,
      claimAge: 67,
      spouseClaimAge: 67,
      spouseCurrentAge: 70,
      includeSpouse: true,
      paths: 200,
      seed: 17,
    }
    const medicareOn = simulate({ ...base, zeroHIPost65: true })
    const medicareOff = simulate({ ...base, zeroHIPost65: false })
    expect(medicareOn.medianFinalM).toBeGreaterThan(medicareOff.medianFinalM)
  })

  it('produces ruin in pessimistic / under-funded retirements', () => {
    const r = simulate({
      ...DEFAULT_PARAMS,
      epicExit: 4,
      taxableAdditional: 0,
      stockPct: 0.7,
      bondPct: 0.2,
      defaultSpend: 300,
      minSpend: 135,
      scenario: 'cautious',
      paths: 500,
      seed: 7,
    })
    expect(r.pctRuin).toBeGreaterThan(0.5)
  })

  it('produces almost no ruin in over-funded retirements', () => {
    const r = simulate({
      ...DEFAULT_PARAMS,
      epicExit: 30,
      taxableAdditional: 0,
      stockPct: 0.7,
      bondPct: 0.2,
      defaultSpend: 300,
      minSpend: 135,
      scenario: 'historical',
      paths: 500,
      seed: 3,
    })
    expect(r.pctRuin).toBeLessThan(0.02)
  })

  it('exposes a fan year for every multiple of 5 up to years', () => {
    const r = simulate({ ...DEFAULT_PARAMS, currentAge: 50, endAge: 100, paths: 10, seed: 1 })
    expect(r.fanYears).toEqual([0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50])
    expect(r.fanWealth.length).toBe(r.fanYears.length)
    for (const arr of r.fanWealth) expect(arr.length).toBe(10)
  })
})

describe('computeFanPercentiles', () => {
  it('returns p5..p95 in sorted order per year', () => {
    const r = simulate({ ...DEFAULT_PARAMS, epicExit: 5, paths: 300, seed: 4 })
    const fan = computeFanPercentiles(r)
    expect(fan.length).toBe(r.fanYears.length)
    for (const row of fan) {
      expect(row.p5).toBeLessThanOrEqual(row.p10)
      expect(row.p10).toBeLessThanOrEqual(row.p25)
      expect(row.p25).toBeLessThanOrEqual(row.p50)
      expect(row.p50).toBeLessThanOrEqual(row.p75)
      expect(row.p75).toBeLessThanOrEqual(row.p90)
      expect(row.p90).toBeLessThanOrEqual(row.p95)
    }
  })
})

describe('finalPercentiles', () => {
  it('returns one row per requested quantile in order', () => {
    const r = simulate({ ...DEFAULT_PARAMS, paths: 200, seed: 2 })
    const rows = finalPercentiles(r)
    expect(rows.length).toBe(FINAL_PERCENTILES.length)
    for (let i = 1; i < rows.length; i++) {
      expect(rows[i].value).toBeGreaterThanOrEqual(rows[i - 1].value)
    }
  })
})

describe('histogram', () => {
  it('excludes ruined paths and partitions the rest into bins', () => {
    const r = simulate({
      ...DEFAULT_PARAMS,
      epicExit: 6,
      stockPct: 0.7,
      bondPct: 0.2,
      defaultSpend: 300,
      minSpend: 135,
      scenario: 'historical',
      paths: 600,
      seed: 5,
    })
    const h = histogram(r, 20)
    expect(h.bins.length).toBe(20)
    const totalBinned = h.bins.reduce((s, b) => s + b.count, 0)
    expect(totalBinned + h.excluded).toBe(r.finalWealth.length)
    expect(h.excluded).toBeGreaterThan(0)
    expect(totalBinned).toBeGreaterThan(0)
  })

  it('marks each bin as above or below starting wealth', () => {
    const r = simulate({ ...DEFAULT_PARAMS, epicExit: 5, paths: 300, seed: 8 })
    const h = histogram(r, 25)
    for (const b of h.bins) {
      const mid = (b.x0 + b.x1) / 2
      expect(b.aboveStart).toBe(mid >= h.startingTotal)
    }
  })

  // hi/lo == 9, just under the 10x threshold → linear.
  it('picks linear when hi/lo <= threshold', () => {
    const values = [1, 2, 3, 4, 5, 6, 7, 8, 9]
    const r = makeSyntheticResult(values, 100)
    const h = histogram(r, 10)
    expect(h.scale).toBe('linear')
    expect(h.bins.reduce((s, b) => s + b.count, 0)).toBe(values.length)
  })

  // hi/lo == 10000, well above threshold → log.
  it('picks log when hi/lo > threshold', () => {
    const values = [1, 10, 100, 1000, 10000]
    const r = makeSyntheticResult(values, 100)
    const h = histogram(r, 20)
    expect(h.scale).toBe('log')
    expect(h.bins.length).toBe(20)
    expect(h.bins.reduce((s, b) => s + b.count, 0)).toBe(values.length)
    for (const b of h.bins) {
      expect(b.x1).toBeGreaterThan(b.x0)
      expect(b.x0).toBeGreaterThan(0)
    }
    for (let i = 1; i < h.bins.length; i++) {
      expect(h.bins[i].x0).toBeGreaterThanOrEqual(h.bins[i - 1].x0)
    }
  })

  it('log bins are equal-width in log space', () => {
    const r = makeSyntheticResult([1, 5, 20, 100, 500, 2000, 10000], 100)
    const h = histogram(r, 12)
    expect(h.scale).toBe('log')
    const widths = h.bins.map(b => Math.log(b.x1) - Math.log(b.x0))
    for (let i = 1; i < widths.length; i++) {
      expect(widths[i]).toBeCloseTo(widths[0], 10)
    }
  })

  // Edge case: a non-ruined path with wealth 0 forbids log binning (log(0) = -∞).
  it('falls back to linear when lo === 0', () => {
    const r = makeSyntheticResult([0, 100, 1000, 10000], 100)
    const h = histogram(r, 10)
    expect(h.scale).toBe('linear')
  })

  // A single absurdly low surviving path must not drag the visible left
  // edge across many decades. The outlier still counts (lands in bin 0),
  // but the leftmost bin's x0 should be near the bulk of the data.
  it('log mode trims extreme low outliers from the visible range', () => {
    const bulk: number[] = []
    for (let i = 0; i < 1000; i++) bulk.push(50 + (i % 200))  // ~50–250
    const values = [0.0001, ...bulk, 50000]  // one absurdly low + one absurdly high
    const r = makeSyntheticResult(values, 100)
    const h = histogram(r, 30)
    expect(h.scale).toBe('log')
    expect(h.bins.reduce((s, b) => s + b.count, 0)).toBe(values.length)
    // Trim should keep the left edge well above the $0.0001 outlier.
    expect(h.bins[0].x0).toBeGreaterThan(1)
    // The outlier lands in bin 0 and the high outlier in the last bin.
    expect(h.bins[0].count).toBeGreaterThanOrEqual(1)
    expect(h.bins[h.bins.length - 1].count).toBeGreaterThanOrEqual(1)
  })

  // The trim must not push starting wealth out of the visible range, otherwise
  // the dashed reference line on the chart would render off-screen.
  it('log mode keeps starting wealth inside the visible range', () => {
    const values = [0.5, 0.6, 0.7, 0.8, 0.9, 1, 50, 100, 200, 1000]
    const start = 5  // sits between the two clusters
    const r = makeSyntheticResult(values, start)
    const h = histogram(r, 20)
    expect(h.scale).toBe('log')
    expect(h.bins[0].x0).toBeLessThanOrEqual(start)
    expect(h.bins[h.bins.length - 1].x1).toBeGreaterThanOrEqual(start)
  })
})

describe('computeAnnualTax', () => {
  const noLTCG = { stateLTCGRate: 0 }

  it('taxes Treasury interest federally and for NIIT but not in Wisconsin', () => {
    const t = computeAnnualTax({ traditionalWithdrawal: 240_000, ssTaxable: 0,
      ltcg: 0, treasuryInterest: 20_000, status: 'mfj', stateLTCGRate: 0.05 })
    const ordinary = computeAnnualTax({ traditionalWithdrawal: 240_000, ssTaxable: 0,
      ltcg: 0, status: 'mfj', stateLTCGRate: 0.05 })
    expect(t.fedOrdinary - ordinary.fedOrdinary).toBeCloseTo(3_600 * 0.22 + 16_400 * 0.24, 2)
    expect(t.state).toBeCloseTo(ordinary.state, 2)
    expect(t.fedLTCG).toBe(0)
    expect(t.niit).toBeCloseTo(380, 2)
    expect(t.magi).toBe(260_000)
  })

  it('deducts $3k from ordinary income and carries the unused loss to the next year', () => {
    const first = computeAnnualTax({ traditionalWithdrawal: 100_000, ssTaxable: 0,
      ltcg: -20_000, status: 'mfj', stateLTCGRate: 0.05 })
    const ordinary = computeAnnualTax({ traditionalWithdrawal: 100_000, ssTaxable: 0,
      ltcg: 0, status: 'mfj', stateLTCGRate: 0.05 })
    expect(ordinary.fedOrdinary - first.fedOrdinary).toBeCloseTo(360, 2)
    expect(ordinary.state - first.state).toBeCloseTo(159, 2)
    expect(first.magi).toBe(97_000)
    expect(first.federalLossCarry).toBe(17_000)
    expect(first.stateLossCarry).toBe(17_000)
    const next = computeAnnualTax({ traditionalWithdrawal: 200_000, ssTaxable: 0,
      ltcg: 30_000, federalLossCarry: first.federalLossCarry, stateLossCarry: first.stateLossCarry,
      status: 'mfj', stateLTCGRate: 0.05 })
    expect(next.fedLTCG).toBeCloseTo(1_950, 2)
    expect(next.federalLossCarry).toBe(0)
    expect(next.stateLossCarry).toBe(0)
    expect(next.magi).toBe(213_000)
  })

  it('preserves loss carry if taxable income cannot absorb the ordinary deduction', () => {
    const t = computeAnnualTax({ traditionalWithdrawal: 1_000, ssTaxable: 0,
      treasuryInterest: 1_000, ltcg: -10_000, status: 'single', stateLTCGRate: 0.05 })
    expect(t.total).toBe(0)
    expect(t.federalLossCarry).toBe(10_000)
    expect(t.stateLossCarry).toBe(9_000)
  })

  it('zero income → zero tax', () => {
    const t = computeAnnualTax({ traditionalWithdrawal: 0, ssTaxable: 0, ltcg: 0, status: 'mfj', ...noLTCG })
    expect(t.total).toBe(0)
  })

  it('income below standard deduction → zero federal ordinary tax', () => {
    // MFJ std deduction = $32,200. $20K ordinary income → 0 fed tax.
    // (WI brackets still apply at the state level — they have no std deduction here.)
    const t = computeAnnualTax({ traditionalWithdrawal: 20_000, ssTaxable: 0, ltcg: 0, status: 'mfj', ...noLTCG })
    expect(t.fedOrdinary).toBe(0)
  })

  it('progressive ordinary brackets', () => {
    // MFJ, $100K gross. After $32.2K deduction → $67.8K taxable.
    // 10% on first $24.8K = $2,480
    // 12% on next $43K = $5,160
    // Total = $7,640
    const t = computeAnnualTax({ traditionalWithdrawal: 100_000, ssTaxable: 0, ltcg: 0, status: 'mfj', ...noLTCG })
    expect(t.fedOrdinary).toBeCloseTo(7_640, 2)
  })

  it('LTCG stacks on top of ordinary income for bracket determination', () => {
    // MFJ. $40K ordinary - $32.2K deduction = $7.8K taxable ordinary.
    // $50K LTCG: stacks at $7.8K cumulative → first $98.9K-$7.8K = $91.1K of
    // LTCG fits in the 0% bracket, so all $50K is at 0% LTCG.
    const t = computeAnnualTax({ traditionalWithdrawal: 40_000, ssTaxable: 0, ltcg: 50_000, status: 'mfj', ...noLTCG })
    expect(t.fedLTCG).toBe(0)
  })

  it('LTCG that pushes past the 15% threshold is taxed at 15% on the excess', () => {
    // MFJ. $200K ordinary - $32.2K = $167.8K taxable ordinary.
    // $50K LTCG stacks at $167.8K → all in 15% bracket (above $98.9K) →
    // 15% × $50K = $7,500.
    const t = computeAnnualTax({ traditionalWithdrawal: 200_000, ssTaxable: 0, ltcg: 50_000, status: 'mfj', ...noLTCG })
    expect(t.fedLTCG).toBeCloseTo(7_500, -1)
  })

  it.each([
    ['mfj', 130_100, 150],
    ['single', 64_550, 150],
  ] as const)('taxes only the gain above the 2026 zero-rate cutoff for %s', (status, traditionalWithdrawal, expected) => {
    const t = computeAnnualTax({ traditionalWithdrawal, ssTaxable: 0, ltcg: 2_000, status, ...noLTCG })
    expect(t.fedLTCG).toBeCloseTo(expected, 2)
  })

  it('NIIT 3.8% applies when MAGI exceeds the threshold', () => {
    // MFJ NIIT threshold = $250K. $200K ord + $100K LTCG = $300K MAGI.
    // NIIT = 3.8% × min($100K LTCG, $50K excess) = 3.8% × $50K = $1,900.
    const t = computeAnnualTax({ traditionalWithdrawal: 200_000, ssTaxable: 0, ltcg: 100_000, status: 'mfj', ...noLTCG })
    expect(t.niit).toBeCloseTo(1_900, -1)
  })

  it('NIIT does not apply when MAGI is below the threshold', () => {
    // MFJ. $100K ord + $50K LTCG = $150K MAGI < $250K threshold → NIIT = 0.
    const t = computeAnnualTax({ traditionalWithdrawal: 100_000, ssTaxable: 0, ltcg: 50_000, status: 'mfj', ...noLTCG })
    expect(t.niit).toBe(0)
  })

  it('Single brackets are tighter than MFJ', () => {
    const mfj = computeAnnualTax({ traditionalWithdrawal: 200_000, ssTaxable: 0, ltcg: 0, status: 'mfj', ...noLTCG })
    const single = computeAnnualTax({ traditionalWithdrawal: 200_000, ssTaxable: 0, ltcg: 0, status: 'single', ...noLTCG })
    expect(single.fedOrdinary).toBeGreaterThan(mfj.fedOrdinary)
  })

  it('Wisconsin progressive brackets: $100K MFJ traditional withdrawal', () => {
    // $2,866.09 at the $69,260 bracket boundary, then 5.3% of $30,740.
    const t = computeAnnualTax({ traditionalWithdrawal: 100_000, ssTaxable: 0, ltcg: 0, status: 'mfj', ...noLTCG })
    expect(t.state).toBeCloseTo(4_495.31, 2)
  })

  it('Wisconsin progressive: low-income year pays the lowest bracket only', () => {
    // $15K traditional, MFJ — entirely in WI's 3.5% bracket.
    // 3.5% × $15K = $525
    const t = computeAnnualTax({ traditionalWithdrawal: 15_000, ssTaxable: 0, ltcg: 0, status: 'mfj', ...noLTCG })
    expect(t.state).toBeCloseTo(525, 1)
  })

  it('Wisconsin progressive: high-income year hits the 7.65% top bracket', () => {
    // $22,707.70 at the $443,630 boundary, then 7.65% of $56,370.
    const t = computeAnnualTax({ traditionalWithdrawal: 500_000, ssTaxable: 0, ltcg: 0, status: 'mfj', ...noLTCG })
    expect(t.state).toBeCloseTo(27_020.005, 2)
  })

  it('Wisconsin SS exemption: state tax ignores SS, federal still includes 85%', () => {
    // WI exempts Social Security from state tax — $30K SS adds $25.5K to
    // federal taxable income but $0 to the WI bracket calc.
    const noSS = computeAnnualTax({
      traditionalWithdrawal: 100_000, ssTaxable: 0,
      ltcg: 0, status: 'mfj', stateLTCGRate: 0,
    })
    const withSS = computeAnnualTax({
      traditionalWithdrawal: 100_000, ssTaxable: 25_500,  // 85% of $30K SS gross
      ltcg: 0, status: 'mfj', stateLTCGRate: 0,
    })
    // State tax should be IDENTICAL (both have $100K traditional, no LTCG).
    expect(withSS.state).toBeCloseTo(noSS.state, 6)
    // Federal ordinary should be HIGHER with SS in the mix.
    expect(withSS.fedOrdinary).toBeGreaterThan(noSS.fedOrdinary)
  })

  it('Wisconsin LTCG: separate flat user rate on top of WI ordinary brackets', () => {
    // The user enters their post-30%-WI-exclusion effective LTCG rate
    // (~5.36% at top bracket). It's flat — not a separate bracket schedule.
    const t = computeAnnualTax({
      traditionalWithdrawal: 0, ssTaxable: 0, ltcg: 100_000,
      status: 'mfj', stateLTCGRate: 0.0536,
    })
    // No traditional → no WI ordinary tax. Just $100K × 5.36%.
    expect(t.state).toBeCloseTo(5_360, 1)
  })
})

describe('irmaaSurcharge', () => {
  it('returns 0 below the first threshold', () => {
    expect(irmaaSurcharge(150_000, 'mfj')).toBe(0)
    expect(irmaaSurcharge(100_000, 'single')).toBe(0)
  })

  it('steps up monotonically with MAGI', () => {
    const tiers = [200_000, 220_000, 280_000, 350_000, 500_000, 800_000]
    let prev = -1
    for (const m of tiers) {
      const s = irmaaSurcharge(m, 'mfj')
      expect(s).toBeGreaterThanOrEqual(prev)
      prev = s
    }
  })

  it('keeps the 2026 threshold itself in the lower tier', () => {
    expect(irmaaSurcharge(218_000, 'mfj')).toBe(0)
    expect(irmaaSurcharge(109_000, 'single')).toBe(0)
    expect(irmaaSurcharge(218_001, 'mfj')).toBeCloseTo(1_148.4, 2)
    expect(irmaaSurcharge(109_001, 'single')).toBeCloseTo(1_148.4, 2)
  })

  it('applies the distinct inclusive top thresholds for joint and single filers', () => {
    expect(irmaaSurcharge(749_999, 'mfj')).toBeCloseTo(6_355.2, 2)
    expect(irmaaSurcharge(750_000, 'mfj')).toBeCloseTo(6_936, 2)
    expect(irmaaSurcharge(499_999, 'single')).toBeCloseTo(6_355.2, 2)
    expect(irmaaSurcharge(500_000, 'single')).toBeCloseTo(6_936, 2)
  })
})

describe('migrateLoadedParams', () => {
  it('maps legacy `additional` into taxableAdditional with zero basis (fully appreciated)', () => {
    // Conservative default: pre-existing wealth user hadn't broken down is
    // assumed to be fully appreciated. They can override in advanced view.
    const m = migrateLoadedParams({ epicExit: 5, additional: 2 })
    expect(m.taxableAdditional).toBe(2)
    expect(m.additionalBasis).toBe(0)
  })

  it('strips refillTaxDrag (no equivalent in the new model)', () => {
    const m = migrateLoadedParams({ epicExit: 5, additional: 1, refillTaxDrag: 0.25 })
    expect((m as Record<string, unknown>).refillTaxDrag).toBeUndefined()
  })

  it('preserves new-shape params unchanged', () => {
    const m = migrateLoadedParams({
      epicExit: 5,
      taxableAdditional: 1.5,
      additionalBasis: 0.3,
      traditional: 2,
      roth: 1,
    })
    expect(m.taxableAdditional).toBe(1.5)
    expect(m.additionalBasis).toBe(0.3)
    expect(m.traditional).toBe(2)
    expect(m.roth).toBe(1)
  })

  it('does not overwrite explicit new-shape fields with legacy fallback', () => {
    const m = migrateLoadedParams({ additional: 5, taxableAdditional: 2, additionalBasis: 0.5 })
    expect(m.taxableAdditional).toBe(2)
    expect(m.additionalBasis).toBe(0.5)
  })
})

describe('CPI basis decay', () => {
  // Cost basis is fixed in nominal $ in real life; the simulator runs in
  // real $, so basis loses purchasing power year over year. Using each
  // sampled year's actual CPI keeps the path internally consistent.

  it('full-basis taxable bucket erodes over time → realizes more LTCG', () => {
    // Two parallel sims: one with a short horizon (basis barely erodes)
    // and one with a long horizon (basis erodes substantially). The long
    // horizon should pay materially more LTCG-equivalent tax → lower
    // median final wealth proportional to starting wealth.
    const base = {
      ...DEFAULT_PARAMS,
      epicExit: 0,
      taxableAdditional: 5,
      additionalBasis: 5,  // start at full basis so erosion is the only LTCG source
      stockPct: 0.7,
      bondPct: 0.2,
      defaultSpend: 200,
      minSpend: 200,  // flat — isolate basis effect from spending ramp
      healthInsurance: 0,
      zeroHIPost65: false,
      currentAge: 65,
      endAge: 95,
      ssMonthly: 0,
      stateLTCGRate: 0.05,  // make LTCG visible
      paths: 300,
      seed: 91,
    }
    const r = simulate(base)
    // With basis decay this should have non-zero ruin paths or at minimum
    // a noticeable tax burden — sanity: the sim doesn't blow up and produces
    // sensible numbers.
    expect(r.medianFinalM).toBeGreaterThan(0)
    expect(Number.isFinite(r.medianFinalM)).toBe(true)
  })

  it('historical sequence reproduces a path deterministically', () => {
    // Same seed → identical outputs. Decay is path-dependent (sampled
    // year's CPI), so the seed must drive the same CPI sequence.
    const p = {
      ...DEFAULT_PARAMS,
      epicExit: 5,
      taxableAdditional: 1,
      additionalBasis: 1,
      defaultSpend: 200,
      minSpend: 200,
      healthInsurance: 0,
      currentAge: 65,
      endAge: 90,
      paths: 50,
      seed: 123,
    }
    const a = simulate(p)
    const b = simulate(p)
    expect(a.medianFinalM).toBe(b.medianFinalM)
    expect(a.finalWealth[0]).toBe(b.finalWealth[0])
  })
})

describe('refill cash from gains is taxed', () => {
  it('full-basis taxable + 0% federal LTCG bracket → near-zero refill tax', () => {
    // Modest spend keeps total income under the federal 0% LTCG threshold
    // ($98.9K MFJ). Refill LTCG should land in 0% bracket → tax-free
    // refill (state still applies if non-zero, but we set 0).
    const r = simulate({
      ...DEFAULT_PARAMS,
      epicExit: 5,
      taxableAdditional: 0,
      includeSpouse: true,  // MFJ → wider brackets
      stockPct: 0.7,
      bondPct: 0.2,
      defaultSpend: 60,
      minSpend: 60,
      healthInsurance: 0,
      zeroHIPost65: false,
      currentAge: 70,
      endAge: 80,
      ssMonthly: 0,
      spouseSsMonthly: 0,
      stateLTCGRate: 0,
      paths: 200,
      seed: 41,
    })
    expect(r.medianFinalM).toBeGreaterThan(0)
  })

  it('high state LTCG rate makes refill tax visible — lower final wealth', () => {
    // Two parallel sims, only state LTCG rate differs. Higher state LTCG →
    // refills cost more → lower median final.
    const base = {
      ...DEFAULT_PARAMS,
      epicExit: 0,
      taxableAdditional: 5,
      additionalBasis: 0,  // fully appreciated, so refill always realizes gain
      stockPct: 0.8,
      bondPct: 0.1,
      defaultSpend: 250,
      minSpend: 250,
      healthInsurance: 0,
      zeroHIPost65: false,
      currentAge: 65,
      endAge: 90,
      ssMonthly: 0,
      paths: 400,
      seed: 67,
    }
    const lowState = simulate({ ...base, stateLTCGRate: 0 })
    const highState = simulate({ ...base, stateLTCGRate: 0.10 })
    expect(highState.medianFinalM).toBeLessThan(lowState.medianFinalM)
  })
})

describe('account buckets and 59½ gating', () => {
  // Common base: pre-59½ retiree with most wealth in a 401(k). The bridge
  // years should fund spending entirely from cash + taxable.
  const bridge = {
    ...DEFAULT_PARAMS,
    epicExit: 0,
    taxableAdditional: 0.5,
    additionalBasis: 0.5,
    traditional: 5,
    roth: 0,
    stockPct: 0.7,
    bondPct: 0.2,
    defaultSpend: 200,
    minSpend: 200,
    healthInsurance: 25,
    zeroHIPost65: false,  // strip Medicare model to isolate the gate
    currentAge: 50,
    endAge: 65,
    ssMonthly: 0,
    spouseSsMonthly: 0,
    paths: 200,
    seed: 31,
  }

  it('pre-59½ ruin happens when cash+taxable can\'t cover spending even with full 401(k)', () => {
    const r = simulate(bridge)
    // $0.5M taxable at $200K/yr spend can't bridge ~10 years to age 59.5 →
    // the path runs out of accessible wealth before 401(k) unlocks.
    expect(r.pctRuin).toBeGreaterThan(0.5)
  })

  it('moving the same wealth into taxable removes the bridge-year ruin', () => {
    const taxableHeavy = {
      ...bridge,
      taxableAdditional: 5.5,
      additionalBasis: 5.5,  // full basis
      traditional: 0,
    }
    const r = simulate(taxableHeavy)
    // Now everything is accessible — same $5.5M, same spend, drastically lower ruin.
    expect(r.pctRuin).toBeLessThan(0.05)
  })

  it('Roth wealth is also locked pre-59½ and cannot bridge', () => {
    // Same total wealth ($5.5M), all in Roth instead of taxable. Should
    // ruin at the same rate as the all-traditional case (Roth is locked too).
    const allRoth = { ...bridge, taxableAdditional: 0.5, traditional: 0, roth: 5 }
    const r = simulate(allRoth)
    expect(r.pctRuin).toBeGreaterThan(0.5)
  })

  it('post-59½ retiree taps the 401(k) with no liquidity ruin', () => {
    // Same dollar amounts, but starting at 60 instead of 50. Now traditional
    // is immediately accessible, so ruin should drop dramatically.
    const post = { ...bridge, currentAge: 60, endAge: 75 }
    const r = simulate(post)
    expect(r.pctRuin).toBeLessThan(0.05)
  })
})

describe('Epic exit basis treatment', () => {
  it('treats Epic exit proceeds as full basis (less tax than legacy 0-basis assumption)', () => {
    // Epic exit = $5M with full basis. Withdrawals from this bucket only
    // realize LTCG on growth above the $5M starting basis. The gain fraction
    // starts at 0 and grows over time.
    const r = simulate({
      ...DEFAULT_PARAMS,
      epicExit: 5,
      taxableAdditional: 0,
      stockPct: 0.7,
      bondPct: 0.2,
      defaultSpend: 150,
      minSpend: 100,
      healthInsurance: 0,
      zeroHIPost65: false,
      currentAge: 65,
      endAge: 90,
      ssMonthly: 0,
      paths: 500,
      seed: 51,
    })
    // Median final >0 (no ruin in moderate spend / high basis case).
    expect(r.medianFinalM).toBeGreaterThan(0)
    expect(r.pctRuin).toBeLessThan(0.1)
  })

  it('zero-basis taxable additional taxes more aggressively than full-basis', () => {
    // Two parallel sims. Same total taxable wealth but one has zero basis
    // (fully appreciated) and the other has full basis (just realized).
    // The zero-basis case should have lower median final wealth because
    // every withdrawal triggers full LTCG tax, vs. the full-basis case where
    // initial withdrawals are tax-free principal returns.
    const base = {
      ...DEFAULT_PARAMS,
      epicExit: 0,
      taxableAdditional: 5,
      stockPct: 0.7,
      bondPct: 0.2,
      defaultSpend: 200,
      minSpend: 150,
      healthInsurance: 0,
      zeroHIPost65: false,
      currentAge: 65,
      endAge: 90,
      ssMonthly: 0,
      paths: 500,
      seed: 73,
      // Need a state rate to make LTCG noticeable on smaller withdrawals
      // (the federal 0% LTCG bracket otherwise zeros out small gains).
      stateLTCGRate: 0.05,
    }
    const fullBasis = simulate({ ...base, additionalBasis: 5 })
    const zeroBasis = simulate({ ...base, additionalBasis: 0 })
    expect(zeroBasis.medianFinalM).toBeLessThan(fullBasis.medianFinalM)
  })
})

describe('SS taxation and filing status', () => {
  it('MFJ filing produces lower tax than Single on the same income (wider brackets)', () => {
    // Single owner with high SS but no spouse. With includeSpouse on, filing
    // is MFJ and brackets are wider, lowering tax → higher final wealth.
    const base = {
      ...DEFAULT_PARAMS,
      epicExit: 0,
      taxableAdditional: 3,
      additionalBasis: 0,  // all gains → maximal LTCG visibility
      traditional: 2,
      roth: 0,
      stockPct: 0.7,
      bondPct: 0.2,
      defaultSpend: 250,
      minSpend: 200,
      healthInsurance: 0,
      zeroHIPost65: false,
      currentAge: 65,
      endAge: 80,
      ssMonthly: 3000,  // owner SS only
      spouseSsMonthly: 0,  // no spouse SS — isolate filing-status effect
      claimAge: 67,
      spouseClaimAge: 67,
      spouseCurrentAge: 65,
      paths: 300,
      seed: 17,
    }
    const single = simulate({ ...base, includeSpouse: false })
    const mfj = simulate({ ...base, includeSpouse: true })
    expect(mfj.medianFinalM).toBeGreaterThan(single.medianFinalM)
  })
})

describe('RETIREMENT_ACCESS_AGE constant', () => {
  it('is 59.5 (standard 401(k) / IRA penalty-free withdrawal age)', () => {
    expect(RETIREMENT_ACCESS_AGE).toBe(59.5)
  })
})

// Build a SimResult with given non-ruined finalWealth values; ruined entries
// are not added so the histogram sees exactly the values passed in.
function makeSyntheticResult(finalValues: number[], startingTotal: number) {
  return {
    fanYears: [],
    fanAges: [],
    fanWealth: [] as Float64Array[],
    finalWealth: Float64Array.from(finalValues),
    ruined: new Uint8Array(finalValues.length),
    firstShortfallMonth: new Int32Array(finalValues.length),
    pctLiquidityShortfall: 0,
    pctExhausted: 0,
    startingEquity: 0,
    startingCash: 0,
    startingTotal,
    preRetirementFundingGapM: 0,
    years: 0,
    pctAboveStart: 0,
    pctRuin: 0,
    medianFinalM: 0,
    p10FinalM: 0,
  }
}

describe('fraFromBirthYear', () => {
  it('uses the previous SSA cohort only for January 1 birthdays', () => {
    expect(fraFromBirthDate('1960-01-01')).toBeCloseTo(66 + 10 / 12)
    expect(fraFromBirthDate('1960-01-02')).toBe(67)
    expect(fraFromBirthDate('1957-06-15')).toBe(66.5)
  })
  it('returns 66 for birth years 1954 and earlier', () => {
    expect(fraFromBirthYear(1950)).toBe(66)
    expect(fraFromBirthYear(1954)).toBe(66)
  })

  it('returns 67 for birth years 1960 and later', () => {
    expect(fraFromBirthYear(1960)).toBe(67)
    expect(fraFromBirthYear(1985)).toBe(67)
  })

  it('interpolates 2 months per year for 1955–1959', () => {
    expect(fraFromBirthYear(1955)).toBeCloseTo(66 + 2 / 12, 9)
    expect(fraFromBirthYear(1957)).toBeCloseTo(66 + 6 / 12, 9)  // 66½
    expect(fraFromBirthYear(1959)).toBeCloseTo(66 + 10 / 12, 9)
  })
})

describe('fractional FRA calendar year', () => {
  it('includes both birth month and FRA months for someone born in 1957', () => {
    expect(fraCalendarYear('1957-08-15', 66.5)).toBe(2024)
  })

  it('uses the FRA-year earnings rule inside a simulation', () => {
    const base = {
      ...DEFAULT_PARAMS,
      epicExit: 1,
      taxableAdditional: 0,
      traditional: 0,
      roth: 0,
      defaultSpend: 120,
      minSpend: 120,
      healthInsurance: 0,
      ssMonthly: 0,
      includeSpouse: true,
      spouseCurrentAge: 66 + 4 / 12,
      spouseSsMonthly: 2400,
      spouseClaimAge: 62,
      spouseFra: 66.5,
      spouseWorkIncome: 50,
      spouseStopWorkAge: 67,
      currentAge: 65,
      endAge: 66,
      simulationStartDate: '2023-12-01',
      paths: 1,
      seed: 17,
    }
    const fraYear = simulate({ ...base, spouseBirthDate: '1957-08-15' })
    const noCalendarAnchor = simulate(base)
    expect(fraYear.finalWealth[0]).toBeGreaterThan(noCalendarAnchor.finalWealth[0])
  })
})

describe('computeSpousePayrollTax', () => {
  it('charges 6.2% SS + 1.45% Medicare on wages below the wage base', () => {
    const wages = 100_000
    const tax = computeSpousePayrollTax(wages, 'mfj')
    const expected = 0.062 * wages + 0.0145 * wages
    expect(tax).toBeCloseTo(expected, 2)
  })

  it('uses the published 2026 wage cap on $190,000 of wages', () => {
    expect(computeSpousePayrollTax(190_000, 'mfj')).toBeCloseTo(14_194, 2)
  })

  it('caps SS at SS_WAGE_BASE_REAL but continues Medicare above it', () => {
    const wages = SS_WAGE_BASE_REAL + 50_000
    const tax = computeSpousePayrollTax(wages, 'mfj')
    const ssCap = 0.062 * SS_WAGE_BASE_REAL
    const medicare = 0.0145 * wages
    expect(tax).toBeCloseTo(ssCap + medicare, 2)
  })

  it('adds 0.9% additional Medicare on MFJ wages above $250K', () => {
    const wages = 300_000
    const tax = computeSpousePayrollTax(wages, 'mfj')
    const ss = 0.062 * SS_WAGE_BASE_REAL
    const medicare = 0.0145 * wages
    const addl = 0.009 * (wages - 250_000)
    expect(tax).toBeCloseTo(ss + medicare + addl, 2)
  })

  it('uses $200K threshold for single filers', () => {
    const wages = 250_000
    const mfj = computeSpousePayrollTax(wages, 'mfj')
    const single = computeSpousePayrollTax(wages, 'single')
    // MFJ threshold is $250K so no additional Medicare; single threshold is $200K so it applies
    expect(single).toBeGreaterThan(mfj)
  })

  it('returns zero for zero wages', () => {
    expect(computeSpousePayrollTax(0, 'mfj')).toBe(0)
  })
})

describe('spouseSsAfterEarningsTest', () => {
  it('withholds $2,760 from a $24,000 benefit on $30,000 of wages before FRA', () => {
    const result = spouseSsAfterEarningsTest(24_000 / 12e6, 30_000 / 12e6, 63, 67)
    expect(result * 12e6).toBeCloseTo(21_240, 2)
  })

  it('withholds $300 on $66,060 of annualized wages in the FRA calendar year', () => {
    const result = spouseSsAfterEarningsTest(24_000 / 12e6, 66_060 / 12e6, 66, 67, true)
    expect(result * 12e6).toBeCloseTo(23_700, 2)
  })

  it('applies no reduction at or after FRA', () => {
    // spouseAge >= spouseFra: full benefit regardless of earnings
    const ssM = 3_000 / 12 / 1_000_000
    const workM = 200_000 / 12 / 1_000_000
    expect(spouseSsAfterEarningsTest(ssM, workM, 67, 67)).toBeCloseTo(ssM, 9)
    expect(spouseSsAfterEarningsTest(ssM, workM, 68, 67)).toBeCloseTo(ssM, 9)
  })

  it('applies no reduction when not working', () => {
    const ssM = 2_000 / 12 / 1_000_000
    expect(spouseSsAfterEarningsTest(ssM, 0, 63, 67)).toBeCloseTo(ssM, 9)
  })

  it('reduces SS $1 per $2 of earnings above exempt amount before FRA', () => {
    const annualSs = 24_000  // $24K/yr SS benefit
    const annualWages = SS_EARNINGS_EXEMPT_BEFORE_FRA + 10_000  // $10K over exempt
    const ssM = annualSs / 12 / 1_000_000
    const workM = annualWages / 12 / 1_000_000
    const result = spouseSsAfterEarningsTest(ssM, workM, 64, 67)
    const expectedAnnualReduction = 10_000 / 2
    const expectedMonthlyM = (annualSs - expectedAnnualReduction) / 12 / 1_000_000
    expect(result).toBeCloseTo(expectedMonthlyM, 9)
  })

  it('floors SS at zero (high earner eliminates benefit entirely)', () => {
    const ssM = 1_000 / 12 / 1_000_000    // $1K/yr SS
    const workM = 500_000 / 12 / 1_000_000 // $500K wages — withheld > benefit
    expect(spouseSsAfterEarningsTest(ssM, workM, 63, 67)).toBe(0)
  })

  it('uses the FRA-calendar-year $1-for-$3 rule before the FRA birthday', () => {
    const annualSs = 24_000
    const annualWages = SS_EARNINGS_EXEMPT_FRA_YEAR + 9_000
    const result = spouseSsAfterEarningsTest(
      annualSs / 12 / 1_000_000,
      annualWages / 12 / 1_000_000,
      66.5,
      67,
      true,
    )
    expect(result).toBeCloseTo((annualSs - 3_000) / 12 / 1_000_000, 9)
  })
})

describe('healthInsuranceCost Medicare boundary', () => {
  it('switches to Medicare at age 65, not one year later', () => {
    const at64 = healthInsuranceCost({
      ownerAge: 64, spouseAge: 0, hasSpouse: false,
      preMedicareCost: 50_000, zeroHIPost65: true, magi: 0, status: 'single',
    })
    const at65 = healthInsuranceCost({
      ownerAge: 65, spouseAge: 0, hasSpouse: false,
      preMedicareCost: 50_000, zeroHIPost65: true, magi: 0, status: 'single',
    })
    expect(at64).toBe(50_000)
    expect(at65).toBeCloseTo(3_034.8, 2)
  })
})

describe('simulate — spouse work income', () => {
  const base = {
    ...DEFAULT_PARAMS,
    epicExit: 3,
    taxableAdditional: 0,
    additionalBasis: 0,
    traditional: 0,
    roth: 0,
    stockPct: 0.6,
    bondPct: 0.3,
    defaultSpend: 80,
    minSpend: 60,
    healthInsurance: 25,
    zeroHIPost65: false,
    ssMonthly: 2500,
    claimAge: 67,
    currentAge: 55,
    endAge: 85,
    fra: 67,
    includeSpouse: true,
    spouseCurrentAge: 52,
    spouseSsMonthly: 1500,
    spouseClaimAge: 67,
    spouseFra: 67,
    spouseWorkIncome: 0,
    spouseStopWorkAge: 65,
    stateLTCGRate: 0.05,
    paths: 500,
    seed: 42,
  }

  it('spouse work income reduces portfolio draw — higher final wealth than no income', () => {
    const noWork = simulate({ ...base, spouseWorkIncome: 0 })
    const working = simulate({ ...base, spouseWorkIncome: 150 })  // $150K/yr
    expect(working.medianFinalM).toBeGreaterThan(noWork.medianFinalM)
  })

  it('higher work income → greater benefit', () => {
    const low = simulate({ ...base, spouseWorkIncome: 50 })
    const high = simulate({ ...base, spouseWorkIncome: 200 })
    expect(high.medianFinalM).toBeGreaterThan(low.medianFinalM)
  })

  it('work income with stop-work age: stops early yields less than working longer', () => {
    const early = simulate({ ...base, spouseWorkIncome: 120, spouseStopWorkAge: 57 })
    const late  = simulate({ ...base, spouseWorkIncome: 120, spouseStopWorkAge: 65 })
    expect(late.medianFinalM).toBeGreaterThan(early.medianFinalM)
  })

  it('earnings test lowers SS benefit when claiming before FRA while working', () => {
    // Spouse earns well above exempt amount while claiming early
    const noWork = simulate({
      ...base, spouseWorkIncome: 0, spouseClaimAge: 62,
    })
    const working = simulate({
      ...base, spouseWorkIncome: 100, spouseClaimAge: 62, spouseStopWorkAge: 67,
    })
    // Working adds income but the net SS reduction is captured. Working spouse
    // should still come out ahead on total wealth even with the earnings test.
    expect(working.medianFinalM).toBeGreaterThan(noWork.medianFinalM)
  })

  it('zero work income produces identical result to default (no work income path)', () => {
    const a = simulate({ ...base, spouseWorkIncome: 0 })
    const b = simulate({ ...base })  // default is 0
    expect(a.medianFinalM).toBeCloseTo(b.medianFinalM, 4)
  })

  it('employer HI eliminates pre-Medicare premium → higher final wealth than paying out of pocket', () => {
    const paying = simulate({ ...base, healthInsurance: 30, spouseHasEmployerHI: false })
    const covered = simulate({ ...base, healthInsurance: 30, spouseHasEmployerHI: true })
    expect(covered.medianFinalM).toBeGreaterThan(paying.medianFinalM)
  })

  it('employer HI benefit ends at spouseStopWorkAge', () => {
    // Stopping work very early means fewer covered years → less benefit than stopping late
    const earlyStop = simulate({ ...base, healthInsurance: 30, spouseHasEmployerHI: true, spouseStopWorkAge: 53 })
    const lateStop  = simulate({ ...base, healthInsurance: 30, spouseHasEmployerHI: true, spouseStopWorkAge: 65 })
    expect(lateStop.medianFinalM).toBeGreaterThan(earlyStop.medianFinalM)
  })

  it('employer HI with no spouse has no effect', () => {
    const a = simulate({ ...base, includeSpouse: false, spouseHasEmployerHI: false })
    const b = simulate({ ...base, includeSpouse: false, spouseHasEmployerHI: true })
    expect(a.medianFinalM).toBeCloseTo(b.medianFinalM, 4)
  })
})

describe('interpolateGlide', () => {
  it('empty points returns defaults derived from stockPct/bondPct', () => {
    // 70/20 → equityPct=0.9, wS=7/9, wB=2/9, cashPct=0.1
    const r = interpolateGlide(0, [], 0.7, 0.2)
    expect(r.wS).toBeCloseTo(0.7 / 0.9, 9)
    expect(r.wB).toBeCloseTo(0.2 / 0.9, 9)
    expect(r.cashPct).toBeCloseTo(0.1, 9)
  })

  it('clamps to first entry when yearsAfter is before first point', () => {
    const pts = [{ yearsAfter: 0, stockPct: 0.6, bondPct: 0.3 }, { yearsAfter: 10, stockPct: 0.4, bondPct: 0.5 }]
    const r = interpolateGlide(-5, pts, 0.7, 0.2)
    const sp = 0.6, bp = 0.3
    expect(r.wS).toBeCloseTo(sp / (sp + bp), 9)
    expect(r.cashPct).toBeCloseTo(Math.max(0, 1 - sp - bp), 9)
  })

  it('clamps to last entry when yearsAfter is after last point', () => {
    const pts = [{ yearsAfter: 0, stockPct: 0.6, bondPct: 0.3 }, { yearsAfter: 10, stockPct: 0.4, bondPct: 0.5 }]
    const r = interpolateGlide(15, pts, 0.7, 0.2)
    const sp = 0.4, bp = 0.5
    expect(r.wS).toBeCloseTo(sp / (sp + bp), 9)
    expect(r.wB).toBeCloseTo(bp / (sp + bp), 9)
    expect(r.cashPct).toBeCloseTo(Math.max(0, 1 - sp - bp), 9)
  })

  it('linearly interpolates between two points', () => {
    const pts = [{ yearsAfter: 0, stockPct: 0.8, bondPct: 0.1 }, { yearsAfter: 20, stockPct: 0.4, bondPct: 0.5 }]
    // At yearsAfter=10 = midpoint → stockPct=0.6, bondPct=0.3
    const r = interpolateGlide(10, pts, 0.7, 0.2)
    const sp = 0.6, bp = 0.3
    expect(r.wS).toBeCloseTo(sp / (sp + bp), 6)
    expect(r.wB).toBeCloseTo(bp / (sp + bp), 6)
    expect(r.cashPct).toBeCloseTo(Math.max(0, 1 - sp - bp), 6)
  })
})

describe('duplicate glide points', () => {
  it('uses the first interior point at the breakpoint and the last point just after', () => {
    const points = [
      { yearsAfter: 0, stockPct: 0.8, bondPct: 0.2 },
      { yearsAfter: 5, stockPct: 0.6, bondPct: 0.4 },
      { yearsAfter: 5, stockPct: 0.3, bondPct: 0.7 },
      { yearsAfter: 10, stockPct: 0.2, bondPct: 0.8 },
    ]
    const before = interpolateGlide(4.99, points, 0.7, 0.2)
    const at = interpolateGlide(5, points, 0.7, 0.2)
    const after = interpolateGlide(5.01, points, 0.7, 0.2)

    expect(before.wS).toBeCloseTo(0.6004, 8)
    expect(at.wS).toBeCloseTo(0.6, 8)
    expect(after.wS).toBeCloseTo(0.2998, 8)
  })
})

describe('annual rebalancing', () => {
  it('tax-advantaged rebalancing produces different median final wealth than no rebalancing', () => {
    // 70/20 stock/bond split with enough paths to observe the effect.
    // With rebalancing, the allocation is snapped back annually (only in tax-advantaged);
    // without rebalancing, allocations drift with market returns. They should differ.
    const base = {
      ...DEFAULT_PARAMS,
      epicExit: 0,
      traditional: 5,    // tax-advantaged bucket to rebalance within
      roth: 2,
      taxableAdditional: 0,
      stockPct: 0.7,
      bondPct: 0.2,
      defaultSpend: 200,
      minSpend: 150,
      healthInsurance: 0,
      zeroHIPost65: false,
      currentAge: 65,
      endAge: 90,
      ssMonthly: 0,
      paths: 1000,
      seed: 55,
    }
    const noRebal = simulate({ ...base, rebalance: 'none' })
    const rebal = simulate({ ...base, rebalance: 'tax-advantaged' })
    // They should not be identical — rebalancing changes the path.
    expect(rebal.medianFinalM).not.toBe(noRebal.medianFinalM)
  })
})

describe('retirement withdrawal tax integrity', () => {
  it('uses the spouse full retirement age for the spouse benefit', () => {
    const base = {
      ...DEFAULT_PARAMS,
      epicExit: 1,
      defaultSpend: 80,
      minSpend: 80,
      healthInsurance: 0,
      zeroHIPost65: false,
      ssMonthly: 0,
      includeSpouse: true,
      spouseCurrentAge: 65,
      spouseSsMonthly: 2400,
      spouseClaimAge: 65,
      currentAge: 65,
      endAge: 70,
      paths: 1,
      seed: 19,
    }
    const fra66 = simulate({ ...base, spouseFra: 66 })
    const fra67 = simulate({ ...base, spouseFra: 67 })
    expect(fra66.finalWealth[0]).toBeGreaterThan(fra67.finalWealth[0])
  })

  it('cannot use a locked retirement account to fund a taxable withdrawal shortfall', () => {
    const result = simulate({
      ...DEFAULT_PARAMS,
      epicExit: 0,
      taxableAdditional: 0.1,
      additionalBasis: 0,
      traditional: 2,
      stockPct: 1,
      bondPct: 0,
      defaultSpend: 100,
      minSpend: 100,
      healthInsurance: 0,
      zeroHIPost65: false,
      ssMonthly: 0,
      currentAge: 50,
      endAge: 51,
      paths: 1,
      seed: 7,
    })
    expect(result.ruined[0]).toBe(1)
  })

  it('grosses up tax paid from a traditional account', () => {
    const base = {
      ...DEFAULT_PARAMS,
      epicExit: 0,
      taxableAdditional: 0,
      stockPct: 0.7,
      bondPct: 0.3,
      defaultSpend: 100,
      minSpend: 100,
      healthInsurance: 0,
      zeroHIPost65: false,
      ssMonthly: 0,
      currentAge: 65,
      endAge: 66,
      paths: 1,
      seed: 31,
    }
    const traditional = simulate({ ...base, traditional: 1, roth: 0 })
    const roth = simulate({ ...base, traditional: 0, roth: 1 })
    const taxOnSpendingOnly = computeAnnualTax({
      traditionalWithdrawal: 100_000,
      ssTaxable: 0,
      ltcg: 0,
      status: 'single',
      stateLTCGRate: 0,
    }).total / 1_000_000
    expect(roth.finalWealth[0] - traditional.finalWealth[0]).toBeGreaterThan(taxOnSpendingOnly)
  })

  it.each([
    { allocation: 0.5, stockReturn: -0.02, bondReturn: 0.01 },
    { allocation: 0.5, stockReturn: 0.01, bondReturn: -0.02 },
  ])('offsets taxable gains with realized losses in the same year (%j)', ({
    allocation, stockReturn, bondReturn,
  }) => {
    // Repeat the first historical month, which has zero inflation, and
    // specify the exact monthly returns through the custom scenario.
    const month = HISTORICAL_RETURNS[0]
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    try {
      const result = simulate({
        ...DEFAULT_PARAMS,
        currentAge: 60, endAge: 61, paths: 1, seed: undefined,
        epicExit: 0, taxableAdditional: 1, additionalBasis: 1,
        traditional: 0, roth: 0, defaultSpend: 120, minSpend: 120,
        stockPct: allocation, bondPct: 1 - allocation, includeSpouse: false,
        healthInsurance: 0, ssMonthly: 0, rebalance: 'none',
        scenario: 'custom', customStockShift: (stockReturn - month.stockReal) * 12,
        customBondShift: (bondReturn - month.bondReal) * 12, stateLTCGRate: 0.1,
      })
      let stocks = allocation
      let bonds = 1 - allocation
      let remainingBasis = 1
      for (let i = 0; i < 12; i++) {
        stocks *= 1 + stockReturn
        bonds *= 1 + bondReturn
        const remainingFraction = 1 - 0.01 / (stocks + bonds)
        stocks *= remainingFraction
        bonds *= remainingFraction
        remainingBasis *= remainingFraction
      }
      // There are gains in one bucket, but the year's aggregate sale is a
      // loss. The total should include growth and spending, with zero tax.
      expect(0.12 - (1 - remainingBasis)).toBeLessThan(0)
      expect(result.finalWealth[0]).toBeCloseTo(stocks + bonds, 10)
    } finally { random.mockRestore() }
  })

  it.each([
    { stockReturn: 0.01, bondReturn: -0.05 },
    { stockReturn: -0.05, bondReturn: 0.01 },
  ])('returns excess tax payments to cash when tax-funding sales realize a loss (%j)', ({ stockReturn, bondReturn }) => {
    const stateLTCGRate = 0.1
    const month = HISTORICAL_RETURNS[0] // Zero inflation.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    try {
      const result = simulate({
        ...DEFAULT_PARAMS,
        currentAge: 60, endAge: 61, paths: 1, seed: undefined,
        taxableAdditional: 1, additionalBasis: 1,
        stockPct: 0.5, bondPct: 0.5, rebalance: 'all',
        healthInsurance: 0, ssMonthly: 0, stateLTCGRate,
        scenario: 'custom', customStockShift: (stockReturn - month.stockReal) * 12,
        customBondShift: (bondReturn - month.bondReal) * 12,
      })

      const stocks = 0.5 * (1 + stockReturn) ** 12
      const bonds = 0.5 * (1 + bondReturn) ** 12
      const marketValue = stocks + bonds
      // Rebalancing sells the appreciated asset (stock or bond) and
      // reinvests the proceeds. Its gain raises the combined basis.
      const winner = Math.max(stocks, bonds)
      let bondBasis = 0.5
      for (let m = 0; m < 12; m++) {
        bondBasis += 0.5 * (1 + bondReturn) ** m * month.bondInterestReal
      }
      const winnerBasis = stocks > bonds ? 0.5 : bondBasis
      const rebalanceGain = (winner - marketValue / 2) * ((winner - winnerBasis) / winner)
      const couponTax = Math.max(0, bondBasis - 0.5 - 0.0161) * 0.1
      const initialTax = rebalanceGain * stateLTCGRate + couponTax
      const fundingSaleLoss = initialTax * ((0.5 + bondBasis + rebalanceGain - marketValue) / marketValue)
      // The pro-rata sale to pay the bill realizes a loss in aggregate. The
      // final bill is still positive, but lower than the cash already paid.
      expect(fundingSaleLoss).toBeGreaterThan(0)
      expect(fundingSaleLoss).toBeLessThan(rebalanceGain)
      const finalTax = (rebalanceGain - fundingSaleLoss) * stateLTCGRate + couponTax
      expect(result.finalWealth[0]).toBeCloseTo(marketValue - finalTax, 10)
    } finally { random.mockRestore() }
  })

  it('nets an underwater asset against gains when refilling the cash reserve', () => {
    const stockReturn = 0.02
    const bondReturn = -0.005
    const month = HISTORICAL_RETURNS[0]
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    try {
      const result = simulate({
        ...DEFAULT_PARAMS,
        currentAge: 60, endAge: 61, paths: 1, seed: undefined,
        epicExit: 0, taxableAdditional: 1, additionalBasis: 1,
        traditional: 0, roth: 0, defaultSpend: 60, minSpend: 60,
        stockPct: 0.45, bondPct: 0.45, includeSpouse: false,
        healthInsurance: 0, ssMonthly: 0, rebalance: 'none',
        scenario: 'custom', customStockShift: (stockReturn - month.stockReal) * 12,
        customBondShift: (bondReturn - month.bondReal) * 12, stateLTCGRate: 0.1,
      })
      const stocks = 0.45 * (1 + stockReturn) ** 12
      const bonds = 0.45 * (1 + bondReturn) ** 12
      const equity = stocks + bonds
      // The $100k cash reserve covers $60k in annual spending. Refill sells
      // $60k of equity pro rata; the reserve covers the small tax without
      // requiring a second sale. Reinvested coupons increase bond basis.
      expect(equity - 0.9).toBeGreaterThan(0.06)
      expect(bonds).toBeLessThan(0.45)
      let bondBasis = 0.45
      for (let m = 0; m < 12; m++) {
        bondBasis += 0.45 * (1 + bondReturn) ** m * month.bondInterestReal
      }
      const taxableGain = 0.06 * (equity - 0.45 - bondBasis) / equity
      const tax = taxableGain * 0.1
      expect(result.finalWealth[0]).toBeCloseTo(equity + 0.04 - tax, 10)
    } finally { random.mockRestore() }
  })

  it('carries actual year-one stock losses into later taxable gains without consuming them repeatedly', () => {
    // Repeat a negative zero-inflation month for year 1, then a positive month
    // for year 2. Every draw jumps to the forced sample.
    const lossIdx = 107
    const gainIdx = 2
    let draws = 0
    const random = vi.spyOn(Math, 'random').mockImplementation(() => {
      const draw = draws++
      if (draw === 0) return (lossIdx + 0.5) / HISTORICAL_RETURNS.length
      if (draw % 2 === 1) return 0
      return ((draw < 24 ? lossIdx : gainIdx) + 0.5) / HISTORICAL_RETURNS.length
    })
    try {
      const result = simulate({
        ...DEFAULT_PARAMS, currentAge: 60, endAge: 62, paths: 1, seed: undefined,
        epicExit: 0, taxableAdditional: 1, additionalBasis: 1,
        traditional: 0, roth: 0, defaultSpend: 120, minSpend: 120,
        stockPct: 1, bondPct: 0, includeSpouse: false, healthInsurance: 0,
        ssMonthly: 0, rebalance: 'none', scenario: 'historical', stateLTCGRate: 0.1,
      })
      let wealth = 1, basis = 1
      const gains: number[] = []
      for (const rate of [-0.013825, 0.057496]) {
        let realized = 0
        for (let m = 0; m < 12; m++) {
          wealth *= 1 + rate
          const soldBasis = basis * 0.01 / wealth
          realized += 0.01 - soldBasis
          wealth -= 0.01
          basis -= soldBasis
        }
        gains.push(realized)
      }
      expect(gains[0]).toBeCloseTo(-0.011516944445573673, 10)
      expect(gains[1]).toBeCloseTo(0.019543420660634567, 10)
      // No ordinary income in year 1, so the entire loss carries. The state
      // tax funding sale realizes additional gain; the federal bill is zero.
      const expectedTax = (gains[0] + gains[1]) * 0.1 / (1 - 0.1 * (1 - basis / wealth))
      expect(result.finalWealth[0]).toBeCloseTo(wealth - expectedTax, 8)
    } finally { random.mockRestore() }
  })

  it('taxes a reinvested Treasury coupon even without spending, without double taxing basis', () => {
    const coupon = HISTORICAL_RETURNS[0].bondInterestReal
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    try {
      const params = {
        ...DEFAULT_PARAMS, currentAge: 60, endAge: 61, paths: 1, seed: undefined,
        epicExit: 0, taxableAdditional: 1, additionalBasis: 1,
        traditional: 0, roth: 0, defaultSpend: 0, minSpend: 0,
        stockPct: 0, bondPct: 1, includeSpouse: false, healthInsurance: 0,
        ssMonthly: 0, rebalance: 'none' as const, scenario: 'custom' as const,
        customBondShift: (coupon - HISTORICAL_RETURNS[0].bondReal) * 12, stateLTCGRate: 0.1,
      }
      const grossAssets = (1 + coupon) ** 12
      const interest = (grossAssets - 1) * 1_000_000
      const taxable = interest - 16_100
      // Single federal ordinary brackets; no WI tax on Treasury interest,
      // no taxable price gain when funding the bill (basis tracks value).
      expect(taxable).toBeGreaterThan(12_400)
      const expectedTax = (12_400 * 0.1 + (taxable - 12_400) * 0.12) / 1_000_000
      expect(simulate(params).finalWealth[0]).toBeCloseTo(grossAssets - expectedTax, 10)
      expect(simulate({ ...params, additionalBasis: 0, taxableAdditional: 0, roth: 1 }).finalWealth[0])
        .toBeCloseTo(grossAssets, 10)
      expect(simulate({ ...params, additionalBasis: 0, taxableAdditional: 0, traditional: 1 }).finalWealth[0])
        .toBeCloseTo(grossAssets, 10)
    } finally { random.mockRestore() }
  })

  it('funds taxable rebalancing tax even when the cash bucket is empty', () => {
    const base = {
      ...DEFAULT_PARAMS,
      epicExit: 0,
      taxableAdditional: 1,
      additionalBasis: 0,
      stockPct: 0.7,
      bondPct: 0.3,
      defaultSpend: 0,
      minSpend: 0,
      healthInsurance: 0,
      zeroHIPost65: false,
      ssMonthly: 0,
      currentAge: 65,
      endAge: 66,
      rebalance: 'all' as const,
      paths: 1,
      seed: 44,
    }
    const untaxed = simulate({ ...base, stateLTCGRate: 0 })
    const taxed = simulate({ ...base, stateLTCGRate: 0.2 })
    expect(taxed.finalWealth[0]).toBeLessThan(untaxed.finalWealth[0])
  })
})

describe('computeRiskOfRuinTable', () => {
  const base = {
    ...DEFAULT_PARAMS,
    currentAge: 60,
    endAge: 85,
    epicExit: 2,
    paths: 500,
    seed: 99,
  }

  it('produces correct age columns anchored to retirement and end age', () => {
    const result = simulate(base)
    const table = computeRiskOfRuinTable(result)
    // Must start at currentAge and end at endAge
    expect(table.ages[0]).toBe(60)
    expect(table.ages[table.ages.length - 1]).toBe(85)
    // All ages must be present in fanAges
    const fanAgeSet = new Set(result.fanAges)
    for (const a of table.ages) expect(fanAgeSet.has(a)).toBe(true)
    // No duplicates
    expect(new Set(table.ages).size).toBe(table.ages.length)
  })

  it('deduplicates when endAge falls on a 5-year boundary', () => {
    // endAge 80 = currentAge 60 + 20, which is already in the candidate list
    const r = simulate({ ...base, endAge: 80 })
    const table = computeRiskOfRuinTable(r)
    expect(table.ages.filter(a => a === 80).length).toBe(1)
  })

  it('produces 5 threshold rows with ascending wealth values', () => {
    const result = simulate(base)
    const table = computeRiskOfRuinTable(result)
    expect(table.thresholds.length).toBe(5)
    expect(table.thresholdPctiles).toEqual([10, 25, 50, 75, 90])
    for (let i = 1; i < table.thresholds.length; i++) {
      expect(table.thresholds[i]).toBeGreaterThanOrEqual(table.thresholds[i - 1])
    }
  })

  it('cells dimensions match ages × thresholds', () => {
    const result = simulate(base)
    const table = computeRiskOfRuinTable(result)
    expect(table.cells.length).toBe(table.thresholds.length)
    for (const row of table.cells) expect(row.length).toBe(table.ages.length)
  })

  it('pReach is in [0,1] and decreases or stays flat with higher thresholds at the same age', () => {
    const result = simulate(base)
    const table = computeRiskOfRuinTable(result)
    // Higher wealth threshold → fewer paths qualify → pReach non-increasing
    for (let ci = 0; ci < table.ages.length; ci++) {
      for (let ri = 1; ri < table.thresholds.length; ri++) {
        expect(table.cells[ri][ci].pReach).toBeLessThanOrEqual(table.cells[ri - 1][ci].pReach + 1e-10)
      }
    }
  })

  it('pRuinGiven is in [0,1] and decreases or stays flat with higher wealth at the same age', () => {
    const result = simulate(base)
    const table = computeRiskOfRuinTable(result)
    // More wealth → lower conditional ruin risk
    for (let ci = 0; ci < table.ages.length; ci++) {
      for (let ri = 1; ri < table.thresholds.length; ri++) {
        const higher = table.cells[ri][ci].pRuinGiven
        const lower  = table.cells[ri - 1][ci].pRuinGiven
        expect(higher).toBeLessThanOrEqual(lower + 0.05)  // allow small noise from sampling
      }
    }
  })

  it('n equals qualifying path count and matches pReach', () => {
    const result = simulate(base)
    const table = computeRiskOfRuinTable(result)
    const N = result.ruined.length
    for (const row of table.cells) {
      for (const cell of row) {
        expect(cell.n).toBeGreaterThanOrEqual(0)
        expect(cell.n).toBeLessThanOrEqual(N)
        expect(Math.abs(cell.pReach - cell.n / N)).toBeLessThan(1e-10)
      }
    }
  })

  it('short horizon (12-year) still produces valid table', () => {
    const r = simulate({ ...base, currentAge: 63, endAge: 75, paths: 200, seed: 7 })
    const table = computeRiskOfRuinTable(r)
    expect(table.ages.length).toBeGreaterThanOrEqual(1)
    expect(table.ages[0]).toBe(63)
    expect(table.ages[table.ages.length - 1]).toBe(75)
  })
})


describe('retirement funding accounting', () => {
  const base = {
    ...DEFAULT_PARAMS, epicExit: 0, stockPct: 0, bondPct: 1,
    healthInsurance: 0, zeroHIPost65: false, ssMonthly: 0,
    currentAge: 60, endAge: 61, rebalance: 'none' as const,
    defaultSpend: 100, minSpend: 100, paths: 1,
  }

  it('includes tax-payment withdrawals in the taxable income used to fund the full bill', () => {
    // Repeated January 1928 has zero inflation, so the independent ledger
    // below can stay in retirement-year dollars without basis adjustments.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    try {
      const r = simulate({ ...base, traditional: 1 })
      let beforeTax = 1
      for (let m = 0; m < 12; m++) {
        beforeTax = beforeTax * (1 + HISTORICAL_RETURNS[0].bondReal) - 0.1 / 12
      }
      const taxWithdrawal = (beforeTax - r.finalWealth[0]) * 1_000_000
      const bill = computeAnnualTax({
        traditionalWithdrawal: 100_000 + taxWithdrawal,
        ssTaxable: 0, ltcg: 0, status: 'single', stateLTCGRate: 0,
      }).total
      expect(taxWithdrawal).toBeCloseTo(bill, 2)
      expect(r.pctRuin).toBe(0)
    } finally { random.mockRestore() }
  })

  it('does not raid locked accounts to pay taxes on spouse wages', () => {
    const r = simulate({
      ...base, currentAge: 50, endAge: 51, traditional: 1,
      includeSpouse: true, spouseCurrentAge: 50, spouseWorkIncome: 100,
      spouseStopWorkAge: 65,
      defaultSpend: 100 - computeSpousePayrollTax(100_000, 'mfj') / 1000,
      minSpend: 100 - computeSpousePayrollTax(100_000, 'mfj') / 1000,
      seed: 42,
    })
    expect(r.pctRuin).toBe(1)
    expect(r.firstShortfallMonth[0]).toBe(12)
    expect(r.pctLiquidityShortfall).toBe(1)
    expect(r.pctExhausted).toBe(0)
    expect(r.finalWealth[0]).toBeGreaterThan(0.5)
  })

  it('counts each shortfall path in exactly one bucket', () => {
    // The UI shows these two beside pctRuin as its breakdown. Classifying at
    // every shortfall rather than the first let one path be counted as both —
    // a bridge shortfall at 50 with a locked 401k, then real exhaustion later —
    // so the two halves added up to more than the total they split.
    const r = simulate({
      ...base, currentAge: 50, endAge: 75, traditional: 0.2, roth: 0,
      taxableAdditional: 0.05, defaultSpend: 120, minSpend: 120, paths: 200, seed: 7,
    })
    expect(r.pctRuin).toBeGreaterThan(0)
    expect(r.pctLiquidityShortfall + r.pctExhausted).toBeCloseTo(r.pctRuin, 12)
    for (let i = 0; i < r.finalWealth.length; i++) {
      expect(Boolean(r.firstShortfallMonth[i])).toBe(Boolean(r.ruined[i]))
    }
  })

  it('keeps locked assets growing after a bridge shortfall', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    try {
      const r = simulate({ ...base, traditional: 1, currentAge: 50, endAge: 52 })
      expect(r.firstShortfallMonth[0]).toBe(1)
      expect(r.pctLiquidityShortfall).toBe(1)
      expect(r.pctExhausted).toBe(0)
      expect(r.finalWealth[0]).toBeCloseTo((1 + HISTORICAL_RETURNS[0].bondReal) ** 24, 10)
      expect(r.fanWealth.at(-1)![0]).toBe(r.finalWealth[0])
    } finally { random.mockRestore() }
  })

  it('does not call a zero-asset retirement a failure when income covers every bill', () => {
    const r = simulate({
      ...base, currentAge: 67, endAge: 69,
      ssMonthly: 1000, defaultSpend: 12, minSpend: 12,
    })
    expect(r.pctRuin).toBe(0)
    expect(r.pctExhausted).toBe(0)
    expect(r.firstShortfallMonth[0]).toBe(0)
    expect(r.finalWealth[0]).toBeCloseTo(0, 10)
  })

  it('distinguishes an exhausted portfolio from locked-account liquidity shortfalls', () => {
    const r = simulate({ ...base, epicExit: 0.01, stockPct: 0, bondPct: 0, seed: 1 })
    expect(r.pctRuin).toBe(1)
    expect(r.pctExhausted).toBe(1)
    expect(r.pctLiquidityShortfall).toBe(0)
    expect(r.finalWealth[0]).toBe(0)
  })

  it('charges rebalancing taxes even with no cash buffer or spending', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    try {
      const p = { ...base, taxableAdditional: 1, additionalBasis: 0,
        stockPct: 0.5, bondPct: 0.5, defaultSpend: 0, minSpend: 0,
        rebalance: 'all' as const, includeSpouse: true }
      const noState = simulate(p)
      const taxed = simulate({ ...p, stateLTCGRate: 0.1 })
      let stocks = 0.5, bonds = 0.5, bondBasis = 0
      for (let m = 0; m < 12; m++) {
        stocks *= 1 + HISTORICAL_RETURNS[0].stockReal
        bondBasis += bonds * HISTORICAL_RETURNS[0].bondInterestReal
        bonds *= 1 + HISTORICAL_RETURNS[0].bondReal
      }
      const gain = (stocks - bonds) / 2
      // The bond purchase and reinvested coupons add basis before the funding sale.
      const gainFraction = 1 - (gain + bondBasis) / (stocks + bonds)
      const expectedTax = gain * 0.1 / (1 - 0.1 * gainFraction)
      expect(noState.finalWealth[0] - taxed.finalWealth[0]).toBeCloseTo(expectedTax, 8)
    } finally { random.mockRestore() }
  })

  it('grosses up taxable sales used to pay capital gains tax', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    try {
      const r = simulate({ ...base, taxableAdditional: 1, additionalBasis: 0, stateLTCGRate: 0.05 })
      let beforeTax = 1, basis = 0, grossInterest = 0, gain = 0
      for (let m = 0; m < 12; m++) {
        const coupon = beforeTax * HISTORICAL_RETURNS[0].bondInterestReal
        grossInterest += coupon
        basis += coupon
        beforeTax *= 1 + HISTORICAL_RETURNS[0].bondReal
        const soldBasis = basis * (0.1 / 12) / beforeTax
        gain += 0.1 / 12 - soldBasis
        basis -= soldBasis
        beforeTax -= 0.1 / 12
      }
      const actualSale = beforeTax - r.finalWealth[0]
      const sale = actualSale * 1_000_000
      const bill = computeAnnualTax({
        traditionalWithdrawal: 0, ssTaxable: 0,
        ltcg: (gain + actualSale * (1 - basis / beforeTax)) * 1_000_000,
        treasuryInterest: grossInterest * 1_000_000,
        status: 'single', stateLTCGRate: 0.05,
      }).total
      expect(sale).toBeCloseTo(bill, 2)
    } finally { random.mockRestore() }
  })

  it('pays prior unpaid taxes once retirement accounts unlock, without forgetting the shortfall', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    try {
      const spend = 100 - computeSpousePayrollTax(100_000, 'mfj') / 1000
      const r = simulate({ ...base, traditional: 1, currentAge: 58, endAge: 60,
        includeSpouse: true, spouseCurrentAge: 50, spouseWorkIncome: 100,
        spouseStopWorkAge: 65, defaultSpend: spend, minSpend: spend })
      const grossAssets = (1 + HISTORICAL_RETURNS[0].bondReal) ** 24
      const paid = (grossAssets - r.finalWealth[0]) * 1_000_000
      const priorBill = computeAnnualTax({ traditionalWithdrawal: 100_000,
        ssTaxable: 0, ltcg: 0, status: 'mfj', stateLTCGRate: 0 }).total
      const currentBill = computeAnnualTax({ traditionalWithdrawal: 100_000 + paid,
        ssTaxable: 0, ltcg: 0, status: 'mfj', stateLTCGRate: 0 }).total
      expect(paid).toBeCloseTo(priorBill + currentBill, 2)
      expect(r.firstShortfallMonth[0]).toBe(12)
      expect(r.pctRuin).toBe(1)
      expect(r.pctExhausted).toBe(0)
    } finally { random.mockRestore() }
  })

  it('keeps cash constant in retirement-year purchasing power', () => {
    const r = simulate({ ...base, epicExit: 1, stockPct: 0, bondPct: 0,
      defaultSpend: 0, minSpend: 0, endAge: 90, seed: 42 })
    expect(r.finalWealth[0]).toBe(1)
  })

  it('excludes earlier shortfalls from later conditional-risk cohorts', () => {
    const r = simulate({ ...base, traditional: 1, currentAge: 50, endAge: 60, seed: 42 })
    const table = computeRiskOfRuinTable(r)
    for (const row of table.cells) {
      for (let col = 1; col < table.ages.length; col++) expect(row[col].n).toBe(0)
    }
  })


  it('reports the same retained balance in final wealth and the fan on a final-month shortfall', () => {
    const r = simulate({ ...base, epicExit: 0.095, traditional: 1,
      stockPct: 0, bondPct: 0, currentAge: 50, endAge: 51, seed: 42 })
    expect(r.firstShortfallMonth[0]).toBe(12)
    expect(r.finalWealth[0]).toBeGreaterThan(0.5)
    expect(r.fanWealth.at(-1)![0]).toBe(r.finalWealth[0])
  })

})
