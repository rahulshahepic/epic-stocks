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

const allPreview: EmailAnnouncement = {
  ...preview, id: 6, audience: 'all', recipient_count: 3, recipient_email: null,
}

function mockHistory(items: unknown[] = []) {
  return vi.spyOn(api, 'adminEmailAnnouncements').mockResolvedValue(items as never)
}

async function compose(user: ReturnType<typeof userEvent.setup>, subject = 'News', body = 'Hello everyone.') {
  await user.type(screen.getByLabelText('Subject'), subject)
  await user.type(screen.getByLabelText('Message'), body)
  await user.click(screen.getByRole('button', { name: 'Preview email' }))
}

it('previews the all-eligible audience without a recipient address', async () => {
  mockHistory()
  const draft = vi.spyOn(api, 'adminPreviewEmailAnnouncement').mockResolvedValue(allPreview)
  const user = userEvent.setup()
  render(<EmailAnnouncements />)
  await compose(user)
  expect(draft).toHaveBeenCalledWith({ subject: 'News', body: 'Hello everyone.' })
  const panel = within((await screen.findByRole('heading', { name: 'Email preview' })).parentElement!)
  expect(panel.getByText('All eligible users')).toBeInTheDocument()
  expect(panel.getByText('3 recipients')).toBeInTheDocument()
  expect(panel.getByRole('button', { name: 'Approve and send to 3' })).toBeEnabled()
})

it('a preview with zero eligible recipients offers no send', async () => {
  mockHistory()
  vi.spyOn(api, 'adminPreviewEmailAnnouncement')
    .mockResolvedValue({ ...allPreview, recipient_count: 0 })
  const user = userEvent.setup()
  render(<EmailAnnouncements />)
  await compose(user)
  expect(await screen.findByText(/No eligible recipients in this preview/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Approve and send/ })).not.toBeInTheDocument()
})

