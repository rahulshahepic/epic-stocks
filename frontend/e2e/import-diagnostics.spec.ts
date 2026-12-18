import { test, expect } from '@playwright/test'
import { loginAs } from './helpers'
import path from 'path'
import { fileURLToPath } from 'url'
import fs from 'fs'
import os from 'os'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const NOT_AN_EXPORT = path.resolve(__dirname, '../../test_data/not_an_export.xlsx')
const EPIC_CSV = path.resolve(__dirname, '../../test_data/epic_share_summary.csv')
const EPIC_PDF = path.resolve(__dirname, '../../test_data/epic_loan_statement.pdf')
// Same origin derivation as e2e/helpers.ts: CI serves the app and the API
// from one origin (E2E_BASE_URL/E2E_API_URL on 127.0.0.1:8000); the local
// harness splits them (Vite on 5173 proxying /api to the backend).
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:5173'
const API = process.env.E2E_API_URL ?? BASE

test.describe('Import diagnostics (browser)', () => {
  test('a workbook that is not an export is refused, and a real export is compared against the Epic files', async ({ page }) => {
    await loginAs(page, 'admin@e2e.test', 'Admin User')
    await page.goto(`${BASE}/import-diagnostics`)
    await expect(page.getByRole('heading', { name: 'Import diagnostics' })).toBeVisible()

    // Rejection: a workbook that is neither the app's export nor a holdings
    // report is refused with the reason on the page, not compared against
    // the wrong baseline.
    await page.locator('#diag-export').setInputFiles(NOT_AN_EXPORT)
    await page.locator('#diag-csv').setInputFiles(EPIC_CSV)
    await page.locator('#diag-pdf').setInputFiles(EPIC_PDF)
    await page.getByRole('button', { name: 'Compare' }).click()
    await expect(page.getByText(/That workbook is neither the Import tab's export/)).toBeVisible({ timeout: 15_000 })

    // Comparison: export this (empty) account through the API, then compare
    // that genuine export against the synthetic Epic files. The importer
    // derives grants/loans/prices the account does not have, so the report
    // lists differences with their rule ids and offers the Markdown report.
    const exported = await page.request.get(`${API}/api/export/excel`)
    expect(exported.ok()).toBeTruthy()
    const exportPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'diag-')), 'Vesting.xlsx')
    fs.writeFileSync(exportPath, await exported.body())

    await page.goto(`${BASE}/import-diagnostics`)
    await page.locator('#diag-export').setInputFiles(exportPath)
    await page.locator('#diag-csv').setInputFiles(EPIC_CSV)
    await page.locator('#diag-pdf').setInputFiles(EPIC_PDF)
    await page.getByRole('button', { name: 'Compare' }).click()

    await expect(page.getByText(/grants \/ \d+ loans \/ \d+ prices derived/)).toBeVisible({ timeout: 15_000 })
    await expect(page.getByRole('button', { name: 'Download report (.md)' })).toBeVisible()
    // The difference rows name the rule behind each one (ids like G3 are
    // the vocabulary of backend/app/epic_import/RULES.md).
    const firstRow = page.locator('table tbody tr').first()
    await expect(firstRow).toBeVisible()
    await expect(firstRow.locator('td').first()).toContainText(/^[A-Z]\d{1,2}$/)
    // The downloaded Markdown report carries the same rule ids.
    const downloadPromise = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Download report (.md)' }).click()
    const download = await downloadPromise
    const reportPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'diag-report-')), 'report.md')
    await download.saveAs(reportPath)
    const report = fs.readFileSync(reportPath, 'utf8')
    expect(report).toMatch(/\b[A-Z]\d{1,2}\b/)
    expect(report.toLowerCase()).toContain('import')
  })

  test('a non-admin is turned away, and an export that is not a workbook is refused by name', async ({ page }) => {
    // The page is admin-only: a signed-in ordinary user is redirected
    // to their dashboard and never sees the comparison surface.
    await loginAs(page, 'diag-user@e2e.test', 'Ordinary User')
    await page.goto(`${BASE}/import-diagnostics`)
    await expect(page.getByRole('heading', { name: 'Import diagnostics' })).toHaveCount(0)
    await expect(page).toHaveURL(`${BASE}/`)

    // Garbage bytes under an .xlsx name are refused with the reason on
    // the page; no report is produced.
    await loginAs(page, 'admin@e2e.test', 'Admin User')
    await page.goto(`${BASE}/import-diagnostics`)
    await expect(page.getByRole('heading', { name: 'Import diagnostics' })).toBeVisible()
    const junkPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'diag-junk-')), 'Vesting.xlsx')
    fs.writeFileSync(junkPath, 'this is not a workbook at all')
    await page.locator('#diag-export').setInputFiles(junkPath)
    await page.locator('#diag-csv').setInputFiles(EPIC_CSV)
    await page.getByRole('button', { name: 'Compare' }).click()
    await expect(page.getByText('export xlsx is not a valid file of that type')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByRole('button', { name: 'Download report (.md)' })).toHaveCount(0)
  })

  test('Epic files in the wrong slots are refused or named, never silently compared', async ({ page }) => {
    await loginAs(page, 'admin@e2e.test', 'Admin User')
    const exported = await page.request.get(`${API}/api/export/excel`)
    expect(exported.ok()).toBeTruthy()
    const exportPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'diag-')), 'Vesting.xlsx')
    fs.writeFileSync(exportPath, await exported.body())

    // The workbook in the statement slot fails the PDF check: the
    // refusal names the slot, and no report is produced.
    await page.goto(`${BASE}/import-diagnostics`)
    await expect(page.getByRole('heading', { name: 'Import diagnostics' })).toBeVisible()
    await page.locator('#diag-export').setInputFiles(exportPath)
    await page.locator('#diag-csv').setInputFiles(EPIC_CSV)
    await page.locator('#diag-pdf').setInputFiles(EPIC_CSV)
    await page.getByRole('button', { name: 'Compare' }).click()
    await expect(page.getByText('statement PDF is not a valid file of that type')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByRole('button', { name: 'Download report (.md)' })).toHaveCount(0)

    // The statement in the workbook slot parses as a CSV with no
    // Grant column: the report names that instead of deriving rows
    // from the wrong file, and nothing is counted as derived.
    await page.goto(`${BASE}/import-diagnostics`)
    await page.locator('#diag-export').setInputFiles(exportPath)
    await page.locator('#diag-csv').setInputFiles(EPIC_PDF)
    await page.locator('#diag-pdf').setInputFiles(EPIC_PDF)
    await page.getByRole('button', { name: 'Compare' }).click()
    await expect(page.getByText(/CSV has no 'Grant' column/)).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText(/0 grants \/ 0 loans \/ 0 prices derived/)).toBeVisible()
  })
})
