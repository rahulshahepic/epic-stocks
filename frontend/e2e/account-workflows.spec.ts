import { createHmac } from 'node:crypto'
import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { loginAs } from './helpers'

const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:5173'

for (const theme of ['light', 'dark'] as const) {
  test(`invitation landing and acceptance persist and revoked links are rejected — ${theme}`, async ({ page, browser }, info) => {
    const recipient = `fixture-recipient-${theme}-${info.retry}@example.com`
    await loginAs(page, `fixture-sender-${theme}-${info.retry}@example.com`, 'Fictional inviter')
    const invite = await page.request.post('/api/sharing/invite', { data: { email: recipient } })
    await expect(invite).toBeOK()
    const invitation = await invite.json()
    const path = `/invite?code=${encodeURIComponent(invitation.short_code)}`
    const visitor = await browser.newContext({ baseURL, colorScheme: theme, viewport: { width: 375, height: 812 } })
    try {
      const landing = await visitor.newPage()
      await landing.goto(path)
      await expect(landing.getByText(/Fictional inviter has invited you/)).toBeVisible()
      expect((await new AxeBuilder({ page: landing }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
      await landing.screenshot({ path: info.outputPath(`invite-landing-${theme}-mobile.png`) })
    } finally { await visitor.close() }
    const signedIn = await browser.newContext({ baseURL, colorScheme: theme, viewport: { width: 375, height: 812 } })
    try {
      const receiver = await signedIn.newPage()
      await loginAs(receiver, recipient)
      await receiver.goto(path)
      await expect(receiver).toHaveURL(/\/$/)
      const received = await (await receiver.request.get('/api/sharing/received')).json()
      expect(received).toEqual([expect.objectContaining({ id: invitation.id })])
      const sent = await (await page.request.get('/api/sharing/sent')).json()
      expect(sent).toContainEqual(expect.objectContaining({ id: invitation.id, status: 'accepted', invitee_account_email: recipient }))
      await expect(await page.request.delete(`/api/sharing/invite/${invitation.id}`)).toBeOK()
      await receiver.goto(path)
      await expect(receiver.getByText(/This invitation has been revoked/)).toBeVisible()
      expect(await (await receiver.request.get('/api/sharing/received')).json()).toEqual([])
    } finally { await signedIn.close() }
  })

  test(`notice unsubscribe preserves or disables email as chosen — ${theme}`, async ({ page, browser }, info) => {
    // The two isolated test runners use these fixture-only JWT secrets. Never
    // generate links for an external deployment or require its signing secret.
    test.skip(!['localhost', '127.0.0.1', 'e2e-app'].includes(new URL(baseURL).hostname), 'Requires isolated test server')
    const email = `fictional+unsubscribe-${theme}-${info.retry}@example.com`
    await loginAs(page, email)
    await expect(await page.request.put('/api/notifications/email?enabled=true')).toBeOK()
    await expect(await page.request.put('/api/notifications/announcements?enabled=true')).toBeOK()
    const secret = process.env.SCREENSHOT_EMAIL ? 'screenshots-secret' : 'e2e-test-secret'
    const token = createHmac('sha256', `unsubscribe:${secret}`).update(`${email}:announcement`).digest('hex')
    const path = `/unsubscribe?type=announcement&email=${encodeURIComponent(email)}&token=${token}`
    const visitor = await browser.newContext({ baseURL, colorScheme: theme, viewport: { width: 375, height: 812 } })
    try {
      const unsubscribe = await visitor.newPage()
      await unsubscribe.goto(path)
      const notice = unsubscribe.getByRole('checkbox', { name: 'System-wide notices' })
      const all = unsubscribe.getByRole('checkbox', { name: 'Email notifications' })
      await expect(notice).toBeChecked()
      await expect(all).toBeChecked()
      expect((await new AxeBuilder({ page: unsubscribe }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
      await unsubscribe.screenshot({ path: info.outputPath(`system-wide-notice-unsubscribe-${theme}-mobile.png`) })
      const readEmail = async () => (await (await page.request.get('/api/notifications/email')).json()).enabled
      const readNotices = async () => (await (await page.request.get('/api/notifications/announcements')).json()).enabled
      await notice.uncheck()
      await unsubscribe.getByRole('button', { name: 'Save preferences' }).press('Enter')
      await expect(unsubscribe.getByText('You have been unsubscribed.')).toBeVisible()
      expect(await readEmail()).toBe(true)
      expect(await readNotices()).toBe(false)
      await unsubscribe.reload()
      await expect(notice).not.toBeChecked()
      await expect(all).toBeChecked()
      await all.uncheck()
      await unsubscribe.getByRole('button', { name: 'Save preferences' }).press('Enter')
      await expect(unsubscribe.getByText('You have been unsubscribed.')).toBeVisible()
      expect(await readEmail()).toBe(false)
      expect(await readNotices()).toBe(false)
    } finally { await visitor.close() }
  })
}
