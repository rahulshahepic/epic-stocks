import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { resetConfigCache } from '../scaffold/hooks/useConfig.ts'
import { ThemeProvider } from '../scaffold/contexts/ThemeContext.tsx'
import Settings from '../scaffold/pages/Settings.tsx'

beforeEach(() => {
  vi.restoreAllMocks()
  resetConfigCache()
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
})

function mockFetch(responses: Record<string, unknown>) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : (input as Request).url
    for (const [path, data] of Object.entries(responses)) {
      if (url.includes(path)) {
        return new Response(JSON.stringify(data), { status: 200 })
      }
    }
    return new Response('{}', { status: 200 })
  })
}

function mockPushSupport(permission: NotificationPermission = 'default') {
  Object.defineProperty(navigator, 'serviceWorker', {
    value: { register: vi.fn(), ready: Promise.resolve({}), getRegistration: vi.fn() },
    writable: true,
    configurable: true,
  })
  Object.defineProperty(window, 'PushManager', {
    value: class {},
    writable: true,
    configurable: true,
  })
  Object.defineProperty(window, 'Notification', {
    value: Object.assign(class {}, { permission }),
    writable: true,
    configurable: true,
  })
}

/** Remove the Notification API — iOS Safari in a tab, where push cannot work. */
function mockPushUnsupported({ installed = false } = {}) {
  // @ts-expect-error deleting a global for the unsupported case
  delete window.Notification
  Object.defineProperty(navigator, 'standalone', {
    value: installed, writable: true, configurable: true,
  })
}

const STATUS = (over: Partial<{ registered_here: boolean; total_devices: number; intent: boolean }> = {}) =>
  ({ registered_here: false, total_devices: 0, intent: false, ...over })

function renderPage(hash = '#notifications') {
  return render(
    <ThemeProvider>
      <MemoryRouter initialEntries={[`/settings${hash}`]}><Settings /></MemoryRouter>
    </ThemeProvider>
  )
}

