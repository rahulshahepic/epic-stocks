import { generateKeyPairSync, privateDecrypt, constants } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'

if (process.env.RECOVERY_CHROMIUM) {
  test.use({ launchOptions: { executablePath: process.env.RECOVERY_CHROMIUM } })
}

test('Admin MCP card seals a recovery candidate and displays owner approval', async ({ page }) => {
  const run = '20261220T031700Z'
  const candidate = 'a'.repeat(32)
  const destination = 'b'.repeat(64)
  const identity = 'AGE-SECRET-KEY-1' + 'A'.repeat(58)
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const key = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const card = readFileSync('../backend/app/mcp/recovery.html', 'utf8')
  let envelope: Record<string, unknown> | undefined
  const state = {
    environment: 'staging',
    controls_available: true,
    inventory: { destination_id: destination, runs: [run] },
    worker: {
      recover_available: true,
      challenge: { id: candidate, public_key: key, expires_at: new Date(Date.now() + 600000).toISOString() },
      job: null,
    },
  }
  await page.exposeFunction('cardRequest', (name: string, args: Record<string, unknown>) => {
    if (name === 'admin_submit_sealed_recovery_test') {
      envelope = args
      return { queued: true, job_id: candidate, run_id: run }
    }
    return envelope ? {
      ...state,
      worker: { ...state.worker, challenge: null, job: { id: candidate, run_id: run, state: 'awaiting_approval' } },
    } : state
  })
  await page.route('https://recovery-card.test/card', route => route.fulfill({ body: card, contentType: 'text/html' }))
  await page.route('https://recovery-card.test/', route => route.fulfill({ contentType: 'text/html', body: `
    <!doctype html><html lang="en"><title>Backup recovery test</title>
    <main><iframe title="Backup recovery" sandbox="allow-scripts" src="/card"
      style="width:100%;height:725px;border:0"></iframe></main>
    <script>
      addEventListener('message', async ({source,data}) => {
        if(!data.id) return;
        const result = data.method === 'ui/initialize' ? {} :
          {structuredContent: await window.cardRequest(data.params.name,data.params.arguments)};
        source.postMessage({jsonrpc:'2.0',id:data.id,result},'*');
      });
    </script></html>` }))
  await page.goto('https://recovery-card.test/')
  const frame = page.frameLocator('iframe')
  const keyField = frame.getByLabel('Offline decryption identity')
  await expect(keyField).toBeEditable()
  const audit = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()
  expect(audit.violations).toEqual([])
  await keyField.fill(identity)
  await frame.getByRole('button', { name: 'Prepare recovery' }).click()
  await expect(frame.getByText(/Candidate verified and awaiting owner approval/)).toBeVisible()
  await expect(frame.getByText(new RegExp(candidate))).toBeVisible()
  await expect(keyField).toHaveValue('')
  expect(envelope).toMatchObject({ mode: 'recover', run_id: run, destination_id: destination })
  expect(JSON.stringify(envelope)).not.toContain(identity)
  expect(privateDecrypt({ key: keys.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING,
    oaepHash: 'sha256', oaepLabel: Buffer.from(['staging', run, destination, candidate, 'recover'].join('|')) },
  Buffer.from(String(envelope?.sealed_identity), 'base64')).toString()).toBe(identity)
  if (process.env.RECOVERY_CARD_CAPTURE === '1') {
    await frame.locator('main').screenshot({ path: '../screenshots/admin-recovery-card-mobile.png' })
  }
})
