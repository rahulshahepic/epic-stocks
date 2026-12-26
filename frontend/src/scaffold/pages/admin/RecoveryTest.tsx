import { useCallback, useEffect, useRef, useState } from 'react'
import { api, type RecoveryStatus } from '../../../api.ts'
import { sealRecoveryIdentity } from './recoverySeal.ts'

const BUTTON = 'min-h-11 rounded-md border border-cs-border-strong px-3 py-2 text-sm font-medium text-cs-text hover:bg-cs-raised disabled:opacity-50'
const INPUT = 'min-h-11 w-full rounded-md border border-cs-border-strong bg-cs-base px-3 py-2 text-sm text-cs-text'

const STATES: Record<string, string> = {
  queued: 'Queued', checking: 'Checking the selected encrypted backup',
  restoring: 'Restoring into an isolated database', verifying: 'Opening recovered application keys and data',
  succeeded: 'Isolated restore verified', failed: 'Recovery request failed',
  awaiting_approval: 'Candidate verified and awaiting owner approval', cutover: 'Applying approved recovery',
  recovered: 'Recovery complete', rolled_back: 'Recovery rolled back; previous database verified',
  railway_verified: 'Private Railway restore verified',
}
const ERRORS: Record<string, string> = {
  expired: 'The one-time key submission expired. Refresh and try again.',
  key_failed: 'The supplied identity could not open the recovered key archive.',
  archive_failed: 'The selected backup is missing or failed its archive checks.',
  destination_changed: 'The configured backup destination changed.',
  candidate_failed: 'The isolated candidate could not be opened or verified.',
  interrupted: 'The worker was interrupted. Start another test.',
  unavailable: 'The host is not ready or lacks enough scratch space.',
  ledger_unverified: 'The backup or deletion records could not be verified in independent storage.',
  railway_worker_unavailable: 'The staging host could not verify the private Railway worker.',
  railway_transfer_failed: 'The staging host could not register the encrypted transfer.',
  railway_restore_failed: 'The private Railway restore could not be confirmed.',
  rollback_failed: 'Rollback could not be verified. Resume this candidate from the protected workflow.',
  invalid_request: 'The request was refused.',
}

