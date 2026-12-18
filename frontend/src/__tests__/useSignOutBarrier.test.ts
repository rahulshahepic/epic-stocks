/**
 * The sign-out / refresh barrier with the REAL hooks: useSessionRefresh
 * and useAuth composed the way the app composes them, with only the
 * network and platform mocked. Sign-out must own the refresh
 * lifecycle: no new refresh is admitted while it runs, every admitted
 * refresh is cancelled or settled before the clearing request, a
 * failed refresh never blocks sign-out, and a refused
 * sign-out-everywhere restores refresh eligibility.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'

interface RefreshCall {
  signal?: AbortSignal
  resolve: (r: Response) => void
  reject: (e: unknown) => void
}
const refreshCalls: RefreshCall[] = []
const sent: string[] = []
let everywhereStatus = 200
const everywhereQueue: { resolve: (r: Response) => void }[] = []
let holdEverywhere = false
const discardQueue: { resolve: () => void }[] = []
let holdDiscard = false
const logoutQueue: { resolve: (r: Response) => void }[] = []
let holdLogout = false
let ignoreAbort = false

vi.mock('../api.ts', () => ({
  apiFetchRaw: (path: string, init?: { signal?: AbortSignal }) => {
    if (path === '/api/auth/refresh') {
      sent.push('refresh')
      return new Promise<Response>((resolve, reject) => {
        // A real fetch rejects when its signal aborts; model that,
        // or the barrier's settle-wait would hang on a promise the
        // browser would already have completed.
        if (!ignoreAbort) {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        }
        refreshCalls.push({ signal: init?.signal, resolve, reject })
      })
    }
    sent.push(path)
    if (path === '/api/auth/logout-everywhere' && holdEverywhere) {
      return new Promise<Response>((resolve) => { everywhereQueue.push({ resolve }) })
    }
    if (path === '/api/auth/logout' && holdLogout) {
      return new Promise<Response>((resolve) => { logoutQueue.push({ resolve }) })
    }
    const status = path === '/api/auth/logout-everywhere' ? everywhereStatus : 200
    return Promise.resolve(new Response(null, { status }))
  },
  isLoggedIn: () => true,
}))
vi.mock('../platform/index.ts', () => ({
  platform: { auth: { clearSession: () => Promise.resolve(), onUnauthorized: () => {} } },
}))
vi.mock('../scaffold/hooks/useMe.ts', () => ({ resetMeCache: () => {} }))
vi.mock('../scaffold/hooks/useConfig.ts', () => ({ resetConfigCache: () => {} }))
vi.mock('../scaffold/onboarding.ts', () => ({ resetMeasurement: () => Promise.resolve() }))
vi.mock('../app/trialImport.ts', () => ({
  discardTrialPreview: () => (holdDiscard
    ? new Promise<void>((resolve) => { discardQueue.push({ resolve }) })
    : Promise.resolve()),
}))

// The cross-tab broadcast is inert here: two tabs are exercised in
// the browser suite, and Node's process-global BroadcastChannel
// would otherwise leak holds between test files sharing a worker.
vi.stubGlobal('BroadcastChannel', class {
  onmessage: ((event: MessageEvent) => void) | null = null
  postMessage() {}
  close() {}
})

import { useSessionRefresh } from '../scaffold/hooks/useSessionRefresh.ts'
import { useAuth } from '../scaffold/hooks/useAuth.ts'

function useBoth() {
  useSessionRefresh()
  return useAuth()
}

function foregroundPastThrottle() {
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60_000)
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
  now.mockRestore()
}

const ok = () => new Response(null, { status: 200 })

describe('sign-out owns the refresh lifecycle (real hooks)', () => {
  beforeEach(() => {
    refreshCalls.length = 0
    sent.length = 0
    everywhereStatus = 200
    everywhereQueue.length = 0
    discardQueue.length = 0
    logoutQueue.length = 0
    holdEverywhere = false
    holdDiscard = false
    holdLogout = false
    ignoreAbort = false
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
  })
  afterEach(() => { vi.restoreAllMocks() })

  it('admits no new refresh during sign-out and cancels the in-flight one', async () => {
    const { result } = renderHook(() => useBoth())
    expect(sent).toEqual(['refresh'])
    let done!: Promise<void>
    act(() => { done = result.current.logout() })
    // In flight at sign-out start: cancelled immediately.
    expect(refreshCalls[0].signal?.aborted).toBe(true)
    // A foreground return past the throttle admits nothing new
    // while the sign-out hold is taken.
    foregroundPastThrottle()
    expect(sent).toEqual(['refresh'])
    // The cancelled refresh settles by rejection (as a real aborted
    // fetch does), and only then is the clearing request sent.
    await act(async () => { await done })
    expect(sent).toEqual(['refresh', '/api/auth/logout'])
  })

  it('cancels every admitted refresh when two mounts race', async () => {
    const first = renderHook(() => useBoth())
    const second = renderHook(() => useSessionRefresh())
    expect(refreshCalls).toHaveLength(2)
    let done!: Promise<void>
    act(() => { done = first.result.current.logout() })
    expect(refreshCalls.map(c => c.signal?.aborted)).toEqual([true, true])
    await act(async () => { await done })
    expect(sent).toContain('/api/auth/logout')
    second.unmount()
  })

  it('a failed refresh never blocks sign-out', async () => {
    const { result } = renderHook(() => useBoth())
    let done!: Promise<void>
    act(() => { done = result.current.logout() })
    refreshCalls[0].reject(new Error('network down'))
    await act(async () => { await done })
    expect(sent).toEqual(['refresh', '/api/auth/logout'])
  })

  it('a refused sign-out-everywhere restores refresh eligibility for the kept session', async () => {
    everywhereStatus = 500
    const { result } = renderHook(() => useBoth())
    refreshCalls[0].resolve(ok())
    await act(async () => { await Promise.resolve() })
    await expect(result.current.logoutEverywhere()).rejects.toThrow('Could not sign out all devices')
    foregroundPastThrottle()
    expect(sent.filter(s => s === 'refresh')).toHaveLength(2)
    refreshCalls[1].resolve(ok())
  })

  it('overlapping sign-outs: a failed all-device attempt does not reopen admission while a local sign-out is still clearing', async () => {
    holdEverywhere = true
    holdLogout = true
    const { result } = renderHook(() => useBoth())
    expect(sent).toEqual(['refresh'])
    // The all-device attempt starts (R1 is cancelled at its barrier)
    // and hangs on the server; a local sign-out starts behind it and
    // hangs on its logout response.
    let everywhereDone!: Promise<void>
    act(() => { everywhereDone = result.current.logoutEverywhere().catch(() => {}) })
    let localDone!: Promise<void>
    act(() => { localDone = result.current.logout() })
    await act(async () => { await Promise.resolve() })
    expect(refreshCalls[0].signal?.aborted).toBe(true)
    expect(sent).toEqual(['refresh', '/api/auth/logout-everywhere', '/api/auth/logout'])
    // The all-device attempt fails. Its cleanup must NOT reopen
    // admission: the local clearing is still in flight.
    everywhereQueue[0].resolve(new Response(null, { status: 500 }))
    await act(async () => { await everywhereDone })
    foregroundPastThrottle()
    expect(sent.filter(s => s === 'refresh')).toHaveLength(1)
    // The local sign-out finishes; only now may refresh resume.
    logoutQueue[0].resolve(new Response(null, { status: 200 }))
    await act(async () => { await localDone })
    expect(sent).toEqual(['refresh', '/api/auth/logout-everywhere', '/api/auth/logout'])
    foregroundPastThrottle()
    expect(sent.filter(s => s === 'refresh')).toHaveLength(2)
    refreshCalls[1].resolve(ok())
  })

  it('a refresh that never settles cannot block sign-out past the deadline', async () => {
    ignoreAbort = true
    vi.useFakeTimers()
    try {
      const { result } = renderHook(() => useBoth())
      expect(sent).toEqual(['refresh'])
      let done!: Promise<void>
      act(() => { done = result.current.logout() })
      // The hung refresh ignores its abort; the deadline, not the
      // refresh, ends the wait.
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      await act(async () => { await done })
      expect(sent).toEqual(['refresh', '/api/auth/logout'])
    } finally {
      vi.useRealTimers()
    }
  })
})
