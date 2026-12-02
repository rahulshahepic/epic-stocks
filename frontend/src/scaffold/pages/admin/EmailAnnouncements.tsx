import { useEffect, useState, type FormEvent } from 'react'
import { api, type EmailAnnouncement, type EmailAnnouncementSummary } from '../../../api.ts'
import { AdminSection } from './AdminSection.tsx'

const FIELD = 'mt-1 min-h-11 w-full rounded-md border border-cs-border-strong bg-cs-surface px-3 py-2 text-base'
const BUTTON = 'min-h-11 rounded-md border border-cs-border-strong px-3 font-medium disabled:opacity-50'
const SEND = 'min-h-11 rounded-md bg-cs-brand px-3 font-medium text-white disabled:opacity-50'
const labels = {
  pending: 'Queued', sending: 'Sending', accepted: 'Accepted by provider',
  skipped: 'Skipped', failed: 'Failed', uncertain: 'Acceptance unknown',
} as const

export function EmailAnnouncements() {
  const [draft, setDraft] = useState({ subject: '', body: '', audience: 'all', email: '' })
  const [preview, setPreview] = useState<EmailAnnouncement | null>(null)
  const [history, setHistory] = useState<EmailAnnouncementSummary[]>([])
  const [more, setMore] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    let active = true
    api.adminEmailAnnouncements().then(items => {
      if (active) {
        setHistory(items)
        setMore(items.length === 20)
      }
    }).catch(() => { if (active) setError('Could not load email history.') })
    return () => { active = false }
  }, [])

  function change(field: keyof typeof draft, value: string) {
    setDraft(previous => ({ ...previous, [field]: value }))
    setPreview(null)
    setNotice('')
  }

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    setNotice('')
    try { await action() }
    catch (err) { setError(err instanceof Error ? err.message : 'Email action failed.') }
    finally { setBusy(false) }
  }

  function show(row: EmailAnnouncement) {
    setPreview(row)
    setHistory(items => items.some(item => item.id === row.id)
      ? items.map(item => item.id === row.id ? row : item)
      : [row, ...items])
  }

  function compose(event: FormEvent) {
    event.preventDefault()
    const { subject, body, audience, email } = draft
    void run(async () => {
      show(await api.adminPreviewEmailAnnouncement({
        subject, body, ...(audience === 'single' ? { recipient_email: email.trim() } : {}),
      }))
    })
  }

  function approve(row: EmailAnnouncement, retry: boolean) {
    void run(async () => {
      show(await api.adminApproveEmailAnnouncement(row.id, retry, row.send_round))
      setNotice(retry ? 'Failed deliveries queued for retry.' : 'Email queued for the next scheduled run.')
    })
  }

  const open = (id: number, beforeId?: number) => void run(async () => { show(await api.adminEmailAnnouncement(id, beforeId)) })

  return (
    <div className="space-y-4 text-sm text-cs-text">
      <AdminSection title="Compose an announcement">
        <form onSubmit={compose} className="mt-3">
          <fieldset disabled={busy} className="space-y-3">
            <div>
              <label htmlFor="announcement-audience">Audience</label>
              <select id="announcement-audience" aria-describedby="announcement-audience-help"
                className={FIELD} value={draft.audience} onChange={e => change('audience', e.target.value)}>
                <option value="all">All eligible users</option>
                <option value="single">One eligible user</option>
              </select>
              <p id="announcement-audience-help" className="mt-1 text-xs text-cs-text-2">Recipients must have email notifications and system-wide notices enabled.</p>
            </div>
            {draft.audience === 'single' && <label className="block">
              Recipient email
              <input className={FIELD} type="email" maxLength={254} required value={draft.email}
                onChange={e => change('email', e.target.value)} />
            </label>}
            <label className="block">
              Subject
              <input className={FIELD} maxLength={160} required value={draft.subject}
                onChange={e => change('subject', e.target.value)} />
            </label>
            <label className="block">
              Message
              <textarea className={FIELD} rows={5} maxLength={10000} required value={draft.body}
                onChange={e => change('body', e.target.value)} />
            </label>
            <button type="submit" className={BUTTON} disabled={!draft.subject.trim() || !draft.body.trim()}>Preview email</button>
          </fieldset>
        </form>
      </AdminSection>

      {error && <p role="alert" className="text-red-700 dark:text-red-300">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {preview && <AdminSection title={preview.status === 'draft' ? 'Email preview' : 'Delivery status'}>
        <div className="mt-3 space-y-3 break-words">
          <p>From {preview.from || 'sender unavailable'}</p>
          <p>{preview.audience === 'all' ? 'All eligible users' : 'One eligible user'}</p>
          <p>{preview.recipient_count} {preview.recipient_count === 1 ? 'recipient' : 'recipients'}
            {preview.recipient_email ? ' · ' + preview.recipient_email : ''}</p>
          <div className="space-y-2 rounded-md border border-cs-border bg-cs-raised p-3">
            <p className="font-semibold">{preview.subject}</p>
            <p className="whitespace-pre-wrap">{preview.body}</p>
            <p className="text-xs text-cs-text-2">{preview.footer}</p>
            <p className="text-xs text-cs-text-2">Each recipient gets their own unsubscribe link.</p>
          </div>
          {preview.delivery_problem && <p>{preview.delivery_problem}</p>}
          {preview.status === 'draft' && preview.recipient_count === 0 && (
            <p>No eligible recipients in this preview. Create a fresh preview after changing the audience or notification settings.</p>
          )}
          {preview.status !== 'draft' && (
            <dl className="grid grid-cols-2 gap-3 rounded-md border border-cs-border p-3 sm:grid-cols-3">
              {Object.entries(labels).map(([key, label]) => (
                <div key={key}><dt className="text-cs-text-2">{label}</dt>
                  <dd className="font-medium">{preview.counts[key as keyof typeof labels]}</dd></div>
              ))}
            </dl>
          )}
          {preview.delivery_issues.length > 0 && (
            <div className="space-y-2">
              <p className="font-medium">Delivery issues</p>
              <ul className="space-y-1">
                {preview.delivery_issues.map(issue => (
                  <li key={issue.id}>{issue.email ?? 'Account unavailable'} · {labels[issue.status]}</li>
                ))}
              </ul>
              {preview.next_failure_before_id && <button className={BUTTON} type="button" disabled={busy}
                onClick={() => open(preview.id, preview.next_failure_before_id ?? undefined)}>More delivery issues</button>}
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            {preview.status === 'draft' ? <>
              <button className={BUTTON} type="button" disabled={busy || !preview.from} onClick={() => void run(async () => {
                await api.adminTestEmailAnnouncement(preview.id)
                setNotice('The provider accepted the test email to your address.')
              })}>Send me a test</button>
              {preview.recipient_count > 0 && <button className={SEND} type="button" disabled={busy || !!preview.delivery_problem}
                onClick={() => approve(preview, false)}>Approve and send to {preview.recipient_count}</button>}
            </> : (
              <button className={BUTTON} type="button" disabled={busy} onClick={() => open(preview.id)}>Refresh status</button>
            )}
            {preview.status === 'complete' && preview.counts.failed > 0 && (
              <button className={SEND} type="button" disabled={busy || !!preview.delivery_problem}
                onClick={() => approve(preview, true)}>Approve retry for {preview.counts.failed}</button>
            )}
          </div>
        </div>
      </AdminSection>}

      <AdminSection title="Email history">
        {!history.length && <p className="mt-2 text-cs-text-2">No drafts or sends yet.</p>}
        {history.length > 0 && <ul className="mt-2 divide-y divide-cs-border">
          {history.map(item => <li key={item.id}>
            <button className="min-h-11 w-full py-2 text-left disabled:opacity-50" type="button" disabled={busy} onClick={() => open(item.id)}>
              <span className="block break-words font-medium">{item.subject}</span>
              <span className="text-cs-text-2">
                {item.status === 'draft' ? 'Draft' : item.status === 'pending' ? 'Queued' : 'Finished'}
                {' · '}{new Date(item.created_at).toLocaleDateString()}
              </span>
            </button>
          </li>)}
        </ul>}
        {more && <button type="button" className={BUTTON} disabled={busy} onClick={() => void run(async () => {
          const items = await api.adminEmailAnnouncements(history.at(-1)?.id)
          setHistory(previous => [...previous, ...items])
          setMore(items.length === 20)
        })}>Older emails</button>}
      </AdminSection>
    </div>
  )
}
