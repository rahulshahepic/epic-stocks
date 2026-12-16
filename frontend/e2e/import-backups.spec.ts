import { test, expect, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs, navigateTo } from './helpers'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.resolve(__dirname, '../../test_data/fixture.xlsx')
const ONE_GRANT = path.resolve(__dirname, '../../test_data/one_grant.xlsx')
// Same origin derivation as e2e/helpers.ts: CI serves the app and the API
// from one origin (E2E_BASE_URL/E2E_API_URL on 127.0.0.1:8000); the local
// harness splits them (Vite on 5173 proxying /api to the backend).
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:5173'
const API = process.env.E2E_API_URL ?? BASE

async function grantCount(page: Page) {
  const res = await page.request.get(`${API}/api/grants`)
  expect(res.ok(), `GET /api/grants → ${res.status()}`).toBeTruthy()
  const grants = await res.json()
  expect(Array.isArray(grants), 'grants response is a list').toBeTruthy()
  return (grants as unknown[]).length
}

async function importWorkbook(page: Page, file: string) {
  await page.locator('#import-file').setInputFiles(file)
  await expect(page.getByText('Data for each imported sheet will be replaced')).toBeVisible()
  await page.getByRole('button', { name: 'Import', exact: true }).click()
  await expect(page.getByText(/^Imported /)).toBeVisible({ timeout: 15_000 })
}

test.describe('Import backups (browser)', () => {
  test('an import backup is listed, cancel leaves the data alone, and restore reads the old data back', async ({ page }) => {
    await loginAs(page, `backups-${Date.now()}@e2e.test`, 'Backup User')
    await navigateTo(page, 'Import')

    // First import: the full fixture (12 grants, 21 loans, 8 prices).
    await importWorkbook(page, FIXTURE)
    expect(await grantCount(page)).toBe(12)

    // Second import replaces the Schedule with a single grant. The state
    // before it — all 12 grants — is saved as a backup and listed on the
    // page (this list and its restore button are the documented recovery
    // journey; before this test the page had no way to reach them). The
    // backup holds the sheets the import replaces: here just the Schedule,
    // so it reads 12 grants and zeroes elsewhere; loans and prices are not
    // the import's to back up.
    await importWorkbook(page, ONE_GRANT)
    expect(await grantCount(page)).toBe(1)

    const backupRow = page.locator('li', { hasText: '12 grants · 0 prices · 0 loans · 0 sales' })
    await expect(backupRow).toBeVisible()

    // Cancel: nothing changes.
    await backupRow.getByRole('button', { name: 'Restore' }).click()
    await expect(page.getByText('Replace your current data with this backup?')).toBeVisible()
    await page.getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByText('Replace your current data with this backup?')).toHaveCount(0)
    expect(await grantCount(page)).toBe(1)

    // The populated backups section passes axe.
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze()
    expect(results.violations).toEqual([])

    // Published guide capture: the populated backups list.
    await page.screenshot({ path: '../screenshots/import-backups-light-mobile.png' })

    // Confirm: the 12 grants are read back, in the page message and the API.
    await backupRow.getByRole('button', { name: 'Restore' }).click()
    await page.getByRole('button', { name: 'Confirm restore' }).click()
    await expect(page.getByText(/Restored 12 grants, 0 prices, 0 loans/)).toBeVisible()
    expect(await grantCount(page)).toBe(12)
  })
})
