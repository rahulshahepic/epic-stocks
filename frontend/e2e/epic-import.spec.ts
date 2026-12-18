import { test, expect, request as playwrightRequest, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs, navigateTo } from './helpers'
import path from 'path'
import { fileURLToPath } from 'url'
import fs from 'fs'
import os from 'os'
import zlib from 'zlib'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CSV = path.resolve(__dirname, '../../test_data/epic_share_summary.csv')
const PDF = path.resolve(__dirname, '../../test_data/epic_loan_statement.pdf')
/** The fixture statement minus loan 100002, its figures removed from the
 * subtotal and totals so the statement still reconciles with itself. */
const PDF_MISSING_LOAN = path.resolve(__dirname, '../../test_data/epic_loan_statement_missing_loan.pdf')
// Same origin derivation as e2e/helpers.ts: CI serves the app and the API
// from one origin (E2E_BASE_URL/E2E_API_URL on 127.0.0.1:8000); the local
// harness splits them (Vite on 5173 proxying /api to the backend).
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:5173'
const API = process.env.E2E_API_URL ?? BASE
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']

// The synthetic Eureka fixture pair derives 8 grants, 9 loans and 3 prices
// (20 changes) against an empty account. The persisted rows must equal
// the fixture's rows exactly, material fields included — counts alone
// would pass with the wrong price excluded or a wrong amount saved.
const EXPECTED = { grants: 8, loans: 9, prices: 3, changes: 20 }
const ALL_LOAN_NUMBERS = ['100001', '100002', '100003', '100004', '100005', '100006', '100007', '100008', '100009']
interface PersistedGrant {
  year: number, type: string, shares: number, price: number,
  vest_start: string, periods: number, exercise_date: string,
  dp_shares: number, election_83b: boolean,
}
interface PersistedLoan {
  loan_number: string, grant_year: number, grant_type: string,
  loan_type: string, loan_year: number, amount: number,
  interest_rate: number, due_date: string,
}
interface PersistedPrice { effective_date: string, price: number, is_estimate: boolean }
interface PersistedSale { is_generated: boolean, loan_number: string | null, shares: number, date: string, price: number }

interface Persisted {
  grants: PersistedGrant[]
  loans: PersistedLoan[]
  prices: PersistedPrice[]
  sales: PersistedSale[]
}

/**
 * The account's actual persisted rows with their financially material
 * fields, as sorted arrays — multiplicity preserved, so a duplicated
 * loan or grant fails the comparison instead of overwriting its twin
 * in a keyed map. Sales carry the identity of the loan that generated
 * them (resolved from loan_id), never just a note string.
 */
async function persisted(page: Page): Promise<Persisted> {
  const get = async (kind: string) => {
    const res = await page.request.get(`${API}/api/${kind}`)
    expect(res.ok(), `GET /api/${kind} → ${res.status()}`).toBeTruthy()
    return res.json() as Promise<Array<Record<string, unknown>>>
  }
  const grants = (await get('grants')).map(g => ({
    year: g.year as number, type: g.type as string, shares: g.shares as number,
    price: g.price as number, vest_start: g.vest_start as string,
    periods: g.periods as number, exercise_date: g.exercise_date as string,
    dp_shares: g.dp_shares as number, election_83b: g.election_83b as boolean,
  })).sort((a, b) => a.year - b.year || a.type.localeCompare(b.type))
  const loanRows = await get('loans')
  const loans = loanRows.map(l => ({
    loan_number: l.loan_number as string, grant_year: l.grant_year as number,
    grant_type: l.grant_type as string, loan_type: l.loan_type as string,
    loan_year: l.loan_year as number, amount: l.amount as number,
    interest_rate: l.interest_rate as number, due_date: l.due_date as string,
  })).sort((a, b) => a.loan_number.localeCompare(b.loan_number))
  const prices = (await get('prices')).map(pr => ({
    effective_date: pr.effective_date as string, price: pr.price as number,
    is_estimate: pr.is_estimate as boolean,
  })).sort((a, b) => a.effective_date.localeCompare(b.effective_date))
  const numberById = new Map(loanRows.map(l => [l.id as number, l.loan_number as string]))
  const sales = (await get('sales')).map(sl => ({
    is_generated: sl.is_generated as boolean,
    loan_number: sl.loan_id == null ? null : (numberById.get(sl.loan_id as number) ?? null),
    shares: sl.shares as number,
    date: sl.date as string,
    price: sl.price_per_share as number,
  })).sort((a, b) => (a.loan_number ?? '').localeCompare(b.loan_number ?? ''))
  return { grants, loans, prices, sales }
}

const EXPECTED_GRANT_ROWS: PersistedGrant[] = [
  { year: 2020, type: 'Catch-Up', shares: 20000, price: 0, vest_start: '2021-09-30', periods: 5, exercise_date: '2020-12-31', dp_shares: 0, election_83b: false },
  { year: 2020, type: 'Purchase', shares: 100000, price: 10, vest_start: '2021-09-30', periods: 5, exercise_date: '2020-12-31', dp_shares: 0, election_83b: false },
  { year: 2021, type: 'Bonus', shares: 8000, price: 12, vest_start: '2022-09-30', periods: 3, exercise_date: '2021-12-31', dp_shares: 0, election_83b: false },
  { year: 2021, type: 'Purchase', shares: 200000, price: 12, vest_start: '2022-09-30', periods: 5, exercise_date: '2021-12-31', dp_shares: 0, election_83b: false },
  { year: 2022, type: 'Bonus', shares: 5000, price: 0, vest_start: '2023-09-30', periods: 3, exercise_date: '2022-12-31', dp_shares: 0, election_83b: false },
  { year: 2022, type: 'Purchase', shares: 300000, price: 15, vest_start: '2023-09-30', periods: 4, exercise_date: '2022-12-31', dp_shares: 0, election_83b: false },
  { year: 2023, type: 'Bonus', shares: 6000, price: 0, vest_start: '2024-09-30', periods: 3, exercise_date: '2023-12-31', dp_shares: 0, election_83b: false },
  { year: 2023, type: 'Free', shares: 40000, price: 0, vest_start: '2028-09-30', periods: 1, exercise_date: '2023-12-31', dp_shares: 0, election_83b: false },
]
const EXPECTED_LOAN_ROWS: PersistedLoan[] = [
  { loan_number: '100001', grant_year: 2020, grant_type: 'Purchase', loan_type: 'Purchase', loan_year: 2020, amount: 500000, interest_rate: 0.01, due_date: '2029-07-15' },
  { loan_number: '100002', grant_year: 2020, grant_type: 'Purchase', loan_type: 'Interest', loan_year: 2021, amount: 5000, interest_rate: 0.02, due_date: '2029-07-15' },
  { loan_number: '100003', grant_year: 2020, grant_type: 'Catch-Up', loan_type: 'Tax', loan_year: 2021, amount: 30000, interest_rate: 0.02, due_date: '2029-07-15' },
  { loan_number: '100004', grant_year: 2020, grant_type: 'Catch-Up', loan_type: 'Tax', loan_year: 2022, amount: 10000, interest_rate: 0.03, due_date: '2029-07-15' },
  { loan_number: '100005', grant_year: 2021, grant_type: 'Purchase', loan_type: 'Purchase', loan_year: 2021, amount: 1200000, interest_rate: 0.015, due_date: '2030-07-15' },
  { loan_number: '100006', grant_year: 2021, grant_type: 'Purchase', loan_type: 'Interest', loan_year: 2022, amount: 18000, interest_rate: 0.025, due_date: '2030-07-15' },
  { loan_number: '100007', grant_year: 2022, grant_type: 'Purchase', loan_type: 'Purchase', loan_year: 2022, amount: 2000000, interest_rate: 0.03, due_date: '2031-06-30' },
  { loan_number: '100008', grant_year: 2022, grant_type: 'Bonus', loan_type: 'Interest', loan_year: 2023, amount: 7000, interest_rate: 0.04, due_date: '2031-06-30' },
  { loan_number: '100009', grant_year: 2022, grant_type: 'Bonus', loan_type: 'Tax', loan_year: 2023, amount: 25000, interest_rate: 0.04, due_date: '2031-06-30' },
]
/** The generated payoff sales' exact share counts for the fixture,
 * probed from the saved account: payoff amount at the due date
 * divided by the $15 latest price, per loan. */
