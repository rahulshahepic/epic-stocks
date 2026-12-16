import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import InviteLanding from '../scaffold/pages/InviteLanding.tsx'
import { api } from '../api.ts'
import { platform } from '../platform/index.ts'

function open(query: string) {
  render(<MemoryRouter initialEntries={['/invite' + query]}><Routes>
    <Route path="/invite" element={<InviteLanding />} />
    <Route path="/" element={<h1>Account dashboard</h1>} />
  </Routes></MemoryRouter>)
}

afterEach(() => vi.restoreAllMocks())

describe('Invitation landing', () => {
  it('does not look up or accept an absent invitation', async () => {
    const info = vi.spyOn(api, 'getInviteInfo')
    const accept = vi.spyOn(api, 'acceptInvite')
    open('')
    expect(await screen.findByText('No invitation token or code provided.')).toBeVisible()
    expect(info).not.toHaveBeenCalled()
    expect(accept).not.toHaveBeenCalled()
  })

  it('shows revocation without attempting to accept the invitation', async () => {
    vi.spyOn(platform.auth, 'isLoggedIn').mockReturnValue(true)
    vi.spyOn(api, 'getInviteInfo').mockResolvedValue({ valid: false, reason: 'This invitation has been revoked' })
    const accept = vi.spyOn(api, 'acceptInvite')
    open('?code=TEST-1234')
    expect(await screen.findByText('This invitation has been revoked')).toBeVisible()
    expect(accept).not.toHaveBeenCalled()
  })

  it('preserves an anonymous invitation code for sign-in but does not auto-accept it', async () => {
    vi.spyOn(platform.auth, 'isLoggedIn').mockReturnValue(false)
    await platform.storage.set('invite_token', 'old-token')
    const store = vi.spyOn(platform.storage, 'set')
    vi.spyOn(api, 'getInviteInfo').mockResolvedValue({ valid: true, inviter_name: 'Fictional owner' })
    vi.spyOn(api, 'getProviders').mockResolvedValue([{ name: 'google', label: 'Google' }])
    const accept = vi.spyOn(api, 'acceptInvite')
    open('?code=TEST-1234')
    expect(await screen.findByRole('button', { name: 'Sign in with Google' })).toBeVisible()
    expect(screen.getByText('Fictional owner')).toBeVisible()
    expect(store).toHaveBeenCalledWith('invite_code', 'TEST-1234')
    expect(await platform.storage.get('invite_token')).toBeNull()
    expect(accept).not.toHaveBeenCalled()
  })

  it('accepts a valid invitation for the signed-in account and opens the dashboard', async () => {
    vi.spyOn(platform.auth, 'isLoggedIn').mockReturnValue(true)
    vi.spyOn(api, 'getInviteInfo').mockResolvedValue({ valid: true })
    const accept = vi.spyOn(api, 'acceptInvite').mockResolvedValue({ status: 'accepted', message: 'Accepted', invitation_id: 7 })
    open('?token=fixture-token')
    expect(await screen.findByRole('heading', { name: 'Account dashboard' })).toBeVisible()
    expect(accept).toHaveBeenCalledOnce()
    expect(accept).toHaveBeenCalledWith({ token: 'fixture-token', code: undefined })
  })

  it('shows a failed acceptance without entering the dashboard', async () => {
    vi.spyOn(platform.auth, 'isLoggedIn').mockReturnValue(true)
    vi.spyOn(api, 'getInviteInfo').mockResolvedValue({ valid: true })
    vi.spyOn(api, 'acceptInvite').mockRejectedValue(new Error('Invitation expired'))
    open('?token=fixture-token')
    expect(await screen.findByText('Invitation expired')).toBeVisible()
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Account dashboard' })).not.toBeInTheDocument())
  })
})

it('requires an explicit request on mismatch, shows failures and permits retry without opening shared data', async () => {
  vi.spyOn(platform.auth, 'isLoggedIn').mockReturnValue(true)
  vi.spyOn(api, 'getInviteInfo').mockResolvedValue({ valid: true })
  const account = { invitee_account_email: 'sam@example.org', invitation_id: 7, message: '', inviter_name: 'Alex' }
  const accept = vi.spyOn(api, 'acceptInvite')
    .mockResolvedValueOnce({ ...account, status: 'confirmation_required' })
    .mockRejectedValueOnce(new Error('Request failed'))
    .mockResolvedValueOnce({ ...account, status: 'requested' })
  open('?token=fixture-token')
  const request = await screen.findByRole('button', { name: 'Request access' })
  expect(request).toHaveAccessibleDescription(/sam@example.org to Alex/)
  expect(accept).toHaveBeenCalledOnce()
  await userEvent.click(request)
  expect(await screen.findByRole('alert')).toHaveTextContent('Request failed')
  await userEvent.click(request)
  expect(accept).toHaveBeenLastCalledWith({
    token: 'fixture-token', request_access: true, invitee_account_email: 'sam@example.org',
  })
  expect(await screen.findByRole('status')).toHaveTextContent(/only after the sender approves/)
  expect(screen.queryByRole('heading', { name: 'Account dashboard' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Continue' }))
  expect(await screen.findByRole('heading', { name: 'Account dashboard' })).toBeVisible()
})

it('clears an older invitation code when signing in with a token', async () => {
  vi.spyOn(platform.auth, 'isLoggedIn').mockReturnValue(false)
  await platform.storage.set('invite_code', 'OLD-CODE')
  vi.spyOn(api, 'getInviteInfo').mockResolvedValue({ valid: true })
  vi.spyOn(api, 'getProviders').mockResolvedValue([{ name: 'google', label: 'Google' }])
  open('?token=new-token')
  await screen.findByRole('button', { name: 'Sign in with Google' })
  expect(await platform.storage.get('invite_code')).toBeNull()
  expect(await platform.storage.get('invite_token')).toBe('new-token')
})

it('shows storage failures before starting provider sign-in', async () => {
  vi.spyOn(platform.auth, 'isLoggedIn').mockReturnValue(false)
  vi.spyOn(api, 'getInviteInfo').mockResolvedValue({ valid: true })
  vi.spyOn(platform.storage, 'set').mockRejectedValueOnce(new Error('Storage unavailable'))
  const providers = vi.spyOn(api, 'getProviders')
  open('?token=new-token')
  expect(await screen.findByText(/Could not start sign-in/)).toBeVisible()
  expect(providers).not.toHaveBeenCalled()
})
