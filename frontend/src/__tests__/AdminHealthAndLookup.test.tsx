import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { api, type DeploymentStatus, type EmailLookupResult } from '../api.ts'
import { EmailLookup } from '../scaffold/pages/admin/EmailLookup.tsx'
import { DeploymentHealth } from '../scaffold/pages/admin/DeploymentHealth.tsx'

afterEach(() => vi.restoreAllMocks())

const noAccount: EmailLookupResult = {
  email: 'ghost@example.com', has_account: false, user_id: null, user_name: null,
  is_admin: false, email_notifications_enabled: null, invitation_opt_out: true,
  opt_out_id: 9, blocked_from_receiving: true, blocked_id: 5,
  blocked_reason: 'bounced', sending_blocked: false, sending_block_id: null,
  sending_block_reason: null, invitations_sent: 0, invitations_received: 2,
}

async function runLookup(email = 'ghost@example.com') {
  render(<EmailLookup onChanged={vi.fn()} />)
  await userEvent.type(screen.getByPlaceholderText('Search by exact email...'), email)
  await userEvent.click(screen.getByRole('button', { name: 'Lookup' }))
}

describe('EmailLookup result shapes (package 11)', () => {
  it('renders the no-account shape: N/A notifications, account-only rows hidden, suppression rows still actionable', async () => {
    vi.spyOn(api, 'adminEmailLookup').mockResolvedValue(noAccount)
    await runLookup()
    expect(await screen.findByText('ghost@example.com')).toBeInTheDocument()
    expect(screen.getByText(/Account:/).closest('p')).toHaveTextContent('No account')
    expect(screen.getByText(/Email notifications:/).closest('p')).toHaveTextContent('N/A')
    // The suppression state predates any account and stays visible
    // and actionable: the opt-out can be cleared and the receiving
    // block lifted from this shape too.
    const optOutRow = screen.getByText(/Invitation opt-out:/).closest('p')!
    expect(optOutRow).toHaveTextContent('Yes')
    expect(optOutRow.querySelector('button')).toHaveTextContent('clear')
    const blockedRow = screen.getByText(/Blocked from receiving:/).closest('p')!
    expect(blockedRow).toHaveTextContent('Yes — bounced')
    expect(blockedRow.querySelector('button')).toHaveTextContent('unblock')
    // Account-only rows are not rendered at all for a non-account.
    expect(screen.queryByText(/Sending blocked:/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Invitations sent:/)).not.toBeInTheDocument()
  })

  it('announces a failed lookup in the section and shows no result', async () => {
    vi.spyOn(api, 'adminEmailLookup').mockRejectedValue(new Error('Lookup exploded'))
    await runLookup()
    // The section announces its own failure copy, not the raw error.
    expect(await screen.findByRole('alert')).toHaveTextContent('Email lookup failed')
    expect(screen.queryByText(/Account:/)).not.toBeInTheDocument()
  })
})

const deployment = (state: DeploymentStatus['state']): DeploymentStatus => ({
  build: 'dev', environment: 'staging', state,
  last_started_at: '2026-06-15T11:55:00Z', last_checked_at: '2026-06-15T11:59:00Z',
  jobs: [
    { name: 'maintenance', due_utc: '03:00', last_completed_day: '2026-06-14', last_completed_at: null, last_result: 'completed' },
    { name: 'notifications', due_utc: '07:00', last_completed_day: '2026-06-14', last_completed_at: null, last_result: 'completed' },
    { name: 'admin_digest', due_utc: '07:00', last_completed_day: '2026-06-14', last_completed_at: null, last_result: 'completed' },
  ],
})

describe('DeploymentHealth states (package 11)', () => {
  it('labels a run in progress', async () => {
    vi.spyOn(api, 'adminDeploymentStatus').mockResolvedValue(deployment('running'))
    render(<DeploymentHealth />)
    expect(await screen.findByRole('status')).toHaveTextContent('Job run in progress')
  })

  it('labels jobs due and waiting', async () => {
    vi.spyOn(api, 'adminDeploymentStatus').mockResolvedValue(deployment('pending'))
    render(<DeploymentHealth />)
    expect(await screen.findByRole('status')).toHaveTextContent('Jobs due; waiting for completion')
  })

  it('announces a failed status fetch with its recovery copy', async () => {
    vi.spyOn(api, 'adminDeploymentStatus').mockRejectedValue(new Error('down'))
    render(<DeploymentHealth />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Deployment status is unavailable. Try Refresh.')
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })
})
