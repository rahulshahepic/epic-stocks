import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import { api, type EmailSenderStatus } from '../api.ts'
import { EmailSender } from '../scaffold/pages/admin/EmailSender.tsx'

vi.mock('../api.ts', () => ({
  api: { adminEmailSender: vi.fn(), adminSetEmailSender: vi.fn() },
}))

// Each test sets the implementations it needs; call history must not
// leak between them (the invalid-address test counts calls).
beforeEach(() => vi.clearAllMocks())

const legacy: EmailSenderStatus = {
  provider: 'resend', environment: 'staging', from: 'Equity <noreply@example.com>',
  source: 'deployment', configured: true, display_name: 'Equity', email_address: 'noreply@example.com',
}

test('saves both sender fields and identifies the environment', async () => {
  vi.mocked(api.adminEmailSender).mockResolvedValue(legacy)
  vi.mocked(api.adminSetEmailSender).mockResolvedValue({
    ...legacy, source: 'admin', from: 'Epic Stocks (Staging) <noreply-staging@example.com>',
    display_name: 'Epic Stocks (Staging)', email_address: 'noreply-staging@example.com',
  })
  render(<EmailSender />)
  expect(await screen.findByText(/Outgoing mail in staging/)).toBeInTheDocument()
  fireEvent.change(screen.getByRole('textbox', { name: /Display name/ }), { target: { value: 'Epic Stocks (Staging)' } })
  fireEvent.change(screen.getByRole('textbox', { name: 'From address' }), { target: { value: 'noreply-staging@example.com' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save sender' }))
  expect(await screen.findByText(/Saved Epic Stocks/)).toBeInTheDocument()
  expect(api.adminSetEmailSender).toHaveBeenCalledWith({
    display_name: 'Epic Stocks (Staging)', email_address: 'noreply-staging@example.com', expected_from: legacy.from,
  })
})

test('a failed load is announced and no form is offered', async () => {
  vi.mocked(api.adminEmailSender).mockRejectedValue(new Error('down'))
  render(<EmailSender />)
  expect(await screen.findByRole('alert'))
    .toHaveTextContent('Could not load the email sender. Reopen this section to try again.')
  expect(screen.queryByRole('button', { name: 'Save sender' })).not.toBeInTheDocument()
})

test('a stale save conflict is announced and the typed values stay for a retry', async () => {
  vi.mocked(api.adminEmailSender).mockResolvedValue(legacy)
  vi.mocked(api.adminSetEmailSender)
    .mockRejectedValue(new Error('The sender changed since you loaded it. Reload before saving.'))
  render(<EmailSender />)
  expect(await screen.findByText(/Outgoing mail in staging/)).toBeInTheDocument()
  fireEvent.change(screen.getByRole('textbox', { name: 'From address' }), { target: { value: 'other@example.com' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save sender' }))
  expect(await screen.findByRole('alert'))
    .toHaveTextContent('The sender changed since you loaded it. Reload before saving.')
  expect(screen.getByRole('textbox', { name: 'From address' })).toHaveValue('other@example.com')
  expect(screen.queryByText(/Saved /)).not.toBeInTheDocument()
})

test('an invalid from address never reaches the API', async () => {
  const user = (await import('@testing-library/user-event')).default.setup()
  vi.mocked(api.adminEmailSender).mockResolvedValue(legacy)
  render(<EmailSender />)
  expect(await screen.findByText(/Outgoing mail in staging/)).toBeInTheDocument()
  fireEvent.change(screen.getByRole('textbox', { name: 'From address' }), { target: { value: 'not-an-email' } })
  await user.click(screen.getByRole('button', { name: 'Save sender' }))
  expect(api.adminSetEmailSender).not.toHaveBeenCalled()
  const input = screen.getByRole('textbox', { name: 'From address' }) as HTMLInputElement
  expect(input.validity.valid).toBe(false)
})

test('an SMTP environment is read-only here and explains where to manage it', async () => {
  vi.mocked(api.adminEmailSender).mockResolvedValue({
    ...legacy, provider: 'smtp', from: 'Epic Stocks <smtp@example.com>',
  })
  render(<EmailSender />)
  expect(await screen.findByText(/This environment uses SMTP with Epic Stocks <smtp@example.com>/))
    .toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Save sender' })).not.toBeInTheDocument()
  expect(screen.queryByRole('textbox', { name: 'From address' })).not.toBeInTheDocument()
})