const EXPECTED_SALE_SHARES: Record<string, number> = {
  '100001': 41007, '100002': 370, '100003': 2334, '100004': 667, '100005': 96702,
  '100006': 1275, '100007': 172935, '100008': 627, '100009': 2397,
}

const EXPECTED_PRICE_ROWS: PersistedPrice[] = [
  { effective_date: '2020-01-01', price: 10, is_estimate: false },
  { effective_date: '2021-01-01', price: 12, is_estimate: false },
  { effective_date: '2022-01-01', price: 15, is_estimate: false },
]

const EMPTY: Persisted = { grants: [], loans: [], prices: [], sales: [] }
/** The full fixture state; sales are filled in by expectGeneratedSales. */
const FULL: Persisted = {
  grants: EXPECTED_GRANT_ROWS, loans: EXPECTED_LOAN_ROWS,
  prices: EXPECTED_PRICE_ROWS, sales: [],
}

/** Poll until the persisted rows equal the expectation exactly. */
async function expectPersisted(page: Page, want: Persisted) {
  const rows = { grants: want.grants, loans: want.loans, prices: want.prices }
  await expect.poll(async () => {
    const p = await persisted(page)
    return { grants: p.grants, loans: p.loans, prices: p.prices }
  }, { timeout: 20_000 }).toEqual(rows)
}

/**
 * The only sales a fixture save may create are the loans' own
 * auto-generated payoff sales: one per loan, flagged generated, tied
 * to that loan's number — and never a share count the test names as
 * forbidden (the ambiguous case's unanswered 9,000).
 */
async function expectGeneratedSales(page: Page, loanNumbers: string[], forbiddenShares: number[] = []) {
  const p = await persisted(page)
  expect(p.sales.length).toBe(loanNumbers.length)
  expect(p.sales.map(x => x.loan_number).sort()).toEqual([...loanNumbers].sort())
  for (const sale of p.sales) {
    expect(sale.is_generated).toBe(true)
    expect(forbiddenShares).not.toContain(sale.shares)
  }
}

/** Drive the Eureka card on the empty-account dashboard to the review. */
async function readFixtureFiles(page: Page) {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Get your stock in' })).toBeVisible()
  await page.getByLabel(/Data for Stock Workbook/).setInputFiles(CSV)
  await page.getByLabel('Stock Loan Statement (.pdf)', { exact: true }).setInputFiles(PDF)
  await page.getByRole('button', { name: 'Read my files', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'What we found' })).toBeVisible({ timeout: 20_000 })
}

/** From the review, reach the confirmation step. */
async function reachConfirm(page: Page) {
  await page.getByRole('button', { name: 'Review and save' }).click()
  await expect(page.getByRole('heading', { name: 'Confirm import' })).toBeVisible({ timeout: 15_000 })
}

/** Untick one specific price row in the review's Add group. */
async function untickPrice(page: Page, match: RegExp) {
  const addGroup = page.locator('fieldset').filter({ has: page.locator('legend', { hasText: 'Add' }) })
  const boxes = addGroup.getByRole('checkbox')
  const total = await boxes.count()
  let lastPrice = -1
  for (let i = 0; i < total; i++) {
    const label = await boxes.nth(i).locator('xpath=ancestor::label').innerText()
    if (/price/i.test(label)) {
      lastPrice = i
      if (match.test(label)) { await boxes.nth(i).uncheck(); return label }
    }
  }
  expect(lastPrice, 'a price row was offered for exclusion').toBeGreaterThanOrEqual(0)
  const label = await boxes.nth(lastPrice).locator('xpath=ancestor::label').innerText()
  await boxes.nth(lastPrice).uncheck()
  return label
}

/** Minimal read-only unzip for the exported workbook (stored/deflated). */
function unzipText(buf: Buffer, wanted: (name: string) => boolean): Map<string, string> {
  // Locate the End of Central Directory record.
  let eocd = -1
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  expect(eocd, 'export is a zip (xlsx)').toBeGreaterThanOrEqual(0)
  const total = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)
  const out = new Map<string, string>()
  for (let n = 0; n < total; n++) {
    expect(buf.readUInt32LE(off)).toBe(0x02014b50)
    const method = buf.readUInt16LE(off + 10)
    const size = buf.readUInt32LE(off + 20)
    const nameLen = buf.readUInt16LE(off + 28)
    const extraLen = buf.readUInt16LE(off + 30)
    const commentLen = buf.readUInt16LE(off + 32)
    const localOff = buf.readUInt32LE(off + 42)
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString('utf8')
    if (wanted(name)) {
      const lhName = buf.readUInt16LE(localOff + 26)
      const lhExtra = buf.readUInt16LE(localOff + 28)
      const dataStart = localOff + 30 + lhName + lhExtra
      const raw = buf.subarray(dataStart, dataStart + size)
      out.set(name, (method === 8 ? zlib.inflateRawSync(raw) : raw).toString('utf8'))
    }
    off += 46 + nameLen + extraLen + commentLen
  }
  return out
}