describe('Settings', () => {
  it('opens one category at a time and returns to the list', async () => {
    mockFetch({ '/api/config': { ai_connections: true } })
    renderPage('')
    expect(screen.getByRole('heading', { name: 'Settings' })).toBeVisible()
    expect(await screen.findByRole('link', { name: /AI Connections/ })).toHaveAttribute('href', '/settings#ai-connections')
    expect(screen.queryByRole('button', { name: 'Dark theme' })).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('link', { name: /Appearance/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Dark theme' }))
    expect(screen.getByRole('button', { name: 'Dark theme' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('heading', { name: 'Account' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('link', { name: 'Back to Settings' }))
    expect(screen.getByRole('link', { name: /Appearance/ })).toHaveFocus()
    expect(screen.queryByRole('button', { name: 'Dark theme' })).not.toBeInTheDocument()
  })

  it('returns to the list for a section unavailable on this deployment', async () => {
    mockFetch({ '/api/config': { ai_connections: false } })
    renderPage('#ai-connections')
    expect(await screen.findByRole('link', { name: /Appearance/ })).toBeVisible()
    expect(screen.queryByRole('link', { name: /AI Connections/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'AI Connections' })).not.toBeInTheDocument()
  })

  it('tells an uninstalled iOS device to add the app to the home screen', async () => {
    mockPushUnsupported({ installed: false })
    mockFetch({
      '/api/config': { vapid_public_key: 'test-key', email_notifications_available: false },
      '/api/push/status': STATUS(),
    })
    renderPage()
    await waitFor(() => {
      expect(screen.getByText(/add this app to your home screen/i)).toBeInTheDocument()
    })
    expect(screen.queryByRole('button', { name: 'Enable' })).not.toBeInTheDocument()
  })

  it('says not available on an installed device that still lacks the API', async () => {
    mockPushUnsupported({ installed: true })
    mockFetch({
      '/api/config': { vapid_public_key: 'test-key', email_notifications_available: false },
      '/api/push/status': STATUS(),
    })
    renderPage()
    await waitFor(() => {
      expect(screen.getByText(/not available on this device/i)).toBeInTheDocument()
    })
  })

  it('shows not configured when no VAPID key', async () => {
    mockPushSupport()
    mockFetch({
      '/api/config': { vapid_public_key: '', email_notifications_available: false },
      '/api/push/status': STATUS(),
    })
    renderPage()

    await waitFor(() => {
      expect(screen.getByText(/not configured on this server/)).toBeInTheDocument()
    })
  })

  it('offers Enable on a device that has not been asked', async () => {
    mockPushSupport('default')
    mockFetch({
      '/api/config': { vapid_public_key: 'test-vapid-key', email_notifications_available: false },
      '/api/push/status': STATUS(),
    })
    renderPage()

    await waitFor(() => {
      expect(screen.getByText('Push notifications')).toBeInTheDocument()
      expect(screen.getAllByText('Enable').length).toBeGreaterThan(0)
    })
  })

  it('shows On this device only when this device is registered', async () => {
    mockPushSupport('granted')
    mockFetch({
      '/api/config': { vapid_public_key: 'test-vapid-key', email_notifications_available: false },
      '/api/push/status': STATUS({ registered_here: true, total_devices: 1, intent: true }),
    })
    renderPage()

    await waitFor(() => {
      expect(screen.getByText('Disable')).toBeInTheDocument()
      expect(screen.getByText('On this device')).toBeInTheDocument()
    })
  })

  it("does not claim push is on because another device has it", async () => {
    // The original bug: a laptop subscription made an iPhone that had never
    // been asked render as Enabled, so nothing ever prompted.
    mockPushSupport('default')
    mockFetch({
      '/api/config': { vapid_public_key: 'test-vapid-key', email_notifications_available: false },
      '/api/push/status': STATUS({ registered_here: false, total_devices: 1, intent: true }),
    })
    renderPage()

    await waitFor(() => {
      expect(screen.getAllByText('Enable').length).toBeGreaterThan(0)
    })
    expect(screen.queryByText('On this device')).not.toBeInTheDocument()
    expect(screen.queryByText('Disable')).not.toBeInTheDocument()
    expect(screen.getByText(/on 1 other device/i)).toBeInTheDocument()
  })

  it('explains a blocked device instead of offering a dead button', async () => {
    mockPushSupport('denied')
    mockFetch({
      '/api/config': { vapid_public_key: 'test-vapid-key', email_notifications_available: false },
      '/api/push/status': STATUS(),
    })
    renderPage()

    await waitFor(() => {
      expect(screen.getByText(/turn notifications back on in your device settings/i)).toBeInTheDocument()
    })
    expect(screen.queryByRole('button', { name: 'Enable' })).not.toBeInTheDocument()
  })

  it('mentions other devices alongside this one', async () => {
    mockPushSupport('granted')
    mockFetch({
      '/api/config': { vapid_public_key: 'test-vapid-key', email_notifications_available: false },
      '/api/push/status': STATUS({ registered_here: true, total_devices: 3, intent: true }),
    })
    renderPage()

    await waitFor(() => {
      expect(screen.getByText(/also on 2 other devices/i)).toBeInTheDocument()
    })
  })

  it('does not show email section when SMTP not configured', async () => {
    mockFetch({
      '/api/config': { vapid_public_key: '', email_notifications_available: false },
      '/api/push/status': { subscribed: false, subscription_count: 0 },
    })
    renderPage()
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Notifications' })).toBeInTheDocument()
    })
    expect(screen.queryByText('Email notifications')).not.toBeInTheDocument()
  })

  it('shows email section when SMTP is configured', async () => {
    mockFetch({
      '/api/config': { vapid_public_key: '', email_notifications_available: true },
      '/api/push/status': { subscribed: false, subscription_count: 0 },
      '/api/notifications/email': { enabled: false },
    })
    renderPage()

    await waitFor(() => {
      expect(screen.getByText('Email notifications')).toBeInTheDocument()
      expect(screen.getAllByText('Enable').length).toBeGreaterThan(0)
    })
  })

  it('shows email enabled state', async () => {
    mockFetch({
      '/api/config': { vapid_public_key: '', email_notifications_available: true },
      '/api/push/status': { subscribed: false, subscription_count: 0 },
      '/api/notifications/email': { enabled: true },
    })
    renderPage()

    await waitFor(() => {
      expect(screen.getByText('Disable')).toBeInTheDocument()
      expect(screen.getByText('Enabled')).toBeInTheDocument()
    })
  })

  it('keeps the all-devices sign-out confirmation available when the server refuses it', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      if (String(input).includes('/api/auth/logout-everywhere')) return new Response(JSON.stringify({ detail: 'Offline' }), { status: 503 })
      return new Response('{}', { status: 200 })
    })
    renderPage('#account')
    await userEvent.click(await screen.findByRole('button', { name: 'Sign Out Everywhere' }))
    await userEvent.click(screen.getByRole('button', { name: 'Yes, sign out all devices' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not sign out all devices')
    expect(screen.getByRole('button', { name: 'Yes, sign out all devices' })).toBeEnabled()
    expect(fetcher).toHaveBeenCalledWith(expect.stringContaining('/api/auth/logout-everywhere'), expect.objectContaining({ method: 'POST' }))
  })

  it('sign out calls logout endpoint', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      if (url.includes('/api/auth/logout')) {
        return new Response('{}', { status: 200 })
      }
      if (url.includes('/api/config')) {
        return new Response(JSON.stringify({ vapid_public_key: '', email_notifications_available: false }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    })
    renderPage('#account')
    await userEvent.click(screen.getByText('Sign Out'))
    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining('/api/auth/logout'),
      expect.objectContaining({ method: 'POST', credentials: 'include' })
    )
  })
})


it('keeps the annual checkbox disabled until the initial preference is known', async () => {
  mockPushSupport()
  let finish!: (response: Response) => void
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    if (url.includes('/api/config')) return new Response(JSON.stringify({email_notifications_available: true}), {status: 200})
    if (url.includes('/api/notifications/email')) return new Promise<Response>(resolve => { finish = resolve })
    return new Response(JSON.stringify(STATUS()), {status: 200})
  })
  renderPage()
  const checkbox = await screen.findByRole('checkbox', {name: /Include an annual stock summary/})
  expect(checkbox).toBeDisabled()
  await userEvent.click(checkbox)
  expect(fetcher.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false)
  finish(new Response(JSON.stringify({enabled: true, annual_summary_enabled: true}), {status: 200}))
  await waitFor(() => { expect(checkbox).toBeEnabled(); expect(checkbox).toBeChecked() })
})


it('offers a retry when notification preferences cannot be read', async () => {
  mockPushSupport()
  let reads = 0
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    if (url.includes('/api/config')) return new Response(JSON.stringify({email_notifications_available: true}), {status: 200})
    if (url.includes('/api/notifications/email')) {
      reads++
      return reads === 1 ? new Response(JSON.stringify({detail: 'Unavailable'}), {status: 503}) : new Response(JSON.stringify({enabled: true, annual_summary_enabled: false}), {status: 200})
    }
    return new Response(JSON.stringify(STATUS()), {status: 200})
  })
  renderPage()
  await userEvent.click(await screen.findByRole('button', {name: 'Retry notifications'}))
  await waitFor(() => expect(screen.getByRole('checkbox', {name: /Include an annual stock summary/})).toBeEnabled())
  expect(reads).toBe(2)
})


