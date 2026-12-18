import { useEffect, useRef } from 'react'
import { apiFetchRaw, isLoggedIn } from '../../api.ts'

// Don't hammer the server on rapid tab toggles — only refresh if it's been
// at least this long since the last refresh.
const REFRESH_THROTTLE_MS = 60 * 60 * 1000  // 1 hour

// Sign-out owns the refresh lifecycle for its duration. A refresh
// response re-issues the session cookie whenever it lands, so any
// refresh that is admitted before sign-out but settles after the
// clearing response can undo the sign-out: the browser ends up
// holding a live session cookie after the user signed out. The
// barrier below is the coordination point:
//   - beginSignOut() closes admission (no new refresh starts),
//     cancels every refresh still in flight (an aborted fetch never
//     delivers its Set-Cookie), and waits for the admitted set to
//     settle, bounded by SIGN_OUT_REFRESH_DEADLINE_MS so a wedged
//     request can never block sign-out indefinitely;
//   - endSignOut() reopens admission, so a failed sign-out (for
//     example a refused sign-out-everywhere, which throws and keeps
//     the session) leaves refresh working exactly as before.
const SIGN_OUT_REFRESH_DEADLINE_MS = 5_000

const inFlightRefreshes = new Set<Promise<unknown>>()
const inFlightControllers = new Set<AbortController>()
let signOutActive = false

/** Close refresh admission, cancel what is in flight, and wait —
 *  bounded — for the admitted refreshes to settle. Never rejects. */
export async function beginSignOut(): Promise<void> {
  signOutActive = true
  for (const controller of inFlightControllers) controller.abort()
  if (inFlightRefreshes.size === 0) return
  let deadline: ReturnType<typeof setTimeout> | undefined
  const bounded = new Promise<void>((resolve) => {
    deadline = setTimeout(resolve, SIGN_OUT_REFRESH_DEADLINE_MS)
  })
  await Promise.race([Promise.allSettled([...inFlightRefreshes]), bounded])
  clearTimeout(deadline)
}

/** Reopen refresh admission after a sign-out attempt, successful or
 *  not. */
export function endSignOut(): void {
  signOutActive = false
}

/** Sliding session refresh: re-issue the JWT cookie on app mount and when the
 *  PWA returns to the foreground. Active users effectively never expire;
 *  inactive sessions still hit the cookie max_age. Refresh failures are
 *  silent — apiFetch will redirect to /login on the next 401. */
export function useSessionRefresh() {
  const lastRefreshRef = useRef<number>(0)

  useEffect(() => {
    function maybeRefresh() {
      if (signOutActive) return
      if (!isLoggedIn()) return
      if (document.visibilityState !== 'visible') return
      const now = Date.now()
      if (now - lastRefreshRef.current < REFRESH_THROTTLE_MS) return
      lastRefreshRef.current = now
      const controller = new AbortController()
      const request: Promise<unknown> = apiFetchRaw('/api/auth/refresh', {
        method: 'POST',
        signal: controller.signal,
      }).catch(() => {})
      inFlightRefreshes.add(request)
      inFlightControllers.add(controller)
      void request.finally(() => {
        inFlightRefreshes.delete(request)
        inFlightControllers.delete(controller)
      })
    }

    maybeRefresh()
    document.addEventListener('visibilitychange', maybeRefresh)
    return () => document.removeEventListener('visibilitychange', maybeRefresh)
  }, [])
}
