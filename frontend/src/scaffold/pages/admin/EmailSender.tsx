import { useEffect, useState } from 'react'
import { api, type EmailSenderStatus } from '../../../api.ts'
import { resetConfigCache } from '../../hooks/useConfig.ts'
import { AdminSection } from './AdminSection.tsx'

const FIELD = 'mt-1 min-h-11 w-full rounded-md border border-cs-border-strong bg-cs-surface px-3 text-base'

export function EmailSender() {
  const [sender, setSender] = useState<EmailSenderStatus | null>(null)
  const [displayName, setDisplayName] = useState('')
  const [emailAddress, setEmailAddress] = useState('')
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let active = true
    api.adminEmailSender().then(status => {
      if (!active) return
      setSender(status)
      setDisplayName(status.display_name)
      setEmailAddress(status.email_address)
    }).catch(() => {
      if (active) setError('Could not load the email sender. Reopen this section to try again.')
    })
    return () => { active = false }
  }, [])

  async function save(event: React.FormEvent) {
    event.preventDefault()
    if (!sender) return
    setSaving(true)
    setError('')
    setSaved(false)
    try {
      const status = await api.adminSetEmailSender({
        display_name: displayName,
        email_address: emailAddress,
        expected_from: sender.from,
      })
      setSender(status)
      setDisplayName(status.display_name)
      setEmailAddress(status.email_address)
      resetConfigCache()
      setSaved(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the email sender.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <AdminSection title="Email sender">
      {error && <p role="alert" className="mt-2 text-sm text-red-700 dark:text-red-300">{error}</p>}
      {!sender && !error && <p role="status" className="mt-2 text-sm text-cs-muted">Loading sender settings…</p>}
      {sender?.provider === 'smtp' && (
        <p className="mt-2 break-words text-sm text-cs-text-2">
          This environment uses SMTP{sender.from ? <> with {sender.from}</> : ''}. Manage its sender in the SMTP configuration.
        </p>
      )}
      {sender?.provider === 'resend' && (
        <form onSubmit={save} className="mt-2 space-y-3 text-sm text-cs-text">
          <p className="text-cs-muted">Outgoing mail in {sender.environment}. Use an address on a domain verified in Resend.</p>
          {sender.source === 'deployment' && <p className="text-cs-muted">Saving here replaces the deployment sender for this environment.</p>}
          {sender.from && !sender.configured && <p className="text-amber-800 dark:text-amber-200">Resend API key is missing.</p>}
          <label className="block">
            Display name <span className="text-cs-muted">(optional)</span>
            <input className={FIELD} value={displayName} maxLength={80} onChange={event => {
              setDisplayName(event.target.value)
              setSaved(false)
            }} />
          </label>
          <label className="block">
            From address
            <input className={FIELD} type="email" required value={emailAddress} maxLength={254} onChange={event => {
              setEmailAddress(event.target.value)
              setSaved(false)
            }} />
          </label>
          <button type="submit" disabled={saving} className="min-h-11 rounded-md border border-cs-border-strong px-3 font-medium disabled:opacity-50">
            {saving ? 'Saving…' : 'Save sender'}
          </button>
          {saved && <p role="status" className="break-words text-cs-muted">Saved {sender.from}.</p>}
        </form>
      )}
    </AdminSection>
  )
}
