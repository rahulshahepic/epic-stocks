import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { loginAs } from './helpers'

for (const [theme, width] of [['light', 375], ['dark', 375], ['light', 1280], ['dark', 1280]] as const) {
  test(`notification choices survive failures and reload — ${theme} / ${width}`, async ({ page }, info) => {
    test.setTimeout(60_000)
    await page.emulateMedia({ colorScheme: theme })
    await loginAs(page, `preferences-${theme}-${width}-${info.retry}@example.com`, 'Fictional member')
    await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
    // Advertise email in this isolated deployment. No test mail or provider
    // credentials are needed to exercise the real preference endpoints.
    await page.route('**/api/config', async route => {
      const response = await route.fetch()
      await route.fulfill({ response, json: { ...await response.json(), email_notifications_available: true, vapid_public_key: '' } })
    })
    await page.goto('/settings#notifications')
    const email = page.getByText('Email notifications', { exact: true }).locator('../..')
    const enable = email.getByRole('button', { name: 'Enable', exact: true })
    const disable = email.getByRole('button', { name: 'Disable', exact: true })
    const summary = page.getByRole('checkbox', { name: /Include an annual stock summary/ })
    const notice = page.getByRole('checkbox', { name: 'System-wide notices' })
    const timing = page.getByRole('combobox', { name: 'Notification timing' })
    const readPrefs = async () => {
      const response = await page.request.get('/api/notifications/email')
      await expect(response).toBeOK()
      return response.json()
    }
    const readNotices = async () => {
      const response = await page.request.get('/api/notifications/announcements')
      await expect(response).toBeOK()
      return response.json()
    }
    const audit = async () => {
      expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
    }

    await expect(summary).toBeDisabled()
    await expect(notice).toBeDisabled()
    await enable.press('Enter')
    await expect(disable).toBeVisible()
    await expect(summary).toBeEnabled()
    await expect(notice).toBeChecked()
    await timing.selectOption('7')
    await expect(timing).toHaveValue('7')
    await page.route('**/api/notifications/annual-summary?*', route =>
      route.fulfill({ status: 503, json: { detail: 'Fictional preference failure' } }), { times: 1 })
    await expect(summary).toBeEnabled()
    await summary.press('Space')
    await expect(page.getByRole('alert')).toHaveText('Could not save the annual-summary preference. Try again.')
    await expect(summary).not.toBeChecked()
    expect(await readPrefs()).toMatchObject({ enabled: true, advance_days: 7, annual_summary_enabled: false })
    await audit()
    await expect(summary).toBeEnabled()
    await summary.press('Space')
    await expect(summary).toBeChecked()
    await expect(notice).toBeEnabled()
    await notice.press('Space')
    await expect(notice).not.toBeChecked()
    expect(await readNotices()).toEqual({ enabled: false })
    expect(await readPrefs()).toMatchObject({ enabled: true, advance_days: 7, annual_summary_enabled: true })

    await disable.press('Enter')
    await expect(notice).toBeDisabled()
    await expect(page.getByText(/delivery is paused/)).toBeVisible()
    await page.reload()
    await expect(summary).toBeChecked()
    await expect(timing).toBeHidden()
    expect(await readPrefs()).toMatchObject({ enabled: false, advance_days: 7, annual_summary_enabled: true })
    await enable.press('Enter')
    await expect(timing).toHaveValue('7')
    await expect(summary).toBeChecked()
    await expect(notice).not.toBeChecked()
    await expect(notice).toBeEnabled()
    await audit()
    await page.screenshot({ path: info.outputPath(`notification-preferences-${theme}-${width}.png`) })
  })
}

for (const theme of ['light', 'dark'] as const) {
  test(`push disable stays off on a browser with permission — ${theme}`, async ({ page }, info) => {
    test.setTimeout(60_000)
    await page.emulateMedia({ colorScheme: theme })
    const endpoint = `https://push.example.test/preferences-${theme}-${info.retry}`
    await page.addInitScript(endpoint => {
      // Model only the browser/device push service. The app still registers,
      // reads and removes the subscription through its real backend.
      const subscription = {
        toJSON: () => ({ endpoint, keys: { p256dh: 'fictional-key', auth: 'fictional-auth' } }),
        unsubscribe: async () => { sessionStorage.removeItem('test-push-registration'); return true },
      }
      const registration = {
        pushManager: {
          subscribe: async () => {
            sessionStorage.setItem('test-push-permission', 'granted')
            sessionStorage.setItem('test-push-registration', 'active')
            return subscription
          },
          getSubscription: async () => sessionStorage.getItem('test-push-registration') ? subscription : null,
        },
      }
      Object.defineProperty(Notification, 'permission', {
        get: () => sessionStorage.getItem('test-push-permission') || 'default',
      })
      Object.defineProperty(navigator, 'serviceWorker', { value: {
        register: async () => registration,
        getRegistration: async () => registration,
        ready: Promise.resolve(registration),
      } })
    }, endpoint)
    await loginAs(page, `push-pref-${theme}-${info.retry}@example.com`)
    await page.route('**/api/config', async route => {
      const response = await route.fetch()
      await route.fulfill({ response, json: { ...await response.json(), vapid_public_key: 'AA', email_notifications_available: false } })
    })
    await page.goto('/settings#notifications')
    const push = page.getByText('Push notifications', { exact: true }).locator('..')
    const enable = push.getByRole('button', { name: 'Enable', exact: true })
    const disable = push.getByRole('button', { name: 'Disable', exact: true })
    const sendTest = page.getByRole('button', { name: 'Send test', exact: true })
    const checkStatus = async (registered: boolean) => {
      const response = await page.request.post('/api/push/status', { data: { endpoint } })
      await expect(response).toBeOK()
      expect(await response.json()).toMatchObject({ registered_here: registered, total_devices: registered ? 1 : 0 })
    }
    await expect(enable).toBeVisible()
    await enable.press('Enter')
    await expect(disable).toBeVisible()
    await checkStatus(true)
    await page.reload()
    await expect(disable).toBeVisible()

    // The isolated server has no push credentials. It reports zero deliveries
    // from the real endpoint while retaining the subscription.
    await sendTest.press('Enter')
    await expect(page.getByText('No test notification was delivered. Try again.')).toBeVisible()
    await checkStatus(true)
    expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
    await page.screenshot({ path: info.outputPath(`push-test-failed-${theme}.png`) })
    // The successful response is simulated here. Backend test_push covers
    // successful delivery through the actual endpoint with a stub provider.
    await page.route('**/api/push/test', route => route.fulfill({ json: { sent: 1 } }), { times: 1 })
    await sendTest.press('Enter')
    await expect(page.getByText('Test notification sent!')).toBeVisible()
    await disable.press('Enter')
    await expect(enable).toBeVisible()
    await checkStatus(false)
    await page.reload()
    await expect(enable).toBeVisible()
    await checkStatus(false)
    await expect(sendTest).toBeHidden()
    await expect(page.getByRole('checkbox', { name: /Include an annual stock summary/ })).toBeDisabled()
  })
}
