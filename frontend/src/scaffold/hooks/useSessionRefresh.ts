import { useEffect, useRef } from 'react'
import { apiFetchRaw, isLoggedIn } from '../../api.ts'

// Don't hammer the server on rapid tab toggles — only refresh if it's been
// at least this long since the last refresh.
const REFRESH_THROTTLE_MS = 60 * 60 * 1000  // 1 hour

// Sign-out owns the refresh lifecycle for its duration. A refresh
// response re-issues the session cookie whenever it lands, so any
// refresh that is admitted before sign-out but settles after the
// clearing response can undo the sign-out: the browser ends up
// holding a live session cookie after the user signed out.
// Ownership is a COUNT, not a flag: the local and all-device
// sign-out paths (and multiple invocations of either) can overlap,
// and admission stays closed until every owner has finished — one
// attempt's cleanup must never reopen the gate while another
// clearing operation is still running.
//   - beginSignOut() takes a hold, cancels every refresh still in
//     flight (an aborted fetch never delivers its Set-Cookie), and
//     waits for the admitted set to settle, bounded by
//     SIGN_OUT_REFRESH_DEADLINE_MS so a wedged request can never
//     block sign-out indefinitely;
//   - endSignOut() releases the hold, so a failed sign-out (for
//     example a refused sign-out-everywhere, which throws and keeps
//     the session) restores refresh eligibility exactly as before.
// The cookie jar is shared by every tab of the browser, so the
// holds are broadcast: a sign-out in one tab closes admission and
// cancels in-flight refreshes in the others too, or a held refresh
// in a background tab could rewrite the shared session after the
// first tab cleared it. Remote holds expire on their own
// (REMOTE_HOLD_MS) in case the signing-out tab dies mid-operation.
// Independent devices are untouched: they hold different sessions,
// and the all-device path keeps its own server-side revocation.
const SIGN_OUT_REFRESH_DEADLINE_MS = 5_000
const REMOTE_HOLD_MS = 30_000

const inFlightRefreshes = new Set<Promise<unknown>>()
const inFlightControllers = new Set<AbortController>()
let signOutHolds = 0
let remoteHolds = 0
let remoteHoldTimer: ReturnType<typeof setTimeout> | undefined
let channel: BroadcastChannel | null | undefined

function cancelInFlightRefreshes() {
  for (const controller of inFlightControllers) controller.abort()
}

function signOutChannel(): BroadcastChannel | null {
  if (channel !== undefined) return channel
  if (typeof BroadcastChannel === 'undefined') {
    channel = null
    return channel
  }
  channel = new BroadcastChannel('epic-stocks-sign-out')
  channel.onmessage = (event: MessageEvent) => {
    if (event.data === 'begin') {
      remoteHolds++
      signOutHolds++
      cancelInFlightRefreshes()
      clearTimeout(remoteHoldTimer)
      remoteHoldTimer = setTimeout(() => {
        signOutHolds = Math.max(0, signOutHolds - remoteHolds)
        remoteHolds = 0
      }, REMOTE_HOLD_MS)
    } else if (event.data === 'end' && remoteHolds > 0) {
      remoteHolds--
      signOutHolds = Math.max(0, signOutHolds - 1)
      if (remoteHolds === 0) clearTimeout(remoteHoldTimer)
    }
  }
  return channel
}

/** Take a sign-out hold: close refresh admission (here and, via the
 *  broadcast, in every other tab), cancel what is in flight, and
 *  wait — bounded — for the admitted refreshes to settle. Never
 *  rejects. */
export async function beginSignOut(): Promise<void> {
  signOutHolds++
  signOutChannel()?.postMessage('begin')
  cancelInFlightRefreshes()
  if (inFlightRefreshes.size === 0) return
  let deadline: ReturnType<typeof setTimeout> | undefined
  const bounded = new Promise<void>((resolve) => {
    deadline = setTimeout(resolve, SIGN_OUT_REFRESH_DEADLINE_MS)
  })
  await Promise.race([Promise.allSettled([...inFlightRefreshes]), bounded])
  clearTimeout(deadline)
}

/** Release a sign-out hold. Admission reopens only when the last
 *  overlapping owner releases. */
export function endSignOut(): void {
  signOutHolds = Math.max(0, signOutHolds - 1)
  signOutChannel()?.postMessage('end')
}

/** Sliding session refresh: re-issue the JWT cookie on app mount and when the
 *  PWA returns to the foreground. Active users effectively never expire;
 *  inactive sessions still hit the cookie max_age. Refresh failures are
 *  silent — apiFetch will redirect to /login on the next 401. */
export function useSessionRefresh() {
  const lastRefreshRef = useRef<number>(0)

  useEffect(() => {
    // Listen for other tabs' sign-outs from the start: this tab's
    // in-flight refresh must be cancellable by a sign-out it did
    // not initiate.
    signOutChannel()
    function maybeRefresh() {
      if (signOutHolds > 0) return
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
