import { useEffect, useRef } from 'react'
import { apiFetchRaw, isLoggedIn } from '../../api.ts'

// Don't hammer the server on rapid tab toggles — only refresh if it's been
// at least this long since the last refresh.
const REFRESH_THROTTLE_MS = 60 * 60 * 1000  // 1 hour

// The refresh currently in flight, if any. A refresh response re-issues
// the session cookie whenever it lands, so a sign-out that completes
// while a refresh is still outstanding can be undone by that late
// response: the browser ends up holding a live session cookie after
// the user signed out. useAuth's sign-out paths await this before
// asking the server to clear the session, which orders the two
// responses: refresh first (its cookie is then cleared by logout), or
// no refresh at all.
let inFlightRefresh: Promise<unknown> | null = null

/** The session refresh currently in flight, or null. Never rejects. */
export function pendingSessionRefresh(): Promise<unknown> | null {
  return inFlightRefresh
}

/** Sliding session refresh: re-issue the JWT cookie on app mount and when the
 *  PWA returns to the foreground. Active users effectively never expire;
 *  inactive sessions still hit the cookie max_age. Refresh failures are
 *  silent — apiFetch will redirect to /login on the next 401. */
export function useSessionRefresh() {
  const lastRefreshRef = useRef<number>(0)

  useEffect(() => {
    function maybeRefresh() {
      if (!isLoggedIn()) return
      if (document.visibilityState !== 'visible') return
      const now = Date.now()
      if (now - lastRefreshRef.current < REFRESH_THROTTLE_MS) return
      lastRefreshRef.current = now
      const request = apiFetchRaw('/api/auth/refresh', { method: 'POST' }).catch(() => {})
      inFlightRefresh = request
      void request.finally(() => { if (inFlightRefresh === request) inFlightRefresh = null })
    }

    maybeRefresh()
    document.addEventListener('visibilitychange', maybeRefresh)
    return () => document.removeEventListener('visibilitychange', maybeRefresh)
  }, [])
}
