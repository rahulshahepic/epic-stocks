import { useCallback, useEffect, useState, type SetStateAction } from 'react'

type Result<T> = { status: 'loading' } | { status: 'error' } | { status: 'ready'; data: T }

/** Independent admin reads: a failed source never masquerades as an empty
 * result, nor replaces another source. Discard superseded window responses. */
export function useAdminRead<T>(request: () => Promise<T>) {
  const [version, setVersion] = useState(0)
  const [snapshot, setSnapshot] = useState<{ request: typeof request; version: number; result: Result<T> } | null>(null)
  const refresh = useCallback(() => setVersion(v => v + 1), [])
  useEffect(() => {
    let active = true
    request().then(
      data => { if (active) setSnapshot({ request, version, result: { status: 'ready', data } }) },
      () => { if (active) setSnapshot({ request, version, result: { status: 'error' } }) },
    )
    return () => { active = false }
  }, [request, version])
  const result: Result<T> = snapshot?.request === request && snapshot.version === version
    ? snapshot.result : { status: 'loading' }
  const setData = useCallback((update: SetStateAction<T>) => {
    setSnapshot(previous => previous?.request === request && previous.version === version && previous.result.status === 'ready'
      ? { ...previous, result: { status: 'ready', data: typeof update === 'function'
        ? (update as (current: T) => T)(previous.result.data) : update } }
      : previous)
  }, [request, version])
  return { result, refresh, setData }
}
