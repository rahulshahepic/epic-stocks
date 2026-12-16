import { AdminSection } from './AdminSection.tsx'
import { useState } from 'react'
import { api } from '../../../api.ts'
import type { BlockedEmailEntry } from '../../../api.ts'

/** Addresses no invitation may be sent to, and the form for adding one. */
export function BlockedEmails({ blocked, onChanged }: {
  blocked: BlockedEmailEntry[]
  onChanged: () => void
}) {
  const [blockEmail, setBlockEmail] = useState('')
  const [blockReason, setBlockReason] = useState('')
  // The block form's failure is reported inside the section, next to
  // the form it concerns — the page-level alert is far above this
  // section on the page. An unblock failure is reported inside the
  // failing row itself: the list is unbounded, so a section-level
  // alert would sit screens away from the row the admin just used.
  const [error, setError] = useState('')
  const [rowError, setRowError] = useState<{ id: number; message: string } | null>(null)

  async function handleBlock(e: React.FormEvent) {
    e.preventDefault()
    if (!blockEmail.trim()) return
    try {
      await api.adminBlockEmail(blockEmail.trim(), blockReason.trim())
      setBlockEmail('')
      setBlockReason('')
      setError('')
      onChanged()
    } catch {
      setError('Failed to block email')
    }
  }

  async function handleUnblock(id: number) {
    try {
      await api.adminUnblock(id)
      setRowError(null)
      onChanged()
    } catch {
      setRowError({ id, message: 'Failed to unblock email' })
    }
  }

  return (
    <AdminSection title={<>Blocked Emails</>}
    >
      <form onSubmit={handleBlock} className="mt-3 space-y-2">
        <input
          type="email"
          value={blockEmail}
          onChange={e => setBlockEmail(e.target.value)}
          placeholder="email@example.com"
          className="w-full rounded-md border border-cs-border-strong bg-cs-surface px-2 py-1.5 text-xs text-cs-text "
          required
        />
        <div className="flex gap-2">
          <input
            type="text"
            value={blockReason}
            onChange={e => setBlockReason(e.target.value)}
            placeholder="Reason (optional)"
            className="min-w-0 flex-1 rounded-md border border-cs-border-strong bg-cs-surface px-2 py-1.5 text-xs text-cs-text "
          />
          <button type="submit" className="shrink-0 rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700">
            Block
          </button>
        </div>
      </form>

      {error && (
        <p role="alert" className="mt-3 rounded-md bg-red-50 p-3 text-xs font-medium text-red-700 dark:bg-red-900/30 dark:text-red-300">{error}</p>
      )}

      {blocked.length > 0 && (
        <div className="mt-3 space-y-1">
          {blocked.map(b => (
            <div key={b.id} className="rounded-md border border-cs-border p-2 text-xs">
              <div className="flex items-center justify-between">
                <div>
                  <span className="font-medium text-cs-text">{b.email}</span>
                  {b.reason && <span className="ml-2 text-cs-text-2">({b.reason})</span>}
                </div>
                <button onClick={() => handleUnblock(b.id)} className="rounded px-2 py-1 text-xs text-cs-brand hover:bg-rose-50 dark:hover:bg-rose-900/30">
                  Unblock
                </button>
              </div>
              {rowError?.id === b.id && (
                <p role="alert" className="mt-2 rounded-md bg-red-50 p-2 text-xs font-medium text-red-700 dark:bg-red-900/30 dark:text-red-300">{rowError.message}</p>
              )}
            </div>
          ))}
        </div>
      )}

      {blocked.length === 0 && (
        <p className="mt-3 text-xs text-cs-text-2">No blocked emails.</p>
      )}
    </AdminSection>
  )
}