export function RecoveryTest() {
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<RecoveryStatus | null>(null)
  const [run, setRun] = useState('')
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState<{ job_id: string; run_id: string } | null>(null)
  const [error, setError] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const context = useRef('')

  const refresh = useCallback(async () => {
    try {
      const next = await api.adminRecoveryStatus()
      const nextContext = [next.environment, next.inventory?.destination_id, next.worker?.challenge?.id,
        next.railway_worker?.challenge?.id].join('|')
      if (nextContext !== context.current && input.current) input.current.value = ''
      context.current = nextContext
      setStatus(next)
      setRun(previous => next.inventory?.runs.includes(previous) ? previous : next.inventory?.runs[0] ?? '')
      setPending(previous => previous && next.worker?.job?.id !== previous.job_id
        && next.railway_worker?.job?.id !== previous.job_id ? previous : null)
    } catch {
      setStatus(null)
      setError('Recovery status is unavailable. Refresh before submitting another key.')
    }
  }, [])

  useEffect(() => {
    if (!open) return
    void refresh()
    const timer = window.setInterval(() => { void refresh() }, 5000)
    return () => window.clearInterval(timer)
  }, [open, refresh])

  const hostJob = status?.worker?.job
  const railwayJob = status?.railway_worker?.job
  const activeJob = [hostJob, railwayJob].find(value => value
    && !['succeeded', 'failed', 'recovered', 'rolled_back', 'railway_verified'].includes(value.state))
  const job = activeJob ?? [hostJob, railwayJob].filter(value => value != null)
    .sort((left, right) => right.updated_at.localeCompare(left.updated_at))[0]
  const privateRailwayJob = job != null && job === railwayJob
  const ready = !!status?.inventory?.runs.includes(run) && status.controls_available && !busy && !pending && !activeJob
  const hostReady = ready && !!status?.worker?.challenge
  const railwayReady = ready && !!status?.railway_worker?.challenge
  const clearKey = () => { if (input.current) input.current.value = '' }

  return <div className="rounded-md border border-cs-border p-3">
    <h3 className="font-medium text-cs-text">Backup recovery</h3>
    <p className="mt-1 text-cs-text-2">Test an exact backup in a disposable database or prepare a candidate for owner-approved recovery.</p>
    {!open && <button type="button" className={`${BUTTON} mt-3`} onClick={() => setOpen(true)}>Open recovery test</button>}
    {open && <div className="mt-3 space-y-3">
      <div className="flex gap-2">
        <button type="button" className={BUTTON} onClick={() => { setError(''); void refresh() }}>Refresh recovery status</button>
        <button type="button" className={BUTTON} onClick={() => { clearKey(); setOpen(false) }}>Close</button>
      </div>
      {error && <p role="alert" className="text-red-700 dark:text-red-300">{error}</p>}
      {!status && !error && <p role="status">Checking recovery worker…</p>}
      {status && <>
        <p className="font-medium text-cs-text">Environment: {status.environment}</p>
        {job && <div role="status" className="rounded-md border border-cs-border p-3">
          <p className="font-medium">{STATES[job.state] ?? 'Unknown worker state'}</p>
          <p>Run: {job.run_id}{job.source === 'fixture' && ' · Fictional test backup'}</p>
          {!privateRailwayJob && (job.state === 'awaiting_approval' || job.error === 'rollback_failed') && <>
            <p>Candidate ID: <code className="break-all">{job.id}</code></p>
            <p>Run Recover backup in GitHub Actions on {status.environment === 'production' ? 'main' : 'staging'} with this candidate ID.
              New candidates expire after 30 minutes.</p>
            <p>A successful cutover retains the replaced database. Delete it only with a later, separately approved cleanup operation after salvage is no longer needed.</p>
          </>}
          {job.error && <p>{privateRailwayJob && ['interrupted', 'rollback_failed'].includes(job.error)
            ? 'The private Railway restore stopped. A new key is available after the worker checks for an unfinished database.'
            : ERRORS[job.error] ?? 'The recovery worker refused the request.'}</p>}
        </div>}
        {pending && <p role="status">Test request queued for {pending.run_id}. Waiting for the host result.</p>}
        {!status.worker && !status.railway_worker && <p>Recovery worker not available on this build.</p>}
        {!status.inventory && <p>No current retained-run inventory. Wait for a successful backup inventory.</p>}
        {status.inventory && (status.worker || status.railway_worker) && <form className="space-y-3" onSubmit={event => {
          event.preventDefault()
          const native = event.nativeEvent as SubmitEvent
          const action = native.submitter?.getAttribute('value')
          const mode = action === 'railway' || action === 'recover' ? action : 'test'
          if (!input.current || !(mode === 'railway' ? railwayReady : hostReady)) return
          if (mode === 'recover' && !status.worker?.recover_available) return
          const identity = input.current.value.trim()
          clearKey()
          setBusy(true)
          setError('')
          void (async () => {
            try {
              const sealed = await sealRecoveryIdentity(status, run, identity, mode)
              setPending(await api.adminRecoveryTest(sealed))
              await refresh()
            } catch {
              setError('The key could not be sealed or submitted. Refresh, select the backup, and enter the identity again.')
            } finally { setBusy(false) }
          })()
        }}>
          <label className="block space-y-1"><span>Exact backup run (UTC)</span>
            <select className={INPUT} value={run} disabled={!!busy || !!activeJob || !!pending}
              onChange={event => { clearKey(); setRun(event.target.value) }}>
              {status.inventory.runs.map(value => <option key={value} value={value}>{value}</option>)}
            </select>
          </label>
          <label className="block space-y-1"><span>Offline decryption identity</span>
            <input ref={input} type="password" className={INPUT} autoComplete="off" spellCheck={false}
              maxLength={74} required disabled={!hostReady && !railwayReady} />
          </label>
          <p className="text-xs text-cs-muted">Paste only the AGE-SECRET-KEY line. The browser seals it to the selected worker’s short-lived key before submission.
            The identity is cleared immediately and never entered in chat.</p>
          <div className="flex flex-wrap gap-2">
            {status.worker && <button type="submit" className={BUTTON} disabled={!hostReady}>{busy ? 'Sealing…' : 'Test restore'}</button>}
            {status.worker?.recover_available && <button type="submit" value="recover" className={BUTTON} disabled={!hostReady}>
              Prepare recovery
            </button>}
            {status.railway_worker && <button type="submit" value="railway" className={BUTTON} disabled={!railwayReady}>
              Restore to private Railway database
            </button>}
          </div>
        </form>}
        <p className="text-xs text-cs-muted">{status.worker?.recover_available
          ? 'A verified recovery candidate requires separate owner approval in GitHub Actions. The replaced database is retained until a separate cleanup approval.'
          : 'Recovery requires independently retained backup and deletion records.'}</p>
      </>}
    </div>}
  </div>
}
