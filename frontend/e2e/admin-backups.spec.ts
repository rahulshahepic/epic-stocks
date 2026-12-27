import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs, navigateTo } from './helpers'
import { backupStatus } from './backup-fixtures'

test('Admin can configure backups on a phone and sees cleanup and restore status separately', async ({ page }) => {
  let settings = structuredClone(backupStatus.settings)
  let saved = false
  await page.route('**/api/admin/backups**', async route => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON()
      expect(body.expected_revision).toBe('a'.repeat(64))
      expect(Object.keys(body).sort()).toEqual(['account_id', 'bucket', 'enabled', 'expected_revision', 'recipient', 'retention_days'])
      settings = { enabled: body.enabled, account_id: body.account_id, bucket: body.bucket, recipient: body.recipient, retention_days: body.retention_days }
      saved = true
    }
    await route.fulfill({ json: { ...backupStatus, settings, state: saved ? 'pending' : 'succeeded' } })
  })
  await loginAs(page, process.env.SCREENSHOT_EMAIL || 'admin@e2e.test')
  await navigateTo(page, 'Site Admin')
  await page.getByRole('link', { name: /^Maintenance & Backups/ }).click()
  const panel = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Backups', exact: true }) })
  await expect(panel.getByText('Last backup uploaded successfully')).toBeVisible()
  await expect(panel.getByRole('alert')).toContainText('Retention cleanup failed')
  await expect(panel.getByText(/No successful test restore recorded/)).toBeVisible()
  await panel.getByRole('button', { name: 'Configure backups' }).click()
  await panel.getByLabel('Retention in days').fill('45')
  await expect(panel.getByLabel('Public encryption key')).toHaveValue(backupStatus.settings.recipient)
  await expect(panel.locator('input[type=password]')).toHaveCount(0)
  await panel.evaluate(element => { element.id = 'admin-backup-panel' })
  const audit = await new AxeBuilder({ page }).include('#admin-backup-panel').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
  expect(audit.violations).toEqual([])
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await panel.getByRole('button', { name: 'Save backup settings' }).click()
  await expect(panel.getByText('Settings saved; waiting for the host')).toBeVisible()
  await expect(panel.getByText(/Keep 45 days/)).toBeVisible()
  expect(saved).toBe(true)
})

async function openBackups(page: import('@playwright/test').Page) {
  await loginAs(page, 'admin@e2e.test')
  await navigateTo(page, 'Site Admin')
  await page.getByRole('link', { name: /^Maintenance & Backups/ }).click()
  return page.locator('section').filter({ has: page.getByRole('heading', { name: 'Backups', exact: true }) })
}

for (const [state, label] of [
  ['failed', 'The last backup attempt failed'],
  ['overdue', 'Backup overdue — no successful upload in 26 hours'],
  ['invalid_settings', 'Backup settings need repair'],
  ['disabled', 'Backups are turned off'],
  ['unconfigured', 'Backup setup is incomplete'],
] as const) {
  test(`the backups panel renders the ${state} state`, async ({ page }) => {
    await page.route('**/api/admin/backups**', route => route.fulfill({
      json: {
        ...backupStatus, state,
        settings: state === 'disabled' ? { ...backupStatus.settings, enabled: false } : backupStatus.settings,
      },
    }))
    const panel = await openBackups(page)
    await expect(panel.getByText(label)).toBeVisible()
    await panel.evaluate(element => { element.id = 'admin-backup-panel' })
    const audit = await new AxeBuilder({ page }).include('#admin-backup-panel')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
    expect(audit.violations).toEqual([])
  })
}

