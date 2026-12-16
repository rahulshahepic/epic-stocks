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
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']

async function grantCount(page: Page) {
  const res = await page.request.get(`${API}/api/grants`)
  expect(res.ok(), `GET /api/grants → ${res.status()}`).toBeTruthy()
  const grants = await res.json()
  expect(Array.isArray(grants), 'grants response is a list').toBeTruthy()
  return (grants as unknown[]).length
}

async function priceCount(page: Page) {
  const res = await page.request.get(`${API}/api/prices`)
  expect(res.ok(), `GET /api/prices → ${res.status()}`).toBeTruthy()
  return ((await res.json()) as unknown[]).length
}

async function importWorkbook(page: Page, file: string) {
  await page.locator('#import-file').setInputFiles(file)
  await expect(page.getByText('Data for each imported sheet will be replaced')).toBeVisible()
  await page.getByRole('button', { name: 'Import', exact: true }).click()
  await expect(page.getByText(/^Imported /)).toBeVisible({ timeout: 15_000 })
}

async function twoImports(page: Page) {
  // First import: the full fixture (12 grants, 21 loans, 8 prices).
  await importWorkbook(page, FIXTURE)
  expect(await grantCount(page)).toBe(12)
  // Second import replaces the Schedule with a single grant. The state
  // before it — all 12 grants — is saved as a backup and listed on the
  // page (this list and its restore button are the documented recovery
  // journey; before this test the page had no way to reach them). The
  // backup holds only the Schedule group: loans and prices are not the
  // import's to back up, and a restore must leave them alone.
  await importWorkbook(page, ONE_GRANT)
  expect(await grantCount(page)).toBe(1)
  const backupRow = page.locator('li', { hasText: '12 grants · 0 prices · 0 loans · 0 loan payments · 0 sales' })
  await expect(backupRow).toBeVisible()
  return backupRow
}


async function expectVisibleFocus(page: Page) {
  const style = await page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null
    if (!el) return null
    const cs = getComputedStyle(el)
    return { outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, boxShadow: cs.boxShadow }
  })
  expect(style, 'an element holds focus').not.toBeNull()
  const visible = (style!.outlineStyle !== 'none' && style!.outlineWidth !== '0px') || style!.boxShadow !== 'none'
  expect(visible, `focus is visible: ${JSON.stringify(style)}`).toBe(true)
}

