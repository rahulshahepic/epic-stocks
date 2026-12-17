import { test, expect, type Page } from '@playwright/test'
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
// Same origin derivation as e2e/helpers.ts: CI serves the app and the API
// from one origin (E2E_BASE_URL/E2E_API_URL on 127.0.0.1:8000); the local
// harness splits them (Vite on 5173 proxying /api to the backend).
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:5173'
const API = process.env.E2E_API_URL ?? BASE
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']

// The synthetic Eureka fixture pair derives 8 grants, 9 loans and 3 prices
// (20 changes) against an empty account. The persisted rows must equal
// these keyed values exactly — counts alone would pass with the wrong
// price excluded or a wrong amount saved.
const EXPECTED = { grants: 8, loans: 9, prices: 3, changes: 20 }
const EXPECTED_GRANTS: Record<string, number> = {
  '2020|Catch-Up': 20000, '2020|Purchase': 100000,
  '2021|Bonus': 8000, '2021|Purchase': 200000,
  '2022|Bonus': 5000, '2022|Purchase': 300000,
  '2023|Bonus': 6000, '2023|Free': 40000,
}
const EXPECTED_LOANS: Record<string, number> = {
  '2020|Catch-Up|Tax|2021': 30000, '2020|Catch-Up|Tax|2022': 10000,
  '2020|Purchase|Purchase|2020': 500000, '2020|Purchase|Interest|2021': 5000,
  '2021|Purchase|Purchase|2021': 1200000, '2021|Purchase|Interest|2022': 18000,
  '2022|Bonus|Interest|2023': 7000, '2022|Bonus|Tax|2023': 25000,
  '2022|Purchase|Purchase|2022': 2000000,
}
const EXPECTED_PRICES: Record<string, number> = {
  '2020-01-01': 10, '2021-01-01': 12, '2022-01-01': 15,
}

interface Persisted {
  grants: Record<string, number>
  loans: Record<string, number>
  prices: Record<string, number>
  sales: Array<{ shares: number, notes: string }>
}

/** The account's actual persisted rows, normalized to keyed values. */
async function persisted(page: Page): Promise<Persisted> {
  const get = async (kind: string) => {
    const res = await page.request.get(`${API}/api/${kind}`)
    expect(res.ok(), `GET /api/${kind} → ${res.status()}`).toBeTruthy()
    return res.json() as Promise<Array<Record<string, unknown>>>
  }
  const grants = Object.fromEntries((await get('grants')).map(
    g => [`${g.year}|${g.type}`, g.shares as number]))
  const loans = Object.fromEntries((await get('loans')).map(
    l => [`${l.grant_year}|${l.grant_type}|${l.loan_type}|${l.loan_year}`, l.amount as number]))
  const prices = Object.fromEntries((await get('prices')).map(
    p => [p.effective_date as string, p.price as number]))
  const sales = (await get('sales')).map(
    s => ({ shares: s.shares as number, notes: s.notes as string }))
  return { grants, loans, prices, sales }
}

const EMPTY: Persisted = { grants: {}, loans: {}, prices: {}, sales: [] }
const FULL: Persisted = {
  grants: EXPECTED_GRANTS, loans: EXPECTED_LOANS, prices: EXPECTED_PRICES,
  sales: [],
}

