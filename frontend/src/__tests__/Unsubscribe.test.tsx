import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import Unsubscribe from '../scaffold/pages/Unsubscribe.tsx'

const email = 'fictional+notice@example.test'
const status = { valid: true, email, type: 'announcement', already_unsubscribed: false, email_notifications_enabled: true }
const json = (value: unknown, responseStatus = 200) => new Response(JSON.stringify(value), { status: responseStatus })

function open(type = 'announcement', token = 'fixture') {
  render(<MemoryRouter initialEntries={[`/unsubscribe?token=${token}&email=${encodeURIComponent(email)}&type=${type}`]}><Unsubscribe /></MemoryRouter>)
}

afterEach(() => vi.restoreAllMocks())

describe('Unsubscribe email preferences', () => {
  it.each([false, true])('distinguishes notice-only from all email opt-out (%s)', async all => {
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) =>
      init?.method === 'POST' ? json({}) : json(status))
    open()
    const save = await screen.findByRole('button', { name: 'Save preferences' })
    expect(save).toBeDisabled()
    const notices = screen.getByRole('checkbox', { name: 'System-wide notices' })
    const notifications = screen.getByRole('checkbox', { name: 'Email notifications' })
    expect(notices).toBeChecked()
    expect(notifications).toBeChecked()
    fireEvent.click(all ? notifications : notices)
    expect(notices).not.toBeChecked()
    expect(notifications).toHaveProperty('checked', !all)
    if (all) expect(notices).toBeDisabled()
    fireEvent.click(save)
    expect(await screen.findByText('You have been unsubscribed.')).toBeVisible()
    const [url, init] = fetcher.mock.calls.find(([, init]) => init?.method === 'POST')!
    expect(String(url)).toContain('/api/unsubscribe')
    expect(JSON.parse(String(init?.body))).toEqual({ token: 'fixture', email, type: 'announcement', all_notifications: all })
    expect(String(fetcher.mock.calls[0][0])).toContain('fictional%2Bnotice%40example.test')
  })

  it('keeps unsubscribe retryable after server error instead of claiming success', async () => {
    let attempts = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => init?.method === 'POST'
      ? (++attempts === 1 ? json({ detail: 'Offline' }, 503) : json({}))
      : json(status))
    open()
    fireEvent.click(await screen.findByRole('checkbox', { name: 'System-wide notices' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save preferences' }))
    expect(await screen.findByText('Offline')).toBeVisible()
    expect(screen.queryByText('You have been unsubscribed.')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Save preferences' }))
    expect(await screen.findByText('You have been unsubscribed.')).toBeVisible()
  })

  it('requires sign-in for an expired link without a session', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async input =>
      String(input).includes('/api/me') ? json({}, 401) : json({ ...status, valid: false }))
    open()
    expect(await screen.findByRole('link', { name: 'Log in to manage preferences' })).toHaveAttribute('href', '/login')
    expect(screen.queryByRole('button', { name: 'Save preferences' })).not.toBeInTheDocument()
    expect(fetcher.mock.calls.every(([, init]) => init?.method !== 'POST')).toBe(true)
  })

  it('uses the authenticated self endpoint for an expired notification link', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) =>
      String(input).includes('/api/me') || init?.method === 'POST' ? json({}) :
        json({ ...status, type: 'notify', valid: false }))
    open('notify')
    fireEvent.click(await screen.findByRole('button', { name: 'Unsubscribe from notification emails' }))
    await waitFor(() => expect(fetcher.mock.calls.some(([url, init]) =>
      String(url).endsWith('/api/unsubscribe/self?type=notify') && init?.method === 'POST')).toBe(true))
    expect(await screen.findByText('You have been unsubscribed.')).toBeVisible()
  })
})
