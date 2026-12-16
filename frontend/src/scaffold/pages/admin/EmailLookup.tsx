import { AdminSection } from './AdminSection.tsx'
import { useState } from 'react'
import { api } from '../../../api.ts'
import type { EmailLookupResult } from '../../../api.ts'

/** Trace one address: which account holds it, and what has been sent to it. */
export function EmailLookup({ onChanged }: {
  onChanged: () => void
}) {
  const [emailLookup, setEmailLookup] = useState('')
  const [emailLookupResult, setEmailLookupResult] = useState<EmailLookupResult | null>(null)
  const [emailLookupLoading, setEmailLookupLoading] = useState(false)
  // Failures are reported here, inside the section, next to the action
  // that failed — the page-level alert sits far above this section and
  // an administrator working down here would never see it move.
  const [error, setError] = useState('')

  async function handleEmailLookup(e: React.FormEvent) {
    e.preventDefault()
    if (!emailLookup.trim()) return
    setEmailLookupLoading(true)
    setEmailLookupResult(null)
    // Every inline action re-runs this lookup as its read-back, so
    // clearing here is what makes a successful retry retire the failure
    // it superseded instead of leaving it next to the fresh result.
    setError('')
    try {
      setEmailLookupResult(await api.adminEmailLookup(emailLookup.trim()))
    } catch {
      setError('Email lookup failed')
    } finally {
      setEmailLookupLoading(false)
    }
  }

  return (
    <AdminSection title={<>Email Lookup</>}
    >
      <form onSubmit={handleEmailLookup} className="mt-2 flex gap-2">
        <input
          type="email"
          value={emailLookup}
          onChange={e => setEmailLookup(e.target.value)}
          placeholder="Search by exact email..."
          className="min-w-0 flex-1 rounded-md border border-cs-border-strong bg-cs-surface px-2 py-1.5 text-xs text-cs-text "
          required
        />
        <button
          type="submit"
          disabled={emailLookupLoading}
          className="shrink-0 rounded-md bg-cs-brand px-3 py-1.5 text-xs font-medium text-white hover:bg-cs-brand-hover disabled:opacity-50"
        >
          {emailLookupLoading ? '...' : 'Lookup'}
        </button>
      </form>

      {error && (
        <p role="alert" className="mt-3 rounded-md bg-red-50 p-3 text-xs font-medium text-red-700 dark:bg-red-900/30 dark:text-red-300">{error}</p>
      )}

      {emailLookupResult && (
        <div className="mt-3 rounded-md border border-cs-border p-3 text-xs ">
          <p className="font-medium text-cs-text">{emailLookupResult.email}</p>
          <div className="mt-2 space-y-1 text-cs-text-2">
            <p>Account: {emailLookupResult.has_account
              ? <span className="text-green-700 dark:text-green-300">Yes — {emailLookupResult.user_name ?? 'No name'} (id:{emailLookupResult.user_id})</span>
              : <span className="text-cs-muted">No account</span>}
            </p>
            <p>Email notifications: {emailLookupResult.email_notifications_enabled === null
              ? 'N/A' : emailLookupResult.email_notifications_enabled
                ? <span className="text-green-700 dark:text-green-300">Enabled</span>
                : <span className="text-red-700 dark:text-red-300">Disabled</span>}
            </p>
            <p>Invitation opt-out: {emailLookupResult.invitation_opt_out
              ? <span className="text-red-700 dark:text-red-300">Yes</span>
              : <span className="text-green-700 dark:text-green-300">No</span>}
            {emailLookupResult.invitation_opt_out && emailLookupResult.opt_out_id && (
              <button
                onClick={async () => {
                  try {
                    await api.adminClearOptOut(emailLookupResult.opt_out_id!)
                    handleEmailLookup({ preventDefault: () => {} } as React.FormEvent)
                  } catch (err) {
                    setError(err instanceof Error ? err.message : 'Failed to clear the invitation opt-out')
                  }
                }}
                className="ml-2 text-rose-600 dark:text-rose-300 hover:text-rose-800 dark:hover:text-rose-200 underline "
              >clear</button>
            )}
            </p>
            <p>Blocked from receiving: {emailLookupResult.blocked_from_receiving
              ? <span className="text-red-700 dark:text-red-300">Yes{emailLookupResult.blocked_reason ? ` — ${emailLookupResult.blocked_reason}` : ''}</span>
              : <span className="text-green-700 dark:text-green-300">No</span>}
            {emailLookupResult.blocked_from_receiving && emailLookupResult.blocked_id && (
              <button
                onClick={async () => {
                  try {
                    await api.adminUnblock(emailLookupResult.blocked_id!)
                    handleEmailLookup({ preventDefault: () => {} } as React.FormEvent)
                    onChanged()
                  } catch (err) {
                    setError(err instanceof Error ? err.message : 'Failed to unblock this email')
                  }
                }}
                className="ml-2 text-rose-600 dark:text-rose-300 hover:text-rose-800 dark:hover:text-rose-200 underline "
              >unblock</button>
            )}
            </p>
            {emailLookupResult.has_account && (
              <>
                <p>Sending blocked: {emailLookupResult.sending_blocked
                  ? <span className="text-red-700 dark:text-red-300">Yes{emailLookupResult.sending_block_reason ? ` — ${emailLookupResult.sending_block_reason}` : ''}</span>
                  : <span className="text-green-700 dark:text-green-300">No</span>}
                {emailLookupResult.sending_blocked && emailLookupResult.user_id && (
                  <button
                    onClick={async () => {
                      try {
                        await api.adminUnblockSending(emailLookupResult.user_id!)
                        handleEmailLookup({ preventDefault: () => {} } as React.FormEvent)
                      } catch (err) {
                        setError(err instanceof Error ? err.message : 'Failed to unblock sending')
                      }
                    }}
                    className="ml-2 text-rose-600 dark:text-rose-300 hover:text-rose-800 dark:hover:text-rose-200 underline "
                  >unblock</button>
                )}
                </p>
                <p>Invitations sent: {emailLookupResult.invitations_sent} · Received: {emailLookupResult.invitations_received}</p>
                {emailLookupResult.email_notifications_enabled === false && emailLookupResult.user_id && (
                  <button
                    onClick={async () => {
                      try {
                        await api.adminReenableEmail(emailLookupResult.user_id!)
                        handleEmailLookup({ preventDefault: () => {} } as React.FormEvent)
                      } catch (err) {
                        setError(err instanceof Error ? err.message : 'Failed to re-enable email notifications')
                      }
                    }}
                    className="mt-1 text-rose-600 dark:text-rose-300 hover:text-rose-800 dark:hover:text-rose-200 underline "
                  >Re-enable email notifications</button>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </AdminSection>
  )
}
