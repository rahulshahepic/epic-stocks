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

vi.mock('../api.ts', () => ({
  apiFetchRaw: (path: string, init?: { signal?: AbortSignal }) => {
    if (path === '/api/auth/refresh') {
      sent.push('refresh')
      return new Promise<Response>((resolve, reject) => {
        refreshCalls.push({ signal: init?.signal, resolve, reject })
      })
    }
    sent.push(path)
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
vi.mock('../app/trialImport.ts', () => ({ discardTrialPreview: () => Promise.resolve() }))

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
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
  })
  afterEach(() => { vi.restoreAllMocks() })

  it('admits no new refresh during sign-out, cancels the in-flight one, and clears only after it settles', async () => {
    const { result } = renderHook(() => useBoth())
    expect(sent).toEqual(['refresh'])
    let done!: Promise<void>
    act(() => { done = result.current.logout() })
    // In flight at sign-out start: cancelled immediately.
    expect(refreshCalls[0].signal?.aborted).toBe(true)
    // A foreground return past the throttle admits nothing new.
    foregroundPastThrottle()
    expect(sent).toEqual(['refresh'])
    // The clearing request waits for the admitted refresh to settle.
    await act(async () => { await Promise.resolve() })
    expect(sent).toEqual(['refresh'])
    refreshCalls[0].resolve(ok())
    await act(async () => { await done })
    expect(sent).toEqual(['refresh', '/api/auth/logout'])
  })

  it('waits for every admitted refresh when two mounts race', async () => {
    const first = renderHook(() => useBoth())
    const second = renderHook(() => useSessionRefresh())
    expect(refreshCalls).toHaveLength(2)
    let done!: Promise<void>
    act(() => { done = first.result.current.logout() })
    expect(refreshCalls.map(c => c.signal?.aborted)).toEqual([true, true])
    refreshCalls[0].resolve(ok())
    await act(async () => { await Promise.resolve() })
    expect(sent).not.toContain('/api/auth/logout')
    refreshCalls[1].resolve(ok())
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

  it('a refresh that never settles cannot block sign-out past the deadline', async () => {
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
