import { useCallback } from 'react'
import { api, type AdminStats, type RailwayMetricKey, type RailwayMetricPoint } from '../../../api.ts'
import { AdminSection } from './AdminSection.tsx'
import { Sparkline } from './Sparkline.tsx'
import { formatBytes } from './format.ts'
import { useAdminRead } from './useAdminRead.ts'

const WINDOWS = [{ label: '24h', hours: 24 }, { label: '72h', hours: 72 }, { label: '7d', hours: 168 }, { label: '30d', hours: 720 }]
const fmt = (value: number | null | undefined, format: (n: number) => string) => value == null ? 'Not reported' : format(value)
const METRICS: { key: RailwayMetricKey; label: string; color: string; format: (n: number) => string }[] = [
  { key: 'cpu_cores', label: 'CPU cores', color: '#6366f1', format: n => n.toFixed(3) },
  { key: 'memory_bytes', label: 'Memory', color: '#10b981', format: formatBytes },
  { key: 'volume_bytes', label: 'Volume storage', color: '#f59e0b', format: formatBytes },
]

function History({ points, field }: { points: RailwayMetricPoint[]; field: typeof METRICS[number] }) {
  const values = points.flatMap(p => p[field.key] == null ? [] : [p[field.key] as number])
  if (!values.length) return <p className="text-xs text-cs-text-2">No {field.label.toLowerCase()} history in this window.</p>
  return <div>
    <p className="text-xs text-cs-text-2">{field.label} history: {field.format(Math.min(...values))}–{field.format(Math.max(...values))}</p>
    <div aria-hidden="true"><Sparkline decorative data={points} dataKey={field.key} color={field.color} formatter={field.format} /></div>
    <details className="text-xs text-cs-text-2">
      <summary className="cursor-pointer">{field.label} readings</summary>
      <dl className="mt-1 grid grid-cols-2 gap-1">
        {points.map(p => <div className="contents" key={p.timestamp}>
          <dt>{new Date(p.timestamp).toLocaleString()}</dt><dd>{fmt(p[field.key], field.format)}</dd>
        </div>)}
      </dl>
    </details>
  </div>
}

export function RailwaySystemHealth({ stats, hours, onWindowChange }: { stats: AdminStats; hours: number; onWindowChange: (n: number) => void }) {
  const request = useCallback(() => api.adminRailwayMetrics(hours), [hours])
  const metrics = useAdminRead(request)
  const data = metrics.result.status === 'ready' ? metrics.result.data : null
  const unavailable = metrics.result.status === 'error' || data?.state === 'unavailable'
  const stale = data?.state === 'stale'
  const reason = data?.reason === 'not_configured' ? 'The monitoring integration is not configured. ' : data?.reason === 'authorization_required' ? 'The private scheduler needs Railway authorization. ' : data?.reason === 'provider_error' ? 'The Railway API could not be read. ' : ''
  return <AdminSection title="System Health" action={<div className="flex gap-1">{WINDOWS.map(w => <button key={w.hours} type="button" aria-pressed={hours === w.hours} onClick={() => onWindowChange(w.hours)} className={`rounded px-2 py-0.5 text-xs font-medium ${hours === w.hours ? 'bg-cs-brand text-white' : 'text-cs-muted hover:text-cs-text'}`}>{w.label}</button>)}</div>}>
    <p className="mt-3 text-xs text-cs-text-2">Railway · database size <strong>{formatBytes(stats.db_size_bytes)}</strong></p>
    {metrics.result.status === 'loading' && <p role="status" className="mt-3 text-xs text-cs-text-2">Loading Railway metrics…</p>}
    {unavailable && <><p role="alert" className="mt-3 text-xs text-red-700 dark:text-red-300">Railway metrics are unavailable. {reason}Database size is still available independently.</p></>}
    {stale && <p role="alert" className="mt-3 text-xs text-amber-800 dark:text-amber-200">Railway metrics are stale; the readings below are historical, not current. {reason}</p>}
    {(unavailable || stale) && <button type="button" onClick={metrics.refresh} className="mt-2 rounded border border-cs-border-strong px-3 py-2 text-xs text-cs-text">Retry Railway metrics</button>}
    {data?.pairing?.state === 'waiting' && data.pairing.code && <div className="mt-3 rounded border border-cs-border-strong p-3 text-sm text-cs-text">
      <p role="status" className="font-medium">Connect Railway monitoring</p>
      <p className="mt-1 text-xs text-cs-text-2">Open Railway's pairing page, enter this code, and select only the Epic Stocks project for this environment. Grant Viewer access, not management access.</p>
      <p className="my-2 font-mono text-lg font-semibold" aria-label={`Pairing code ${data.pairing.code}`}>{data.pairing.code}</p>
      <a href="https://railway.com/activate" target="_blank" rel="noreferrer" className="text-cs-text underline">Open Railway pairing page (new tab)</a>
      <p className="mt-1 text-xs text-cs-text-2">Expires {data.pairing.expires_at_utc ? new Date(data.pairing.expires_at_utc).toLocaleTimeString() : 'shortly'}. After authorization, retry the metrics.</p>
    </div>}
    {data?.collected_at_utc && <p className="mt-2 text-xs text-cs-text-2">Collected {new Date(data.collected_at_utc).toLocaleString()}. Recent replica reporting is not a readiness check; scheduled jobs may be idle.</p>}
    {data?.services.map(s => <article key={s.id} className="mt-4 border-t border-cs-border pt-3">
      <h4 className="text-sm font-semibold text-cs-text">{s.name}</h4>
      {s.deployment_status && <p className="mt-1 text-xs text-cs-text-2">Latest deployment: {s.deployment_status.toLowerCase().replaceAll("_", " ")}</p>}
      <p className="mt-1 text-xs text-cs-text-2">Reporting replicas: {data.state === 'available' ? s.current?.reporting_replicas ?? 'Not reported' : 'Not reported'}</p>
      <div className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-3">
        {METRICS.filter(m => m.key !== 'volume_bytes' || s.points.some(p => p.volume_bytes != null) || s.current?.volume_bytes != null).map(m => <div key={m.key} className="min-w-0">
          <p className="text-xs text-cs-text-2">{m.label}</p>
          <p className="text-base font-semibold text-cs-text">{fmt(data.state === 'available' ? s.current?.[m.key] : null, m.format)}</p>
          <History points={s.points} field={m} />
        </div>)}
      </div>
    </article>)}
  </AdminSection>
}