test.describe('Epic file import (browser)', () => {
  test('a failed confirmation keeps every row out, and the retry saves exactly the previewed changes', async ({ page }, info) => {
    await loginAs(page, `epic-fail-${info.retry}-${Date.now()}@e2e.test`, 'Epic Fail')
    await readFixtureFiles(page)
    await reachConfirm(page)

    // The confirmation write fails once: nothing is saved, the error is
    // on the card, and the preview is discarded (the flow returns to
    // "Review and save") rather than replaying a dead token.
    await page.route('**/api/changes/apply', route => route.fulfill({
      status: 500, contentType: 'application/json',
      body: '{"detail":"This confirmation is no longer valid. Preview the changes again before saving."}',
    }))
    await page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` }).click()
    await expect(page.getByText(/no longer valid|could not be saved/i).first()).toBeVisible({ timeout: 15_000 })
    expect(await persisted(page)).toEqual(EMPTY)
    await page.screenshot({ path: info.outputPath('epic-import-confirm-failed.png'), fullPage: true })
    // The same state is the published guide capture for the retry
    // workflow (docs/getting-started.md, "Saving").
    await page.screenshot({ path: '../screenshots/import-retry-light-mobile.png', fullPage: true })

    await page.unroute('**/api/changes/apply')
    await reachConfirm(page)
    await page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` }).click()
    await expectPersisted(page, FULL)
    await expectGeneratedSales(page, ALL_LOAN_NUMBERS)
  })

  test('a confirmation made stale by another write is refused, and a fresh preview saves exactly once', async ({ page }, info) => {
    await loginAs(page, `epic-stale-${info.retry}-${Date.now()}@e2e.test`, 'Epic Stale')
    await readFixtureFiles(page)
    await reachConfirm(page)

    // Another write lands between preview and save: the confirmation no
    // longer matches the account, the save is refused, and none of the
    // import's rows are written — the intervening row stands alone.
    const moved = await page.request.post(`${API}/api/prices`, {
      data: { effective_date: '2026-01-01', price: 2.0 },
    })
    expect(moved.ok(), `POST /api/prices → ${moved.status()}`).toBeTruthy()
    await page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` }).click()
    await expect(page.getByRole('button', { name: 'Review and save' })).toBeVisible({ timeout: 15_000 })
    expect(await persisted(page)).toEqual({
      grants: [], loans: [],
      prices: [{ effective_date: '2026-01-01', price: 2, is_estimate: false }],
      sales: [],
    })

    await reachConfirm(page)
    await page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` }).click()
    // The import saved its own rows alongside the intervening one —
    // exactly once, no duplicates from the refused attempt, and the
    // intervening row is unchanged.
    await expectPersisted(page, {
      grants: EXPECTED_GRANT_ROWS, loans: EXPECTED_LOAN_ROWS,
      prices: [...EXPECTED_PRICE_ROWS, { effective_date: '2026-01-01', price: 2, is_estimate: false }],
      sales: [],
    })
    await expectGeneratedSales(page, ALL_LOAN_NUMBERS)
  })

  test('excluding one price in the review saves the rest exactly', async ({ page }, info) => {
    await loginAs(page, `epic-exclude-${info.retry}-${Date.now()}@e2e.test`, 'Epic Exclude')
    await readFixtureFiles(page)
    await expect(page.getByText(/3 new prices/)).toBeVisible()
    await page.getByText('Review individual records').click()
    // Untick the 2022 price specifically: it, and only it, is absent
    // from the saved rows.
    await untickPrice(page, /2022/)
    await reachConfirm(page)
    await page.getByRole('button', { name: `Save ${EXPECTED.changes - 1} changes` }).click()
    await expectPersisted(page, {
      grants: EXPECTED_GRANT_ROWS, loans: EXPECTED_LOAN_ROWS,
      prices: EXPECTED_PRICE_ROWS.slice(0, 2), sales: [],
    })
    await expectGeneratedSales(page, ALL_LOAN_NUMBERS)
  })

  test('changing the selection after confirming discards the confirmation; only a fresh preview saves the new selection', async ({ page }, info) => {
    await loginAs(page, `epic-reselect-${info.retry}-${Date.now()}@e2e.test`, 'Epic Reselect')
    await readFixtureFiles(page)
    await reachConfirm(page)
    await expect(page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` })).toBeVisible()

    // Change the selection AFTER the confirmation exists: the token
    // was issued for the exact previewed rows, so the confirmation
    // disappears and the flow returns to "Review and save" — there is
    // no way to save the new selection on the old confirmation.
    await page.getByText('Review individual records').click()
    await untickPrice(page, /2022/)
    await expect(page.getByRole('heading', { name: 'Confirm import' })).toBeHidden()
    await expect(page.getByRole('button', { name: /Save \d+ changes/ })).toBeHidden()
    await expect(page.getByRole('button', { name: 'Review and save' })).toBeVisible()
    expect(await persisted(page)).toEqual(EMPTY)

    await reachConfirm(page)
    await page.getByRole('button', { name: `Save ${EXPECTED.changes - 1} changes` }).click()
    await expectPersisted(page, {
      grants: EXPECTED_GRANT_ROWS, loans: EXPECTED_LOAN_ROWS,
      prices: EXPECTED_PRICE_ROWS.slice(0, 2), sales: [],
    })
    await expectGeneratedSales(page, ALL_LOAN_NUMBERS)
  })

  test('importing the same files again finds nothing to change', async ({ page }, info) => {
    await loginAs(page, `epic-dupe-${info.retry}-${Date.now()}@e2e.test`, 'Epic Dupe')
    await readFixtureFiles(page)
    await reachConfirm(page)
    await page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` }).click()
    await expectPersisted(page, FULL)

    // The same card on the Import page re-reads the same files: the
    // review derives no changes against the saved records.
    await navigateTo(page, 'Import')
    await page.getByLabel(/Data for Stock Workbook/).setInputFiles(CSV)
    await page.getByLabel('Stock Loan Statement (.pdf)', { exact: true }).setInputFiles(PDF)
    await page.getByRole('button', { name: 'Read my files', exact: true }).click()
    await expect(page.getByText('Nothing to change — your account already matches these files.')).toBeVisible({ timeout: 20_000 })
    await expectPersisted(page, FULL)
    await expectGeneratedSales(page, ALL_LOAN_NUMBERS)
  })

  test('a re-import whose statement omits a loan offers its removal, unselected', async ({ page }, info) => {
    await loginAs(page, `epic-loanoffer-${info.retry}-${Date.now()}@e2e.test`, 'Epic Loan Offer')
    await readFixtureFiles(page)
    await reachConfirm(page)
    await page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` }).click()
    await expectPersisted(page, FULL)
    await expectGeneratedSales(page, ALL_LOAN_NUMBERS)

    // The same workbook with a statement that no longer lists loan
    // 100002: the review offers that loan's removal — and nothing
    // else. The offer is not preselected, and the account is untouched
    // until the person accepts it.
    await navigateTo(page, 'Import')
    await page.getByLabel(/Data for Stock Workbook/).setInputFiles(CSV)
    await page.getByLabel('Stock Loan Statement (.pdf)', { exact: true }).setInputFiles(PDF_MISSING_LOAN)
    await page.getByRole('button', { name: 'Read my files', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'What we found' })).toBeVisible({ timeout: 20_000 })
    await expect(page.getByText(/1 removed loan/)).toBeVisible()
    await page.getByText('Review individual records').click()
    const offer = page.locator('label').filter({ hasText: 'loan 100002' })
    await expect(offer.getByRole('checkbox')).not.toBeChecked()
    await expectPersisted(page, FULL)

    // Accepting the offer removes exactly that loan and its generated
    // payoff sale.
    await offer.getByRole('checkbox').check()
    await reachConfirm(page)
    await page.getByRole('button', { name: 'Save 1 change' }).click()
    await expectPersisted(page, {
      grants: EXPECTED_GRANT_ROWS,
      loans: EXPECTED_LOAN_ROWS.filter(l => l.loan_number !== '100002'),
      prices: EXPECTED_PRICE_ROWS, sales: [],
    })
    await expectGeneratedSales(page, ALL_LOAN_NUMBERS.filter(n => n !== '100002'))
  })

  test('shares that left a grant are asked about, and leaving them unanswered invents no sale', async ({ page }, info) => {
    await loginAs(page, `epic-ambig-${info.retry}-${Date.now()}@e2e.test`, 'Epic Ambig')
    // The clean pair reconciles its 10,000 gone shares exactly as a
    // down payment. Report 9,000 gone instead and the exact match
    // fails: the shares are unclassified, and the import must ask —
    // not guess — what they were.
    const modified = fs.readFileSync(CSV, 'utf8')
      .replace('2020 Purchased,100000.0,10000.0,90000.0', '2020 Purchased,100000.0,9000.0,91000.0')
    const modPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'epic-ambig-')), 'shares.csv')
    fs.writeFileSync(modPath, modified)
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Get your stock in' })).toBeVisible()
    await page.getByLabel(/Data for Stock Workbook/).setInputFiles(modPath)
    await page.getByLabel('Stock Loan Statement (.pdf)', { exact: true }).setInputFiles(PDF)
    await page.getByRole('button', { name: 'Read my files', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'What we found' })).toBeVisible({ timeout: 20_000 })

    // The question is on the review, with the share count and the
    // instruction that a sale is recorded only if it was one.
    const unmatched = page.locator('#import-unmatched-shares')
    await expect(unmatched).toContainText('9,000 shares')
    await expect(unmatched).toContainText('Fill in a sale only if it was one')
    await expect(page.getByRole('link', { name: 'Review shares that left a grant' })).toBeVisible()

    // Save with the question unanswered. The unreconciled 2020 price
    // derivation drops out (19 changes); everything else lands
    // exactly, and the only sales in the account are the loans'
    // auto-generated payoff sales — no 9,000-share sale was invented.
    await reachConfirm(page)
    await page.getByRole('button', { name: 'Save 19 changes' }).click()
    await expectPersisted(page, {
      // The dropped price derivation also leaves the 2020 Purchase
      // grant's own price at 0 — the workbook's cost basis for it was
      // exactly the figure that failed to reconcile.
      grants: EXPECTED_GRANT_ROWS.map(g => (g.year === 2020 && g.type === 'Purchase' ? { ...g, price: 0 } : g)),
      loans: EXPECTED_LOAN_ROWS,
      prices: EXPECTED_PRICE_ROWS.slice(1), sales: [],
    })
    await expectGeneratedSales(page, ALL_LOAN_NUMBERS, [9000])
  })

  test('a workbook with a renamed column is stopped, and a pasted corrected draft is checked the same way and saves', async ({ page }, info) => {
    const email = `epic-repair-${info.retry}-${Date.now()}@e2e.test`
    await loginAs(page, email, 'Epic Repair')

    // Harvest the clean draft through the API first: it is the corrected
    // reply the paste-repair loop exists to check.
    const clean = await page.request.post(`${API}/api/epic-import/analyze`, {
      multipart: {
        share_csv: { name: 'epic_share_summary.csv', mimeType: 'text/csv', buffer: fs.readFileSync(CSV) },
        statement_pdf: { name: 'epic_loan_statement.pdf', mimeType: 'application/pdf', buffer: fs.readFileSync(PDF) },
      },
    })
    expect(clean.ok(), `analyze → ${clean.status()}`).toBeTruthy()
    const cleanDraft = (await clean.json()).draft

    // The renamed column prices every grant at zero: the import stops
    // before saving anything and offers the repair loop.
    const renamed = fs.readFileSync(CSV, 'utf8').replace('Cost Basis of Shares', 'Total Cost Basis')
    const renamedPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'epic-renamed-')), 'shares.csv')
    fs.writeFileSync(renamedPath, renamed)
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Get your stock in' })).toBeVisible()
    await page.getByLabel(/Data for Stock Workbook/).setInputFiles(renamedPath)
    await page.getByLabel('Stock Loan Statement (.pdf)', { exact: true }).setInputFiles(PDF)
    await page.getByRole('button', { name: 'Read my files', exact: true }).click()
    await expect(page.getByText('Import stopped before saving any changes.')).toBeVisible({ timeout: 20_000 })
    await expect(page.getByLabel(/Paste the reply/)).toBeVisible()
    expect(await persisted(page)).toEqual(EMPTY)

    // The blocked state passes the axe gate (scoped to the import card).
    await page.evaluate(() => {
      const heading = [...document.querySelectorAll('h2')].find(h => h.textContent?.includes('Import from Eureka'))
      heading?.closest('div.flex.flex-col')?.setAttribute('id', 'epic-import-under-test')
    })
    const blockedScan = await new AxeBuilder({ page }).include('#epic-import-under-test').withTags(AXE_TAGS).analyze()
    expect(blockedScan.violations).toEqual([])
    await page.screenshot({ path: info.outputPath('epic-import-repair-blocked.png'), fullPage: true })

    // Pasting the corrected draft is checked the same way: the block
    // clears and the full change set is offered.
    await page.getByLabel(/Paste the reply/).fill(JSON.stringify(cleanDraft))
    await page.getByRole('button', { name: 'Check this' }).click()
    await expect(page.getByText('Import stopped before saving any changes.')).toBeHidden({ timeout: 20_000 })
    await expect(page.getByText(/8 new grants/)).toBeVisible()
    await reachConfirm(page)
    await page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` }).click()
    await expectPersisted(page, FULL)
    await expectGeneratedSales(page, ALL_LOAN_NUMBERS)
  })

  test('a malformed pasted reply is refused in place, and the uploaded corrected reply recovers the import', async ({ page }, info) => {
    const email = `epic-repairfile-${info.retry}-${Date.now()}@e2e.test`
    await loginAs(page, email, 'Epic Repair File')

    // Harvest the clean draft through the API: it is the corrected
    // reply the repair loop will receive as an uploaded file.
    const clean = await page.request.post(`${API}/api/epic-import/analyze`, {
      multipart: {
        share_csv: { name: 'epic_share_summary.csv', mimeType: 'text/csv', buffer: fs.readFileSync(CSV) },
        statement_pdf: { name: 'epic_loan_statement.pdf', mimeType: 'application/pdf', buffer: fs.readFileSync(PDF) },
      },
    })
    expect(clean.ok(), `analyze → ${clean.status()}`).toBeTruthy()
    const cleanDraft = (await clean.json()).draft

    const renamed = fs.readFileSync(CSV, 'utf8').replace('Cost Basis of Shares', 'Total Cost Basis')
    const renamedPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'epic-renamed2-')), 'shares.csv')
    fs.writeFileSync(renamedPath, renamed)
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Get your stock in' })).toBeVisible()
    await page.getByLabel(/Data for Stock Workbook/).setInputFiles(renamedPath)
    await page.getByLabel('Stock Loan Statement (.pdf)', { exact: true }).setInputFiles(PDF)
    await page.getByRole('button', { name: 'Read my files', exact: true }).click()
    await expect(page.getByText('Import stopped before saving any changes.')).toBeVisible({ timeout: 20_000 })

    // A malformed pasted reply is refused by name: the blocked
    // review and the picked files stay in place, and nothing is
    // written.
    await page.getByLabel(/Paste the reply/).fill('{"draft": {"grants": [broken')
    await page.getByRole('button', { name: 'Check this' }).click()
    await expect(page.getByText(/not valid JSON/i).first()).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText('Import stopped before saving any changes.')).toBeVisible()
    expect(await persisted(page)).toEqual(EMPTY)

    // An uploaded file that is neither JSON nor a workbook is
    // refused the same way, in place: the blocked review and the
    // picked files stay, and nothing is written.
    const junkPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'epic-junkreply-')), 'reply.json')
    fs.writeFileSync(junkPath, 'this is not a draft')
    await page.getByLabel(/Upload the reply as a file/).setInputFiles(junkPath)
    await expect(page.getByText(/neither JSON nor a workbook/i).first()).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText('Import stopped before saving any changes.')).toBeVisible()
    expect(await persisted(page)).toEqual(EMPTY)

    // The same corrected reply uploaded as a file is checked the
    // same way: the block clears and the full change set saves.
    const draftPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'epic-draft-')), 'reply.json')
    fs.writeFileSync(draftPath, JSON.stringify(cleanDraft))
    await page.getByLabel(/Upload the reply as a file/).setInputFiles(draftPath)
    await expect(page.getByText('Import stopped before saving any changes.')).toBeHidden({ timeout: 20_000 })
    await expect(page.getByText(/8 new grants/)).toBeVisible()
    await reachConfirm(page)
    await page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` }).click()
    await expectPersisted(page, FULL)
    await expectGeneratedSales(page, ALL_LOAN_NUMBERS)
  })

  test("the app's own workbook repairs a blocked import through the file picker", async ({ page }, info) => {
    // Harvest the app's own export workbook from a source account
    // imported from the same fixtures: it is the workbook form of
    // the corrected reply.
    const source = await playwrightRequest.newContext({ baseURL: API })
    await source.post('/api/auth/test-login', {
      data: { email: `epic-xlsx-src-${info.retry}-${Date.now()}@e2e.test`, name: 'Epic XLSX Source' },
    })
    const srcAnalyze = await source.post('/api/epic-import/analyze', {
      multipart: {
        share_csv: { name: 'epic_share_summary.csv', mimeType: 'text/csv', buffer: fs.readFileSync(CSV) },
        statement_pdf: { name: 'epic_loan_statement.pdf', mimeType: 'application/pdf', buffer: fs.readFileSync(PDF) },
      },
    })
    expect(srcAnalyze.ok(), `source analyze → ${srcAnalyze.status()}`).toBeTruthy()
    const srcChanges = (await srcAnalyze.json()).changes
    const srcPreview = await (await source.post('/api/changes/preview', { data: { changes: srcChanges } })).json()
    const srcApplied = await source.post('/api/changes/apply', { data: { changes: srcChanges, confirm: srcPreview.confirm } })
    expect(srcApplied.ok(), `source apply → ${srcApplied.status()}`).toBeTruthy()
    const exportRes = await source.get('/api/export/excel')
    expect(exportRes.ok(), `source export → ${exportRes.status()}`).toBeTruthy()
    const workbookPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'epic-xlsx-')), 'Vesting.xlsx')
    fs.writeFileSync(workbookPath, await exportRes.body())
    await source.dispose()

    await loginAs(page, `epic-xlsx-${info.retry}-${Date.now()}@e2e.test`, 'Epic XLSX Repair')
    const renamed = fs.readFileSync(CSV, 'utf8').replace('Cost Basis of Shares', 'Total Cost Basis')
    const renamedPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'epic-xlsx-renamed-')), 'shares.csv')
    fs.writeFileSync(renamedPath, renamed)
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Get your stock in' })).toBeVisible()
    await page.getByLabel(/Data for Stock Workbook/).setInputFiles(renamedPath)
    await page.getByLabel('Stock Loan Statement (.pdf)', { exact: true }).setInputFiles(PDF)
    await page.getByRole('button', { name: 'Read my files', exact: true }).click()
    await expect(page.getByText('Import stopped before saving any changes.')).toBeVisible({ timeout: 20_000 })
    expect(await persisted(page)).toEqual(EMPTY)

    // Uploading the workbook through the repair picker clears the
    // block with the full actionable change set, and the save lands
    // it with the generated sales.
    await page.getByLabel(/Upload the reply as a file/).setInputFiles(workbookPath)
    await expect(page.getByText('Import stopped before saving any changes.')).toBeHidden({ timeout: 20_000 })
    await expect(page.getByText(/8 new grants/)).toBeVisible()
    expect(await persisted(page)).toEqual(EMPTY)
    await reachConfirm(page)
    await page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` }).click()
    await expectPersisted(page, FULL)
    await expectGeneratedSales(page, ALL_LOAN_NUMBERS)
  })

  test('an unreadable workbook is refused and changes nothing', async ({ page }, info) => {
    await loginAs(page, `epic-garbage-${info.retry}-${Date.now()}@e2e.test`, 'Epic Garbage')
    const junkPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'epic-junk-')), 'shares.csv')
    fs.writeFileSync(junkPath, 'this is not a stock workbook at all\njust, some, words\n')
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Get your stock in' })).toBeVisible()
    await page.getByLabel(/Data for Stock Workbook/).setInputFiles(junkPath)
    await page.getByRole('button', { name: 'Read my files', exact: true }).click()
    // The refusal is the blocked review state: the reason names what is
    // missing, the import stops before saving, and no save is offered.
    await expect(page.getByText('Import stopped before saving any changes.')).toBeVisible({ timeout: 20_000 })
    await expect(page.getByText(/no 'Grant' column/)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Review and save' })).toBeHidden()
    expect(await persisted(page)).toEqual(EMPTY)
  })

  test('a failed export shows its error, and the retry downloads a workbook matching the account', async ({ page }, info) => {
    await loginAs(page, `epic-export-${info.retry}-${Date.now()}@e2e.test`, 'Epic Export')
    // Seed the account through the same analyze → preview → apply path
    // the UI uses (the UI import itself is covered above).
    const analyze = await page.request.post(`${API}/api/epic-import/analyze`, {
      multipart: {
        share_csv: { name: 'epic_share_summary.csv', mimeType: 'text/csv', buffer: fs.readFileSync(CSV) },
        statement_pdf: { name: 'epic_loan_statement.pdf', mimeType: 'application/pdf', buffer: fs.readFileSync(PDF) },
      },
    })
    const changes = (await analyze.json()).changes
    const preview = await (await page.request.post(`${API}/api/changes/preview`, { data: { changes } })).json()
    const applied = await page.request.post(`${API}/api/changes/apply`, { data: { changes, confirm: preview.confirm } })
    expect(applied.ok(), `apply → ${applied.status()}`).toBeTruthy()
    await expectPersisted(page, FULL)

    await navigateTo(page, 'Import')
    await page.route('**/api/export/excel', route => route.fulfill({
      status: 500, contentType: 'application/json', body: '{"detail":"export exploded"}',
    }))
    await page.getByRole('button', { name: 'Export to Excel' }).click()
    const failure = page.getByRole('alert').filter({ hasText: /Export failed|export exploded/i }).first()
    await expect(failure).toBeVisible({ timeout: 15_000 })
    await page.screenshot({ path: info.outputPath('epic-export-failed.png'), fullPage: true })

    await page.unroute('**/api/export/excel')
    const downloadPromise = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Export to Excel' }).click()
    const download = await downloadPromise
    expect(download.suggestedFilename()).toBe('Vesting.xlsx')
    // The successful retry clears the failure it reported.
    await expect(failure).toHaveCount(0)
    const xlsxPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'epic-export-')), 'Vesting.xlsx')
    await download.saveAs(xlsxPath)
    const parts = unzipText(fs.readFileSync(xlsxPath),
      name => name.startsWith('xl/worksheets/') || name === 'xl/workbook.xml')
    // The workbook's sheets, in order — not merely "at least five".
    const workbook = parts.get('xl/workbook.xml') ?? ''
    const sheetNames = [...workbook.matchAll(/<sheet[^>]* name="([^"]+)"/g)].map(m => m[1])
    expect(sheetNames).toEqual([
      'Schedule', 'Loans', 'InterestCheckpoints', 'Vesting',
      'LoanPayments', 'Sales', 'Prices', 'Events',
    ])
    // Row-keyed contents: every value is asserted in the row it
    // belongs to, so a value swapped between rows fails. Cells are
    // read per row and per column letter.
    type Cell = { v?: string, f?: string }
    const rowsOf = (xml: string): Array<Map<string, Cell>> => [...xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)]
      .map(rm => new Map([...rm[1].matchAll(/<c r="([A-Z]+)\d+"[^>]*>([\s\S]*?)<\/c>/g)].map(cm => {
        const inner = cm[2]
        const v = inner.match(/<v>([^<]*)<\/v>/)?.[1] ?? inner.match(/<t>([^<]*)<\/t>/)?.[1]
        const f = inner.match(/<f[^>]*>([^<]*)<\/f>/)?.[1]
        return [cm[1], { v, f }] as [string, Cell]
      })))
    const serialOf = (date: string) => {
      const [y, m, d] = date.split('-').map(Number)
      return String(Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86_400_000))
    }
    // Prices: each date serial sits in the same row as its own price.
    const priceBySerial = new Map(rowsOf(parts.get('xl/worksheets/sheet7.xml') ?? '')
      .filter(r => /^\d+$/.test(r.get('A')?.v ?? '') && r.get('B')?.v)
      .map(r => [r.get('A')!.v!, r.get('B')!.v!]))
    expect(priceBySerial.size).toBe(3)
    for (const row of EXPECTED_PRICE_ROWS) {
      expect(priceBySerial.get(serialOf(row.effective_date))).toBe(String(row.price))
    }
    // Schedule: the 2022 Purchase row carries its own 300,000 shares
    // and $15 price; the 2020 Catch-Up row its 20,000 at $0.
    const schedule = rowsOf(parts.get('xl/worksheets/sheet1.xml') ?? '')
    const grantRow = (year: string, type: string) => schedule.find(r => r.get('A')?.v === year && r.get('B')?.v === type)
    expect(grantRow('2022', 'Purchase')?.get('C')?.v).toBe('300000')
    expect(grantRow('2022', 'Purchase')?.get('D')?.v).toBe('15')
    expect(grantRow('2020', 'Catch-Up')?.get('C')?.v).toBe('20000')
    // Loans: loan 100007's own row carries its 2,000,000 amount, its
    // grant year and its rate.
    const loans = rowsOf(parts.get('xl/worksheets/sheet2.xml') ?? '')
    const loanRow = loans.find(r => r.get('A')?.v === '100007')
    expect(loanRow?.get('F')?.v).toBe('2000000')
    expect(loanRow?.get('B')?.v).toBe('2022')
    expect(loanRow?.get('G')?.v).toBe('0.03')
    // Events carries live formulas in their own cells: the granted
    // shares reference (Schedule!C3) and the running vested-shares
    // total in column I. The formulas are read by cell address, not
    // by row position: event ordering differs between databases, so
    // which event lands on row 2 is not stable — but every column-I
    // formula, wherever it sits, must sum column H from row 1 down
    // to its own row, and there must be several of them accumulating.
    const events = parts.get('xl/worksheets/sheet8.xml') ?? ''
    expect(events).toMatch(/<f[^>]*>Schedule!C3<\/f>/)
    const iFormulas = [...events.matchAll(/<c r="I(\d+)"[^>]*>([\s\S]*?)<\/c>/g)]
      .map(m => ({ row: Number(m[1]), f: m[2].match(/<f[^>]*>([^<]*)<\/f>/)?.[1] }))
      .filter(c => c.f !== undefined)
    expect(iFormulas.length).toBeGreaterThanOrEqual(2)
    for (const { row, f } of iFormulas) {
      expect(f).toBe(`SUM(H$1:H${row})`)
    }
    // Sales: exactly the nine generated payoff sales, each row keyed
    // by its own loan number, carrying that loan's due date as the
    // sale date, the $15 price and the generated note naming the loan.
    const allSalesRows = rowsOf(parts.get('xl/worksheets/sheet6.xml') ?? '')
    // Header plus exactly the nine sales: no row is filtered out of
    // the comparison, so an extra unlinked sale fails here.
    expect(allSalesRows.length).toBe(10)
    expect(allSalesRows[0].get('E')?.v).toBe('Loan #')
    const dueByNumber = new Map(EXPECTED_LOAN_ROWS.map(l => [l.loan_number, l.due_date]))
    const seenLoans = new Set<string>()
    for (const row of allSalesRows.slice(1)) {
      const num = row.get('E')!.v!
      seenLoans.add(num)
      expect(row.get('A')?.v).toBe(serialOf(dueByNumber.get(num)!))
      expect(row.get('C')?.v).toBe('15')
      expect(row.get('D')?.v).toBe(`Auto-generated payoff sale for loan ${num}`)
      // The exact payoff share count for that loan, not just positive.
      expect(row.get('B')?.v).toBe(String(EXPECTED_SALE_SHARES[num]))
    }
    expect([...seenLoans].sort()).toEqual(ALL_LOAN_NUMBERS)
    // Vesting: one row per vesting date of every grant (29 for this
    // fixture), shares summing to the granted total; spot rows carry
    // their own grant's split.
    const vesting = rowsOf(parts.get('xl/worksheets/sheet4.xml') ?? '')
      .filter(r => /^\d+$/.test(r.get('A')?.v ?? ''))
    expect(vesting.length).toBe(29)
    expect(vesting.reduce((sum, r) => sum + Number(r.get('D')?.v ?? 0), 0)).toBe(679000)
    const vestRow = (year: string, type: string, serial: string) =>
      vesting.find(r => r.get('A')?.v === year && r.get('B')?.v === type && r.get('C')?.v === serial)
    expect(vestRow('2020', 'Catch-Up', '44469')?.get('D')?.v).toBe('4000')
    expect(vestRow('2020', 'Purchase', '44469')?.get('D')?.v).toBe('20000')
    expect(vestRow('2021', 'Bonus', '44834')?.get('D')?.v).toBe('2720')
    // The fixture has no loan payments and no interest checkpoints:
    // both sheets carry their header and nothing else.
    expect(rowsOf(parts.get('xl/worksheets/sheet5.xml') ?? '').length).toBe(1)
    expect(rowsOf(parts.get('xl/worksheets/sheet3.xml') ?? '').length).toBe(1)

    // Add one of each through the API and export again: both sheets
    // now carry the row, keyed to its loan with its own date and
    // amount.
    const loanList = await (await page.request.get(`${API}/api/loans`)).json() as Array<{ id: number, loan_number: string }>
    const loanId = loanList.find(l => l.loan_number === '100001')!.id
    const payRes = await page.request.post(`${API}/api/loan-payments`, {
      data: { loan_id: loanId, date: '2026-03-15', amount: 12500.5, notes: 'Workbook check payment' },
    })
    expect(payRes.ok(), `loan payment → ${payRes.status()}`).toBeTruthy()
    const chkRes = await page.request.post(`${API}/api/loan-interest-checkpoints`, {
      data: { loan_id: loanId, statement_date: '2026-04-01', accrued_through: '2026-03-31', accrued_interest: 4321.25, source: 'Workbook check statement' },
    })
    expect(chkRes.ok(), `checkpoint → ${chkRes.status()}`).toBeTruthy()
    const download2Promise = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Export to Excel' }).click()
    const download2 = await download2Promise
    const xlsx2Path = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'epic-export2-')), 'Vesting.xlsx')
    await download2.saveAs(xlsx2Path)
    const parts2 = unzipText(fs.readFileSync(xlsx2Path),
      name => name.startsWith('xl/worksheets/') || name === 'xl/workbook.xml')
    const paymentRows = rowsOf(parts2.get('xl/worksheets/sheet5.xml') ?? '')
    expect(paymentRows.length).toBe(2)
    expect(paymentRows[1].get('A')?.v).toBe('100001')
    expect(paymentRows[1].get('B')?.v).toBe(serialOf('2026-03-15'))
    expect(paymentRows[1].get('C')?.v).toBe('12500.5')
    expect(paymentRows[1].get('D')?.v).toBe('Workbook check payment')
    const checkpointRows = rowsOf(parts2.get('xl/worksheets/sheet3.xml') ?? '')
    expect(checkpointRows.length).toBe(2)
    // The checkpoint's Loans Row reference resolves to the Loans
    // sheet row that carries loan 100001 (1-based, header included).
    const loansSheet2 = rowsOf(parts2.get('xl/worksheets/sheet2.xml') ?? '')
    const loansRowIndex = loansSheet2.findIndex(r => r.get('A')?.v === '100001') + 1
    expect(checkpointRows[1].get('A')?.v).toBe(String(loansRowIndex))
    expect(checkpointRows[1].get('B')?.v).toBe(serialOf('2026-04-01'))
    expect(checkpointRows[1].get('C')?.v).toBe(serialOf('2026-03-31'))
    expect(checkpointRows[1].get('D')?.v).toBe('4321.25')
    expect(checkpointRows[1].get('E')?.v).toBe('Workbook check statement')
    void BASE
  })

  test('a failed read keeps the files and the empty account, and the retry saves exactly once', async ({ page }, info) => {
    await loginAs(page, `epic-readfail-${info.retry}-${Date.now()}@e2e.test`, 'Epic Read Fail')
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Get your stock in' })).toBeVisible()
    await page.getByLabel(/Data for Stock Workbook/).setInputFiles(CSV)
    await page.getByLabel('Stock Loan Statement (.pdf)', { exact: true }).setInputFiles(PDF)

    // The analyze request fails once: the refusal is announced on the
    // card, nothing is derived or written, and the picked files stay
    // in place for the retry.
    await page.route('**/api/epic-import/analyze', route => route.fulfill({
      status: 500, contentType: 'application/json', body: '{"detail":"analyze exploded"}',
    }))
    await page.getByRole('button', { name: 'Read my files', exact: true }).click()
    await expect(page.getByRole('alert').filter({ hasText: /analyze exploded|failed|went wrong/i }).first())
      .toBeVisible({ timeout: 15_000 })
    expect(await persisted(page)).toEqual(EMPTY)

    await page.unroute('**/api/epic-import/analyze')
    await page.getByRole('button', { name: 'Read my files', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'What we found' })).toBeVisible({ timeout: 20_000 })
    await reachConfirm(page)
    await page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` }).click()
    await expectPersisted(page, FULL)
    await expectGeneratedSales(page, ALL_LOAN_NUMBERS)
  })

  test('a statement that is not a PDF is refused by name, and the corrected files read normally', async ({ page }, info) => {
    await loginAs(page, `epic-wrongkind-${info.retry}-${Date.now()}@e2e.test`, 'Epic Wrong Kind')
    const junkPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'epic-wrongkind-')), 'statement.txt')
    fs.writeFileSync(junkPath, 'this is a text file, not a loan statement\n')
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Get your stock in' })).toBeVisible()
    await page.getByLabel(/Data for Stock Workbook/).setInputFiles(CSV)
    await page.getByLabel('Stock Loan Statement (.pdf)', { exact: true }).setInputFiles(junkPath)
    await page.getByRole('button', { name: 'Read my files', exact: true }).click()
    await expect(page.getByText('statement PDF is not a valid file of that type')).toBeVisible({ timeout: 15_000 })
    expect(await persisted(page)).toEqual(EMPTY)

    await page.getByLabel('Stock Loan Statement (.pdf)', { exact: true }).setInputFiles(PDF)
    await page.getByRole('button', { name: 'Read my files', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'What we found' })).toBeVisible({ timeout: 20_000 })
    // The corrected read is actionable, not another refusal: the
    // full preview is offered, and nothing is written before the
    // confirmation is accepted.
    expect(await persisted(page)).toEqual(EMPTY)
    await reachConfirm(page)
    await expect(page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` })).toBeVisible()
    expect(await persisted(page)).toEqual(EMPTY)
    await page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` }).click()
    await expectPersisted(page, FULL)
    await expectGeneratedSales(page, ALL_LOAN_NUMBERS)
  })

  test('replacing files on a populated account: cancelling keeps every saved row, confirming saves the correction exactly', async ({ page }, info) => {
    await loginAs(page, `epic-replace-${info.retry}-${Date.now()}@e2e.test`, 'Epic Replace')
    // Seed the populated account through the API path (the UI import
    // itself is covered above), then work on the Import page, where
    // the same import card serves populated accounts.
    const analyze = await page.request.post(`${API}/api/epic-import/analyze`, {
      multipart: {
        share_csv: { name: 'epic_share_summary.csv', mimeType: 'text/csv', buffer: fs.readFileSync(CSV) },
        statement_pdf: { name: 'epic_loan_statement.pdf', mimeType: 'application/pdf', buffer: fs.readFileSync(PDF) },
      },
    })
    const changes = (await analyze.json()).changes
    const preview = await (await page.request.post(`${API}/api/changes/preview`, { data: { changes } })).json()
    const applied = await page.request.post(`${API}/api/changes/apply`, { data: { changes, confirm: preview.confirm } })
    expect(applied.ok(), `apply → ${applied.status()}`).toBeTruthy()
    await expectPersisted(page, FULL)
    // The material snapshot every later step must preserve until the
    // explicit save: grants, loans, prices and the generated sales
    // with their dates, share counts and prices.
    const before = await persisted(page)
    expect(before.sales.length).toBe(9)

    // The ambiguous-shares variant of the workbook: the 2020 Purchase
    // grant's cost basis no longer covers its down payment, so the
    // grant's price corrects to 0, its 2020 price row goes away, and
    // 9,000 shares are left unexplained.
    const variantCsv = fs.readFileSync(CSV, 'utf8')
      .replace('2020 Purchased,100000.0,10000.0,90000.0', '2020 Purchased,100000.0,9000.0,91000.0')
    expect(variantCsv).not.toBe(fs.readFileSync(CSV, 'utf8'))
    const variantPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'epic-replace-')), 'epic_share_summary.csv')
    fs.writeFileSync(variantPath, variantCsv)

    const readVariant = async () => {
      await page.getByRole('button', { name: 'Replace files' }).click()
      await page.getByLabel(/Data for Stock Workbook/).setInputFiles(variantPath)
      await page.getByLabel('Stock Loan Statement (.pdf)', { exact: true }).setInputFiles(PDF)
      await page.getByRole('button', { name: 'Read my files', exact: true }).click()
      await expect(page.getByRole('heading', { name: 'What we found' })).toBeVisible({ timeout: 20_000 })
    }

    await navigateTo(page, 'Import')
    // A first in-session read of the same files establishes the
    // current result the replacement would displace.
    await page.getByLabel(/Data for Stock Workbook/).setInputFiles(CSV)
    await page.getByLabel('Stock Loan Statement (.pdf)', { exact: true }).setInputFiles(PDF)
    await page.getByRole('button', { name: 'Read my files', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'What we found' })).toBeVisible({ timeout: 20_000 })

    // Cancel the replacement at the pick stage, before choosing
    // different files (choosing a file is itself what discards the
    // earlier result): the earlier review comes back and the saved
    // account is untouched.
    await page.getByRole('button', { name: 'Replace files' }).click()
    await page.getByRole('button', { name: 'Back to review' }).click()
    await expect(page.getByRole('heading', { name: 'What we found' })).toBeVisible({ timeout: 15_000 })
    expect(await persisted(page)).toEqual(before)

    // Confirm the replacement: the correction lands exactly — the
    // one change reprices the grant to 0. The saved 2020 price row
    // is history the new files no longer imply, and the import never
    // deletes rows the files do not mention, so it stands; on a
    // fresh import it simply never gets created. The unexplained
    // 9,000 shares invent no sale.
    await readVariant()
    await page.getByRole('button', { name: 'Review and save' }).click()
    await expect(page.getByRole('heading', { name: 'Confirm import' })).toBeVisible({ timeout: 15_000 })
    // Reading and previewing the changed files wrote nothing: the
    // snapshot still holds, and the confirmation offers exactly the
    // one repricing change.
    expect(await persisted(page)).toEqual(before)
    await page.getByRole('button', { name: 'Save 1 change', exact: true }).click()
    const correctedGrants = EXPECTED_GRANT_ROWS.map(g =>
      g.year === 2020 && g.type === 'Purchase' ? { ...g, price: 0 } : g)
    await expectPersisted(page, {
      grants: correctedGrants, loans: EXPECTED_LOAN_ROWS,
      prices: EXPECTED_PRICE_ROWS, sales: [],
    })
    await expectGeneratedSales(page, ALL_LOAN_NUMBERS, [9000])
    // The generated sales survive the correction row for row.
    expect((await persisted(page)).sales).toEqual(before.sales)
  })

  test('the workbook alone saves its grants and prices, and invents no loans', async ({ page }, info) => {
    await loginAs(page, `epic-csvonly-${info.retry}-${Date.now()}@e2e.test`, 'Epic CSV Only')
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Get your stock in' })).toBeVisible()
    // The guide promises either file can be uploaded alone. With no
    // statement there is nothing to attach loans to, so the review
    // offers exactly the workbook's own rows: 8 grants and 3 prices.
    await page.getByLabel(/Data for Stock Workbook/).setInputFiles(CSV)
    await page.getByRole('button', { name: 'Read my files', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'What we found' })).toBeVisible({ timeout: 20_000 })
    await expect(page.getByText(/8 new grants/)).toBeVisible()
    await reachConfirm(page)
    await page.getByRole('button', { name: 'Save 11 changes', exact: true }).click()
    await expectPersisted(page, {
      grants: EXPECTED_GRANT_ROWS, loans: [], prices: EXPECTED_PRICE_ROWS, sales: [],
    })
    // No loans were saved, so no payoff sales are generated either.
    await expectGeneratedSales(page, [])
  })

  test('a statement alone is stopped, and nothing is saved', async ({ page }, info) => {
    await loginAs(page, `epic-pdfonly-${info.retry}-${Date.now()}@e2e.test`, 'Epic PDF Only')
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Get your stock in' })).toBeVisible()
    // A statement can be previewed alone, but its loans attach to
    // grants from the workbook: with no workbook the import stops
    // before saving and says why, by name.
    await page.getByLabel('Stock Loan Statement (.pdf)', { exact: true }).setInputFiles(PDF)
    await page.getByRole('button', { name: 'Read my files', exact: true }).click()
    await expect(page.getByText('Import stopped before saving any changes.')).toBeVisible({ timeout: 20_000 })
    // The reason shown is the statement's own totals failing to
    // verify: with no grants read, none of its loans could be
    // derived, so its printed subtotals add up to nothing.
    await expect(page.getByText(/couldn’t verify the totals in your document/)).toBeVisible()
    await expect(page.getByText(/The statement's own subtotal for 2029 is 545,000\.00/)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Review and save' })).toBeHidden()
    expect(await persisted(page)).toEqual(EMPTY)
  })

  test('a blocked read on a populated account leaves every saved row standing', async ({ page }, info) => {
    await loginAs(page, `epic-blocked-full-${info.retry}-${Date.now()}@e2e.test`, 'Epic Blocked Full')
    // Seed the full fixture through the API path the UI uses.
    const analyze = await page.request.post(`${API}/api/epic-import/analyze`, {
      multipart: {
        share_csv: { name: 'epic_share_summary.csv', mimeType: 'text/csv', buffer: fs.readFileSync(CSV) },
        statement_pdf: { name: 'epic_loan_statement.pdf', mimeType: 'application/pdf', buffer: fs.readFileSync(PDF) },
      },
    })
    expect(analyze.ok(), `analyze → ${analyze.status()}`).toBeTruthy()
    const changes = (await analyze.json()).changes
    const preview = await (await page.request.post(`${API}/api/changes/preview`, { data: { changes } })).json()
    const applied = await page.request.post(`${API}/api/changes/apply`, { data: { changes, confirm: preview.confirm } })
    expect(applied.ok(), `apply → ${applied.status()}`).toBeTruthy()
    await expectPersisted(page, FULL)
    const before = await persisted(page)
    expect(before.sales.length).toBe(9)

    // The renamed-column workbook blocks the read. On a populated
    // account the rejection must leave every saved row exactly as it
    // was — the blocked tests on empty accounts cannot prove that.
    const renamed = fs.readFileSync(CSV, 'utf8').replace('Cost Basis of Shares', 'Total Cost Basis')
    const renamedPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'epic-blocked-')), 'shares.csv')
    fs.writeFileSync(renamedPath, renamed)
    await navigateTo(page, 'Import')
    await page.getByLabel(/Data for Stock Workbook/).setInputFiles(renamedPath)
    await page.getByLabel('Stock Loan Statement (.pdf)', { exact: true }).setInputFiles(PDF)
    await page.getByRole('button', { name: 'Read my files', exact: true }).click()
    await expect(page.getByText('Import stopped before saving any changes.')).toBeVisible({ timeout: 20_000 })
    expect(await persisted(page)).toEqual(before)
  })
})

test.describe('Epic import accessibility', () => {
  const tagCard = (page: Page) => page.evaluate(() => {
    const heading = [...document.querySelectorAll('h2')].find(h => h.textContent?.includes('Import from Eureka'))
    heading?.closest('div.flex.flex-col')?.setAttribute('id', 'epic-import-under-test')
  })
  const scanCard = async (page: Page) => {
    await tagCard(page)
    const results = await new AxeBuilder({ page }).include('#epic-import-under-test').withTags(AXE_TAGS).analyze()
    expect(results.violations).toEqual([])
  }
  /** Activate a button the way a keyboard user does: focus, Enter. */
  const pressEnterOn = async (page: Page, name: string | RegExp) => {
    const button = page.getByRole('button', { name })
    await button.focus()
    await expect(button).toBeFocused()
    await page.keyboard.press('Enter')
  }

  for (const theme of ['light', 'dark'] as const) {
    test(`the failed confirmation and the repair states are axe-clean, announced and keyboard-completed — ${theme}`, async ({ browser }, info) => {
      const context = await browser.newContext({
        serviceWorkers: 'block', colorScheme: theme, viewport: { width: 375, height: 812 },
      })
      const page = await context.newPage()
      try {
        const email = `epic-a11y-${theme}-${info.retry}-${Date.now()}@e2e.test`
        await loginAs(page, email, 'Epic A11y')

        // Failed confirmation: the failure is announced in an alert and
        // the state passes the axe gate. The retry is then driven from
        // the keyboard — Tab reaches the retry control, Enter activates
        // it — and the saved result state passes the gate too.
        await page.route('**/api/changes/apply', route => route.fulfill({
          status: 500, contentType: 'application/json', body: '{"detail":"apply exploded"}',
        }))
        await readFixtureFiles(page)
        await reachConfirm(page)
        await page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` }).click()
        const alert = page.getByRole('alert').filter({ hasText: /apply exploded|could not be saved/i }).first()
        await expect(alert).toBeVisible({ timeout: 15_000 })
        await scanCard(page)
        await page.screenshot({ path: info.outputPath(`epic-import-confirm-failed-${theme}.png`), fullPage: true })
        let focused = ''
        for (let i = 0; i < 60 && focused !== 'Review and save'; i++) {
          await page.keyboard.press('Tab')
          focused = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? '')
        }
        expect(focused).toBe('Review and save')
        await page.unroute('**/api/changes/apply')
        await page.keyboard.press('Enter')
        await expect(page.getByRole('heading', { name: 'Confirm import' })).toBeVisible({ timeout: 15_000 })
        await pressEnterOn(page, `Save ${EXPECTED.changes} changes`)
        await expectPersisted(page, FULL)
        await expectGeneratedSales(page, ALL_LOAN_NUMBERS)
        await navigateTo(page, 'Import')
        await scanCard(page)
        await page.screenshot({ path: info.outputPath(`epic-import-saved-${theme}.png`), fullPage: true })

        // Repair, on a fresh account, completed from the keyboard: the
        // blocked state passes, the pasted reply is checked via Enter
        // on 'Check this', and the save completes via Enter throughout.
        const repairEmail = `epic-a11y-repair-${theme}-${info.retry}-${Date.now()}@e2e.test`
        await loginAs(page, repairEmail, 'Epic A11y Repair')
        const clean = await page.request.post(`${API}/api/epic-import/analyze`, {
          multipart: {
            share_csv: { name: 'epic_share_summary.csv', mimeType: 'text/csv', buffer: fs.readFileSync(CSV) },
            statement_pdf: { name: 'epic_loan_statement.pdf', mimeType: 'application/pdf', buffer: fs.readFileSync(PDF) },
          },
        })
        const cleanDraft = (await clean.json()).draft
        const renamed = fs.readFileSync(CSV, 'utf8').replace('Cost Basis of Shares', 'Total Cost Basis')
        const renamedPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'epic-a11y-')), 'shares.csv')
        fs.writeFileSync(renamedPath, renamed)
        await navigateTo(page, 'Import')
        await page.getByLabel(/Data for Stock Workbook/).setInputFiles(renamedPath)
        await page.getByLabel('Stock Loan Statement (.pdf)', { exact: true }).setInputFiles(PDF)
        await page.getByRole('button', { name: 'Read my files', exact: true }).click()
        await expect(page.getByText('Import stopped before saving any changes.')).toBeVisible({ timeout: 20_000 })
        await scanCard(page)
        await page.screenshot({ path: info.outputPath(`epic-import-repair-blocked-${theme}.png`), fullPage: true })
        await page.getByLabel(/Paste the reply/).fill(JSON.stringify(cleanDraft))
        await pressEnterOn(page, 'Check this')
        await expect(page.getByText('Import stopped before saving any changes.')).toBeHidden({ timeout: 20_000 })
        await scanCard(page)
        await page.screenshot({ path: info.outputPath(`epic-import-repaired-${theme}.png`), fullPage: true })
        await pressEnterOn(page, 'Review and save')
        await expect(page.getByRole('heading', { name: 'Confirm import' })).toBeVisible({ timeout: 15_000 })
        await pressEnterOn(page, `Save ${EXPECTED.changes} changes`)
        await expectPersisted(page, FULL)
        await expectGeneratedSales(page, ALL_LOAN_NUMBERS)
      } finally {
        await context.close()
      }
    })

    test(`a failed read is announced and axe-clean — ${theme}`, async ({ browser }, info) => {
      const context = await browser.newContext({
        serviceWorkers: 'block', colorScheme: theme, viewport: { width: 375, height: 812 },
      })
      const page = await context.newPage()
      try {
        await loginAs(page, `epic-a11y-read-${theme}-${info.retry}-${Date.now()}@e2e.test`, 'Epic A11y Read')
        await page.route('**/api/epic-import/analyze', route => route.fulfill({
          status: 500, contentType: 'application/json', body: '{"detail":"read exploded"}',
        }))
        await page.goto('/')
        await expect(page.getByRole('heading', { name: 'Get your stock in' })).toBeVisible()
        await page.getByLabel(/Data for Stock Workbook/).setInputFiles(CSV)
        await page.getByLabel('Stock Loan Statement (.pdf)', { exact: true }).setInputFiles(PDF)
        await page.getByRole('button', { name: 'Read my files', exact: true }).click()
        // The failure is the import card's announced error (role=alert),
        // and the state passes the axe gate in this theme.
        const failure = page.getByRole('alert').filter({ hasText: /read exploded|Could not read/i }).first()
        await expect(failure).toBeVisible({ timeout: 15_000 })
        await scanCard(page)
        await page.screenshot({ path: info.outputPath(`epic-import-read-failed-${theme}.png`), fullPage: true })
        expect(await persisted(page)).toEqual(EMPTY)
      } finally {
        await context.close()
      }
    })

    test(`the failed export state is axe-clean on desktop, and the keyboard retry recovers — ${theme}`, async ({ browser }, info) => {
      const context = await browser.newContext({
        serviceWorkers: 'block', colorScheme: theme, viewport: { width: 375, height: 812 },
      })
      const page = await context.newPage()
      try {
        await loginAs(page, `epic-a11y-export-${theme}-${info.retry}-${Date.now()}@e2e.test`, 'Epic A11y Export')
        await page.setViewportSize({ width: 1280, height: 800 })
        await navigateTo(page, 'Import')
        const tagExportCard = (failure: ReturnType<Page['getByRole']>) => failure.evaluate(el => {
          let node: HTMLElement | null = el as HTMLElement
          while (node && !([...node.querySelectorAll('button')].some(b => b.textContent?.includes('Export to Excel')))) {
            node = node.parentElement
          }
          node?.setAttribute('id', 'export-card-under-test')
        })
        const scanExportCard = async () => {
          const results = await new AxeBuilder({ page })
            .include('#export-card-under-test')
            .withTags(AXE_TAGS)
            .analyze()
          expect(results.violations).toEqual([])
        }
        await page.route('**/api/export/excel', route => route.fulfill({
          status: 500, contentType: 'application/json', body: '{"detail":"export exploded"}',
        }))
        await page.getByRole('button', { name: 'Export to Excel' }).click()
        const failure = page.getByRole('alert').filter({ hasText: /Export failed|export exploded/i }).first()
        await expect(failure).toBeVisible({ timeout: 15_000 })
        await tagExportCard(failure)
        await scanExportCard()
        await page.screenshot({ path: info.outputPath(`epic-export-failed-desktop-${theme}.png`), fullPage: true })
        // Keyboard retry: focus the Export button and press Enter; the
        // download lands, the alert clears, and the recovered state
        // passes the gate as well.
        await page.unroute('**/api/export/excel')
        const downloadPromise = page.waitForEvent('download')
        await pressEnterOn(page, 'Export to Excel')
        const download = await downloadPromise
        expect(download.suggestedFilename()).toBe('Vesting.xlsx')
        await expect(failure).toHaveCount(0)
        await scanExportCard()
      } finally {
        await context.close()
      }
    })
  }
})