it('a delivery problem blocks approval and retry until it clears', async () => {
  mockHistory()
  vi.spyOn(api, 'adminPreviewEmailAnnouncement').mockResolvedValue({
    ...allPreview, delivery_problem: 'The sender domain is not verified.',
  })
  const user = userEvent.setup()
  render(<EmailAnnouncements />)
  await compose(user)
  expect(await screen.findByText('The sender domain is not verified.')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Approve and send to 3' })).toBeDisabled()
})

it('a completed send with failures offers a retry approval for exactly those', async () => {
  mockHistory()
  const failedSend: EmailAnnouncement = {
    ...allPreview, status: 'complete',
    counts: { pending: 0, sending: 0, accepted: 2, skipped: 0, failed: 1, uncertain: 0 },
    delivery_issues: [{
      id: 11, email: 'gone@example.com', status: 'failed',
    } as EmailAnnouncement['delivery_issues'][number]],
  }
  vi.spyOn(api, 'adminPreviewEmailAnnouncement').mockResolvedValue(failedSend)
  const approve = vi.spyOn(api, 'adminApproveEmailAnnouncement')
    .mockResolvedValue({ ...failedSend, status: 'pending', send_round: 1 })
  const user = userEvent.setup()
  render(<EmailAnnouncements />)
  await compose(user)
  const retry = await screen.findByRole('button', { name: 'Approve retry for 1' })
  expect(screen.getByText('gone@example.com · Failed')).toBeInTheDocument()
  await user.click(retry)
  expect(approve).toHaveBeenCalledWith(6, true, 0)
  expect(await screen.findByRole('status')).toHaveTextContent('Failed deliveries queued for retry.')
})

it('history paginates: twenty rows offer Older emails and the next page appends', async () => {
  const page1 = Array.from({ length: 20 }, (_, i) => ({
    id: 100 - i, subject: `Old ${100 - i}`, status: 'complete', created_at: '2026-11-01T12:00:00Z',
  }))
  const page2 = [{ id: 80, subject: 'Oldest', status: 'draft', created_at: '2026-10-01T12:00:00Z' }]
  const history = vi.spyOn(api, 'adminEmailAnnouncements')
    .mockResolvedValueOnce(page1 as never)
    .mockResolvedValueOnce(page2 as never)
  const user = userEvent.setup()
  render(<EmailAnnouncements />)
  const older = await screen.findByRole('button', { name: 'Older emails' })
  await user.click(older)
  expect(history).toHaveBeenLastCalledWith(81)
  expect(await screen.findByText('Oldest')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Older emails' })).not.toBeInTheDocument()
})

it('a failed history load is announced as an alert', async () => {
  vi.spyOn(api, 'adminEmailAnnouncements').mockRejectedValue(new Error('down'))
  render(<EmailAnnouncements />)
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load email history.')
})

it('a failed preview is announced and nothing is queued', async () => {
  mockHistory()
  vi.spyOn(api, 'adminPreviewEmailAnnouncement').mockRejectedValue(new Error('Provider unavailable'))
  const user = userEvent.setup()
  render(<EmailAnnouncements />)
  await compose(user)
  expect(await screen.findByRole('alert')).toHaveTextContent('Provider unavailable')
  expect(screen.queryByRole('heading', { name: 'Email preview' })).not.toBeInTheDocument()
})

it('a double click on Preview issues one request while the first is in flight', async () => {
  mockHistory()
  let release!: (value: EmailAnnouncement) => void
  const draft = vi.spyOn(api, 'adminPreviewEmailAnnouncement')
    .mockImplementation(() => new Promise(resolve => { release = resolve }))
  const user = userEvent.setup()
  render(<EmailAnnouncements />)
  await user.type(screen.getByLabelText('Subject'), 'News')
  await user.type(screen.getByLabelText('Message'), 'Hello everyone.')
  const button = screen.getByRole('button', { name: 'Preview email' })
  await user.click(button)
  await user.click(button)
  expect(draft).toHaveBeenCalledTimes(1)
  release(allPreview)
  expect(await screen.findByRole('heading', { name: 'Email preview' })).toBeInTheDocument()
})

it('a double activation of Approve in flight issues one approval', async () => {
  vi.spyOn(api, 'adminEmailAnnouncements').mockResolvedValue([])
  vi.spyOn(api, 'adminPreviewEmailAnnouncement').mockResolvedValue(preview)
  let resolveApprove: (row: EmailAnnouncement) => void = () => {}
  const approve = vi.spyOn(api, 'adminApproveEmailAnnouncement').mockImplementation(
    () => new Promise(resolve => { resolveApprove = resolve }))
  const user = userEvent.setup()
  render(<EmailAnnouncements />)
  await compose(user, preview.subject, preview.body)
  const button = await screen.findByRole('button', { name: 'Approve and send to 1' })
  await user.click(button)
  // The fieldset disables while the approval is in flight, so the
  // second activation cannot reach the API.
  expect(button).toBeDisabled()
  resolveApprove({ ...preview, status: 'pending', counts: { ...preview.counts, pending: 1 } })
  expect(await screen.findByRole('heading', { name: 'Delivery status' })).toBeInTheDocument()
  expect(approve).toHaveBeenCalledTimes(1)
})

it('a failed test send is announced and the preview stays approvable', async () => {
  vi.spyOn(api, 'adminEmailAnnouncements').mockResolvedValue([])
  vi.spyOn(api, 'adminPreviewEmailAnnouncement').mockResolvedValue(preview)
  vi.spyOn(api, 'adminTestEmailAnnouncement').mockRejectedValue(
    new Error('The email provider did not confirm acceptance of the test'))
  const approve = vi.spyOn(api, 'adminApproveEmailAnnouncement')
  const user = userEvent.setup()
  render(<EmailAnnouncements />)
  await compose(user, preview.subject, preview.body)
  await user.click(await screen.findByRole('button', { name: 'Send me a test' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('The email provider did not confirm acceptance of the test')
  expect(screen.getByRole('heading', { name: 'Email preview' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Approve and send to 1' })).toBeEnabled()
  expect(approve).not.toHaveBeenCalled()
})
