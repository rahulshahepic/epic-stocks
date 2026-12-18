import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import { loginAs } from './helpers'

const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:5173'

async function seedGrant(page: Page, year: number, shares: number) {
  const response = await page.request.post('/api/grants', { data: {
    year, shares, type: 'Purchase', price: 10, dp_shares: 0, exercise_date: `${year}-01-01`,
    vesting: [{ date: `${year}-09-30`, shares }],
  } })
  await expect(response).toBeOK()
  return response.json()
}

for (const [theme, width] of [['light', 375], ['dark', 375], ['light', 1280], ['dark', 1280]] as const) {
  test(`received sharing is read-only and removal persists — ${theme} / ${width}`, async ({ page: owner, browser }, info) => {
    test.setTimeout(90_000)
    const fixture = `${theme}-${width}-${info.retry}`
    const recipient = `reader-${fixture}@example.com`
    const audit = async (page: Page) => {
      expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    }
    await owner.emulateMedia({ colorScheme: theme })
    await loginAs(owner, `sender-${fixture}@example.com`, 'Fictional sender')
    await owner.setViewportSize({ width, height: width === 375 ? 812 : 900 })
    const ownerGrant = await seedGrant(owner, 2021, 37)
    await owner.goto('/settings#sharing')
    await owner.getByRole('textbox', { name: 'Email address to invite' }).fill(recipient)
    const created = owner.waitForResponse(response => response.url().endsWith('/api/sharing/invite') && response.request().method() === 'POST')
    await owner.getByRole('button', { name: 'Invite', exact: true }).press('Enter')
    const creation = await created
    expect(creation.ok()).toBe(true)
    const invitation = await creation.json()
    await expect(owner.getByText('pending', { exact: true })).toBeVisible()
    const resend = owner.waitForResponse(response => response.url().endsWith(`/api/sharing/invite/${invitation.id}/resend`))
    await owner.getByRole('button', { name: 'resend', exact: true }).press('Enter')
    expect((await resend).status()).toBe(429)
    await expect(owner.getByRole('alert')).toHaveText('Could not resend the invitation. Try again.')
    expect(await (await owner.request.get('/api/sharing/sent')).json()).toContainEqual(
      expect.objectContaining({ id: invitation.id, status: 'pending', expires_at: invitation.expires_at }))

    const context = await browser.newContext({ baseURL, colorScheme: theme, viewport: { width: 375, height: 812 } })
    try {
      const reader = await context.newPage()
      await loginAs(reader, recipient, 'Fictional reader')
      const readerGrant = await seedGrant(reader, 2022, 23)
      await reader.setViewportSize({ width, height: width === 375 ? 812 : 900 })
      const sharedPath = `/api/sharing/view/${invitation.id}/grants`
      expect((await reader.request.get(sharedPath)).status()).toBe(404)
      await reader.goto('/settings#sharing')
      const code = reader.getByRole('textbox', { name: 'Invitation code' })
      const accept = reader.getByRole('button', { name: 'Accept', exact: true })
      await code.fill('XXXX-XXXX')
      await accept.press('Enter')
      await expect(reader.getByRole('alert')).toContainText(/not found|invalid/i)
      expect(await (await reader.request.get('/api/sharing/received')).json()).toEqual([])

      const expirePath = `/api/sharing/test-expire/${invitation.id}`
      expect((await reader.request.post(expirePath)).status()).toBe(404)
      expect((await owner.request.post(expirePath)).status()).toBe(204)
      await code.fill(invitation.short_code)
      await accept.press('Enter')
      await expect(reader.getByRole('alert')).toHaveText('This invitation has expired')
      expect(await (await reader.request.get('/api/sharing/received')).json()).toEqual([])
      expect((await reader.request.get(sharedPath)).status()).toBe(404)
      await audit(reader)
      await reader.screenshot({ path: info.outputPath(`invitation-expired-${theme}-${width}.png`) })

      const resendButton = owner.getByRole('button', { name: 'resend', exact: true })
      const resent = owner.waitForResponse(response => response.url().endsWith(`/api/sharing/invite/${invitation.id}/resend`))
      await resendButton.press('Enter')
      const resentResponse = await resent
      expect(resentResponse.status()).toBe(200)
      const renewed = await resentResponse.json()
      expect(renewed).toMatchObject({ id: invitation.id, short_code: invitation.short_code, email_sent: false })
      expect(Date.parse(renewed.expires_at)).toBeGreaterThan(Date.parse(invitation.expires_at))
      await expect(owner.getByRole('status').filter({ hasText: 'Email could not be sent.' }))
        .toHaveText(`Email could not be sent. Share this code instead: ${invitation.short_code}`)
      await expect(resendButton).toBeFocused()
      expect(await (await owner.request.get('/api/sharing/sent')).json()).toContainEqual(
        expect.objectContaining({ id: invitation.id, status: 'pending', expires_at: renewed.expires_at }))
      await audit(owner)
      await owner.screenshot({ path: info.outputPath(`invitation-resent-${theme}-${width}.png`) })

      await reader.reload()
      await code.fill(invitation.short_code)
      await accept.press('Enter')
      await expect(reader.getByText('Data shared with me')).toBeVisible()
      await expect(reader.getByText('Fictional sender', { exact: true })).toBeVisible()
      const notify = reader.getByRole('checkbox', { name: 'notify', exact: true })
      await expect(notify).toBeChecked()
      await notify.focus()
      await reader.keyboard.press('Space')
      await expect(notify).not.toBeChecked()
      await reader.reload()
      await expect(notify).not.toBeChecked()
      expect(await (await reader.request.get('/api/sharing/received')).json()).toEqual([
        expect.objectContaining({ id: invitation.id, inviter_name: 'Fictional sender', notify_enabled: false }),
      ])
      const picker = reader.getByRole('combobox', { name: 'Switch between your data and shared accounts' })
      await expect(picker).toHaveValue('')
      await audit(reader)
      await reader.screenshot({ path: info.outputPath(`received-sharing-${theme}-${width}.png`) })

      await reader.goto('/grants')
      await expect(reader.getByRole('button', { name: 'Edit', exact: true })).toBeVisible()
      await picker.focus()
      await reader.keyboard.press('ArrowDown')
      await reader.keyboard.press('Escape')
      await expect(picker).toHaveValue(String(invitation.id))
      await expect(picker).toBeFocused()
      await expect(reader.getByText('Viewing Fictional sender’s data (read-only)')).toBeVisible()
      await expect(reader.getByText('2021', { exact: true }).first()).toBeVisible()
      await expect(reader.getByText('2022', { exact: true })).toHaveCount(0)
      await expect(reader.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0)
      expect(await (await reader.request.get(sharedPath)).json()).toEqual([expect.objectContaining({ id: ownerGrant.id, shares: 37 })])
      expect(await (await reader.request.get('/api/grants')).json()).toEqual([expect.objectContaining({ id: readerGrant.id, shares: 23 })])
      await audit(reader)
      await reader.screenshot({ path: info.outputPath(`readonly-sharing-${theme}-${width}.png`) })
      await reader.getByRole('button', { name: 'Back to my data', exact: true }).press('Enter')
      await expect(reader.getByRole('button', { name: 'Edit', exact: true })).toBeVisible()
      await reader.goto('/settings#sharing')
      await reader.getByRole('button', { name: 'remove', exact: true }).press('Enter')
      await expect(reader.getByRole('status').filter({ hasText: 'Shared access removed.' })).toBeVisible()
      await reader.reload()
      await expect(reader.getByText('Data shared with me')).toHaveCount(0)
      await expect(picker).toHaveCount(0)
      expect((await reader.request.get(sharedPath)).status()).toBe(404)
      expect(await (await reader.request.get('/api/sharing/received')).json()).toEqual([])
      expect(await (await owner.request.get('/api/sharing/sent')).json()).toContainEqual(
        expect.objectContaining({ id: invitation.id, status: 'declined' }))
      expect(await (await owner.request.get('/api/grants')).json()).toEqual([expect.objectContaining({ id: ownerGrant.id, shares: 37 })])
    } finally {
      await context.close()
    }
  })
}
