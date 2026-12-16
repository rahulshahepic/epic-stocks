import { useEffect, useRef, useState } from 'react'
import { api, type AcceptInviteResult, type InvitationInput } from '../../api.ts'

export interface PendingInvitation {
  input: InvitationInput
  result: AcceptInviteResult
}

export default function InvitationRequest({ invitation, onExit, inline = false }: {
  invitation: PendingInvitation
  onExit: (accepted: boolean) => void
  inline?: boolean
}) {
  const { input, result } = invitation
  const email = result.invitee_account_email
  const [sent, setSent] = useState(result.status === 'requested')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const action = useRef<HTMLButtonElement>(null)
  const exit = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (sent || !email) exit.current?.focus()
    else action.current?.focus()
  }, [sent, email])

  async function request() {
    if (busy || !email) return
    setBusy(true)
    setError('')
    try {
      const response = await api.acceptInvite({ ...input, request_access: true, invitee_account_email: email })
      if (response.status === 'accepted') onExit(true)
      else if (response.status === 'requested') setSent(true)
      else setError('Your account changed. Open the invitation again.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not request access. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={inline ? 'mt-3' : 'flex min-h-screen items-center justify-center bg-cs-base px-4'}>
      <div className="w-full max-w-sm break-words rounded-lg border border-cs-border bg-cs-surface p-4 text-sm text-cs-text">
        {sent ? (
          <p role="status">Request sent. You can view shared data only after the sender approves your account.</p>
        ) : email ? (
          <p id="request-sharing-description">
            We couldn’t verify a match with the invited address. Requesting access will show your account
            {' '}<strong className="break-all">{email}</strong> to {result.inviter_name || 'the sender'}.
            They must approve your account before you can view their data.
          </p>
        ) : <p role="alert">Could not identify your account. Open the invitation again.</p>}
        {error && <p role="alert" className="mt-2 text-red-700 dark:text-red-300">{error}</p>}
        <div className="mt-3 flex flex-wrap gap-2">
          {!sent && email && (
            <button type="button" ref={action} aria-describedby="request-sharing-description"
              className="min-h-11 rounded bg-cs-brand px-3 font-medium text-white"
              aria-disabled={busy} onClick={request}>
              {busy ? 'Sending…' : 'Request access'}
            </button>
          )}
          <button type="button" ref={exit} disabled={busy} onClick={() => onExit(false)}
            className="min-h-11 rounded bg-cs-raised px-3 font-medium text-cs-text">
            {sent ? (inline ? 'Done' : 'Continue') : 'Cancel'}
          </button>
        </div>
      </div>
    </div>
  )
}
