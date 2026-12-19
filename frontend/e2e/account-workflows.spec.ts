import { createHmac } from 'node:crypto'
import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { loginAs, navigateTo } from './helpers'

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
      expect((await new AxeBuilder({ page: receiver }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
      await receiver.screenshot({ path: info.outputPath(`invite-revoked-${theme}-mobile.png`) })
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

for (const theme of ['light', 'dark'] as const) {
  for (const viewport of ['mobile', 'desktop'] as const) {
    test(`sharing requires sender approval for a different account — ${theme} / ${viewport}`, async ({ page, browser }, info) => {
      test.setTimeout(90000)
      const id = `${theme}-${viewport}-${info.retry}`
      const requester = `sam-${id}@example.com`
      const invited = `pat-${id}@example.com`
      const size = viewport === 'mobile' ? { width: 375, height: 812 } : { width: 1280, height: 900 }
      const audit = async (target: typeof page) => {
        expect((await new AxeBuilder({ page: target })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
        expect(await target.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      }
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await loginAs(page, `owner-${id}@example.com`, 'Alex')
      await page.setViewportSize(size)
      await page.goto('/settings#sharing')
      await page.getByRole('textbox', { name: 'Email address to invite' }).fill(invited)
      const created = page.waitForResponse(r => r.url().endsWith('/api/sharing/invite') && r.request().method() === 'POST')
      await page.getByRole('button', { name: 'Invite', exact: true }).press('Enter')
      const invitation = await (await created).json()
      await expect(page.getByText(invited, { exact: true })).toBeVisible()
      const context = await browser.newContext({ baseURL, colorScheme: theme, reducedMotion: 'reduce', viewport: { width: 375, height: 812 } })
      try {
        const viewer = await context.newPage()
        await loginAs(viewer, requester, 'Sam')
        await viewer.setViewportSize(size)
        const view = `/api/sharing/view/${invitation.id}/grants`
        const openInvitation = async () => {
          if (viewport === 'mobile') {
            await viewer.goto(`/invite?code=${encodeURIComponent(invitation.short_code)}`)
          } else {
            await viewer.goto('/settings#sharing')
            await viewer.getByRole('textbox', { name: 'Invitation code' }).fill(invitation.short_code)
            await viewer.getByRole('button', { name: 'Accept', exact: true }).press('Enter')
          }
        }
        await openInvitation()
        const request = viewer.getByRole('button', { name: 'Request access', exact: true })
        await expect(request).toBeFocused()
        await audit(viewer)
        await viewer.screenshot({ path: info.outputPath(`invite-landing-request-${theme}-${viewport}.png`) })
        await viewer.keyboard.press('Tab')
        const cancel = viewer.getByRole('button', { name: 'Cancel', exact: true })
        await expect(cancel).toBeFocused()
        await cancel.press('Enter')
        await expect(request).toBeHidden()
        expect(await (await page.request.get('/api/sharing/sent')).json()).toContainEqual(
          expect.objectContaining({ id: invitation.id, status: 'pending' }))
        await openInvitation()
        await expect(request).toBeFocused()
        await viewer.keyboard.press('Enter')
        await expect(viewer.getByText(/Request sent\./)).toBeVisible()
        await expect(viewer.getByRole('button', { name: /^(Continue|Done)$/ })).toBeFocused()
        await audit(viewer)
        await viewer.screenshot({ path: info.outputPath(`invite-landing-sent-${theme}-${viewport}.png`) })
        expect((await viewer.request.get(view)).status()).toBe(404)
        expect(await (await viewer.request.get('/api/sharing/received')).json()).toEqual([])
        await page.reload()
        const approve = page.getByRole('button', { name: `Approve access for ${requester}` })
        const deny = page.getByRole('button', { name: `Deny access for ${requester}` })
        await expect(approve).toBeVisible()
        await expect(deny).toBeVisible()
        await expect(page.getByText(`Invited ${invited}`, { exact: true })).toBeVisible()
        await audit(page)
        await page.screenshot({ path: info.outputPath(`invite-landing-decision-${theme}-${viewport}.png`) })
        await approve.focus()
        await page.keyboard.press('Tab')
        await expect(deny).toBeFocused()
        if (viewport === 'mobile') {
          await page.keyboard.press('Shift+Tab')
          await expect(approve).toBeFocused()
        }
        await page.keyboard.press('Enter')
        const outcome = page.getByRole('status').filter({ hasText: viewport === 'mobile' ? /Access approved/ : /Request denied/ })
        await expect(outcome).toBeFocused()
        await expect(approve).toBeHidden()
        await audit(page)
        await page.screenshot({ path: info.outputPath(`invite-landing-outcome-${theme}-${viewport}.png`) })
        await viewer.goto('/settings#sharing')
        if (viewport === 'mobile') {
          await expect(viewer.getByText('Alex', { exact: true })).toBeVisible()
          await expect(await viewer.request.get(view)).toBeOK()
          await expect(await page.request.delete(`/api/sharing/invite/${invitation.id}`)).toBeOK()
        }
        expect((await viewer.request.get(view)).status()).toBe(404)
        expect(await (await viewer.request.get('/api/sharing/received')).json()).toEqual([])
        await viewer.goto('/privacy')
        await expect(viewer.getByText('People you invite', { exact: true })).toBeVisible()
        await audit(viewer)
      } finally { await context.close() }
    })
  }
}

for (const theme of ['light', 'dark'] as const) {
  for (const matches of [true, false]) {
    test(`first sign-in from invitation — ${theme}, verified match ${matches}`, async ({ page, browser }, info) => {
      test.setTimeout(60000)
      const id = `${theme}-${matches}-${info.retry}`
      const email = `new-${id}@example.com`
      await loginAs(page, `sender-${id}@example.com`, 'Alex')
      const invite = await page.request.post('/api/sharing/invite', { data: { email } })
      await expect(invite).toBeOK()
      const invitation = await invite.json()
      const context = await browser.newContext({ baseURL, colorScheme: theme, viewport: { width: 375, height: 812 } })
      try {
        const viewer = await context.newPage()
        // Replace the external identity exchange only. The app still handles the
        // sign-in redirect, invite storage, callback, real session and sharing API.
        await viewer.route('**/api/auth/providers', route => route.fulfill({ json: [{ name: 'fixture', label: 'Fixture' }] }))
        await viewer.route('**/api/auth/login?*', route => {
          const state = new URL(route.request().url()).searchParams.get('state')
          return route.fulfill({ json: { authorization_url: `/auth/callback?code=fixture&state=${state}` } })
        })
        await viewer.route('**/api/auth/callback', async route => {
          const response = await context.request.post('/api/auth/test-login', {
            data: { email: matches ? email : `other-${id}@example.com`, name: 'Sam' },
          })
          await route.fulfill({ response })
        })
        await viewer.goto(`/invite?code=${encodeURIComponent(invitation.short_code)}`)
        await viewer.getByRole('button', { name: 'Sign in with Fixture' }).press('Enter')
        if (matches) {
          await expect(viewer).toHaveURL(/\/$/)
          expect(await (await viewer.request.get('/api/sharing/received')).json()).toEqual([
            expect.objectContaining({ id: invitation.id }),
          ])
        } else {
          await expect(viewer.getByRole('button', { name: 'Request access' })).toBeFocused()
          expect((await new AxeBuilder({ page: viewer }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
          await viewer.keyboard.press('Enter')
          await expect(viewer.getByRole('button', { name: 'Continue' })).toBeFocused()
          await viewer.keyboard.press('Enter')
          await expect(viewer).toHaveURL(/\/$/)
          expect(await (await viewer.request.get('/api/sharing/received')).json()).toEqual([])
          expect(await (await page.request.get('/api/sharing/sent')).json()).toContainEqual(
            expect.objectContaining({ id: invitation.id, status: 'requested' }))

          await loginAs(page, 'admin@e2e.test', 'Admin')
          await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
          await navigateTo(page, 'Site Admin')
          await page.getByRole('link', { name: /^Users & Access/ }).click()
          const owner = `sender-${id}@example.com`
          await page.getByPlaceholder('Search by email or name...').fill(owner)
          const row = page.getByRole('button', { name: new RegExp(owner) })
          await row.press('Enter')
          const dialog = page.getByRole('dialog', { name: owner })
          await expect(dialog.getByText('requested', { exact: true })).toBeVisible()
          const reset = dialog.getByRole('button', { name: 'Reset Invitations' })
          await reset.focus()
          await expect(reset).toBeFocused()
          const audit = () => new AxeBuilder({ page }).include('[role="dialog"]')
            .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
          expect((await audit()).violations).toEqual([])
          await page.screenshot({ path: info.outputPath(`invite-landing-admin-${theme}-mobile.png`) })
          const messages: string[] = []
          page.on('dialog', async popup => {
            messages.push(popup.message())
            await popup.accept()
          })
          await page.keyboard.press('Enter')
          await expect(dialog.getByText('revoked', { exact: true })).toBeVisible()
          await expect(reset).toBeHidden()
          await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused()
          expect(messages).toEqual([expect.stringContaining('Reset all invitations'), 'Revoked 1 sent, removed 0 received.'])
          expect((await audit()).violations).toEqual([])
          await page.keyboard.press('Escape')
          await expect(dialog).toBeHidden()
          await expect(page.getByRole('button', { name: new RegExp(owner) })).toBeFocused()
          expect((await viewer.request.get(`/api/sharing/view/${invitation.id}/grants`)).status()).toBe(404)
        }
      } finally { await context.close() }
    })
  }
}
