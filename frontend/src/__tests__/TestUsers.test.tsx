import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TestUsers } from '../scaffold/pages/admin/TestUsers.tsx'

const ROW = {
  id: 3, login: 'test-abc123', label: 'Audit validation', scenario: 'established',
  status: 'active', expires_at: '2027-01-01T00:00:00+00:00',
}

let calls: { url: string; method: string; body?: string }[]

beforeEach(() => {
  localStorage.setItem('auth_token', 'test-token')
  vi.restoreAllMocks()
  calls = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : (input as Request).url
    const method = init?.method ?? 'GET'
    calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined })
    const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } })
    if (url.includes('/api/admin/test-users/access')) {
      return json({ ...ROW, password: 'one-time-secret-value', notice: 'Copy now.' })
    }
    if (url.includes('/api/admin/test-users/3/manage')) {
      const body = JSON.parse((init?.body as string) ?? '{}')
      return json(body.confirm
        ? { applied: true, id: 3, action: body.action }
        : { applied: false, test_user: ROW, confirm: 'confirm-token', warning: 'preview' })
    }
    if (url.includes('/api/admin/test-users')) return json([ROW])
    return json({})
  })
})

describe('Internal test users admin section', () => {
  it('lists provisioned test users stamped as internal test accounts', async () => {
    render(<TestUsers />)
    await userEvent.click(screen.getByRole('button', { name: 'Load test users' }))
    expect(await screen.findByText('test-abc123')).toBeTruthy()
    expect(screen.getByText(/INTERNAL TEST · Audit validation · established · active/)).toBeTruthy()
  })

  it('provisions with a purpose label and shows the password exactly once', async () => {
    render(<TestUsers />)
    await userEvent.type(screen.getByLabelText('Test user purpose label'), 'Release check')
    await userEvent.click(screen.getByRole('button', { name: 'Provision test user' }))
    const access = calls.find(c => c.url.includes('/api/admin/test-users/access'))
    expect(access).toBeTruthy()
    expect(JSON.parse(access!.body!)).toMatchObject({ label: 'Release check', scenario: 'established' })
    const secret = await screen.findByDisplayValue('one-time-secret-value')
    expect(secret).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Hide credential' }))
    await waitFor(() => expect(screen.queryByDisplayValue('one-time-secret-value')).toBeNull())
  })

  it('rotate asks first: cancel makes no call, confirm rotates and shows the new password once', async () => {
    render(<TestUsers />)
    await userEvent.click(screen.getByRole('button', { name: 'Load test users' }))
    await screen.findByText('test-abc123')
    const accessCalls = () => calls.filter(c => c.url.includes('/api/admin/test-users/access'))
    await userEvent.click(screen.getByRole('button', { name: 'Rotate / extend' }))
    expect(await screen.findByText(/Confirm rotate \/ extend of test-abc123/)).toBeTruthy()
    expect(screen.getByText(/invalidates its existing sessions and connections/)).toBeTruthy()
    expect(accessCalls()).toHaveLength(0)
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(accessCalls()).toHaveLength(0)
    await userEvent.click(screen.getByRole('button', { name: 'Rotate / extend' }))
    await userEvent.click(screen.getByRole('button', { name: 'Confirm rotate' }))
    await waitFor(() => expect(accessCalls()).toHaveLength(1))
    expect(JSON.parse(accessCalls()[0].body!)).toMatchObject({ test_user_id: 3 })
    expect(await screen.findByDisplayValue('one-time-secret-value')).toBeTruthy()
  })

  it('a successful rotation whose list refresh fails keeps the secret, consumes the confirmation, and retries by loading', async () => {
    let listBroken = false
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      const method = init?.method ?? 'GET'
      calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined })
      const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (url.includes('/api/admin/test-users/access')) return json({ ...ROW, password: 'one-time-secret-value', notice: 'Copy now.' })
      if (url.endsWith('/api/admin/test-users')) {
        if (listBroken) return new Response(JSON.stringify({ detail: 'list unavailable' }), { status: 500 })
        return json([ROW])
      }
      return json({})
    })
    render(<TestUsers />)
    await userEvent.click(screen.getByRole('button', { name: 'Load test users' }))
    await screen.findByText('test-abc123')
    listBroken = true
    await userEvent.click(screen.getByRole('button', { name: 'Rotate / extend' }))
    await userEvent.click(screen.getByRole('button', { name: 'Confirm rotate' }))
    // The credential survives the failed read-back...
    expect(await screen.findByDisplayValue('one-time-secret-value')).toBeTruthy()
    // ...the confirmation is gone (a retry must not rotate a second time)...
    expect(screen.queryByRole('button', { name: 'Confirm rotate' })).toBeNull()
    // ...and the error says the password WAS issued and names the safe retry.
    expect(await screen.findByRole('alert')).toHaveTextContent(/issued, but the list could not be reloaded/)
    const accessCalls = () => calls.filter(c => c.url.includes('/api/admin/test-users/access'))
    expect(accessCalls()).toHaveLength(1)
    listBroken = false
    await userEvent.click(screen.getByRole('button', { name: 'Load test users' }))
    expect(await screen.findByText('test-abc123')).toBeTruthy()
    expect(accessCalls()).toHaveLength(1)
  })

  it('rotation restores focus to the row only after the read-back settles — held, then success and failure', async () => {
    let holdList = false
    let failList = false
    let release: (() => void) | null = null
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      const method = init?.method ?? 'GET'
      calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined })
      const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
      if (url.includes('/api/admin/test-users/access')) return json({ ...ROW, password: 'one-time-secret-value', notice: 'Copy now.' })
      if (url.endsWith('/api/admin/test-users')) {
        if (holdList) return new Promise<Response>(resolve => { release = () => resolve(failList ? json({ detail: 'list unavailable' }, 500) : json([ROW])) })
        return json([ROW])
      }
      return json({})
    })
    render(<TestUsers />)
    await userEvent.click(screen.getByRole('button', { name: 'Load test users' }))
    await screen.findByText('test-abc123')
    const rotateButton = screen.getByRole('button', { name: 'Rotate / extend' })

    // Held read-back: while the GET is outstanding the operation has not
    // completed, so focus must not be pushed at the still-disabled button.
    holdList = true
    await userEvent.click(rotateButton)
    await userEvent.click(screen.getByRole('button', { name: 'Confirm rotate' }))
    await waitFor(() => expect(release).not.toBeNull())
    expect(rotateButton).toBeDisabled()
    expect(rotateButton).not.toHaveFocus()
    release!()
    await waitFor(() => expect(rotateButton).toHaveFocus())
    expect(rotateButton).toBeEnabled()

    // Failure branch: the refresh rejects, the issued-password error
    // shows, and focus still lands on the row once busy clears.
    holdList = true
    failList = true
    release = null
    await userEvent.click(rotateButton)
    await userEvent.click(screen.getByRole('button', { name: 'Confirm rotate' }))
    await waitFor(() => expect(release).not.toBeNull())
    expect(rotateButton).not.toHaveFocus()
    release!()
    expect(await screen.findByRole('alert')).toHaveTextContent(/issued, but the list could not be reloaded/)
    await waitFor(() => expect(rotateButton).toHaveFocus())
  })

  it('reset can be cancelled at the confirm step', async () => {
    render(<TestUsers />)
    await userEvent.click(screen.getByRole('button', { name: 'Load test users' }))
    await screen.findByText('test-abc123')
    await userEvent.click(screen.getByRole('button', { name: 'reset' }))
    expect(await screen.findByText(/Confirm reset of test-abc123/)).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByText(/Confirm reset of/)).toBeNull())
    const manageCalls = calls.filter(c => c.url.includes('/manage'))
    // Only the preview call happened; no confirmed write.
    expect(manageCalls).toHaveLength(1)
    expect(JSON.parse(manageCalls[0].body!)).toEqual({ action: 'reset' })
  })

  it('a failed provision surfaces the server error and makes no credential', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/admin/test-users/access')) {
        return new Response(JSON.stringify({ detail: 'Test user limit reached' }), { status: 409 })
      }
      return new Response(JSON.stringify([]), { status: 200 })
    })
    render(<TestUsers />)
    await userEvent.click(screen.getByRole('button', { name: 'Provision test user' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Test user limit reached')
    expect(screen.queryByDisplayValue('one-time-secret-value')).toBeNull()
  })

  it('requires the confirm step before revoking', async () => {
    render(<TestUsers />)
    await userEvent.click(screen.getByRole('button', { name: 'Load test users' }))
    await screen.findByText('test-abc123')
    await userEvent.click(screen.getByRole('button', { name: 'revoke' }))
    expect(await screen.findByText(/Confirm revoke of test-abc123/)).toBeTruthy()
    const manageCalls = () => calls.filter(c => c.url.includes('/manage'))
    expect(manageCalls()).toHaveLength(1)
    expect(JSON.parse(manageCalls()[0].body!)).toEqual({ action: 'revoke' })
    await userEvent.click(screen.getByRole('button', { name: 'Confirm revoke' }))
    await waitFor(() => expect(manageCalls()).toHaveLength(2))
    expect(JSON.parse(manageCalls()[1].body!)).toEqual({ action: 'revoke', confirm: 'confirm-token' })
  })
  it('reset confirmation takes focus on open and returns it to the row action on cancel', async () => {
    render(<TestUsers />)
    await userEvent.click(screen.getByRole('button', { name: 'Load test users' }))
    await screen.findByText('test-abc123')
    const resetButton = screen.getByRole('button', { name: 'reset' })
    await userEvent.click(resetButton)
    const confirm = await screen.findByRole('button', { name: 'Confirm reset' })
    await waitFor(() => expect(confirm).toHaveFocus())
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(resetButton).toHaveFocus())
    // Cancel applied nothing: only the preview call was made.
    const manage = calls.filter(c => c.url.includes('/manage'))
    expect(manage).toHaveLength(1)
    expect(JSON.parse(manage[0].body!)).not.toHaveProperty('confirm')
  })

  it('a confirmed revoke returns focus to the row revoke action after completion', async () => {
    render(<TestUsers />)
    await userEvent.click(screen.getByRole('button', { name: 'Load test users' }))
    await screen.findByText('test-abc123')
    const revokeButton = screen.getByRole('button', { name: 'revoke' })
    await userEvent.click(revokeButton)
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm revoke' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Confirm revoke' })).toBeNull())
    await waitFor(() => expect(revokeButton).toHaveFocus())
    const manage = calls.filter(c => c.url.includes('/manage'))
    expect(manage).toHaveLength(2)
    expect(JSON.parse(manage[1].body!)).toMatchObject({ action: 'revoke', confirm: 'confirm-token' })
  })

  it('a confirmed delete returns focus to the Load control when the row is gone', async () => {
    let deleted = false
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      calls.push({ url, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : undefined })
      const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (url.includes('/api/admin/test-users/3/manage')) {
        const body = JSON.parse((init?.body as string) ?? '{}')
        if (body.confirm) { deleted = true; return json({ applied: true, id: 3, action: body.action }) }
        return json({ applied: false, test_user: ROW, confirm: 'confirm-token', warning: 'preview' })
      }
      if (url.includes('/api/admin/test-users')) return json(deleted ? [] : [ROW])
      return json({})
    })
    render(<TestUsers />)
    const loadButton = screen.getByRole('button', { name: 'Load test users' })
    await userEvent.click(loadButton)
    await screen.findByText('test-abc123')
    await userEvent.click(screen.getByRole('button', { name: 'delete' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm delete' }))
    await waitFor(() => expect(screen.queryByText('test-abc123')).toBeNull())
    await waitFor(() => expect(loadButton).toHaveFocus())
  })
})
