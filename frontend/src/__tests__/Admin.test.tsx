import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within, act } from '@testing-library/react'
import { api, type SystemMetricPoint } from '../api.ts'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { AppProvider } from '../app/AppProvider.tsx'
import Admin from '../scaffold/pages/Admin.tsx'
import { formatDueLocal, formatLocalTime } from '../scaffold/pages/admin/deploymentTime.ts'

beforeEach(() => {
  localStorage.setItem('auth_token', 'test-token')
  vi.restoreAllMocks()
})

function mockFetch(responses: Record<string, unknown>) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : (input as Request).url
    const method = init?.method ?? 'GET'
    // Sort paths longest-first so /api/admin/users/2/detail matches before /api/admin/users
    const sortedEntries = Object.entries(responses).sort((a, b) => b[0].length - a[0].length)
    for (const [path, data] of sortedEntries) {
      if (url.includes(path)) {
        if (method === 'DELETE') return new Response(null, { status: 204 })
        return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
    }
    // Default: return empty arrays for list endpoints
    if (url.includes('/api/admin/metrics')) return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })
    if (url.includes('/api/admin/deployment-status')) return new Response(JSON.stringify(DEPLOYMENT_STATUS), { status: 200, headers: { 'Content-Type': 'application/json' } })
    if (url.includes('/api/admin/email-sender')) return Response.json({
      environment: 'staging', provider: 'resend', configured: false,
      source: 'unset', from: '', display_name: '', email_address: '',
    })
    if (url.includes('/api/admin/edge-summary')) return new Response(JSON.stringify(EDGE_UNCONFIGURED), { status: 200, headers: { 'Content-Type': 'application/json' } })
    if (url.includes('/api/admin/db-tables')) return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })
    if (url.includes('/api/admin/errors')) return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })
    if (url.includes('/api/admin/epic-mode')) return new Response(JSON.stringify({ active: false }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    if (url.includes('/api/admin/mcp/usage')) return new Response(JSON.stringify({ users: [], tools: [], calls_24h: 0, calls_7d: 0, calls_30d: 0, errors_7d: 0, denied_7d: 0, audit_rows: 0 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    if (url.includes('/api/admin/mcp')) return new Response(JSON.stringify({ enabled: true, hosts: [{ id: 1, label: 'ChatGPT', host: 'chatgpt.com', enabled: true }], connections: 0 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    if (url.includes('/api/admin/tips-report')) return new Response(JSON.stringify({ unique_users_accepted: 0, total_estimated_savings: 0, by_type: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    return new Response('{}', { status: 200 })
  })
}

const STATS = {
  total_users: 5, active_users_30d: 3,
  total_grants: 20, total_loans: 10, total_prices: 8,
  db_size_bytes: 524288,
  cpu_percent: 42.0, ram_used_mb: 2048.0, ram_total_mb: 8192.0,
}

const DEPLOYMENT_STATUS = {
  build: 'dev', environment: 'staging', state: 'stale',
  last_started_at: null, last_checked_at: null,
  jobs: [
    { name: 'maintenance', due_utc: '03:00', last_completed_day: null, last_completed_at: null, last_result: null },
    { name: 'notifications', due_utc: '07:00', last_completed_day: null, last_completed_at: null, last_result: null },
    { name: 'admin_digest', due_utc: '07:00', last_completed_day: null, last_completed_at: null, last_result: null },
  ],
}

const EDGE_UNCONFIGURED = {
  environment: 'staging', state: 'unavailable', reason: 'not_configured', collected_at_utc: null,
  window_start_utc: null, window_end_utc: null, records: [], record_limit_reached: false, cache_age_seconds: null,
}

const STATS_NO_METRICS = {
  total_users: 5, active_users_30d: 3,
  total_grants: 20, total_loans: 10, total_prices: 8,
  db_size_bytes: 524288,
  cpu_percent: null, ram_used_mb: null, ram_total_mb: null,
}

const USERS = [
  { id: 1, email: 'admin@test.com', name: 'Admin', is_admin: true, created_at: '2025-01-01T00:00:00', last_login: '2025-06-01T00:00:00', grant_count: 5, loan_count: 3, price_count: 2 },
  { id: 2, email: 'user@test.com', name: 'User', is_admin: false, created_at: '2025-02-01T00:00:00', last_login: null, grant_count: 0, loan_count: 0, price_count: 0 },
]

const USERS_RESPONSE = { users: USERS, total: 2 }

const USER_DETAIL_ADMIN = {
  id: 1, email: 'admin@test.com', name: 'Admin', is_admin: true,
  created_at: '2025-01-01T00:00:00', last_login: '2025-06-01T00:00:00',
  grant_count: 5, loan_count: 3, price_count: 2,
  email_notifications_enabled: true, push_subscriptions: 1,
  invitation_opt_out: false, sending_blocked: false, sending_block_reason: null,
  invitations_sent: [], invitations_received: [],
}

const USER_DETAIL_REGULAR = {
  id: 2, email: 'user@test.com', name: 'User', is_admin: false,
  created_at: '2025-02-01T00:00:00', last_login: null,
  grant_count: 0, loan_count: 0, price_count: 0,
  email_notifications_enabled: null, push_subscriptions: 0,
  invitation_opt_out: false, sending_blocked: false, sending_block_reason: null,
  invitations_sent: [], invitations_received: [],
}


const METRICS = [
  { timestamp: '2026-03-23T10:00:00', cpu_percent: 30.0, ram_used_mb: 1000.0, ram_total_mb: 8192.0, db_size_bytes: 8500000, error_log_count: 0 },
  { timestamp: '2026-03-23T10:15:00', cpu_percent: 42.0, ram_used_mb: 2048.0, ram_total_mb: 8192.0, db_size_bytes: 8500000, error_log_count: 2 },
]

const DB_TABLES = [
  { table_name: 'error_logs', size_bytes: 4096000, row_estimate: 150 },
  { table_name: 'users', size_bytes: 65536, row_estimate: 3 },
]

function renderPage(hash = '') {
  return render(<AppProvider><MemoryRouter initialEntries={[`/admin${hash}`]}><Admin /></MemoryRouter></AppProvider>)
}

describe('Admin', () => {
  it('recovers the admin index when the initial required data batch fails', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [] })
    const stats = vi.spyOn(api, 'adminStats').mockRejectedValueOnce(new Error('Unavailable'))
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load admin data')
    expect(screen.queryByRole('navigation', { name: 'Site Admin categories' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Retry admin data' }))
    const categories = await screen.findByRole('navigation', { name: 'Site Admin categories' })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(stats).toHaveBeenCalledTimes(2)
    await userEvent.click(within(categories).getByRole('link', { name: /System Health/ }))
    expect(await screen.findByRole('heading', { name: 'System Health', level: 3 })).toBeInTheDocument()
  })

  it('shows UTC due times on the correct local date across daylight saving time', () => {
    expect(formatDueLocal('03:00', '2026-10-17', 'America/Chicago'))
      .toMatch(/Oct 16, 10:00 PM CDT/)
    expect(formatDueLocal('03:00', '2026-01-17', 'America/Chicago'))
      .toMatch(/Jan 16, 9:00 PM CST/)
  })

  it('shows scheduler health and last completed jobs on a phone', async () => {
    mockFetch({
      '/api/admin/stats': STATS,
      '/api/admin/users': USERS_RESPONSE,
      '/api/admin/blocked': [],
      '/api/admin/deployment-status': {
        ...DEPLOYMENT_STATUS, state: 'failed', last_checked_at: '2026-10-17T12:00:00+00:00',
        jobs: DEPLOYMENT_STATUS.jobs.map(job => job.name === 'admin_digest'
          ? { ...job, last_result: 'failed' }
          : job.name === 'maintenance'
            ? { ...job, last_completed_day: '2026-10-17', last_completed_at: '2026-10-17T21:45:00Z' }
            : job),
      },
    })
    renderPage('#health')

    expect(await screen.findByText('Job failed; retrying')).toHaveAttribute('role', 'status')
    expect(screen.getByText('Admin digest')).toBeInTheDocument()
    expect(screen.getByText('Failed last check')).toBeInTheDocument()
    expect(screen.getByText('UTC day 2026-10-17')).toBeInTheDocument()
    expect(screen.getByText(`Ran ${formatLocalTime('2026-10-17T21:45:00Z')}`)).toBeInTheDocument()
    expect(screen.getByText(/a successful run may have nothing to send/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Refresh deployment status' })).toBeInTheDocument()
  })

  it.each([
    ['healthy', 'Jobs current'],
    ['running', 'Job run in progress'],
    ['pending', 'Jobs due; waiting for completion'],
    ['stale', 'No recent job check'],
  ] as const)('renders the %s deployment state with its label', async (state, label) => {
    mockFetch({
      '/api/admin/stats': STATS,
      '/api/admin/users': USERS_RESPONSE,
      '/api/admin/blocked': [],
      '/api/admin/deployment-status': { ...DEPLOYMENT_STATUS, state },
    })
    renderPage('#health')
    expect(await screen.findByText(label)).toHaveAttribute('role', 'status')
  })

  it('announces when the deployment status cannot be loaded', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      if (url.includes('/api/admin/deployment-status')) throw new Error('network down')
      if (url.includes('/api/admin/stats')) return Response.json(STATS)
      if (url.includes('/api/admin/users')) return Response.json(USERS_RESPONSE)
      if (url.includes('/api/admin/metrics')) return Response.json([])
      if (url.includes('/api/admin/email-sender')) return Response.json({
        environment: 'staging', provider: 'resend', configured: false,
        source: 'unset', from: '', display_name: '', email_address: '',
      })
      if (url.includes('/api/admin/edge-summary')) return Response.json(EDGE_UNCONFIGURED)
      void init
      return Response.json([])
    })
    renderPage('#health')
    expect(await screen.findByRole('alert')).toHaveTextContent('Deployment status is unavailable. Try Refresh.')
  })

  it('shows Cloudflare firewall counts for this hostname', async () => {
    mockFetch({
      '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [],
      '/api/admin/edge-summary': {
        ...EDGE_UNCONFIGURED, state: 'available', reason: null, collected_at_utc: '2026-11-15T23:00:00Z',
        window_start_utc: '2026-11-15T22:28:00Z', window_end_utc: '2026-11-15T22:58:00Z',
        records: [{ action: 'block', count: 1200 }, { action: 'managed_challenge', count: 34 }],
      },
    })
    renderPage('#health')

    expect(await screen.findByText('Blocked')).toBeInTheDocument()
    expect(screen.getByText('Managed challenge')).toBeInTheDocument()
    expect(screen.getByText((1234).toLocaleString())).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Refresh Cloudflare edge summary' })).toBeInTheDocument()
  })

  it('labels capped Cloudflare counts as a partial sample', async () => {
    mockFetch({
      '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [],
      '/api/admin/edge-summary': {
        ...EDGE_UNCONFIGURED, state: 'available', reason: null, record_limit_reached: true,
        records: [{ action: 'block', count: 1000 }],
      },
    })
    renderPage('#health')

    expect(await screen.findByText('Sample limit reached. More firewall actions may exist.')).toBeVisible()
    expect(screen.getByText('Blocked')).toBeVisible()
  })

  it('says why the Cloudflare summary is unavailable', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [] })
    renderPage('#health')
    expect(await screen.findByText(/Set DIAGNOSTICS_CF_ZONE_ID/)).toBeInTheDocument()
  })

  it('names a refused Cloudflare token', async () => {
    mockFetch({
      '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [],
      '/api/admin/edge-summary': { ...EDGE_UNCONFIGURED, reason: 'denied' },
    })
    renderPage('#health')
    expect(await screen.findByText(/Cloudflare refused the token/)).toBeInTheDocument()
  })

  it('renders stats overview', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [] })
    renderPage('#usage')

    await waitFor(() => {
      expect(screen.getByText('5')).toBeInTheDocument()  // total users
      expect(screen.getByText('3')).toBeInTheDocument()  // active
      expect(screen.getByText('20')).toBeInTheDocument() // grants
      expect(screen.getAllByText('512.0 KB').length).toBeGreaterThanOrEqual(1) // db size
    })
  })

  it('renders user list', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [] })
    renderPage('#users')

    await waitFor(() => {
      expect(screen.getByText('admin@test.com')).toBeInTheDocument()
      expect(screen.getByText('user@test.com')).toBeInTheDocument()
    })
  })

  it('renders blocked emails section', async () => {
    mockFetch({
      '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE,
      '/api/admin/blocked': [{ id: 1, email: 'bad@evil.com', reason: 'Spam', blocked_at: '2025-01-01T00:00:00' }],
    })
    renderPage('#users')

    await waitFor(() => {
      expect(screen.getByText('bad@evil.com')).toBeInTheDocument()
      expect(screen.getByText('(Spam)')).toBeInTheDocument()
      expect(screen.getByText('Unblock')).toBeInTheDocument()
    })
  })

  it('shows no blocked emails message when empty', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [] })
    renderPage('#users')

    await waitFor(() => {
      expect(screen.getByText('No blocked emails.')).toBeInTheDocument()
    })
  })

  it('shows error for non-admin users', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ detail: 'Admin access required' }), { status: 403 })
    )
    renderPage()

    await waitFor(() => {
      expect(screen.getByText(/not have admin access/)).toBeInTheDocument()
    })
  })

  it('has block email form', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [] })
    renderPage('#users')

    await waitFor(() => {
      expect(screen.getByPlaceholderText('email@example.com')).toBeInTheDocument()
      expect(screen.getByPlaceholderText('Reason (optional)')).toBeInTheDocument()
      expect(screen.getByText('Block')).toBeInTheDocument()
    })
  })

  it('shows user record counts', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [] })
    renderPage('#users')

    await waitFor(() => {
      expect(screen.getByText(/5 grants · 3 loans · 2 prices/)).toBeInTheDocument()
    })
  })

  it('shows the three disabling actions when operational switches are active', async () => {
    mockFetch({
      '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [],
      '/api/admin/maintenance': { active: true }, '/api/admin/epic-mode': { active: true },
      '/api/admin/flexible-payoff': { active: true },
    })
    renderPage('#maintenance')
    for (const name of ['Disable Maintenance', 'Disable Epic Mode', 'Disable']) {
      expect(await screen.findByRole('button', { name: new RegExp(`^${name}$`) })).toBeEnabled()
    }
  })

  it('offers a keyboard-operable unblock control for an invitation-blocked user', async () => {
    mockFetch({
      '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [],
      '/api/admin/users/2/detail': { ...USER_DETAIL_REGULAR, sending_blocked: true, sending_block_reason: 'Test block' },
    })
    renderPage('#users')
    const opener = await screen.findByRole('button', { name: /user@test.com/ })
    await userEvent.click(opener)
    const dialog = await screen.findByRole('dialog', { name: 'user@test.com' })
    const unblock = await screen.findByRole('button', { name: 'Unblock Sending' })
    expect(unblock).toBeEnabled()
    expect(screen.getByText('Blocked — Test block')).toBeInTheDocument()
    expect(dialog).toHaveFocus()
    await userEvent.tab()
    expect(screen.getByRole('button', { name: /^Close$/ })).toHaveFocus()
    await userEvent.tab({ shift: true })
    expect(screen.getByRole('button', { name: 'Delete User' })).toHaveFocus()
    await userEvent.keyboard('{Escape}')
    expect(dialog).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
  })

  it('delete requires confirmation click in user detail card', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [], '/api/admin/users/2/detail': USER_DETAIL_REGULAR })
    renderPage('#users')

    await waitFor(() => expect(screen.getByText('user@test.com')).toBeInTheDocument())
    // Click the non-admin user row to open the detail card
    await userEvent.click(screen.getByText('user@test.com'))

    await waitFor(() => expect(screen.getByText('Delete User')).toBeInTheDocument())
    await userEvent.click(screen.getByText('Delete User'))
    await waitFor(() => expect(screen.getByText('Confirm Delete')).toBeInTheDocument())
  })

  it('shows admin badge and hides delete button for admin users', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [], '/api/admin/users/1/detail': USER_DETAIL_ADMIN })
    renderPage('#users')

    expect(await screen.findByText('Admin', { selector: 'span' })).toBeInTheDocument()

    // Click the admin user row to open the detail card
    await userEvent.click(screen.getByText('admin@test.com'))
    await waitFor(() => expect(screen.getByText('Actions')).toBeInTheDocument())
    // Admin user should not have a Delete button
    expect(screen.queryByText('Delete User')).not.toBeInTheDocument()
  })

  it('has a search input field', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [] })
    renderPage('#users')

    await waitFor(() => {
      expect(screen.getByPlaceholderText('Search by email or name...')).toBeInTheDocument()
    })
  })

  it('renders test notification modal from user detail card', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [], '/api/admin/users/2/detail': USER_DETAIL_REGULAR })
    renderPage('#users')

    await waitFor(() => expect(screen.getByText('user@test.com')).toBeInTheDocument())
    await userEvent.click(screen.getByText('user@test.com'))
    await waitFor(() => expect(screen.getByText('Send Notification')).toBeInTheDocument())
    await userEvent.click(screen.getByText('Send Notification'))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument()
    })
    const notify = screen.getByRole('dialog', { name: 'Notify — User' })
    expect(notify).toHaveFocus()
    await userEvent.keyboard('{Escape}')
    expect(notify).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send Notification' })).toHaveFocus()
  })

  it('Notify button opens modal scoped to that user', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [], '/api/admin/users/2/detail': USER_DETAIL_REGULAR })
    renderPage('#users')

    await waitFor(() => expect(screen.getByText('user@test.com')).toBeInTheDocument())
    await userEvent.click(screen.getByText('user@test.com'))
    await waitFor(() => expect(screen.getByText('Send Notification')).toBeInTheDocument())
    await userEvent.click(screen.getByText('Send Notification'))

    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Template' })).toBeInTheDocument())
    // Modal is scoped to the user — heading shows their name
    expect(screen.getByText(/Notify —/)).toBeInTheDocument()
  })

  it('selecting a template pre-fills title and body', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [], '/api/admin/users/2/detail': USER_DETAIL_REGULAR })
    renderPage('#users')

    await waitFor(() => expect(screen.getByText('user@test.com')).toBeInTheDocument())
    await userEvent.click(screen.getByText('user@test.com'))
    await waitFor(() => expect(screen.getByText('Send Notification')).toBeInTheDocument())
    await userEvent.click(screen.getByText('Send Notification'))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Template' })).toBeInTheDocument())

    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Template' }), 'vesting')

    const titleInput = screen.getByRole('textbox', { name: 'Title' }) as HTMLInputElement
    const bodyInput = screen.getByRole('textbox', { name: 'Body' }) as HTMLTextAreaElement
    expect(titleInput.value).toBe('Epic Stocks')
    expect(bodyInput.value).toBe('You have 1 event today: 1 Vesting')
  })

  it('each event type template uses correct content', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [], '/api/admin/users/2/detail': USER_DETAIL_REGULAR })
    renderPage('#users')

    await waitFor(() => expect(screen.getByText('user@test.com')).toBeInTheDocument())
    await userEvent.click(screen.getByText('user@test.com'))
    await waitFor(() => expect(screen.getByText('Send Notification')).toBeInTheDocument())
    await userEvent.click(screen.getByText('Send Notification'))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Template' })).toBeInTheDocument())

    const templateSelect = screen.getByRole('combobox', { name: 'Template' })
    const bodyInput = screen.getByRole('textbox', { name: 'Body' }) as HTMLTextAreaElement

    await userEvent.selectOptions(templateSelect, 'exercise')
    expect(bodyInput.value).toBe('You have 1 event today: 1 Exercise')

    await userEvent.selectOptions(templateSelect, 'loan_repayment')
    expect(bodyInput.value).toBe('You have 1 event today: 1 Loan Repayment')
  })

  it('editing title/body resets template to custom', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [], '/api/admin/users/2/detail': USER_DETAIL_REGULAR })
    renderPage('#users')

    await waitFor(() => expect(screen.getByText('user@test.com')).toBeInTheDocument())
    await userEvent.click(screen.getByText('user@test.com'))
    await waitFor(() => expect(screen.getByText('Send Notification')).toBeInTheDocument())
    await userEvent.click(screen.getByText('Send Notification'))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Template' })).toBeInTheDocument())

    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Template' }), 'vesting')
    const templateSelect = screen.getByRole('combobox', { name: 'Template' }) as HTMLSelectElement
    expect(templateSelect.value).toBe('vesting')

    await userEvent.type(screen.getByRole('textbox', { name: 'Title' }), ' extra')
    expect(templateSelect.value).toBe('custom')
  })

  it('shows send result after successful notification', async () => {
    const notifyResult = { push_sent: 2, push_failed: 1, email_sent: true }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      const method = init?.method ?? 'GET'
      if (url.includes('/api/admin/test-notify') && method === 'POST')
        return new Response(JSON.stringify(notifyResult), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (url.includes('/api/admin/stats')) return new Response(JSON.stringify(STATS), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (url.includes('/api/admin/deployment-status')) return new Response(JSON.stringify(DEPLOYMENT_STATUS), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (url.includes('/api/admin/users/2/detail')) return new Response(JSON.stringify(USER_DETAIL_REGULAR), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (url.includes('/api/admin/users')) return new Response(JSON.stringify(USERS_RESPONSE), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (url.includes('/api/admin/blocked')) return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } })
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    renderPage('#users')

    await waitFor(() => expect(screen.getByText('user@test.com')).toBeInTheDocument())
    await userEvent.click(screen.getByText('user@test.com'))
    await waitFor(() => expect(screen.getByText('Send Notification')).toBeInTheDocument())
    await userEvent.click(screen.getByText('Send Notification'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument())
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))

    await waitFor(() => {
      expect(screen.getByText(/Push: 2 sent, 1 failed/)).toBeInTheDocument()
      expect(screen.getByText(/Email: sent/)).toBeInTheDocument()
    })
  })

  // ============================================================
  // SYSTEM HEALTH SECTION
  // ============================================================

  it('renders System Health section', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [] })
    renderPage('#health')

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'System Health', level: 3 })).toBeInTheDocument()
    })
  })

  it('shows current CPU and RAM percentages from stats', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [] })
    renderPage('#health')

    await waitFor(() => {
      expect(screen.getByText('42%')).toBeInTheDocument()  // CPU
      expect(screen.getByText('25%')).toBeInTheDocument()  // RAM (2048/8192)
    })
  })

  it('shows dashes when no metrics collected yet', async () => {
    mockFetch({ '/api/admin/stats': STATS_NO_METRICS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [] })
    renderPage('#health')

    await waitFor(() => {
      expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(2)
    })
  })

  it('shows sparkline labels', async () => {
    mockFetch({
      '/api/admin/stats': STATS,
      '/api/admin/users': USERS_RESPONSE,
      '/api/admin/blocked': [],
      '/api/admin/metrics': METRICS,
    })
    renderPage('#health')

    await waitFor(() => {
      expect(screen.getByText('CPU %')).toBeInTheDocument()
      expect(screen.getByText('RAM %')).toBeInTheDocument()
      expect(screen.getByText('DB size')).toBeInTheDocument()
    })
  })

  it('shows collecting message when not enough data', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [] })
    renderPage('#health')

    await waitFor(() => {
      const collecting = screen.getAllByText('collecting…')
      expect(collecting.length).toBeGreaterThanOrEqual(1)
    })
  })

  it('renders time window toggle buttons', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [] })
    renderPage('#health')

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '24h' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '72h' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '7d' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '30d' })).toBeInTheDocument()
    })
  })

  it('shows GB breakdown for RAM', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [] })
    renderPage('#health')

    await waitFor(() => {
      // 2048 MB / 1024 = 2.0 GB, 8192 MB / 1024 = 8.0 GB
      expect(screen.getByText(/2.0 \/ 8.0 GB/)).toBeInTheDocument()
    })
  })

  // ============================================================
  // DATABASE TABLES SECTION
  // ============================================================

  it('renders Database Tables section', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [] })
    renderPage('#health')

    await waitFor(() => {
      expect(screen.getByText('Database Tables')).toBeInTheDocument()
    })
  })

  it('shows SQLite fallback message when no table data', async () => {
    mockFetch({
      '/api/admin/stats': STATS,
      '/api/admin/users': USERS_RESPONSE,
      '/api/admin/blocked': [],
      '/api/admin/db-tables': [],
    })
    renderPage('#health')

    await waitFor(() => {
      expect(screen.getByText(/only available on PostgreSQL/)).toBeInTheDocument()
    })
  })

  it('renders table rows when db-tables data provided', async () => {
    mockFetch({
      '/api/admin/stats': STATS,
      '/api/admin/users': USERS_RESPONSE,
      '/api/admin/blocked': [],
      '/api/admin/db-tables': DB_TABLES,
    })
    renderPage('#health')

    await waitFor(() => {
      expect(screen.getByText('error_logs')).toBeInTheDocument()
      expect(screen.getByText('users')).toBeInTheDocument()
      expect(screen.getByText('3.9 MB')).toBeInTheDocument()  // 4096000 bytes
    })
  })

  it('shows PostgreSQL baseline note when tables are present', async () => {
    mockFetch({
      '/api/admin/stats': STATS,
      '/api/admin/users': USERS_RESPONSE,
      '/api/admin/blocked': [],
      '/api/admin/db-tables': DB_TABLES,
    })
    renderPage('#health')

    await waitFor(() => {
      expect(screen.getByText(/PostgreSQL baseline/)).toBeInTheDocument()
    })
  })

  // ============================================================
  // SMART TIPS REPORT SECTION
  // ============================================================

  it('renders Smart Tips section when tips data is present', async () => {
    const TIPS_REPORT = {
      unique_users_accepted: 7,
      total_estimated_savings: 42500,
      by_type: [
        { type: 'exit_date', unique_users: 3, total_savings: 18000 },
        { type: 'deduction', unique_users: 2, total_savings: 9500 },
        { type: 'method', unique_users: 2, total_savings: 15000 },
      ],
    }
    mockFetch({
      '/api/admin/stats': STATS,
      '/api/admin/users': USERS_RESPONSE,
      '/api/admin/blocked': [],
      '/api/admin/tips-report': TIPS_REPORT,
    })
    renderPage('#usage')

    await waitFor(() => {
      expect(screen.getByText('Smart Tips')).toBeInTheDocument()
      expect(screen.getByText('7')).toBeInTheDocument()             // unique_users_accepted
      expect(screen.getByText('$42,500')).toBeInTheDocument()       // total_estimated_savings
      expect(screen.getByText('exit date')).toBeInTheDocument()     // type label
      expect(screen.getByText('$18,000 saved')).toBeInTheDocument() // per-type savings
    })
  })

  it('shows empty state when no tips have been accepted', async () => {
    mockFetch({
      '/api/admin/stats': STATS,
      '/api/admin/users': USERS_RESPONSE,
      '/api/admin/blocked': [],
      '/api/admin/tips-report': { unique_users_accepted: 0, total_estimated_savings: 0, by_type: [] },
    })
    renderPage('#usage')

    await waitFor(() => {
      expect(screen.getByText('Smart Tips')).toBeInTheDocument()
      expect(screen.getByText('No tips accepted yet.')).toBeInTheDocument()
    })
  })
})

