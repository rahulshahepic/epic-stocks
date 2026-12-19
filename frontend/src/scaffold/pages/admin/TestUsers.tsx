import { useEffect, useRef, useState } from 'react'
import { apiFetchRaw } from '../../../api.ts'
import { AdminSection } from './AdminSection.tsx'

type TestUser = { id: number; login: string; label: string; scenario: string; status: string; expires_at: string }
async function request(path: string, body?: unknown) {
  const response = await apiFetchRaw(path, body ? { method: 'POST', body: JSON.stringify(body) } : undefined)
  const value = await response.json()
  if (!response.ok) throw new Error(value.detail ?? 'Test user request failed')
  return value
}
export function TestUsers() {
  const [rows, setRows] = useState<TestUser[]>([])
  const [label, setLabel] = useState('')
  const [scenario, setScenario] = useState('established')
  const [days, setDays] = useState(30)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [secret, setSecret] = useState<{ login: string; password: string } | null>(null)
  const [pending, setPending] = useState<{ row: TestUser; action: string; confirm: string } | null>(null)
  const rotateButtons = useRef(new Map<number, HTMLButtonElement>())
  const confirmRotateRef = useRef<HTMLButtonElement>(null)
  const lastRotateId = useRef<number | null>(null)
  const actionButtons = useRef(new Map<string, HTMLButtonElement>())
  const confirmActionRef = useRef<HTMLButtonElement>(null)
  const loadButtonRef = useRef<HTMLButtonElement>(null)
  const lastAction = useRef<{ id: number; action: string } | null>(null)
  const [pendingRotate, setPendingRotate] = useState<TestUser | null>(null)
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
  useEffect(() => {
    if (pending) confirmActionRef.current?.focus()
    else if (!busy && lastAction.current != null) {
      // Same one-shot restore as rotation: wait until the operation has
      // fully completed (busy cleared), then return focus to the row
      // action that opened the confirmation. After a delete the row is
      // gone, so the fallback is the list's Load control.
      const key = `${lastAction.current.id}:${lastAction.current.action}`
      const target = actionButtons.current.get(key)
      if (target?.isConnected) target.focus()
      else loadButtonRef.current?.focus()
      lastAction.current = null
    }
  }, [pending, busy])
  async function run(fn: () => Promise<void>) {
    setBusy(true); setError('')
    try { await fn() } catch (e) { setError(e instanceof Error ? e.message : 'Test user request failed') }
    finally { setBusy(false) }
  }
  async function load() { setRows(await request('/api/admin/test-users')) }
  async function access(row?: TestUser) {
    const value = await request('/api/admin/test-users/access', { label: row?.label ?? label, scenario: row?.scenario ?? scenario, days, test_user_id: row?.id })
    setSecret({ login: value.login, password: value.password })
    // The rotation has happened: consume the confirmation NOW, before the
    // read-back. Leaving it live next to the issued password would make a
    // retry rotate again instead of retrying the read.
    setPendingRotate(null)
    try { await load() } catch { setError('The new password was issued, but the list could not be reloaded. Use the load button to refresh it; do not rotate again.') }
  }
  async function preview(row: TestUser, action: string) {
    lastAction.current = { id: row.id, action }
    const value = await request(`/api/admin/test-users/${row.id}/manage`, { action })
    setPendingRotate(null)
    setPending({ row, action, confirm: value.confirm })
  }
  return <AdminSection title="Internal test users">
    <p className="my-3 text-sm text-cs-text-2">Fictional accounts the operator signs in as to validate production workflows (export, deletion, AI connections) without borrowing a directory reviewer identity. Separate from reviewer accounts in storage, sign-in and this list. Passwords appear once. Rotation and extension invalidate existing sessions. Resets happen only after confirmation.</p>
    <div className="flex flex-wrap items-end gap-3 text-sm">
      <label>Purpose<input aria-label="Test user purpose label" value={label} onChange={e => setLabel(e.target.value)} maxLength={80} placeholder="e.g. Audit validation" className="block min-h-11 rounded border border-cs-border bg-cs-surface p-2" /></label>
      <label>Scenario<select aria-label="Test user scenario" value={scenario} onChange={e => setScenario(e.target.value)} className="block min-h-11 rounded border border-cs-border bg-cs-surface p-2">{['established', 'early', 'exit', 'empty'].map(s => <option key={s}>{s}</option>)}</select></label>
      <label>Access days<input type="number" min={1} max={90} value={days} onChange={e => setDays(Number(e.target.value))} className="block min-h-11 w-20 rounded border border-cs-border bg-cs-surface p-2" /></label>
      <button disabled={busy} onClick={() => void run(() => access())} className="min-h-11 rounded bg-cs-brand px-3 text-white">Provision test user</button>
      <button ref={loadButtonRef} disabled={busy} onClick={() => void run(load)} className="min-h-11 px-3 underline">Load test users</button>
    </div>
    {error && <p role="alert" className="mt-3 text-red-700 dark:text-red-300">{error}</p>}
    {secret && <div role="status" className="my-3 rounded border border-cs-border p-3"><p>Copy to a secure store now. Do not put this password in GitHub or an issue.</p><p className="break-all">Login: {secret.login}</p><label>Password<input readOnly value={secret.password} className="my-2 block w-full rounded border border-cs-border bg-cs-surface p-2 font-mono" /></label><button onClick={() => setSecret(null)} className="min-h-11 underline">Hide credential</button></div>}
    {pendingRotate && <div role="alert" className="my-3 rounded border border-cs-border p-3"><p>Confirm rotate / extend of {pendingRotate.login}? This replaces its password and invalidates its existing sessions and connections. The new password is shown once.</p><button ref={confirmRotateRef} disabled={busy} className="min-h-11 px-3 text-red-700 dark:text-red-300 underline" onClick={() => void run(() => access(pendingRotate))}>Confirm rotate</button><button onClick={() => setPendingRotate(null)} className="min-h-11 px-3 underline">Cancel</button></div>}
    {pending && <div role="alert" className="my-3 rounded border border-cs-border p-3"><p>Confirm {pending.action} of {pending.row.login}? This affects only this fictional test account. Reset deletes all its testing modifications.</p><button ref={confirmActionRef} disabled={busy} className="min-h-11 px-3 text-red-700 dark:text-red-300 underline" onClick={() => void run(async () => { await request(`/api/admin/test-users/${pending.row.id}/manage`, { action: pending.action, confirm: pending.confirm }); setPending(null); try { await load() } catch { setError('The action completed, but the list could not be reloaded. Use the load button to refresh it.') } })}>Confirm {pending.action}</button><button onClick={() => setPending(null)} className="min-h-11 px-3 underline">Cancel</button></div>}
    <ul className="mt-3 space-y-3">{rows.map(row => <li key={row.id} className="rounded border border-cs-border p-3 text-sm"><p className="break-all font-medium">{row.login}</p><p>INTERNAL TEST · {row.label} · {row.scenario} · {row.status} · expires {row.expires_at.slice(0, 10)}</p><div className="flex flex-wrap gap-2"><button disabled={busy} className="min-h-11 underline" ref={el => { if (el) rotateButtons.current.set(row.id, el) }} onClick={() => { lastRotateId.current = row.id; lastAction.current = null; setPending(null); setPendingRotate(row) }}>Rotate / extend</button>{['reset', 'revoke', 'delete'].map(action => <button key={action} disabled={busy} className="min-h-11 px-2 underline" ref={el => { if (el) actionButtons.current.set(`${row.id}:${action}`, el) }} onClick={() => void run(() => preview(row, action))}>{action}</button>)}</div></li>)}</ul>
  </AdminSection>
}
