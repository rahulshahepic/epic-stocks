import { useEffect, useRef, useState } from 'react'
import { apiFetchRaw } from '../../../api.ts'
import { AdminSection } from './AdminSection.tsx'

type Reviewer = { id: number; login: string; platform: string; scenario: string; status: string; expires_at: string }
async function request(path: string, body?: unknown) {
  const response = await apiFetchRaw(path, body ? { method: 'POST', body: JSON.stringify(body) } : undefined)
  const value = await response.json()
  if (!response.ok) throw new Error(value.detail ?? 'Reviewer request failed')
  return value
}
export function Reviewers() {
  const [rows, setRows] = useState<Reviewer[]>([])
  const [platform, setPlatform] = useState('openai')
  const [scenario, setScenario] = useState('established')
  const [days, setDays] = useState(30)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [secret, setSecret] = useState<{ login: string; password: string } | null>(null)
  const [pending, setPending] = useState<{ row: Reviewer; action: string; confirm: string } | null>(null)
  const rotateButtons = useRef(new Map<number, HTMLButtonElement>())
  const confirmRotateRef = useRef<HTMLButtonElement>(null)
  const lastRotateId = useRef<number | null>(null)
  const [pendingRotate, setPendingRotate] = useState<Reviewer | null>(null)
  useEffect(() => {
    if (pendingRotate) confirmRotateRef.current?.focus()
    else if (!busy && lastRotateId.current != null) {
      // Restore focus only once the operation has fully completed: while
      // busy the row button is disabled and cannot take focus, so a
      // restore attempted when the confirmation closes is lost. Clearing
      // the id keeps the restore one-shot, not a magnet for later runs.
      rotateButtons.current.get(lastRotateId.current)?.focus()
      lastRotateId.current = null
    }
  }, [pendingRotate, busy])
  async function run(fn: () => Promise<void>) {
    setBusy(true); setError('')
    try { await fn() } catch (e) { setError(e instanceof Error ? e.message : 'Reviewer request failed') }
    finally { setBusy(false) }
  }
  async function load() { setRows(await request('/api/admin/reviewers')) }
  async function access(row?: Reviewer) {
    const value = await request('/api/admin/reviewers/access', { platform: row?.platform ?? platform, scenario: row?.scenario ?? scenario, days, reviewer_id: row?.id })
    setSecret({ login: value.login, password: value.password })
    // The rotation has happened: consume the confirmation NOW, before the
    // read-back. Leaving it live next to the issued password would make a
    // retry rotate again instead of retrying the read.
    setPendingRotate(null)
    try { await load() } catch { setError('The new password was issued, but the list could not be reloaded. Use the load button to refresh it; do not rotate again.') }
  }
  async function preview(row: Reviewer, action: string) {
    const value = await request(`/api/admin/reviewers/${row.id}/manage`, { action })
    setPendingRotate(null)
    setPending({ row, action, confirm: value.confirm })
  }
  return <AdminSection title="Directory reviewer accounts">
    <p className="my-3 text-sm text-cs-text-2">Independent fictional accounts for publication review. Passwords appear once. Rotation and extension invalidate existing sessions. Resets happen only after confirmation.</p>
    <div className="flex flex-wrap items-end gap-3 text-sm">
      <label>Platform<select aria-label="Reviewer platform" value={platform} onChange={e => setPlatform(e.target.value)} className="block min-h-11 rounded border border-cs-border bg-cs-surface p-2"><option value="openai">OpenAI</option><option value="anthropic">Anthropic</option></select></label>
      <label>Scenario<select aria-label="Reviewer scenario" value={scenario} onChange={e => setScenario(e.target.value)} className="block min-h-11 rounded border border-cs-border bg-cs-surface p-2">{['established', 'early', 'exit', 'empty'].map(s => <option key={s}>{s}</option>)}</select></label>
      <label>Access days<input type="number" min={1} max={90} value={days} onChange={e => setDays(Number(e.target.value))} className="block min-h-11 w-20 rounded border border-cs-border bg-cs-surface p-2" /></label>
      <button disabled={busy} onClick={() => void run(() => access())} className="min-h-11 rounded bg-cs-brand px-3 text-white dark:bg-red-700 dark:hover:bg-red-800">Provision reviewer</button>
      <button disabled={busy} onClick={() => void run(load)} className="min-h-11 px-3 underline">Load reviewers</button>
    </div>
    {error && <p role="alert" className="mt-3 text-red-700 dark:text-red-300">{error}</p>}
    {secret && <div role="status" className="my-3 rounded border border-cs-border p-3"><p>Copy to a secure store now. Do not put this password in GitHub or a submission ZIP.</p><p className="break-all">Login: {secret.login}</p><label>Password<input readOnly value={secret.password} className="my-2 block w-full rounded border border-cs-border bg-cs-surface p-2 font-mono" /></label><button onClick={() => setSecret(null)} className="min-h-11 underline">Hide credential</button></div>}
    {pendingRotate && <div role="alert" className="my-3 rounded border border-cs-border p-3"><p>Confirm rotate / extend of <span className="break-all">{pendingRotate.login}</span>? This replaces its password and invalidates its existing sessions and connections. The new password is shown once.</p><button ref={confirmRotateRef} disabled={busy} className="min-h-11 px-3 text-red-700 dark:text-red-300 underline" onClick={() => void run(() => access(pendingRotate))}>Confirm rotate</button><button onClick={() => setPendingRotate(null)} className="min-h-11 px-3 underline">Cancel</button></div>}
    {pending && <div role="alert" className="my-3 rounded border border-cs-border p-3"><p>Confirm {pending.action} of <span className="break-all">{pending.row.login}</span>? This affects only this fictional account. Reset deletes all its testing modifications.</p><button disabled={busy} className="min-h-11 px-3 text-red-700 dark:text-red-300 underline" onClick={() => void run(async () => { await request(`/api/admin/reviewers/${pending.row.id}/manage`, { action: pending.action, confirm: pending.confirm }); setPending(null); try { await load() } catch { setError('The action completed, but the list could not be reloaded. Use the load button to refresh it.') } })}>Confirm {pending.action}</button><button onClick={() => setPending(null)} className="min-h-11 px-3 underline">Cancel</button></div>}
    <ul className="mt-3 space-y-3">{rows.map(row => <li key={row.id} className="rounded border border-cs-border p-3 text-sm"><p className="break-all font-medium">{row.login}</p><p>{row.scenario} · {row.status} · expires {row.expires_at.slice(0, 10)}</p><div className="flex flex-wrap gap-2"><button disabled={busy} className="min-h-11 underline" ref={el => { if (el) rotateButtons.current.set(row.id, el) }} onClick={() => { lastRotateId.current = row.id; setPending(null); setPendingRotate(row) }}>Rotate / extend</button>{['reset', 'revoke', 'delete'].map(action => <button key={action} disabled={busy} className="min-h-11 px-2 underline" onClick={() => void run(() => preview(row, action))}>{action}</button>)}</div></li>)}</ul>
  </AdminSection>
}
