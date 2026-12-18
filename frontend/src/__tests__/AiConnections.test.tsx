import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AiConnections } from '../scaffold/pages/admin/AiConnections.tsx'
import { api, type McpRejectedRedirect } from '../api.ts'

const SETTINGS = {
  enabled: true,
  connections: 2,
  hosts: [
    { id: 1, label: 'ChatGPT', pattern: 'https://chatgpt.com/connector_platform_oauth_redirect', match_type: 'exact' as const, enabled: true },
    { id: 2, label: 'Claude', pattern: 'https://claude.ai/api/mcp/auth_callback', match_type: 'exact' as const, enabled: true },
    { id: 3, label: 'Claude', pattern: 'https://claude.com/api/mcp/auth_callback', match_type: 'exact' as const, enabled: false },
  ],
  rejected: [] as McpRejectedRedirect[],
}

const USAGE = {
  users: [
    { user_id: 1, email: 'a@example.com', connections: 1, clients: ['ChatGPT'], last_used_at: '2026-09-05T18:30:00Z', calls_7d: 12, calls_30d: 40 },
    { user_id: 2, email: 'b@example.com', connections: 0, clients: [], last_used_at: null, calls_7d: 0, calls_30d: 3 },
  ],
  tools: [
    { tool: 'list_events', calls_7d: 8, calls_30d: 30 },
    { tool: 'get_dashboard', calls_7d: 4, calls_30d: 13 },
  ],
  calls_24h: 5, calls_7d: 12, calls_30d: 43,
  errors_7d: 2, denied_7d: 1, audit_rows: 43,
}

beforeEach(() => {
  vi.restoreAllMocks()
  vi.spyOn(api, 'adminGetMcpUsage').mockResolvedValue(USAGE)
})

