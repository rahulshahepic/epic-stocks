import { generateKeyPairSync, privateDecrypt, constants } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'

if (process.env.RECOVERY_CHROMIUM) {
  test.use({ launchOptions: { executablePath: process.env.RECOVERY_CHROMIUM } })
}

const cases = [
  { fixture: false, railway: false, environment: 'staging', width: 375, theme: 'dark' },
  ...(['staging', 'production'] as const).flatMap(environment => (['light', 'dark'] as const)
    .map(theme => ({ fixture: false, railway: true, environment, width: 375, theme }))),
  ...(['light', 'dark'] as const).flatMap(theme => [375, 1200]
    .map(width => ({ fixture: true, railway: false, environment: 'staging', width, theme }))),
] as const
for (const { fixture, railway, environment, width, theme } of cases) {
  const production = environment === 'production'
  test(fixture ? `Admin MCP card tests a fictional backup (${width}px, ${theme})`
    : railway ? `Admin MCP card seals a Railway ${environment} backup request (${theme})`
      : 'Admin MCP card seals a recovery candidate and displays owner approval', async ({ page }, testInfo) => {
    if (railway) test.slow()
    await page.setViewportSize({ width, height: 812 })
    await page.emulateMedia({ colorScheme: theme as 'light' | 'dark' })
    const run = '20261220T031700Z'
    const candidate = 'a'.repeat(32)
    const destination = 'b'.repeat(64)
    const fictionalDestination = 'c'.repeat(64)
    const identity = 'AGE-SECRET-KEY-1' + 'A'.repeat(58)
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const key = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
    const card = readFileSync('../backend/app/mcp/recovery.html', 'utf8')
    let envelope: Record<string, unknown> | undefined
    let displayedJob: Record<string, unknown> | null = null
    let failRefresh = false
    let submitFailure: 'limited' | 'unconfirmed' | null = null
    let submits = 0
    let statusReads = 0
    let railwayAvailable = railway
    const state = {
      environment,
      railway_card: railway,
      controls_available: true,
      inventory: { destination_id: destination, runs: [run] },
      fixture_inventory: fixture ? { destination_id: fictionalDestination, runs: [run] } : null,
      worker: {
        recover_available: true,
        railway_available: railwayAvailable,
        challenge: { id: candidate, public_key: key, expires_at: new Date(Date.now() + 600000).toISOString() },
        job: null,
      },
    }
    const privateCandidate = 'e'.repeat(32)
    const privateKeys = production ? generateKeyPairSync('rsa', { modulusLength: 2048 }) : null
    const privateWorker = privateKeys && {
      environment, destination_id: destination,
      challenge: { id: privateCandidate, public_key: privateKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        expires_at: new Date(Date.now() + 600000).toISOString() },
      job: null,
    }
    await page.exposeFunction('cardRequest', (name: string, args: Record<string, unknown>) => {
      if (name === 'admin_submit_sealed_recovery_test') {
        submits++
        if (submitFailure === 'limited') return { __rateLimit: true }
        if (submitFailure === 'unconfirmed') return { __error: true }
        envelope = args
        return { queued: true, job_id: args.challenge_id, run_id: run }
      }
      statusReads++
      if (failRefresh) return { __error: true }
      if (privateWorker) return { ...state, railway_worker: envelope
        ? { ...privateWorker, challenge: null, job: displayedJob }
        : privateWorker }
      return envelope ? {
        ...state,
        worker: { ...state.worker, challenge: null, railway_available: railwayAvailable,
          job: displayedJob ?? (railway ? { id: envelope.challenge_id, run_id: run, state: 'railway_verified' } : fixture
            ? { id: candidate, run_id: run, state: 'succeeded', source: 'fixture' }
            : { id: candidate, run_id: run, state: 'awaiting_approval' }) },
      } : { ...state, worker: { ...state.worker, recover_available: true, railway_available: railwayAvailable } }
    })
    await page.route('https://recovery-card.test/card', route => route.fulfill({ body: card, contentType: 'text/html' }))
    await page.route('https://recovery-card.test/', route => route.fulfill({ contentType: 'text/html', body: `
      <!doctype html><html lang="en"><title>Backup recovery test</title>
      <main><iframe title="Backup recovery" sandbox="allow-scripts" src="/card"
        style="width:100%;height:725px;border:0"></iframe></main>
      <script>
        addEventListener('message', async ({source,data}) => {
          if(!data.id) return;
          const value = data.method === 'ui/initialize' ? null :
            await window.cardRequest(data.params.name,data.params.arguments);
          const result = data.method === 'ui/initialize' ? {} : value.__rateLimit ?
            {isError:true,content:[{type:'text',text:'Too many requests from your network'}]} :
            value.__error ? {isError:true} : {structuredContent:value};
          source.postMessage({jsonrpc:'2.0',id:data.id,result},'*');
        });
      </script></html>` }))
    await page.goto('https://recovery-card.test/')
    const frame = page.frameLocator('iframe')
    const keyField = frame.getByLabel('Offline decryption identity')
    await expect(keyField).toBeEditable()
    const audit = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
    expect(audit.violations).toEqual([])
    const refresh = frame.getByRole('button', { name: 'Refresh' })
    await refresh.focus()
    await page.keyboard.press('Tab')
    await expect(frame.getByLabel('Exact backup run (UTC)')).toBeFocused()
    if (privateKeys && privateWorker) {
      await expect(frame.getByRole('heading', { name: 'Private Railway restore' })).toBeVisible()
      await expect(keyField).toHaveAttribute('type', 'password')
      await expect(frame.getByRole('button', { name: 'Prepare recovery' })).toBeHidden()
      if (process.env.RECOVERY_CARD_CAPTURE === '1' && theme === 'light') {
        await frame.locator('main').screenshot({ path: '../screenshots/railway-private-recovery-card-mobile.png' })
      }
      privateWorker.destination_id = fictionalDestination
      await keyField.fill(identity)
      await keyField.press('Enter')
      await expect(frame.getByRole('alert')).toHaveText('Recovery is unavailable for this backup selection.')
      await expect(keyField).toHaveValue('')
      expect(submits).toBe(0)

      privateWorker.destination_id = destination
      await refresh.click()
      await keyField.fill(identity)
      await keyField.press('Enter')
      const result = frame.getByRole('status').and(frame.locator('#result'))
      await expect(result).toHaveText('Railway request queued for ' + run)
      await expect(keyField).toHaveValue('')
      expect(envelope).toMatchObject({ environment, mode: 'railway', run_id: run,
        destination_id: destination, challenge_id: privateCandidate })
      expect(JSON.stringify(envelope)).not.toContain(identity)
      expect(privateDecrypt({ key: privateKeys.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256', oaepLabel: Buffer.from([environment, run, destination, privateCandidate, 'railway'].join('|')) },
      Buffer.from(String(envelope?.sealed_identity), 'base64')).toString()).toBe(identity)

      displayedJob = { id: privateCandidate, run_id: run, state: 'failed', error: 'expired' }
      await refresh.click()
      await expect(result).toHaveText('Recovery request failed · ' + run + ' · The one-time submission expired.')
      for (const error of ['interrupted', 'rollback_failed'] as const) {
        displayedJob = { id: privateCandidate, run_id: run, state: 'failed', error }
        await refresh.click()
        await expect(result).toContainText('A new key is available after the worker checks for an unfinished database.')
        await expect(frame.getByText(/Run Recover backup in GitHub Actions/i)).toHaveCount(0)
        expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
        displayedJob = { id: privateCandidate, run_id: run, state: 'railway_verified' }
        await refresh.click()
        await expect(result).toHaveText('Railway backup restore verified · ' + run)
      }
      expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
      return
    }
    if (railway) {
      await expect(frame.getByRole('heading', { name: 'Railway staging database' })).toBeVisible()
      await expect(frame.getByRole('button', { name: 'Prepare recovery' })).toBeHidden()
      if (process.env.RECOVERY_CARD_CAPTURE === '1' && theme === 'light') {
        await frame.locator('main').screenshot({ path: '../screenshots/railway-staging-recovery-card.png' })
      }
      const checkAlert = async (message: string, screenshot?: string) => {
        await expect(frame.getByRole('alert')).toHaveText(message)
        await expect(keyField).toHaveValue('')
        expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
        if (screenshot) await frame.locator('main').screenshot({ path: testInfo.outputPath(`mcp-card-recovery-${screenshot}-${theme}-mobile.png`) })
      }
      {
        await page.clock.install()
        const idleReads = statusReads
        await page.clock.runFor(16000)
        expect(statusReads).toBe(idleReads)
        submitFailure = 'limited'
        await keyField.fill(identity)
        await keyField.press('Enter')
        await checkAlert('Staging is limiting requests. This card will check again in one minute.', 'cooldown')
        expect(envelope).toBeUndefined()
        await expect(keyField).toHaveValue('')
        await expect(keyField).toBeDisabled()
        const backedOffReads = statusReads
        await page.clock.fastForward(30000)
        expect(statusReads).toBe(backedOffReads)
        const visibility = (hidden: boolean) => frame.locator('html').evaluate((_, next) => {
          Object.defineProperty(document, 'hidden', { configurable: true, value: next })
          document.dispatchEvent(new Event('visibilitychange'))
        }, hidden)
        await visibility(true)
        await page.clock.fastForward(32000)
        expect(statusReads).toBe(backedOffReads)
        await visibility(false)
        await expect(keyField).toBeEditable()
        expect(statusReads).toBe(backedOffReads + 1)
        submitFailure = null
      }
      const callsAfterLimit = submits
      const readsAfterLimit = statusReads
      await keyField.fill('malformed identity')
      await keyField.press('Enter')
      await checkAlert('Paste the complete AGE-SECRET-KEY line into the masked field.')
      expect(submits).toBe(callsAfterLimit)
      expect(statusReads).toBe(readsAfterLimit)

      submitFailure = 'unconfirmed'
      await keyField.fill(identity)
      await keyField.press('Enter')
      await expect.poll(() => statusReads).toBe(readsAfterLimit + 2)
      await expect(keyField).toBeEditable()
      await checkAlert('Staging did not confirm this submission. Check for a new restore status before trying again.', 'unconfirmed')
      await page.clock.fastForward(16000)
      expect(submits).toBe(callsAfterLimit + 1)
      submitFailure = null

      state.inventory.destination_id = fictionalDestination
      await keyField.fill(identity)
      await keyField.press('Enter')
      await checkAlert('Recovery is unavailable for this backup selection.')
      expect(submits).toBe(callsAfterLimit + 1)

      state.worker.challenge.expires_at = '2020-01-01T00:00:00Z'
      await keyField.fill(identity)
      await keyField.press('Enter')
      await checkAlert('Recovery is unavailable for this backup selection.')
      expect(submits).toBe(callsAfterLimit + 1)

      const rotatedCandidate = 'd'.repeat(32)
      const rotatedKeys = generateKeyPairSync('rsa', { modulusLength: 2048 })
      state.worker.challenge = { id: rotatedCandidate,
        public_key: rotatedKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        expires_at: new Date(Date.now() + 600000).toISOString() }
      await keyField.fill(identity)
      await keyField.press('Enter')
      await expect(frame.getByRole('status').filter({ hasText: /Railway backup restore verified/ })).toBeVisible()
      await expect(keyField).toHaveValue('')
      expect(envelope).toMatchObject({ mode: 'railway', run_id: run,
        destination_id: fictionalDestination, challenge_id: rotatedCandidate })
      expect(JSON.stringify(envelope)).not.toContain(identity)
      expect(privateDecrypt({ key: rotatedKeys.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256', oaepLabel: Buffer.from(['staging', run, fictionalDestination, rotatedCandidate, 'railway'].join('|')) },
      Buffer.from(String(envelope?.sealed_identity), 'base64')).toString()).toBe(identity)
      expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])

      displayedJob = { id: rotatedCandidate, run_id: run, state: 'failed', error: 'candidate_failed' }
      await refresh.click()
      await expect(frame.getByRole('status').filter({ hasText: /Recovery request failed/ })).toBeVisible()
      await expect(frame.getByText(/could not be verified/)).toBeVisible()
      await expect(keyField).toBeDisabled()
      expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])

      railwayAvailable = false
      await refresh.click()
      await expect(frame.getByRole('status').filter({ hasText: /Railway staging restore is unavailable/ })).toBeVisible()
      await expect(frame.getByRole('button', { name: 'Verify backup on Railway' })).toBeDisabled()
      expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
      return
    }
    if (fixture) {
      const runs = frame.getByLabel('Exact backup run (UTC)')
      await keyField.fill(identity)
      await runs.focus()
      await page.keyboard.press('ArrowDown')
      await expect(runs).toHaveValue('fixture:' + run)
      await expect(keyField).toHaveValue('')
      await expect(frame.getByRole('button', { name: 'Prepare recovery' })).toBeHidden()
      expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
      if (process.env.RECOVERY_CARD_CAPTURE === '1' && width === 375 && theme === 'dark') {
        await frame.locator('main').screenshot({ path: '../screenshots/admin-recovery-fixture-mobile.png' })
      }
      await page.keyboard.press('Tab')
      await expect(keyField).toBeFocused()
      await keyField.fill(identity)
      await keyField.press('Enter')
      await expect(frame.getByRole('status').filter({ hasText: /Isolated restore verified.*Fictional test backup/ })).toBeVisible()
      expect(envelope).toMatchObject({ source: 'fixture', run_id: run, destination_id: fictionalDestination })
      expect(envelope).not.toHaveProperty('mode')
      expect(JSON.stringify(envelope)).not.toContain(identity)
      expect(privateDecrypt({ key: keys.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256', oaepLabel: Buffer.from(['staging', run, fictionalDestination, candidate, 'fixture'].join('|')) },
      Buffer.from(String(envelope?.sealed_identity), 'base64')).toString()).toBe(identity)
      expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
      return
    }
    await page.keyboard.press('Tab')
    await expect(keyField).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(frame.getByRole('button', { name: 'Test restore' })).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(frame.getByRole('button', { name: 'Prepare recovery' })).toBeFocused()
    await keyField.fill(identity)
    await frame.getByRole('button', { name: 'Prepare recovery' }).click()
    await expect(frame.getByText(/Candidate verified and awaiting owner approval/)).toBeVisible()
    await expect(frame.getByText(new RegExp(candidate))).toBeVisible()
    await expect(frame.getByRole('status').filter({ hasText: /awaiting owner approval/ })).toBeVisible()
    await expect(keyField).toHaveValue('')
    expect(envelope).toMatchObject({ mode: 'recover', run_id: run, destination_id: destination })
    expect(JSON.stringify(envelope)).not.toContain(identity)
    expect(privateDecrypt({ key: keys.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256', oaepLabel: Buffer.from(['staging', run, destination, candidate, 'recover'].join('|')) },
    Buffer.from(String(envelope?.sealed_identity), 'base64')).toString()).toBe(identity)
    expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
    if (process.env.RECOVERY_CARD_CAPTURE === '1') {
      await frame.locator('main').screenshot({ path: '../screenshots/admin-recovery-card-mobile.png' })
    }

    displayedJob = { id: candidate, run_id: run, state: 'failed', error: 'candidate_failed' }
    await refresh.click()
    await expect(frame.getByRole('status').filter({ hasText: /Recovery request failed/ })).toBeVisible()
    await expect(frame.getByText(/could not be verified/)).toBeVisible()
    expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])

    failRefresh = true
    await refresh.click()
    await expect(frame.getByRole('alert')).toContainText('Recovery status is unavailable')
    expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
  })
}
