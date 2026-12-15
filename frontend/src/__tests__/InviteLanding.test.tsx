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
    const store = vi.spyOn(platform.storage, 'set')
    vi.spyOn(api, 'getInviteInfo').mockResolvedValue({ valid: true, inviter_name: 'Fictional owner' })
    vi.spyOn(api, 'getProviders').mockResolvedValue([{ name: 'google', label: 'Google' }])
    const accept = vi.spyOn(api, 'acceptInvite')
    open('?code=TEST-1234')
    expect(await screen.findByRole('button', { name: 'Sign in with Google' })).toBeVisible()
    expect(screen.getByText('Fictional owner')).toBeVisible()
    expect(store).toHaveBeenCalledWith('invite_code', 'TEST-1234')
    expect(accept).not.toHaveBeenCalled()
  })

  it('accepts a valid invitation for the signed-in account and opens the dashboard', async () => {
    vi.spyOn(platform.auth, 'isLoggedIn').mockReturnValue(true)
    vi.spyOn(api, 'getInviteInfo').mockResolvedValue({ valid: true })
    const accept = vi.spyOn(api, 'acceptInvite').mockResolvedValue({ message: 'Accepted', invitation_id: 7 })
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
