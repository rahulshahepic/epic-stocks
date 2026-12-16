import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { api, type AdminUser, type EmailLookupResult, type UserDetail } from '../api.ts'
import { UserDetailModal } from '../scaffold/pages/admin/UserDetailModal.tsx'
import { EmailLookup } from '../scaffold/pages/admin/EmailLookup.tsx'
import { BlockedEmails } from '../scaffold/pages/admin/BlockedEmails.tsx'

afterEach(() => vi.restoreAllMocks())

const adminUser: AdminUser = {
  id: 42, email: 'person@example.com', name: 'Pat', is_admin: false,
  is_content_admin: false, created_at: '2026-01-01T00:00:00Z', last_login: null,
  grant_count: 3, loan_count: 1, price_count: 2,
}

const detail: UserDetail = {
  id: 42, email: 'person@example.com', name: 'Pat', is_admin: false,
  created_at: '2026-01-01T00:00:00Z', last_login: null,
  grant_count: 3, loan_count: 1, price_count: 2,
  email_notifications_enabled: false, push_subscriptions: 0,
  invitation_opt_out: true, sending_blocked: true,
  sending_block_reason: 'spam reports', invitations_sent: [], invitations_received: [],
}

function renderModal(onError = vi.fn()) {
  render(<UserDetailModal user={adminUser} onClose={vi.fn()} onChanged={vi.fn()}
    onNotify={vi.fn()} onError={onError} />)
  return onError
}

describe('UserDetailModal action failures', () => {
  it('a failed re-enable reports the error and frees the actions again', async () => {
    vi.spyOn(api, 'adminUserDetail').mockResolvedValue(detail)
    vi.spyOn(api, 'adminReenableEmail').mockRejectedValue(new Error('SMTP refused'))
    const onError = renderModal()
    const button = await screen.findByRole('button', { name: 're-enable' })
    await userEvent.click(button)
    await waitFor(() => expect(onError).toHaveBeenCalledWith('SMTP refused'))
    // The error is announced INSIDE the dialog the operator is looking
    // at, not only in the page header behind the modal overlay.
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByRole('alert')).toHaveTextContent('SMTP refused')
    // The regression: the modal used to sit on "Processing…" with every
    // action disabled after a failure. The button must be usable again.
    expect(screen.getByRole('button', { name: 're-enable' })).not.toBeDisabled()
    expect(screen.getByRole('button', { name: 'Unblock Sending' })).not.toBeDisabled()
  })

  it('a failed clear of the invitation opt-out reports and frees the actions', async () => {
    vi.spyOn(api, 'adminUserDetail').mockResolvedValue(detail)
    vi.spyOn(api, 'adminClearOptOutByEmail').mockRejectedValue(new Error('Opt-out service down'))
    const onError = renderModal()
    const button = await screen.findByRole('button', { name: 'clear' })
    await userEvent.click(button)
    await waitFor(() => expect(onError).toHaveBeenCalledWith('Opt-out service down'))
    expect(screen.getByRole('button', { name: 'clear' })).not.toBeDisabled()
  })

  it('a failed unblock-sending reports and frees the actions', async () => {
    vi.spyOn(api, 'adminUserDetail').mockResolvedValue(detail)
    vi.spyOn(api, 'adminUnblockSending').mockRejectedValue(new Error('Block list locked'))
    const onError = renderModal()
    const button = await screen.findByRole('button', { name: 'Unblock Sending' })
    await userEvent.click(button)
    await waitFor(() => expect(onError).toHaveBeenCalledWith('Block list locked'))
    expect(screen.getByRole('button', { name: 'Unblock Sending' })).not.toBeDisabled()
  })

  it('a failed block-sending reports and frees the actions', async () => {
    vi.spyOn(api, 'adminUserDetail').mockResolvedValue({ ...detail, sending_blocked: false, sending_block_reason: null })
    vi.spyOn(api, 'adminBlockSending').mockRejectedValue(new Error('Cannot block'))
    vi.stubGlobal('prompt', () => 'abuse')
    const onError = renderModal()
    const button = await screen.findByRole('button', { name: 'Block Sending' })
    await userEvent.click(button)
    await waitFor(() => expect(onError).toHaveBeenCalledWith('Cannot block'))
    expect(screen.getByRole('button', { name: 'Block Sending' })).not.toBeDisabled()
    vi.unstubAllGlobals()
  })

  it('a successful unblock reads the new state back into the dialog', async () => {
    const unblocked = { ...detail, sending_blocked: false, sending_block_reason: null }
    vi.spyOn(api, 'adminUserDetail')
      .mockResolvedValueOnce(detail)
      .mockResolvedValue(unblocked)
    const unblock = vi.spyOn(api, 'adminUnblockSending').mockResolvedValue(undefined)
    renderModal()
    await userEvent.click(await screen.findByRole('button', { name: 'Unblock Sending' }))
    expect(await screen.findByRole('button', { name: 'Block Sending' })).toBeInTheDocument()
    expect(unblock).toHaveBeenCalledWith(42)
    expect(screen.getByText(/Sending invitations:/)).toHaveTextContent('Allowed')
  })

  it('a failed unblock retried to success clears the failure in the dialog and on the page', async () => {
    const unblocked = { ...detail, sending_blocked: false, sending_block_reason: null }
    vi.spyOn(api, 'adminUserDetail')
      .mockResolvedValueOnce(detail)
      .mockResolvedValue(unblocked)
    vi.spyOn(api, 'adminUnblockSending')
      .mockRejectedValueOnce(new Error('unblock unavailable'))
      .mockResolvedValue(undefined)
    const onError = renderModal()
    const dialog = screen.getByRole('dialog')
    await userEvent.click(await screen.findByRole('button', { name: 'Unblock Sending' }))
    await waitFor(() => expect(onError).toHaveBeenCalledWith('unblock unavailable'))
    expect(within(dialog).getByRole('alert')).toHaveTextContent('unblock unavailable')
    await userEvent.click(screen.getByRole('button', { name: 'Unblock Sending' }))
    expect(await screen.findByRole('button', { name: 'Block Sending' })).toBeInTheDocument()
    // The recovery retires the failure in both scopes: no in-dialog
    // alert remains, and the page copy was cleared after the failure
    // was recorded (the last onError call is the clear).
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()
    const calls = onError.mock.calls.map(([message]) => message)
    expect(calls.lastIndexOf('')).toBeGreaterThan(calls.indexOf('unblock unavailable'))
    expect(screen.getByText(/Sending invitations:/)).toHaveTextContent('Allowed')
  })
})

