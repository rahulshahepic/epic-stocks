import { AdminSection } from './AdminSection.tsx'
import { useState } from 'react'
import { api } from '../../../api.ts'
import type { ErrorLogEntry } from '../../../api.ts'

/** Recent 500s, newest first. Which row is expanded is this panel's business. */
export function ErrorLogSection({ errorLogs, onCleared }: {
  errorLogs: ErrorLogEntry[]
  onCleared: (logs: ErrorLogEntry[]) => void
}) {
  const [expandedError, setExpandedError] = useState<number | null>(null)
  const [clearing, setClearing] = useState(false)
  const [clearError, setClearError] = useState('')
  async function clearAll() {
    setClearing(true)
    setClearError('')
    try {
      await api.adminClearErrors()
      onCleared([])
      setExpandedError(null)
    } catch {
      setClearError('Could not clear error logs. Try again.')
    } finally {
      setClearing(false)
    }
  }
  return (
    <AdminSection
      title={(
        <>
          Error Logs ({errorLogs.length})
        </>
      )}
      action={errorLogs.length > 0 && (
        <button
          onClick={clearAll}
          disabled={clearing}
          className="text-xs text-red-700 hover:text-red-800 dark:text-red-400 dark:hover:text-red-300 disabled:opacity-60"
        >
          {clearing ? 'Clearing…' : 'Clear all'}
        </button>
      )}
    >
      {clearError && <p role="alert" className="mt-2 text-xs text-red-700 dark:text-red-400">{clearError}</p>}
      {errorLogs.length === 0 && (
        <p className="mt-3 text-xs text-cs-text-2">No errors logged.</p>
      )}
      <div className="mt-3 space-y-2">
        {errorLogs.map(e => (
          <div key={e.id} className="rounded-md border border-cs-border p-2 text-xs ">
            <button
              type="button"
              className="flex w-full flex-wrap items-start justify-between gap-2 text-left"
              aria-expanded={expandedError === e.id}
              onClick={() => setExpandedError(expandedError === e.id ? null : e.id)}
            >
              <span className="min-w-0 flex-1">
                <span className="font-mono font-medium text-red-600 dark:text-red-400">
                  {e.error_type}
                </span>
                <span className="ml-2 text-cs-muted">
                  {e.method} {e.path}
                </span>
                {e.user_id && (
                  <span className="ml-2 text-cs-text-2">uid:{e.user_id}</span>
                )}
                <span className="mt-0.5 block break-words text-cs-text-2">{e.error_message}</span>
              </span>
              <span className="shrink-0 text-cs-text-2">
                {new Date(e.timestamp).toLocaleString('en-GB', { timeZone: 'UTC', hour12: false })} UTC
              </span>
            </button>
            {expandedError === e.id && e.traceback && (
              <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all rounded bg-cs-raised p-2 font-mono text-[10px] text-cs-text-2 ">
                {e.traceback}
              </pre>
            )}
          </div>
        ))}
      </div>
    </AdminSection>
  )
}
