import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { api, type EmailAnnouncement } from '../api.ts'
import { EmailAnnouncements } from '../scaffold/pages/admin/EmailAnnouncements.tsx'

afterEach(() => vi.restoreAllMocks())

const preview: EmailAnnouncement = {
  id: 5, subject: 'Importer feedback', body: 'Please tell me where you got stuck.',
  from: 'Epic Stocks <noreply@example.com>', audience: 'single', recipient_count: 1,
  send_round: 0,
  recipient_email: 'person@example.com', status: 'draft', created_at: '2026-12-01T12:00:00Z',
  approved_at: null, footer: 'Epic Stocks is an independent project.', delivery_problem: null,
  counts: { pending: 0, sending: 0, accepted: 0, skipped: 0, failed: 0, uncertain: 0 },
  delivery_issues: [], next_failure_before_id: null,
}

it('previews one recipient, tests separately, and queues only after explicit approval', async () => {
  vi.spyOn(api, 'adminEmailAnnouncements').mockResolvedValue([])
  const draft = vi.spyOn(api, 'adminPreviewEmailAnnouncement').mockResolvedValue(preview)
  const testEmail = vi.spyOn(api, 'adminTestEmailAnnouncement').mockResolvedValue({ accepted: true })
  const approve = vi.spyOn(api, 'adminApproveEmailAnnouncement').mockResolvedValue({
    ...preview, status: 'pending', counts: { ...preview.counts, pending: 1 },
  })
  const user = userEvent.setup()
  render(<EmailAnnouncements />)

  await user.selectOptions(screen.getByLabelText('Audience'), 'single')
  await user.type(screen.getByLabelText('Recipient email'), 'person@example.com')
  await user.type(screen.getByLabelText('Subject'), preview.subject)
  await user.type(screen.getByLabelText('Message'), preview.body)
  await user.click(screen.getByRole('button', { name: 'Preview email' }))
  expect(draft).toHaveBeenCalledWith({
    recipient_email: 'person@example.com', subject: preview.subject, body: preview.body,
  })

  const panel = within((await screen.findByRole('heading', { name: 'Email preview' })).parentElement!)
  expect(panel.getByText('1 recipient · person@example.com')).toBeInTheDocument()
  expect(approve).not.toHaveBeenCalled()
  await user.click(panel.getByRole('button', { name: 'Send me a test' }))
  expect(testEmail).toHaveBeenCalledWith(5)
  expect(approve).not.toHaveBeenCalled()
  await user.click(panel.getByRole('button', { name: 'Approve and send to 1' }))
  expect(approve).toHaveBeenCalledWith(5, false, 0)
  expect(await screen.findByRole('heading', { name: 'Delivery status' })).toBeInTheDocument()
})