test.describe('Import backups (browser)', () => {
  test('a backup is listed, its confirmation scopes the restore exactly, cancel changes nothing, and restore reads the old data back', async ({ page }) => {
    await loginAs(page, `backups-${Date.now()}@e2e.test`, 'Backup User')
    await navigateTo(page, 'Import')
    const backupRow = await twoImports(page)

    // Published guide capture: the populated backups list with the row
    // centred in the viewport — a top-aligned scroll leaves the row's
    // Restore control under the sticky bottom navigation.
    await backupRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
    await expect(backupRow.getByRole('button', { name: 'Restore' })).toBeVisible()
    await page.screenshot({ path: '../screenshots/import-backups-light-mobile.png' })

    // Open the confirmation: it names what will be replaced and what
    // stays, group by group, before anything happens.
    await backupRow.getByRole('button', { name: 'Restore' }).click()
    await expect(page.getByText(/Restore this backup\? This cannot be undone/)).toBeVisible()
    await expect(page.getByText('Grants: replaced with the 12 in this backup')).toBeVisible()
    await expect(page.getByText(/Prices: not in this backup — your current prices stay/)).toBeVisible()
    await expect(page.getByText(/Loans: not in this backup — your current loans and their interest checkpoints stay/)).toBeVisible()

    // The open confirmation passes the full axe gate in the light theme.
    const confirmAxe = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(confirmAxe.violations).toEqual([])

    // Published guide capture: the scoped confirmation.
    await page.screenshot({ path: '../screenshots/import-backups-confirm-light-mobile.png' })

    // Cancel: nothing changes.
    await page.getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByText(/Restore this backup\?/)).toHaveCount(0)
    expect(await grantCount(page)).toBe(1)

    // Confirm: the 12 grants are read back, the result is announced as a
    // status, and the groups the backup does not hold — the fixture's
    // 8 prices — are still exactly there.
    await backupRow.getByRole('button', { name: 'Restore' }).click()
    await page.getByRole('button', { name: 'Confirm restore' }).click()
    const status = page.getByText(/Restored 12 grants, 0 prices, 0 loans, 0 loan payments, 0 sales\./)
    await expect(status).toBeVisible()
    await expect(status).toHaveAttribute('role', 'status')
    expect(await grantCount(page)).toBe(12)
    expect(await priceCount(page)).toBe(8)

    // The restored-result state passes the full axe gate too.
    const restoredAxe = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(restoredAxe.violations).toEqual([])

    // Published guide capture: the restored result.
    await page.screenshot({ path: '../screenshots/import-backups-restored-light-mobile.png' })
  })

  test('the confirmation is keyboard-operable and passes axe in dark mode', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' })
    await loginAs(page, `backups-dark-${Date.now()}@e2e.test`, 'Backup User')
    await navigateTo(page, 'Import')
    const backupRow = await twoImports(page)

    // Keyboard: focus the Restore button and open with Enter. Focus lands
    // on Confirm restore; Tab reaches Cancel; Enter closes and focus
    // returns to the Restore button.
    const restore = backupRow.getByRole('button', { name: 'Restore' })
    await restore.focus()
    await page.keyboard.press('Enter')
    await expect(page.getByText(/Restore this backup\?/)).toBeVisible()
    await expect.poll(() => page.evaluate(() =>
      document.activeElement?.textContent?.trim())).toBe('Confirm restore')
    await expectVisibleFocus(page)

    // The dark confirmation — including its Cancel control — passes the
    // full axe gate.
    const darkAxe = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(darkAxe.violations).toEqual([])

    await page.keyboard.press('Tab')
    await expect.poll(() => page.evaluate(() =>
      document.activeElement?.textContent?.trim())).toBe('Cancel')
    await page.keyboard.press('Enter')
    await expect(page.getByText(/Restore this backup\?/)).toHaveCount(0)
    await expect.poll(() => page.evaluate(() =>
      document.activeElement?.textContent?.trim())).toBe('Restore')
    await expectVisibleFocus(page)
    expect(await grantCount(page)).toBe(1)
  })

  test('a failed restore is announced, changes nothing, and can be retried to success', async ({ page }) => {
    await loginAs(page, `backups-fail-${Date.now()}@e2e.test`, 'Backup User')
    await navigateTo(page, 'Import')
    const backupRow = await twoImports(page)

    await page.route('**/api/import/backups/*/restore', route =>
      route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'Restore failed (500)' }) }))
    await backupRow.getByRole('button', { name: 'Restore' }).click()
    await page.getByRole('button', { name: 'Confirm restore' }).click()
    await expect(page.getByRole('alert').filter({ hasText: 'Restore failed' })).toBeVisible()
    expect(await grantCount(page)).toBe(1)

    // The failure state passes the full axe gate, and focus returned to
    // the Restore button when the confirmation closed.
    const failAxe = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(failAxe.violations).toEqual([])
    await expect.poll(() => page.evaluate(() =>
      document.activeElement?.textContent?.trim())).toBe('Restore')
    await page.unroute('**/api/import/backups/*/restore')

    // Retry through the same controls: the restore now lands, focus
    // returns again, and the success state passes the gate as well.
    await backupRow.getByRole('button', { name: 'Restore' }).click()
    await page.getByRole('button', { name: 'Confirm restore' }).click()
    await expect(page.getByText(/Restored 12 grants/)).toBeVisible()
    expect(await grantCount(page)).toBe(12)
    await expect.poll(() => page.evaluate(() =>
      document.activeElement?.textContent?.trim())).toBe('Restore')
    const okAxe = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(okAxe.violations).toEqual([])
  })

  test('a failed restore in dark mode passes axe on the failure state and retries to success', async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: 'dark' })
    await loginAs(page, `backups-fail-dark-${Date.now()}@e2e.test`, 'Backup User')
    await navigateTo(page, 'Import')
    const backupRow = await twoImports(page)

    await page.route('**/api/import/backups/*/restore', route =>
      route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'Restore failed (500)' }) }))
    await backupRow.getByRole('button', { name: 'Restore' }).click()
    await page.getByRole('button', { name: 'Confirm restore' }).click()
    await expect(page.getByRole('alert').filter({ hasText: 'Restore failed' })).toBeVisible()
    const darkFailAxe = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(darkFailAxe.violations).toEqual([])
    await page.screenshot({ path: info.outputPath('import-restore-failed-dark-mobile.png') })
    await expect.poll(() => page.evaluate(() =>
      document.activeElement?.textContent?.trim())).toBe('Restore')
    expect(await grantCount(page)).toBe(1)

    // The dark failure retries through the same controls to the recovered
    // result, which is captured as its own evidence state.
    await page.unroute('**/api/import/backups/*/restore')
    await backupRow.getByRole('button', { name: 'Restore' }).click()
    await page.getByRole('button', { name: 'Confirm restore' }).click()
    await expect(page.getByText(/Restored 12 grants/)).toBeVisible()
    expect(await grantCount(page)).toBe(12)
    const darkOkAxe = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(darkOkAxe.violations).toEqual([])
    await page.screenshot({ path: info.outputPath('import-restore-recovered-dark-mobile.png') })
  })

  test('a failed import retries through the browser and restores the workbook exactly once', async ({ page }, info) => {
    await loginAs(page, `backups-retry-${Date.now()}@e2e.test`, 'Backup User')
    await navigateTo(page, 'Import')

    await page.route('**/api/import/excel*', route =>
      route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'Import failed (500)' }) }))
    await page.locator('#import-file').setInputFiles(FIXTURE)
    await expect(page.getByText('Data for each imported sheet will be replaced')).toBeVisible()
    // The open legacy import confirmation — the state whose copy states
    // the loan dependency closure — passes the full axe gate, and its
    // text names that closure.
    await expect(page.getByText(/a Loans sheet also clears your current loan payments, sales and interest checkpoints/)).toBeVisible()
    const confirmAxe = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(confirmAxe.violations).toEqual([])
    await page.getByRole('button', { name: 'Import', exact: true }).click()
    // The failure is announced as an alert, not only offered as a retry.
    await expect(page.getByRole('alert').filter({ hasText: 'Import failed' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Retry import' })).toBeVisible()
    await page.screenshot({ path: info.outputPath('import-failed-light-mobile.png') })
    expect(await grantCount(page)).toBe(0)
    // The failed-import state (error + retry offer) passes the full gate.
    const importFailAxe = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(importFailAxe.violations).toEqual([])
    await page.unroute('**/api/import/excel*')

    // The retry re-sends the picked file; the workbook lands exactly once
    // (12 grants, no duplicates from the failed attempt).
    await page.getByRole('button', { name: 'Retry import' }).click()
    await expect(page.getByText(/^Imported /)).toBeVisible({ timeout: 15_000 })
    expect(await grantCount(page)).toBe(12)
    expect(await priceCount(page)).toBe(8)
  })

  test('a restored result in dark mode is announced and passes axe', async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: 'dark' })
    await loginAs(page, `backups-restored-dark-${Date.now()}@e2e.test`, 'Backup User')
    await navigateTo(page, 'Import')
    const backupRow = await twoImports(page)

    await backupRow.getByRole('button', { name: 'Restore' }).click()
    await page.getByRole('button', { name: 'Confirm restore' }).click()
    const status = page.getByText(/Restored 12 grants, 0 prices, 0 loans, 0 loan payments, 0 sales\./)
    await expect(status).toBeVisible()
    await expect(status).toHaveAttribute('role', 'status')
    expect(await grantCount(page)).toBe(12)
    const darkRestoredAxe = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(darkRestoredAxe.violations).toEqual([])
    await page.screenshot({ path: info.outputPath('import-restored-dark-mobile.png') })
  })

  test('a failed import in dark mode is announced, passes axe, and retries to success', async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: 'dark' })
    await loginAs(page, `backups-retry-dark-${Date.now()}@e2e.test`, 'Backup User')
    await navigateTo(page, 'Import')

    await page.route('**/api/import/excel*', route =>
      route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'Import failed (500)' }) }))
    await page.locator('#import-file').setInputFiles(FIXTURE)
    await expect(page.getByText('Data for each imported sheet will be replaced')).toBeVisible()
    // The open import confirmation passes the gate in dark too.
    const confirmAxe = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(confirmAxe.violations).toEqual([])
    await page.getByRole('button', { name: 'Import', exact: true }).click()
    await expect(page.getByRole('alert').filter({ hasText: 'Import failed' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Retry import' })).toBeVisible()
    expect(await grantCount(page)).toBe(0)
    const importFailAxe = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(importFailAxe.violations).toEqual([])
    await page.screenshot({ path: info.outputPath('import-failed-dark-mobile.png') })
    await page.unroute('**/api/import/excel*')

    await page.getByRole('button', { name: 'Retry import' }).click()
    await expect(page.getByText(/^Imported /)).toBeVisible({ timeout: 15_000 })
    expect(await grantCount(page)).toBe(12)
  })
})