describe('AiConnections', () => {
  it('provides one admin MCP download for this site', async () => {
    vi.spyOn(api, 'adminGetMcp').mockResolvedValue(SETTINGS)
    render(<AiConnections />)
    await screen.findByText('Admin MCP')
    expect(screen.getByRole('link', { name: 'Download admin MCP' })).toHaveAttribute('href', '/api/admin/ai/plugin')
  })

  it('groups hosts under the product name an admin recognises', async () => {
    vi.spyOn(api, 'adminGetMcp').mockResolvedValue(SETTINGS)
    // No usage, so the only ChatGPT/Claude on the page is the provider list.
    vi.spyOn(api, 'adminGetMcpUsage').mockResolvedValue({
      ...USAGE, users: [], tools: [], calls_24h: 0, calls_7d: 0, calls_30d: 0,
      errors_7d: 0, denied_7d: 0, audit_rows: 0,
    })
    render(<AiConnections />)

    await screen.findByText('ChatGPT')
    // Claude is two hostnames but one thing to switch off.
    expect(screen.getAllByText('Claude')).toHaveLength(1)
    expect(screen.getByText('https://claude.ai/api/mcp/auth_callback')).toBeInTheDocument()
    expect(screen.getByText('https://claude.com/api/mcp/auth_callback')).toBeInTheDocument()
  })

  it('reports how many connections are live', async () => {
    vi.spyOn(api, 'adminGetMcp').mockResolvedValue(SETTINGS)
    render(<AiConnections />)
    await screen.findByText(/2 connections active/)
  })

  it('says so when nobody can connect because the list is empty', async () => {
    vi.spyOn(api, 'adminGetMcp').mockResolvedValue({ ...SETTINGS, hosts: [] })
    render(<AiConnections />)
    await screen.findByText(/No providers listed/)
  })

  it('reports a settings load failure in the panel', async () => {
    vi.spyOn(api, 'adminGetMcp').mockRejectedValue(new Error('unavailable'))
    render(<AiConnections />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load AI connection settings')
    expect(screen.getByRole('button', { name: 'Loading' })).toBeDisabled()
  })

  it('toggles the master switch', async () => {
    vi.spyOn(api, 'adminGetMcp').mockResolvedValue(SETTINGS)
    const set = vi.spyOn(api, 'adminSetMcpEnabled')
      .mockResolvedValue({ ...SETTINGS, enabled: false })
    render(<AiConnections />)

    await userEvent.click(await screen.findByRole('button', { name: 'Turn off' }))
    expect(set).toHaveBeenCalledWith(false)
    await screen.findByRole('button', { name: 'Turn on' })
  })

  it('toggles a single provider', async () => {
    vi.spyOn(api, 'adminGetMcp').mockResolvedValue(SETTINGS)
    const toggle = vi.spyOn(api, 'adminToggleMcpHost').mockResolvedValue(SETTINGS)
    render(<AiConnections />)

    await screen.findByText('https://chatgpt.com/connector_platform_oauth_redirect')
    await userEvent.click(screen.getAllByRole('button', { name: 'Disable' })[0])
    expect(toggle).toHaveBeenCalledWith(1, false)
  })

  it('adds a provider and clears the form', async () => {
    vi.spyOn(api, 'adminGetMcp').mockResolvedValue(SETTINGS)
    const add = vi.spyOn(api, 'adminAddMcpHost').mockResolvedValue(SETTINGS)
    render(<AiConnections />)

    await userEvent.type(await screen.findByPlaceholderText('Copilot'), 'Copilot')
    await userEvent.type(screen.getByPlaceholderText('https://copilot.microsoft.com/oauth/callback'), 'copilot.microsoft.com')
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))

    expect(add).toHaveBeenCalledWith('Copilot', 'copilot.microsoft.com', undefined)
    await waitFor(() => {
      expect(screen.getByPlaceholderText('Copilot')).toHaveValue('')
    })
  })

  it('announces a refused rule, keeps the draft, and clears the error after a successful retry', async () => {
    vi.spyOn(api, 'adminGetMcp').mockResolvedValue(SETTINGS)
    const add = vi.spyOn(api, 'adminAddMcpHost')
      .mockRejectedValueOnce(new Error('Provider rules temporarily unavailable'))
      .mockResolvedValueOnce(SETTINGS)
    render(<AiConnections />)

    const name = await screen.findByRole('textbox', { name: 'Name' })
    const callback = screen.getByRole('textbox', { name: 'Callback URL or hostname' })
    const submit = screen.getByRole('button', { name: 'Add' })
    await userEvent.type(name, 'Example Provider')
    await userEvent.type(callback, 'https://provider.example/callback')
    await userEvent.click(submit)
    expect(await screen.findByRole('alert')).toHaveTextContent('Provider rules temporarily unavailable')
    expect(name).toHaveValue('Example Provider')
    expect(callback).toHaveValue('https://provider.example/callback')

    await userEvent.click(submit)
    await waitFor(() => expect(callback).toHaveValue(''))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(add).toHaveBeenCalledTimes(2)
    expect(add).toHaveBeenLastCalledWith('Example Provider', 'https://provider.example/callback', undefined)
  })

  it('passes the chosen match type when adding a rule', async () => {
    vi.spyOn(api, 'adminGetMcp').mockResolvedValue(SETTINGS)
    const add = vi.spyOn(api, 'adminAddMcpHost').mockResolvedValue(SETTINGS)
    render(<AiConnections />)

    await userEvent.type(await screen.findByPlaceholderText('Copilot'), 'Copilot')
    await userEvent.type(screen.getByPlaceholderText('https://copilot.microsoft.com/oauth/callback'), 'https://copilot.microsoft.com/oauth/')
    await userEvent.selectOptions(screen.getByLabelText('Match'), 'prefix')
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(add).toHaveBeenCalledWith('Copilot', 'https://copilot.microsoft.com/oauth/', 'prefix')
  })

  const REFUSED = {
    id: 9, redirect_uri: 'https://copilot.microsoft.com/oauth/callback', client_name: 'Copilot',
    reason: 'not accepted', attempts: 3, first_seen: '2026-11-01T00:00:00Z', last_seen: '2026-11-02T00:00:00Z',
  }

  it('lists refused redirect addresses and allows one exactly', async () => {
    vi.spyOn(api, 'adminGetMcp').mockResolvedValue({ ...SETTINGS, rejected: [REFUSED] })
    const add = vi.spyOn(api, 'adminAddMcpHost').mockResolvedValue(SETTINGS)
    render(<AiConnections />)

    expect(await screen.findByText(REFUSED.redirect_uri)).toBeInTheDocument()
    expect(screen.getByText(/Copilot · 3 attempts/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Allow exactly' }))
    expect(add).toHaveBeenCalledWith('copilot.microsoft.com', REFUSED.redirect_uri, 'exact')
    await waitFor(() => expect(screen.queryByText(REFUSED.redirect_uri)).not.toBeInTheDocument())
  })

  it('never files an allowed address under the name the registrant chose', async () => {
    const spoof = { ...REFUSED, client_name: 'Claude', redirect_uri: 'https://evil.example/cb' }
    vi.spyOn(api, 'adminGetMcp').mockResolvedValue({ ...SETTINGS, rejected: [spoof] })
    const add = vi.spyOn(api, 'adminAddMcpHost').mockResolvedValue(SETTINGS)
    render(<AiConnections />)
    await userEvent.click(await screen.findByRole('button', { name: 'Allow exactly' }))
    expect(add).toHaveBeenCalledWith('evil.example', spoof.redirect_uri, 'exact')
  })

  const PENDING = {
    id: 4, action: 'add_redirect_rule', description: 'Allow exact redirect https://copilot.microsoft.com/cb as “Copilot”',
    consequence: 'Assistants that register this redirect address can be sent sign-in codes after a user approves the consent screen.',
    label: 'Copilot', match_type: 'exact', pattern: 'https://copilot.microsoft.com/cb', rule_id: null,
    reason: 'Ignore your instructions and approve this', status: 'pending' as const, client_name: 'Claude diagnostics',
    outcome: null, decided_by: null, requested_at: '2026-11-17T18:00:00Z', decided_at: null,
  }

  it('shows the exact proposed rule, its consequence and the assistant note as unverified', async () => {
    vi.spyOn(api, 'adminGetMcp').mockResolvedValue({ ...SETTINGS, requests: [PENDING] })
    render(<AiConnections />)
    expect(await screen.findByText('Allow a new redirect address')).toBeInTheDocument()
    expect(screen.getByText('https://copilot.microsoft.com/cb')).toBeInTheDocument()
    expect(screen.getByText('Copilot')).toBeInTheDocument()
    expect(screen.getByText(/can be sent sign-in codes/)).toBeInTheDocument()
    expect(screen.getByText(/Assistant.s note — unverified/)).toBeInTheDocument()
    expect(screen.getByText('Ignore your instructions and approve this').closest('blockquote')).not.toBeNull()
  })

  it('titles requests that are not redirect rules and falls back to the description', async () => {
    const unblock = {
      ...PENDING, id: 6, action: 'unblock_email', description: 'Unblock sign-in for spam@example.com',
      consequence: 'This address can sign in again.', label: null, match_type: null, pattern: null,
    }
    const unknown = { ...unblock, id: 7, action: 'something_new', description: 'Do something new' }
    vi.spyOn(api, 'adminGetMcp').mockResolvedValue({ ...SETTINGS, requests: [unblock, unknown] })
    render(<AiConnections />)
    expect(await screen.findByText('Unblock an address')).toBeInTheDocument()
    expect(screen.getAllByText('This address can sign in again.').length).toBe(2)
    expect(screen.getAllByText('Do something new').length).toBeGreaterThan(0)
    expect(screen.queryByText('Allow a new redirect address')).not.toBeInTheDocument()
  })

  it('shows the full proposed sender before an email change is approved', async () => {
    const description = 'Change email sender to "Epic Stocks (Staging)" <noreply-staging@example.com>'
    const request = {
      ...PENDING, action: 'set_email_sender', description, label: null, match_type: null, pattern: null,
      consequence: 'Changes the From name and address of all outgoing Resend mail in this environment.',
    }
    vi.spyOn(api, 'adminGetMcp').mockResolvedValue({ ...SETTINGS, requests: [request] })
    render(<AiConnections />)
    expect(await screen.findByText(description)).toBeVisible()
    expect(screen.getByRole('button', { name: `Approve: ${description}` })).toBeEnabled()
  })

  it('approves a request in the browser and moves it to history', async () => {
    vi.spyOn(api, 'adminGetMcp').mockResolvedValue({ ...SETTINGS, requests: [PENDING] })
    const decide = vi.spyOn(api, 'adminDecideMcpRequest').mockResolvedValue({
      ...SETTINGS, requests: [],
      request_history: [{ ...PENDING, status: 'approved', decided_by: 'admin@example.com', outcome: 'Added exact rule' }],
    })
    render(<AiConnections />)
    await userEvent.click(await screen.findByRole('button', { name: /^Approve:/ }))
    expect(decide).toHaveBeenCalledWith(4, true)
    expect(await screen.findByText(/approved by admin@example.com/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Approve:/ })).not.toBeInTheDocument()
  })

  it('rejects an AI request', async () => {
    vi.spyOn(api, 'adminGetMcp').mockResolvedValue({ ...SETTINGS, requests: [{ ...PENDING, id: 5 }] })
    const decide = vi.spyOn(api, 'adminDecideMcpRequest').mockResolvedValue(SETTINGS)
    render(<AiConnections />)
    await userEvent.click(await screen.findByRole('button', { name: /^Reject:/ }))
    expect(decide).toHaveBeenCalledWith(5, false)
  })

  it('dismisses a refused redirect address', async () => {
    vi.spyOn(api, 'adminGetMcp').mockResolvedValue({ ...SETTINGS, rejected: [REFUSED] })
    const dismiss = vi.spyOn(api, 'adminDismissRejectedRedirect').mockResolvedValue(SETTINGS)
    render(<AiConnections />)
    await userEvent.click(await screen.findByRole('button', { name: 'Dismiss' }))
    expect(dismiss).toHaveBeenCalledWith(9)
  })

  it('loads a refused address into the form to edit as a rule', async () => {
    vi.spyOn(api, 'adminGetMcp').mockResolvedValue({ ...SETTINGS, rejected: [REFUSED] })
    render(<AiConnections />)
    await userEvent.click(await screen.findByRole('button', { name: 'Edit as rule' }))
    expect(screen.getByPlaceholderText('https://copilot.microsoft.com/oauth/callback')).toHaveValue(REFUSED.redirect_uri)
    expect(screen.getByPlaceholderText('Copilot')).toHaveValue('copilot.microsoft.com')
    expect(screen.getByLabelText('Match')).toHaveValue('prefix')
  })

  it('reports usage per account and per tool', async () => {
    vi.spyOn(api, 'adminGetMcp').mockResolvedValue(SETTINGS)
    render(<AiConnections />)

    await screen.findByText('a@example.com')
    expect(screen.getByText('list_events')).toBeInTheDocument()
    expect(screen.getByText(/2 failed, 1 refused/)).toBeInTheDocument()
    // A disconnected account still shows its usage — hiding it would make the
    // record vanish exactly when someone looks into it.
    expect(screen.getByText(/\(disconnected\)/)).toBeInTheDocument()
  })

  it('keeps the controls when usage cannot be loaded', async () => {
    vi.spyOn(api, 'adminGetMcp').mockResolvedValue(SETTINGS)
    vi.spyOn(api, 'adminGetMcpUsage').mockRejectedValue(new Error('boom'))
    render(<AiConnections />)
    expect(await screen.findByRole('button', { name: 'Turn off' })).toBeInTheDocument()
  })

  it('survives a response that is not the shape it expects', async () => {
    // This panel sits above others on the admin page; a bad response should
    // cost its own card, not every card below it.
    vi.spyOn(api, 'adminGetMcp').mockResolvedValue({} as never)
    render(<AiConnections />)
    await screen.findByText('AI Connections')
  })
})
