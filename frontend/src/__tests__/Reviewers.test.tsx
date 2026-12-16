import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import * as transport from '../api.ts'
import { Reviewers } from '../scaffold/pages/admin/Reviewers.tsx'

const row = { id: 5, login: 'fictional-reviewer', platform: 'anthropic', scenario: 'early', status: 'active', expires_at: '2030-01-01' }
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status })
const payload = (body: RequestInit | undefined) => JSON.parse(String(body?.body))
afterEach(() => vi.restoreAllMocks())

describe('directory reviewer management', () => {
  it('provisions chosen platform, scenario and days, displays a one-time credential and hides it', async () => {
    const request = vi.spyOn(transport, 'apiFetchRaw').mockImplementation(async (path) =>
      path.endsWith('/access') ? json({ login: row.login, password: 'synthetic-only' }) : json([row]))
    render(<Reviewers />)
    expect(request).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('Reviewer platform'), { target: { value: 'anthropic' } })
    fireEvent.change(screen.getByLabelText('Reviewer scenario'), { target: { value: 'early' } })
    fireEvent.change(screen.getByLabelText('Access days'), { target: { value: '15' } })
    fireEvent.click(screen.getByRole('button', { name: 'Provision reviewer' }))
    await waitFor(() => expect(screen.getByLabelText('Password')).toHaveValue('synthetic-only'))
    expect(payload(request.mock.calls[0][1])).toEqual({ platform: 'anthropic', scenario: 'early', days: 15 })
    expect(await screen.findByText('fictional-reviewer', { exact: true })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Hide credential' }))
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument()
    // Rotation replaces the password and kills existing sessions, so it
    // asks first like reset/revoke/delete do: opening the prompt makes no
    // access call, and cancelling makes none either.
    const accessCalls = () => request.mock.calls.filter(([path]) => path.endsWith('/access'))
    fireEvent.click(screen.getByRole('button', { name: 'Rotate / extend' }))
    expect(await screen.findByText(/Confirm rotate \/ extend of/)).toBeVisible()
    expect(accessCalls()).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(accessCalls()).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Rotate / extend' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm rotate' }))
    await waitFor(() => expect(screen.getByLabelText('Password')).toHaveValue('synthetic-only'))
    expect(payload(request.mock.calls.findLast(([path]) => path.endsWith('/access'))![1])).toEqual({
      platform: 'anthropic', scenario: 'early', days: 15, reviewer_id: 5,
    })
  })

  it('a successful rotation whose list refresh fails keeps the secret, consumes the confirmation, and retries by loading', async () => {
    let listBroken = false
    const request = vi.spyOn(transport, 'apiFetchRaw').mockImplementation(async (path) => {
      if (path.endsWith('/access')) return json({ login: row.login, password: 'synthetic-only' })
      if (listBroken) return json({ detail: 'list unavailable' }, 500)
      return json([row])
    })
    render(<Reviewers />)
    fireEvent.click(screen.getByRole('button', { name: 'Load reviewers' }))
    expect(await screen.findByText('fictional-reviewer', { exact: true })).toBeVisible()
    listBroken = true
    fireEvent.click(screen.getByRole('button', { name: 'Rotate / extend' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm rotate' }))
    // The credential survives the failed read-back...
    await waitFor(() => expect(screen.getByLabelText('Password')).toHaveValue('synthetic-only'))
    // ...the confirmation is gone (a retry must not rotate a second time)...
    expect(screen.queryByRole('button', { name: 'Confirm rotate' })).not.toBeInTheDocument()
    // ...and the error says the password WAS issued and names the safe retry.
    expect(await screen.findByRole('alert')).toHaveTextContent(/issued, but the list could not be reloaded/)
    const accessCalls = () => request.mock.calls.filter(([path]) => path.endsWith('/access'))
    expect(accessCalls()).toHaveLength(1)
    listBroken = false
    fireEvent.click(screen.getByRole('button', { name: 'Load reviewers' }))
    expect(await screen.findByText('fictional-reviewer', { exact: true })).toBeVisible()
    expect(accessCalls()).toHaveLength(1)
  })

  it.each(['reset', 'revoke', 'delete'])('requires a confirmed %s request, supports cancel and retries failed confirmation', async action => {
    let confirmed = 0
    const request = vi.spyOn(transport, 'apiFetchRaw').mockImplementation(async (path, init) => {
      if (path.endsWith('/manage')) {
        const body = payload(init)
        if (!body.confirm) return json({ confirm: 'fixture-confirmation' })
        if (++confirmed === 1) return json({ detail: 'Please retry' }, 409)
        return json({})
      }
      return json([row])
    })
    render(<Reviewers />)
    fireEvent.click(screen.getByRole('button', { name: 'Load reviewers' }))
    fireEvent.click(await screen.findByRole('button', { name: action }))
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(confirmed).toBe(0)
    fireEvent.click(screen.getByRole('button', { name: action }))
    fireEvent.click(await screen.findByRole('button', { name: `Confirm ${action}` }))
    expect(await screen.findByText('Please retry')).toBeVisible()
    expect(screen.getByRole('button', { name: `Confirm ${action}` })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: `Confirm ${action}` }))
    await waitFor(() => expect(screen.queryByRole('button', { name: `Confirm ${action}` })).not.toBeInTheDocument())
    const writes = request.mock.calls.filter(([path]) => path.endsWith('/manage')).map(([, init]) => payload(init))
    expect(writes).toEqual([{ action }, { action }, { action, confirm: 'fixture-confirmation' }, { action, confirm: 'fixture-confirmation' }])
  })
})