/** Poll until the persisted rows equal the expectation (sales aside). */
async function expectPersisted(page: Page, want: Persisted) {
  const rows = { grants: want.grants, loans: want.loans, prices: want.prices }
  await expect.poll(async () => {
    const p = await persisted(page)
    return { grants: p.grants, loans: p.loans, prices: p.prices }
  }, { timeout: 20_000 }).toEqual(rows)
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
      status: 500, contentType: 'application/json', body: '{"detail":"apply exploded"}',
    }))
    await page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` }).click()
    await expect(page.getByText(/apply exploded|could not be saved/i).first()).toBeVisible({ timeout: 15_000 })
    expect(await persisted(page)).toEqual(EMPTY)
    await page.screenshot({ path: info.outputPath('epic-import-confirm-failed.png'), fullPage: true })

    await page.unroute('**/api/changes/apply')
    await reachConfirm(page)
    await page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` }).click()
    await expectPersisted(page, FULL)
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
      grants: {}, loans: {}, prices: { '2026-01-01': 2 }, sales: [],
    })

    await reachConfirm(page)
    await page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` }).click()
    // The import saved its own rows alongside the intervening one —
    // exactly once, no duplicates from the refused attempt, and the
    // intervening row is unchanged.
    await expectPersisted(page, {
      grants: EXPECTED_GRANTS, loans: EXPECTED_LOANS,
      prices: { ...EXPECTED_PRICES, '2026-01-01': 2 }, sales: [],
    })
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
      grants: EXPECTED_GRANTS, loans: EXPECTED_LOANS,
      prices: { '2020-01-01': 10, '2021-01-01': 12 }, sales: [],
    })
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
      grants: EXPECTED_GRANTS, loans: EXPECTED_LOANS,
      prices: { '2020-01-01': 10, '2021-01-01': 12 }, sales: [],
    })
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
      grants: EXPECTED_GRANTS, loans: EXPECTED_LOANS,
      prices: { '2021-01-01': 12, '2022-01-01': 15 }, sales: [],
    })
    const { sales } = await persisted(page)
    expect(sales).toHaveLength(EXPECTED.loans)
    for (const sale of sales) {
      expect(sale.notes).toMatch(/^Auto-generated payoff sale/)
      expect(sale.shares).not.toBe(9000)
    }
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
    // Fixture-keyed contents: the Schedule carries the largest grant,
    // Loans the largest loan, Prices every derived price row.
    expect(parts.get('xl/worksheets/sheet1.xml')).toContain('<v>300000</v>')
    expect(parts.get('xl/worksheets/sheet2.xml')).toContain('<v>2000000</v>')
    const pricesSheet = parts.get('xl/worksheets/sheet7.xml') ?? ''
    for (const [date, price] of Object.entries(EXPECTED_PRICES)) {
      // Dates are stored as Excel serials (days since 1899-12-30).
      const [y, m, d] = date.split('-').map(Number)
      const serial = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86_400_000)
      expect(pricesSheet).toContain(`<v>${serial}</v>`)
      expect(pricesSheet).toContain(`<v>${price}</v>`)
    }
    // Totals are live formulas referencing the Schedule, not values.
    expect(parts.get('xl/worksheets/sheet8.xml')).toMatch(/<f[^>]*>Schedule!C3<\/f>/)
    void BASE
  })
})

test.describe('Epic import accessibility', () => {
  for (const theme of ['light', 'dark'] as const) {
    test(`the failed confirmation and the repair states are axe-clean and announced — ${theme}`, async ({ browser }, info) => {
      const context = await browser.newContext({
        serviceWorkers: 'block', colorScheme: theme, viewport: { width: 375, height: 812 },
      })
      const page = await context.newPage()
      try {
        const email = `epic-a11y-${theme}-${info.retry}-${Date.now()}@e2e.test`
        await loginAs(page, email, 'Epic A11y')
        const tagCard = () => page.evaluate(() => {
          const heading = [...document.querySelectorAll('h2')].find(h => h.textContent?.includes('Import from Eureka'))
          heading?.closest('div.flex.flex-col')?.setAttribute('id', 'epic-import-under-test')
        })
        const scanCard = async () => {
          await tagCard()
          const results = await new AxeBuilder({ page }).include('#epic-import-under-test').withTags(AXE_TAGS).analyze()
          expect(results.violations).toEqual([])
        }

        // Failed confirmation: the failure is announced in an alert,
        // the state passes the axe gate, and the retry control is
        // reachable and operable from the keyboard.
        await page.route('**/api/changes/apply', route => route.fulfill({
          status: 500, contentType: 'application/json', body: '{"detail":"apply exploded"}',
        }))
        await readFixtureFiles(page)
        await reachConfirm(page)
        await page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` }).click()
        const alert = page.getByRole('alert').filter({ hasText: /apply exploded|could not be saved/i }).first()
        await expect(alert).toBeVisible({ timeout: 15_000 })
        await scanCard()
        await page.screenshot({ path: info.outputPath(`epic-import-confirm-failed-${theme}.png`), fullPage: true })
        let focused = ''
        for (let i = 0; i < 60 && focused !== 'Review and save'; i++) {
          await page.keyboard.press('Tab')
          focused = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? '')
        }
        expect(focused).toBe('Review and save')
        await page.unroute('**/api/changes/apply')

        // Repair: the blocked state and the repaired state both pass.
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
        await scanCard()
        await page.getByLabel(/Paste the reply/).fill(JSON.stringify(cleanDraft))
        await page.getByRole('button', { name: 'Check this' }).click()
        await expect(page.getByText('Import stopped before saving any changes.')).toBeHidden({ timeout: 20_000 })
        await scanCard()
        await page.screenshot({ path: info.outputPath(`epic-import-repaired-${theme}.png`), fullPage: true })
      } finally {
        await context.close()
      }
    })
  }

  test('the failed export state is axe-clean on desktop', async ({ browser }, info) => {
    const context = await browser.newContext({
      serviceWorkers: 'block', viewport: { width: 375, height: 812 },
    })
    const page = await context.newPage()
    try {
      await loginAs(page, `epic-a11y-export-${info.retry}-${Date.now()}@e2e.test`, 'Epic A11y Export')
      await page.setViewportSize({ width: 1280, height: 800 })
      await navigateTo(page, 'Import')
      await page.route('**/api/export/excel', route => route.fulfill({
        status: 500, contentType: 'application/json', body: '{"detail":"export exploded"}',
      }))
      await page.getByRole('button', { name: 'Export to Excel' }).click()
      const failure = page.getByRole('alert').filter({ hasText: /Export failed|export exploded/i }).first()
      await expect(failure).toBeVisible({ timeout: 15_000 })
      // Tag the smallest card that holds both the failure and the
      // retry control, and scan exactly that region.
      await failure.evaluate(el => {
        let node: HTMLElement | null = el as HTMLElement
        while (node && !([...node.querySelectorAll('button')].some(b => b.textContent?.includes('Export to Excel')))) {
          node = node.parentElement
        }
        node?.setAttribute('id', 'export-card-under-test')
      })
      const results = await new AxeBuilder({ page })
        .include('#export-card-under-test')
        .withTags(AXE_TAGS)
        .analyze()
      expect(results.violations).toEqual([])
      await page.screenshot({ path: info.outputPath('epic-export-failed-desktop.png'), fullPage: true })
    } finally {
      await context.close()
    }
  })
})