test('a duplicate Back up now request surfaces the host refusal', async ({ page }) => {
  let runCalls = 0
  await page.route('**/api/admin/backups**', route => {
    const req = route.request()
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/admin/backups/run') {
      runCalls += 1
      if (runCalls > 1) {
        return route.fulfill({
          status: 409,
          json: { detail: 'A backup was already requested. Wait a minute before trying again.' },
        })
      }
      return route.fulfill({ json: { queued: true } })
    }
    return route.fulfill({ json: backupStatus })
  })
  const panel = await openBackups(page)
  await expect(panel.getByText('Last backup uploaded successfully')).toBeVisible()
  await panel.getByRole('button', { name: 'Back up now' }).click()
  await expect(panel.getByText('Backup requested. Refresh to see the host result; a request is not a completed backup.')).toBeVisible()
  expect(runCalls).toBe(1)
  await panel.getByRole('button', { name: 'Back up now' }).click()
  await expect(panel.getByRole('alert').filter({ hasText: 'already requested' })).toContainText('A backup was already requested. Wait a minute before trying again.')
  expect(runCalls).toBe(2)
})

test('recording a test restore requires the exact confirmation and reads back', async ({ page }) => {
  let recorded: unknown = null
  let restoreTest: unknown = null
  await page.route('**/api/admin/backups**', route => {
    const req = route.request()
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/admin/backups/restore-test') {
      recorded = req.postDataJSON()
      restoreTest = { run_id: '20261114T031700Z', tested_at_utc: '2026-11-15T10:00:00Z' }
      return route.fulfill({ json: { ...backupStatus, restore_test: restoreTest } })
    }
    return route.fulfill({ json: { ...backupStatus, restore_test: restoreTest } })
  })
  const panel = await openBackups(page)
  await expect(panel.getByText(/No successful test restore recorded/)).toBeVisible()
  await panel.getByText('Record a successful test restore').click()
  const record = panel.getByRole('button', { name: 'Record test restore' })
  await expect(record).toBeDisabled()
  await panel.getByRole('checkbox', {
    name: 'I successfully decrypted and restored backup 20261114T031700Z into a separate test database.',
  }).check()
  await expect(record).toBeEnabled()
  await record.click()
  await expect(panel.getByText(/Successful test restore recorded by an admin on/)).toBeVisible()
  await expect(panel.getByText('Test restore recorded as an admin confirmation.')).toBeVisible()
  expect(recorded).toEqual({ run_id: '20261114T031700Z', confirmed: true })
})

test('retained backup selection requires confirmation for the new exact run', async ({ page }) => {
  const older = '20261113T031700Z'
  const latest = '20261114T031700Z'
  const status = { ...backupStatus, restore_inventory: {
    observed_at_utc: '2026-11-14T12:00:00Z', destination_id: 'a'.repeat(64),
    runs: [latest, older], truncated: false,
  } }
  let recorded: unknown = null
  await page.route('**/api/admin/backups**', async route => {
    if (route.request().method() === 'POST') {
      recorded = route.request().postDataJSON()
      return route.fulfill({ json: { ...status, restore_test: {
        run_id: older, tested_at_utc: '2026-11-15T10:00:00Z', source: 'admin_recorded',
      } } })
    }
    return route.fulfill({ json: status })
  })
  const panel = await openBackups(page)
  await panel.getByText('Record a successful test restore').click()
  const record = panel.getByRole('button', { name: 'Record test restore' })
  await panel.getByRole('checkbox', { name: new RegExp(latest) }).check()
  await expect(record).toBeEnabled()
  await panel.getByLabel('Backup run (staging, UTC)').selectOption(older)
  await expect(record).toBeDisabled()
  await panel.getByRole('checkbox', { name: new RegExp(older) }).check()
  await panel.evaluate(element => { element.id = 'admin-backup-panel' })
  const audit = await new AxeBuilder({ page }).include('#admin-backup-panel')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
  expect(audit.violations).toEqual([])
  await expect(page.getByLabel('Backup run (staging, UTC)')).toHaveValue(older)
  await record.click()
  await expect(panel.getByText(/Successful test restore recorded by an admin on/)).toBeVisible()
  expect(recorded).toEqual({ run_id: older, confirmed: true })
})

