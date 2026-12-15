import { describe, expect, it } from 'vitest'
import type { PriceEntry } from '../api.ts'
import { compensationRows, normalizeCompEvents, type CompEvent } from '../app/pages/compensation-results'

describe('shared compensation results', () => {
  it('reads year-only bonuses and ignores legacy per-year dictionaries', () => {
    const prices = [{ effective_date: '2020-01-01', price: 100 }] as PriceEntry[]
    const data = { prices, loans: [], payments: [], sales: [], grants: [] }
    const legacy = [{ id: 'old', type: 'bonus', year: 2021, amount: 5000 }]
    expect(normalizeCompEvents(legacy)[0]).toMatchObject({ date: '2021-12-31' })
    const through2021 = { ...data, prices: [...prices, { ...prices[0], effective_date: '2021-01-01' }] }
    expect(compensationRows(through2021, 0.4, 0.2, false, null, legacy, '2021-12-31')[0].bonus).toBe(5000)
    expect(compensationRows(through2021, 0.4, 0.2, false, null, { 2021: 5000 }, '2021-12-31')[0].bonus).toBe(0)
  })

  it('includes saved cash pay, loan-funded gains and pretax equivalent', () => {
    const prices = [
      { effective_date: '2024-01-01', price: 100 },
      { effective_date: '2025-01-01', price: 110, is_estimate: true },
    ] as PriceEntry[]
    const data = {
      prices, payments: [], sales: [], grants: [],
      loans: [{
        id: 1, version: 1, loan_number: null, refinances_loan_id: null, grant_year: 2024, grant_type: 'Purchase', amount: 100000,
        loan_type: 'Purchase', loan_year: 2024, disbursed_on: '2024-04-01',
        due_date: '2030-12-31', interest_rate: 0.03,
      }],
    }
    const pay: CompEvent[] = [
      { id: 'salary', type: 'salary', effective_date: '2025-01-01', amount: 120000 },
      { id: 'bonus', type: 'bonus', date: '2025-12-01', amount: 5000 },
    ]
    const row = compensationRows(data, 0.4, 0.2, true, null, pay, '2025-12-31').at(-1)
    expect(row).toMatchObject({ year: 2025, salary: 120000, bonus: 5000, interest: 3000, isProjected: true })
    expect(row?.comp).toBeCloseTo(8200)
    expect(row?.totalTaxEquiv).toBeCloseTo(125000 + 8200 * 0.8 / 0.6)
    const exited = compensationRows(data, 0.4, 0.2, true, '2024-12-31', pay, '2025-12-31').at(-1)
    expect(exited).toMatchObject({ year: 2025, afterExit: true, comp: 0, totalTaxEquiv: 125000 })
  })
})

describe('compensation salary and rolling windows', () => {
  it('prorates a leap-year salary change, carries the rate forward, and includes the cash bonus in the rolling averages', () => {
    const prices = Array.from({ length: 6 }, (_, i) => ({
      effective_date: `${2020 + i}-12-31`, price: 100,
    })) as PriceEntry[]
    const data = { prices, loans: [], payments: [], sales: [], grants: [] }
    const pay: CompEvent[] = [
      { id: 'previous', type: 'salary', effective_date: '2020-12-01', amount: 100000 },
      { id: 'raise', type: 'salary', effective_date: '2024-07-01', amount: 160000 },
      { id: 'bonus', type: 'bonus', date: '2024-12-01', amount: 12000 },
    ]
    const rows = compensationRows(data, 0.4, 0.2, false, null, pay, '2025-12-31')
    const prorated = Math.round((182 * 100000 + 184 * 160000) / 366)
    const leap = rows.find(row => row.year === 2024)!
    expect(leap).toMatchObject({ salary: prorated, salaryIsProrated: true, bonus: 12000, totalComp: prorated + 12000 })
    const current = rows.find(row => row.year === 2025)!
    expect(current).toMatchObject({ salary: 160000, salaryIsProrated: false, bonus: 0, comp: 0, totalComp: 160000 })
    expect(current.totalComp3y).toBeCloseTo((100000 + prorated + 12000 + 160000) / 3)
    expect(current.totalComp5y).toBeCloseTo((300000 + prorated + 12000 + 160000) / 5)
  })
})