const lookupResult: EmailLookupResult = {
  email: 'person@example.com', has_account: true, user_id: 42, user_name: 'Pat',
  is_admin: false, email_notifications_enabled: false, invitation_opt_out: true,
  opt_out_id: 9, blocked_from_receiving: true, blocked_id: 5,
  blocked_reason: 'bounced', sending_blocked: true, sending_block_id: 6,
  sending_block_reason: 'spam reports', invitations_sent: 1, invitations_received: 0,
}

async function runLookup() {
  render(<EmailLookup onChanged={vi.fn()} />)
  await userEvent.type(screen.getByPlaceholderText('Search by exact email...'), 'person@example.com')
  await userEvent.click(screen.getByRole('button', { name: 'Lookup' }))
  await screen.findByText('person@example.com')
}

describe('EmailLookup action failures', () => {
  it('a failed clear of the opt-out reports and the result stays for a retry', async () => {
    vi.spyOn(api, 'adminEmailLookup').mockResolvedValue(lookupResult)
    vi.spyOn(api, 'adminClearOptOut').mockRejectedValue(new Error('Opt-out write failed'))
    await runLookup()
    const row = screen.getByText(/Invitation opt-out:/).closest('p')!
    await userEvent.click(within(row).getByRole('button', { name: 'clear' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Opt-out write failed')
    expect(within(row).getByRole('button', { name: 'clear' })).toBeInTheDocument()
  })

  it('a failed unblock of a receiving block reports the error', async () => {
    vi.spyOn(api, 'adminEmailLookup').mockResolvedValue(lookupResult)
    vi.spyOn(api, 'adminUnblock').mockRejectedValue(new Error('Block row missing'))
    await runLookup()
    const row = screen.getByText(/Blocked from receiving:/).closest('p')!
    await userEvent.click(within(row).getByRole('button', { name: 'unblock' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Block row missing')
  })

  it('a failed unblock-sending reports the error', async () => {
    vi.spyOn(api, 'adminEmailLookup').mockResolvedValue(lookupResult)
    vi.spyOn(api, 'adminUnblockSending').mockRejectedValue(new Error('Sending block stuck'))
    await runLookup()
    const row = screen.getByText(/Sending blocked:/).closest('p')!
    await userEvent.click(within(row).getByRole('button', { name: 'unblock' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Sending block stuck')
  })

  it('a failed re-enable reports the error', async () => {
    vi.spyOn(api, 'adminEmailLookup').mockResolvedValue(lookupResult)
    vi.spyOn(api, 'adminReenableEmail').mockRejectedValue(new Error('Preference write failed'))
    await runLookup()
    await userEvent.click(screen.getByRole('button', { name: 'Re-enable email notifications' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Preference write failed')
  })

  it('a successful clear re-looks the address up and shows the new state', async () => {
    const cleared = { ...lookupResult, invitation_opt_out: false, opt_out_id: null }
    const lookup = vi.spyOn(api, 'adminEmailLookup')
      .mockResolvedValueOnce(lookupResult)
      .mockResolvedValue(cleared)
    vi.spyOn(api, 'adminClearOptOut').mockResolvedValue(undefined)
    await runLookup()
    const row = screen.getByText(/Invitation opt-out:/).closest('p')!
    await userEvent.click(within(row).getByRole('button', { name: 'clear' }))
    await waitFor(() => expect(lookup).toHaveBeenCalledTimes(2))
    await waitFor(() => {
      expect(screen.getByText(/Invitation opt-out:/).closest('p')).not.toHaveTextContent('Yes')
    })
    expect(screen.queryByRole('button', { name: 'clear' })).not.toBeInTheDocument()
  })

  it('a failed unblock-sending retried to success clears the recorded failure', async () => {
    const unblocked = { ...lookupResult, sending_blocked: false, sending_block_id: null }
    vi.spyOn(api, 'adminEmailLookup')
      .mockResolvedValueOnce(lookupResult)
      .mockResolvedValue(unblocked)
    vi.spyOn(api, 'adminUnblockSending')
      .mockRejectedValueOnce(new Error('unblock unavailable'))
      .mockResolvedValue(undefined)
    await runLookup()
    const row = screen.getByText(/Sending blocked:/).closest('p')!
    await userEvent.click(within(row).getByRole('button', { name: 'unblock' }))
    // The failure is announced inside the section, next to the action.
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('unblock unavailable'))
    await userEvent.click(within(screen.getByText(/Sending blocked:/).closest('p')!).getByRole('button', { name: 'unblock' }))
    await waitFor(() => {
      expect(screen.getByText(/Sending blocked:/).closest('p')).toHaveTextContent('No')
    })
    // And the successful retry retires the local alert.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('BlockedEmails action failures', () => {
  const entry = { id: 5, email: 'x@example.com', reason: 'bounced', blocked_at: '2026-01-01T00:00:00Z' }

  it('a failed unblock reports the error and does not claim a change', async () => {
    const onChanged = vi.fn()
    vi.spyOn(api, 'adminUnblock').mockRejectedValue(new Error('nope'))
    render(<BlockedEmails blocked={[entry]} onChanged={onChanged} />)
    await userEvent.click(screen.getByRole('button', { name: 'Unblock' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Failed to unblock email'))
    expect(onChanged).not.toHaveBeenCalled()
    expect(screen.getByText('x@example.com')).toBeInTheDocument()
  })

  it('a successful unblock reports the change', async () => {
    const onChanged = vi.fn()
    vi.spyOn(api, 'adminUnblock').mockResolvedValue(undefined)
    render(<BlockedEmails blocked={[entry]} onChanged={onChanged} />)
    await userEvent.click(screen.getByRole('button', { name: 'Unblock' }))
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
  })

  it('a failed unblock retried to success clears the recorded failure', async () => {
    const onChanged = vi.fn()
    vi.spyOn(api, 'adminUnblock')
      .mockRejectedValueOnce(new Error('nope'))
      .mockResolvedValue(undefined)
    render(<BlockedEmails blocked={[entry]} onChanged={onChanged} />)
    await userEvent.click(screen.getByRole('button', { name: 'Unblock' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Failed to unblock email'))
    await userEvent.click(screen.getByRole('button', { name: 'Unblock' }))
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('a failed unblock reports inside the failing row, not above the list', async () => {
    const other = { id: 6, email: 'other@example.com', reason: '', blocked_at: '2026-01-01T00:00:00Z' }
    vi.spyOn(api, 'adminUnblock').mockRejectedValue(new Error('nope'))
    render(<BlockedEmails blocked={[entry, other]} onChanged={vi.fn()} />)
    const otherRow = screen.getByText('other@example.com').closest('div.rounded-md')!
    await userEvent.click(within(otherRow as HTMLElement).getByRole('button', { name: 'Unblock' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Failed to unblock email'))
    // The alert is inside the failing row; the other row carries none,
    // and no section-level alert stands above the list.
    expect(otherRow.contains(screen.getByRole('alert'))).toBe(true)
    const firstRow = screen.getByText('x@example.com').closest('div.rounded-md')!
    expect(within(firstRow as HTMLElement).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('a failed block reports the error and keeps the typed address', async () => {
    vi.spyOn(api, 'adminBlockEmail').mockRejectedValue(new Error('nope'))
    render(<BlockedEmails blocked={[]} onChanged={vi.fn()} />)
    await userEvent.type(screen.getByPlaceholderText('email@example.com'), 'y@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Block' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Failed to block email'))
    expect(screen.getByPlaceholderText('email@example.com')).toHaveValue('y@example.com')
  })
})