for (const theme of ['light', 'dark'] as const) {
  test(`production Railway restore seals the key to the private worker (${theme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme })
    const { generateKeyPairSync, privateDecrypt } = await import('node:crypto')
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const run = '20261226T014207Z'
    const challenge = 'c'.repeat(32)
    const destination = 'a'.repeat(64)
    const identity = 'AGE-SECRET-KEY-1' + 'A'.repeat(58)
    let job: unknown = null
    let submitted = 0
    await page.route('**/api/admin/backups**', async route => {
      const path = new URL(route.request().url()).pathname
      if (path.endsWith('/recovery/status')) {
        return route.fulfill({ json: {
          environment: 'production', controls_available: true, worker: null,
          inventory: { observed_at_utc: new Date().toISOString(), destination_id: destination, runs: [run], truncated: false },
          railway_worker: { environment: 'production', destination_id: destination, collected_at: new Date().toISOString(), job,
            challenge: job ? null : { id: challenge,
              public_key: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
              expires_at: new Date(Date.now() + 600000).toISOString() } },
        } })
      }
      if (path.endsWith('/recovery/test')) {
        const body = route.request().postDataJSON()
        expect(JSON.stringify(body)).not.toContain(identity)
        expect(body).toMatchObject({ environment: 'production', mode: 'railway', run_id: run,
          destination_id: destination, challenge_id: challenge })
        const ciphertext = Buffer.from(body.sealed_identity, 'base64')
        const label = Buffer.from(['production', run, destination, challenge, 'railway'].join('|'))
        expect(privateDecrypt({ key: keys.privateKey, oaepHash: 'sha256', oaepLabel: label }, ciphertext).toString()).toBe(identity)
        submitted += 1
        return route.fulfill({ json: { queued: true, job_id: challenge, run_id: run } })
      }
      return route.fulfill({ json: backupStatus })
    })
    const panel = await openBackups(page)
    await panel.getByRole('button', { name: 'Open recovery test' }).click()
    const key = panel.getByLabel('Offline decryption identity')
    await expect(key).toBeEditable()
    await expect(key).toHaveAttribute('type', 'password')
    await key.fill(identity)
    await key.press('Tab')
    const restore = panel.getByRole('button', { name: 'Restore to private Railway database' })
    await expect(restore).toBeFocused()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await restore.press('Enter')
    await expect(panel.getByText(/Test request queued/)).toBeVisible()
    await expect(key).toHaveValue('')
    expect(submitted).toBe(1)
    await panel.evaluate(element => { element.id = 'admin-backup-panel' })
    const refresh = panel.getByRole('button', { name: 'Refresh recovery status' })
    const verified = panel.getByRole('status').filter({ hasText: 'Private Railway restore verified' })
    for (const error of ['interrupted', 'rollback_failed'] as const) {
      job = { id: challenge, run_id: run, destination_id: destination, state: 'failed', error,
        updated_at: new Date().toISOString() }
      await refresh.click()
      const report = panel.getByRole('status').filter({ hasText: 'Recovery request failed' })
      await expect(report).toContainText('A new key is available after the worker checks for an unfinished database.')
      await expect(report.getByText(/Run Recover backup in GitHub Actions/i)).toHaveCount(0)
      expect((await new AxeBuilder({ page }).include('#admin-backup-panel')
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
      job = { id: challenge, run_id: run, destination_id: destination, state: 'railway_verified', error: null,
        updated_at: new Date().toISOString() }
      await refresh.click()
      await expect(verified).toBeVisible()
    }
    expect((await new AxeBuilder({ page }).include('#admin-backup-panel')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
  })

  test(`automated test restore seals a fictional identity and waits for host verification (${theme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme })
    const { generateKeyPairSync } = await import('node:crypto')
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const run = '20261114T031700Z'
    const challenge = 'b'.repeat(32)
    const destination = 'a'.repeat(64)
    const identity = 'AGE-SECRET-KEY-1' + 'A'.repeat(58)
    let job: unknown = null
    let submitted = false
    let recoveryUnavailable = false
    await page.route('**/api/admin/backups**', async route => {
      const path = new URL(route.request().url()).pathname
      if (path.endsWith('/recovery/status')) {
        if (recoveryUnavailable) return route.fulfill({ status: 503, json: { detail: 'fixture unavailable' } })
        return route.fulfill({ json: {
          environment: 'staging', controls_available: true,
          inventory: { observed_at_utc: new Date().toISOString(), destination_id: destination, runs: [run], truncated: false },
          worker: { environment: 'staging', collected_at: new Date().toISOString(), job,
            recover_available: true,
            challenge: { id: challenge, public_key: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
              expires_at: new Date(Date.now() + 600000).toISOString() } },
        } })
      }
      if (path.endsWith('/recovery/test')) {
        const body = route.request().postDataJSON()
        expect(JSON.stringify(body)).not.toContain(identity)
        expect(body).toMatchObject({ environment: 'staging', destination_id: destination, run_id: run, challenge_id: challenge })
        expect(body.sealed_identity).toHaveLength(344)
        submitted = true
        return route.fulfill({ json: { queued: true, job_id: challenge, run_id: run } })
      }
      return route.fulfill({ json: backupStatus })
    })
    const panel = await openBackups(page)
    await panel.getByRole('button', { name: 'Open recovery test' }).click()
    const key = panel.getByLabel('Offline decryption identity')
    await expect(key).toBeEditable()
    await panel.evaluate(element => { element.id = 'admin-backup-panel' })
    const audit = await new AxeBuilder({ page }).include('#admin-backup-panel')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
    expect(audit.violations).toEqual([])
    const refresh = panel.getByRole('button', { name: 'Refresh recovery status' })
    await refresh.focus()
    await page.keyboard.press('Tab')
    await expect(panel.getByRole('button', { name: 'Close' })).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(panel.getByLabel('Exact backup run (UTC)')).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(key).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(panel.getByRole('button', { name: 'Test restore', exact: true })).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(panel.getByRole('button', { name: 'Prepare recovery' })).toBeFocused()
    await key.fill(identity)
    await key.press('Enter')
    await expect(panel.getByText(/Test request queued/)).toBeVisible()
    expect(submitted).toBe(true)
    await expect(key).toHaveValue('')
    await expect(panel.getByText('Isolated restore verified')).toHaveCount(0)
    job = { id: challenge, run_id: run, destination_id: destination, state: 'succeeded', error: null, updated_at: new Date().toISOString() }
    await refresh.click()
    await expect(panel.getByText('Isolated restore verified')).toBeVisible()
    await expect(panel.getByRole('status').filter({ hasText: 'Isolated restore verified' })).toBeVisible()
    expect((await new AxeBuilder({ page }).include('#admin-backup-panel')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
  
    job = { id: challenge, run_id: run, destination_id: destination, source: 'fixture',
      state: 'succeeded', error: null, updated_at: new Date().toISOString() }
    await refresh.click()
    await expect(panel.getByRole('status').filter({ hasText: 'Isolated restore verified' }))
      .toContainText('Fictional test backup')
    expect((await new AxeBuilder({ page }).include('#admin-backup-panel')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
  
    job = { id: challenge, run_id: run, destination_id: destination, state: 'awaiting_approval', error: null,
      updated_at: new Date().toISOString() }
    await refresh.click()
    await expect(panel.getByRole('status').filter({ hasText: 'awaiting owner approval' })).toBeVisible()
    await expect(panel.getByText(/Run Recover backup in GitHub Actions/)).toBeVisible()
    expect((await new AxeBuilder({ page }).include('#admin-backup-panel')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
  
    job = { id: challenge, run_id: run, destination_id: destination, state: 'failed', error: 'candidate_failed',
      updated_at: new Date().toISOString() }
    await refresh.click()
    await expect(panel.getByRole('status').filter({ hasText: 'Recovery request failed' })).toBeVisible()
    await expect(panel.getByText(/could not be opened or verified/)).toBeVisible()
    expect((await new AxeBuilder({ page }).include('#admin-backup-panel')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
  
    recoveryUnavailable = true
    await refresh.click()
    await expect(panel.getByRole('alert').filter({ hasText: 'Recovery status is unavailable' }))
      .toContainText('Recovery status is unavailable')
  })
}