it('requires an enabled delivery channel before a new annual-summary opt-in', async () => {
  mockPushUnsupported()
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input)
    if (url.includes('/api/config')) return new Response(JSON.stringify({email_notifications_available: true}), {status: 200})
    if (url.includes('/api/notifications/email')) return new Response(JSON.stringify({enabled: init?.method === 'PUT', annual_summary_enabled: false}), {status: 200})
    return new Response(JSON.stringify(STATUS()), {status: 200})
  })
  renderPage()
  const checkbox = await screen.findByRole('checkbox', {name: /Include an annual stock summary/})
  expect(await screen.findByText(/Turn on email or push notifications to receive/)).toBeVisible()
  expect(checkbox).toBeDisabled()
  await userEvent.click(checkbox)
  expect(fetcher.mock.calls.some(([url]) => String(url).includes('/annual-summary'))).toBe(false)
  await userEvent.click(screen.getByRole('button', {name: 'Enable'}))
  await waitFor(() => expect(checkbox).toBeEnabled())
  expect(screen.queryByText(/Turn on email or push notifications to receive/)).toBeNull()
})

it('shows paused delivery without clearing an existing annual-summary preference', async () => {
  mockPushUnsupported()
  mockFetch({
    '/api/config': {email_notifications_available: true},
    '/api/notifications/email': {enabled: false, annual_summary_enabled: true},
    '/api/push/status': STATUS(),
  })
  renderPage()
  const checkbox = await screen.findByRole('checkbox', {name: /Include an annual stock summary/})
  await waitFor(() => expect(checkbox).toBeChecked())
  expect(checkbox).toBeEnabled()
  expect(screen.getByText(/delivery is paused/)).toBeVisible()
})
