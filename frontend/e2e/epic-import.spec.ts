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
// (20 changes) against an empty account.
const EXPECTED = { grants: 8, loans: 9, prices: 3, changes: 20 }

async function rows(page: Page, kind: 'grants' | 'loans' | 'prices') {
  const res = await page.request.get(`${API}/api/${kind}`)
  expect(res.ok(), `GET /api/${kind} → ${res.status()}`).toBeTruthy()
  const body = await res.json()
  expect(Array.isArray(body), `${kind} response is a list`).toBeTruthy()
  return (body as unknown[]).length
}

async function counts(page: Page) {
  return {
    grants: await rows(page, 'grants'),
    loans: await rows(page, 'loans'),
    prices: await rows(page, 'prices'),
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
    expect(await counts(page)).toEqual({ grants: 0, loans: 0, prices: 0 })
    await page.screenshot({ path: info.outputPath('epic-import-confirm-failed.png'), fullPage: true })

    await page.unroute('**/api/changes/apply')
    await reachConfirm(page)
    await page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` }).click()
    await expect.poll(() => counts(page), { timeout: 20_000 })
      .toEqual({ grants: EXPECTED.grants, loans: EXPECTED.loans, prices: EXPECTED.prices })
  })

  test('a confirmation made stale by another write is refused, and a fresh preview saves exactly once', async ({ page }, info) => {
    await loginAs(page, `epic-stale-${info.retry}-${Date.now()}@e2e.test`, 'Epic Stale')
    await readFixtureFiles(page)
    await reachConfirm(page)

    // Another write lands between preview and save: the confirmation no
    // longer matches the account, the save is refused, and none of the
    // import's rows are written.
    const moved = await page.request.post(`${API}/api/prices`, {
      data: { effective_date: '2026-01-01', price: 2.0 },
    })
    expect(moved.ok(), `POST /api/prices → ${moved.status()}`).toBeTruthy()
    await page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` }).click()
    await expect(page.getByRole('button', { name: 'Review and save' })).toBeVisible({ timeout: 15_000 })
    expect(await counts(page)).toEqual({ grants: 0, loans: 0, prices: 1 })

    await reachConfirm(page)
    await page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` }).click()
    // The import saved its own 3 prices alongside the 1 written above —
    // exactly once, no duplicates from the refused attempt.
    await expect.poll(() => counts(page), { timeout: 20_000 })
      .toEqual({ grants: EXPECTED.grants, loans: EXPECTED.loans, prices: EXPECTED.prices + 1 })
  })

  test('excluding one price in the review saves the rest exactly', async ({ page }, info) => {
    await loginAs(page, `epic-exclude-${info.retry}-${Date.now()}@e2e.test`, 'Epic Exclude')
    await readFixtureFiles(page)
    await expect(page.getByText(/3 new prices/)).toBeVisible()
    await page.getByText('Review individual records').click()
    // Untick the first price create in the Add group: the save count
    // drops by one before anything is written.
    const addGroup = page.locator('fieldset').filter({ has: page.locator('legend', { hasText: 'Add' }) })
    const boxes = addGroup.getByRole('checkbox')
    const total = await boxes.count()
    let unticked = false
    for (let i = 0; i < total; i++) {
      const label = await boxes.nth(i).locator('xpath=ancestor::label').innerText()
      if (/price/i.test(label)) { await boxes.nth(i).uncheck(); unticked = true; break }
    }
    expect(unticked, 'a price row was offered for exclusion').toBe(true)
    await reachConfirm(page)
    await page.getByRole('button', { name: `Save ${EXPECTED.changes - 1} changes` }).click()
    await expect.poll(() => counts(page), { timeout: 20_000 })
      .toEqual({ grants: EXPECTED.grants, loans: EXPECTED.loans, prices: EXPECTED.prices - 1 })
  })

  test('importing the same files again finds nothing to change', async ({ page }, info) => {
    await loginAs(page, `epic-dupe-${info.retry}-${Date.now()}@e2e.test`, 'Epic Dupe')
    await readFixtureFiles(page)
    await reachConfirm(page)
    await page.getByRole('button', { name: `Save ${EXPECTED.changes} changes` }).click()
    await expect.poll(() => counts(page), { timeout: 20_000 })
      .toEqual({ grants: EXPECTED.grants, loans: EXPECTED.loans, prices: EXPECTED.prices })

    // The same card on the Import page re-reads the same files: the
    // review derives no changes against the saved records.
    await navigateTo(page, 'Import')
    await page.getByLabel(/Data for Stock Workbook/).setInputFiles(CSV)
    await page.getByLabel('Stock Loan Statement (.pdf)', { exact: true }).setInputFiles(PDF)
    await page.getByRole('button', { name: 'Read my files', exact: true }).click()
    await expect(page.getByText('Nothing to change — your account already matches these files.')).toBeVisible({ timeout: 20_000 })
    expect(await counts(page)).toEqual({ grants: EXPECTED.grants, loans: EXPECTED.loans, prices: EXPECTED.prices })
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
    expect(await counts(page)).toEqual({ grants: 0, loans: 0, prices: 0 })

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
    await expect.poll(() => counts(page), { timeout: 20_000 })
      .toEqual({ grants: EXPECTED.grants, loans: EXPECTED.loans, prices: EXPECTED.prices })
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
    expect(await counts(page)).toEqual({ grants: 0, loans: 0, prices: 0 })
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
    expect(await counts(page)).toEqual({ grants: EXPECTED.grants, loans: EXPECTED.loans, prices: EXPECTED.prices })

    await navigateTo(page, 'Import')
    await page.route('**/api/export/excel', route => route.fulfill({
      status: 500, contentType: 'application/json', body: '{"detail":"export exploded"}',
    }))
    await page.getByRole('button', { name: 'Export to Excel' }).click()
    await expect(page.getByRole('alert').filter({ hasText: /Export failed|export exploded/i }).first()).toBeVisible({ timeout: 15_000 })
    await page.screenshot({ path: info.outputPath('epic-export-failed.png'), fullPage: true })

    await page.unroute('**/api/export/excel')
    const downloadPromise = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Export to Excel' }).click()
    const download = await downloadPromise
    expect(download.suggestedFilename()).toBe('Vesting.xlsx')
    const xlsxPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'epic-export-')), 'Vesting.xlsx')
    await download.saveAs(xlsxPath)
    const parts = unzipText(fs.readFileSync(xlsxPath), name => name.startsWith('xl/worksheets/') || name === 'xl/sharedStrings.xml')
    const sheets = [...parts.keys()].filter(k => k.startsWith('xl/worksheets/'))
    expect(sheets.length).toBeGreaterThanOrEqual(5)
    const allXml = [...parts.values()].join('\n')
    // Contents: the imported grants' figures are in the workbook, and
    // the totals are live formulas, not pasted values.
    expect(allXml).toContain('100000')
    expect(allXml).toMatch(/<f[^>]*>/)
    void BASE
  })
})
