import { useEffect, useRef, useState } from 'react'
import { api } from '../../../api.ts'
import type { TestNotifyResult } from '../../../api.ts'
import { useAppContext } from '../../contexts/AppContext.tsx'
import ModalPortal from '../../components/ModalPortal.tsx'
import { useDialogKeyboard } from './useDialogKeyboard.ts'

/**
 * Send one user a test push/email. Everything it edits — the template, the
 * title and body, the in-flight flag and the result — belongs to the dialog and
 * lives here rather than in the page around it.
 */
export function NotifyModal({ user, onClose, onSent }: {
  user: { userId: number; userName: string }
  onClose: () => void
  /** A send writes an error_logs row on failure, so the log wants a refresh. */
  onSent: () => void
}) {
  const keyboard = useDialogKeyboard(onClose)
  const [sender, setSender] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    api.adminEmailSender().then(status => {
      if (active) setSender(status.from)
    }).catch(() => {
      if (active) setSender('')
    })
    return () => { active = false }
  }, [])
  const { notifyTemplates } = useAppContext()
  const firstKey = Object.keys(notifyTemplates)[0] ?? 'custom'
  const [template, setTemplate] = useState(firstKey)
  const [title, setTitle] = useState(notifyTemplates[firstKey]?.title ?? '')
  const [body, setBody] = useState(notifyTemplates[firstKey]?.body ?? '')
  const [sendError, setSendError] = useState('')
  const [sending, setSending] = useState(false)
  const inFlight = useRef(false)
  const [result, setResult] = useState<TestNotifyResult | null>(null)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (inFlight.current) return
    inFlight.current = true
    setSending(true)
    setResult(null)
    setSendError('')
    try {
      setResult(await api.adminTestNotify(user.userId, title, body))
      onSent()
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to send notification'
      setSendError(message)
    } finally {
      inFlight.current = false
      setSending(false)
    }
  }

  return (
    <ModalPortal><div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4">
      <div {...keyboard} role="dialog" aria-modal="true" aria-label={`Notify — ${user.userName}`} className="w-full max-w-sm max-h-[90vh] overflow-y-auto rounded-lg bg-cs-surface p-5 shadow-xl ">
        <div className="mb-3 flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-cs-text">
              Notify — {user.userName}
            </h3>
            <p className="text-xs text-cs-text-2">
              Email from: {sender === null ? 'Loading…' : sender || <span className="text-cs-muted">Check Site Admin → System Health</span>}
            </p>
          </div>
          <button
            onClick={() => onClose()}
            aria-label="Close dialog"
            className="text-cs-text-2 hover:text-cs-text-2 "
          >
            ✕
          </button>
        </div>
        <form onSubmit={handleSubmit} className="space-y-2">
          <select
            aria-label="Template"
            value={template}
            onChange={e => {
              const tpl = e.target.value
              const tmpl = notifyTemplates[tpl]
              setTemplate(tpl)
              if (tmpl) {
                setTitle(tmpl.title)
                setBody(tmpl.body)
              }
              setResult(null)
            }}
            className="w-full rounded-md border border-cs-border-strong bg-cs-surface px-2 py-1.5 text-xs text-cs-text "
          >
            {Object.entries(notifyTemplates).map(([key, tpl]) => (
              <option key={key} value={key}>{tpl.label}</option>
            ))}
          </select>
          <input
            type="text"
            aria-label="Title"
            value={title}
            onChange={e => { setTitle(e.target.value); setTemplate('custom') }}
            placeholder="Title"
            className="w-full rounded-md border border-cs-border-strong bg-cs-surface px-2 py-1.5 text-xs text-cs-text "
          />
          <textarea
            aria-label="Body"
            value={body}
            onChange={e => { setBody(e.target.value); setTemplate('custom') }}
            placeholder="Body"
            rows={2}
            className="w-full rounded-md border border-cs-border-strong bg-cs-surface px-2 py-1.5 text-xs text-cs-text "
          />
          <div className="flex items-center gap-2">
            <button
              type="submit"
              aria-disabled={sending}
              className="rounded-md bg-cs-brand px-3 py-1.5 text-xs font-medium text-white hover:bg-cs-brand-hover aria-disabled:opacity-50"
            >
              {sending ? 'Sending…' : 'Send'}
            </button>
            <button
              type="button"
              onClick={() => onClose()}
              className="rounded-md bg-cs-raised px-3 py-1.5 text-xs font-medium text-cs-text-2 hover:bg-stone-200 dark:hover:bg-stone-700"
            >
              Close
            </button>
          </div>
          {sendError && <p role="alert" className="text-xs text-red-700 dark:text-red-300">{sendError}</p>}
          {result && (
            <p role="status" className="text-xs text-cs-text-2">
              Push: {result.push_sent} sent{result.push_failed > 0 ? `, ${result.push_failed} failed` : ''}.{' '}
              Email: {result.email_sent ? 'sent' : `not sent${result.email_skipped_reason ? ` — ${result.email_skipped_reason}` : ''}`}.
            </p>
          )}
        </form>
      </div>
    </div></ModalPortal>
  )
}