it('lets an admin reset an outstanding request before any access is granted', async () => {
  mockFetch({
    '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [],
    '/api/admin/users/2/detail': {
      ...USER_DETAIL_REGULAR,
      invitations_sent: [{ id: 9, invitee_email: 'pat@example.org', status: 'requested' }],
    },
    '/api/admin/users/2/reset-invitations': { revoked_sent: 1, access_removed: 0 },
  })
  vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
  const result = vi.spyOn(window, 'alert').mockImplementation(() => {})
  renderPage('#users')
  await userEvent.click(await screen.findByRole('button', { name: /user@test.com/ }))
  const reset = await screen.findByRole('button', { name: 'Reset Invitations' })
  expect(screen.getByText('requested')).toBeVisible()
  await userEvent.click(reset)
  expect(result).not.toHaveBeenCalled()
  await userEvent.click(reset)
  await waitFor(() => expect(result).toHaveBeenCalledWith('Revoked 1 sent, removed 0 received.'))
  await waitFor(() => expect(screen.getByRole("button", { name: "Close" })).toHaveFocus())
})

describe('independent Admin reads and notification outcomes', () => {
  it('keeps the table data when the metrics request fails, then retries only metrics', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [] })
    const metrics = vi.spyOn(api, 'adminMetrics').mockRejectedValueOnce(new Error('offline')).mockResolvedValue([])
    const tables = vi.spyOn(api, 'adminDbTables').mockResolvedValue(DB_TABLES)
    renderPage('#health')
    expect(await screen.findByText('Metric history unavailable for this window.')).toBeInTheDocument()
    expect(await screen.findByRole('table', { name: 'Database table breakdown' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '72h' })).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(screen.getByRole('button', { name: 'Retry metric history' }))
    await waitFor(() => expect(screen.getAllByText('collecting…')).toHaveLength(3))
    expect(metrics).toHaveBeenCalledTimes(2)
    expect(tables).toHaveBeenCalledTimes(1)
  })

  it('does not let an old window overwrite a newer result and labels the selected window', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [] })
    let resolveOld!: (value: SystemMetricPoint[]) => void
    vi.spyOn(api, 'adminMetrics').mockImplementation(hours => hours === 72
      ? new Promise(resolve => { resolveOld = resolve }) : Promise.resolve([]))
    renderPage('#health')
    await userEvent.click(await screen.findByRole('button', { name: '7d' }))
    await waitFor(() => expect(screen.getAllByText('collecting…')).toHaveLength(3))
    await act(async () => resolveOld(METRICS as SystemMetricPoint[]))
    expect(screen.getAllByText('collecting…')).toHaveLength(3)
    expect(screen.getByRole('button', { name: '7d' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: '72h' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('distinguishes database failure from an unsupported database and recovers', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [] })
    vi.spyOn(api, 'adminDbTables').mockRejectedValueOnce(new Error('offline')).mockResolvedValue([])
    renderPage('#health')
    expect(await screen.findByText('Database Tables unavailable.')).toBeInTheDocument()
    expect(screen.queryByText(/only available on PostgreSQL/)).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Retry database tables' }))
    expect(await screen.findByText(/only available on PostgreSQL/)).toBeInTheDocument()
  })

  it('keeps usage totals visible when one report is unavailable and retries the report', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [] })
    vi.spyOn(api, 'adminTipsReport').mockRejectedValueOnce(new Error('offline')).mockResolvedValue({
      unique_users_accepted: 2, total_estimated_savings: 2000, by_type: [],
    })
    renderPage('#usage')
    expect(await screen.findByText('Smart Tips unavailable.')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Overview' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Retry smart tips' }))
    expect(await screen.findByText('$2,000')).toBeInTheDocument()
    expect(screen.queryByText('Smart Tips unavailable.')).not.toBeInTheDocument()
  })

  it('reports failed notification submission inside its modal and retires the error on retry', async () => {
    mockFetch({ '/api/admin/stats': STATS, '/api/admin/users': USERS_RESPONSE, '/api/admin/blocked': [],
      '/api/admin/users/2/detail': USER_DETAIL_REGULAR })
    const notify = vi.spyOn(api, 'adminTestNotify').mockRejectedValueOnce(new Error('Request unavailable'))
      .mockResolvedValue({ push_sent: 0, push_failed: 1, email_sent: false, email_skipped_reason: 'disabled' })
    renderPage('#users')
    await userEvent.click(await screen.findByRole('button', { name: /user@test.com/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Send Notification' }))
    const dialog = within(screen.getByRole('dialog', { name: 'Notify — User' }))
    await userEvent.click(dialog.getByRole('button', { name: 'Send' }))
    expect(await dialog.findByRole('alert')).toHaveTextContent('Request unavailable')
    await userEvent.click(dialog.getByRole('button', { name: 'Send' }))
    expect(await dialog.findByRole('status')).toHaveTextContent('Push: 0 sent, 1 failed')
    expect(dialog.queryByRole('alert')).not.toBeInTheDocument()
    expect(notify).toHaveBeenCalledTimes(2)
  })
})
