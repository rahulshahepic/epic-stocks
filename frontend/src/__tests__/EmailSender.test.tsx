import { fireEvent, render, screen } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { api, type EmailSenderStatus } from '../api.ts'
import { EmailSender } from '../scaffold/pages/admin/EmailSender.tsx'

vi.mock('../api.ts', () => ({
  api: { adminEmailSender: vi.fn(), adminSetEmailSender: vi.fn() },
}))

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
