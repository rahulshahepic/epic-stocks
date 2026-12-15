import { expect, test } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs } from './helpers'

for (const theme of ['light', 'dark'] as const) {
  test(`admin manages a fictional reviewer through confirmation — ${theme}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
    await loginAs(page, 'admin@e2e.test', 'Fictional administrator')
    await page.goto('/admin#ai-connections')
    const panel = page.getByRole('heading', { name: 'Directory reviewer accounts', exact: true }).locator('..')
    await panel.getByLabel('Reviewer platform').selectOption('anthropic')
    await panel.getByLabel('Reviewer scenario').selectOption('early')
    await panel.getByLabel('Access days').fill('15')
    await panel.getByRole('button', { name: 'Provision reviewer' }).click()
    await expect(panel.getByLabel('Password')).toBeVisible()
    const password = await panel.getByLabel('Password').inputValue()
    expect(password.length > 0).toBe(true)
    const login = (await panel.getByText(/^Login: /).textContent())!.replace(/^Login: /, '')
    const read = async () => (await (await page.request.get('/api/admin/reviewers')).json()).find((row: { login: string }) => row.login === login)
    try {
      expect(await read()).toEqual(expect.objectContaining({ platform: 'anthropic', scenario: 'early', status: 'active' }))
      await panel.getByRole('button', { name: 'Hide credential' }).click()
      await expect(panel.getByLabel('Password')).toHaveCount(0)
      const row = panel.getByRole('listitem').filter({ hasText: login })
      await row.getByRole('button', { name: 'Rotate / extend' }).click()
      await expect(panel.getByLabel('Password')).toBeVisible()
      expect((await panel.getByLabel('Password').inputValue()) !== password).toBe(true)
      await panel.getByRole('button', { name: 'Hide credential' }).click()
      await expect(panel.getByLabel('Password')).toHaveCount(0)
      await row.getByRole('button', { name: 'reset', exact: true }).click()
      await panel.getByRole('button', { name: 'Cancel' }).click()
      expect(await read()).toEqual(expect.objectContaining({ status: 'active' }))
      await row.getByRole('button', { name: 'reset', exact: true }).press('Enter')
      await expect(panel.getByRole('alert')).toContainText('Confirm reset')
      expect(await panel.getByRole('alert').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
      // No secrets in the published or verification images.
      expect((await new AxeBuilder({ page }).include('section:has(select[aria-label="Reviewer platform"])').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
      await panel.getByRole('alert').screenshot({ path: info.outputPath(`reviewer-reset-confirm-${theme}-mobile.png`), style: '.sticky,[aria-label="Mobile navigation"]{visibility:hidden!important}' })
      await panel.getByRole('button', { name: 'Confirm reset' }).press('Enter')
      await expect(panel.getByRole('button', { name: 'Confirm reset' })).toHaveCount(0)
      expect(await read()).toEqual(expect.objectContaining({ status: 'active' }))
      await row.getByRole('button', { name: 'revoke', exact: true }).click()
      await panel.getByRole('button', { name: 'Confirm revoke' }).click()
      await expect.poll(async () => (await read())?.status).toBe('revoked')
      await row.getByRole('button', { name: 'delete', exact: true }).click()
      await panel.getByRole('button', { name: 'Confirm delete' }).click()
      await expect(row).toHaveCount(0)
      expect(await read()).toBeUndefined()
    } finally {
      // Best-effort cleanup even if a test assertion fails, using the same
      // preview/confirmation API (no account outside this fixture is touched).
      const remaining = await read()
      if (remaining) {
        const preview = await page.request.post(`/api/admin/reviewers/${remaining.id}/manage`, { data: { action: 'delete' } })
        if (preview.ok()) await page.request.post(`/api/admin/reviewers/${remaining.id}/manage`, { data: { action: 'delete', confirm: (await preview.json()).confirm } })
      }
    }
  })
}
