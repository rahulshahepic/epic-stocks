import { AdminSection } from './AdminSection.tsx'

export function AdminReadStatus({ title, status, onRetry }: {
  title: string
  status: 'loading' | 'error'
  onRetry: () => void
}) {
  return <AdminSection title={title}>
    {status === 'loading'
      ? <p role="status" className="mt-3 text-xs text-cs-text-2">Loading {title.toLowerCase()}…</p>
      : <>
        <p role="alert" className="mt-3 text-xs text-red-700 dark:text-red-300">{title} unavailable.</p>
        <button type="button" onClick={onRetry} className="mt-2 rounded border border-cs-border-strong px-3 py-2 text-xs text-cs-text">Retry {title.toLowerCase()}</button>
      </>}
  </AdminSection>
}
