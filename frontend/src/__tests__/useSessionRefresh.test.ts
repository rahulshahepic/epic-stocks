/**
 * useSessionRefresh: the sliding-session hook posts /api/auth/refresh
 * on mount and on visibility returns, throttled to one call an hour,
 * only while a session hint exists and the page is visible. Failures
 * are silent by design.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'

const refresh = vi.fn(() => Promise.resolve(new Response(null, { status: 200 })))
const inits: { method?: string, signal?: AbortSignal }[] = []
let loggedIn = true
vi.mock('../api.ts', () => ({
  apiFetchRaw: (path: string, init?: { method?: string, signal?: AbortSignal }) => {
    if (path === '/api/auth/refresh') { inits.push(init ?? {}); return refresh() }
    return Promise.resolve(new Response(null, { status: 200 }))
  },
  isLoggedIn: () => loggedIn,
}))

// Inert cross-tab channel for the unit environment (see
// useSignOutBarrier.test.ts); two-tab behavior is browser-tested.
vi.stubGlobal('BroadcastChannel', class {
  onmessage: ((event: MessageEvent) => void) | null = null
  postMessage() {}
  close() {}
})

import { useSessionRefresh, beginSignOut, endSignOut } from '../scaffold/hooks/useSessionRefresh.ts'

function setVisibility(state: string) {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true })
}

describe('useSessionRefresh', () => {
  beforeEach(() => {
    refresh.mockClear()
    inits.length = 0
    loggedIn = true
    setVisibility('visible')
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('refreshes once on mount for a signed-in, visible page', () => {
    renderHook(() => useSessionRefresh())
    expect(refresh).toHaveBeenCalledTimes(1)
    // The refresh is a POST: a GET would be a different, state-free
    // request and must never satisfy this hook's contract.
    expect(inits.map(i => i.method)).toEqual(['POST'])
  })

  it('throttles visibility returns within the hour, then refreshes after it', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000_000_000)
    renderHook(() => useSessionRefresh())
    expect(refresh).toHaveBeenCalledTimes(1)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(refresh).toHaveBeenCalledTimes(1)
    now.mockReturnValue(1_000_000_000_000 + 61 * 60_000)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('does not refresh when signed out or hidden', () => {
    loggedIn = false
    const first = renderHook(() => useSessionRefresh())
    expect(refresh).not.toHaveBeenCalled()
    first.unmount()
    loggedIn = true
    setVisibility('hidden')
    renderHook(() => useSessionRefresh())
    expect(refresh).not.toHaveBeenCalled()
    // Becoming visible fires it.
    setVisibility('visible')
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('posts with an abort signal, so sign-out can cancel it', () => {
    renderHook(() => useSessionRefresh())
    expect(inits).toHaveLength(1)
    expect(inits[0].method).toBe('POST')
    expect(inits[0].signal).toBeInstanceOf(AbortSignal)
  })

  it('beginSignOut cancels the in-flight refresh and closes admission until endSignOut', async () => {
    let settle!: () => void
    refresh.mockImplementationOnce(() => new Promise<Response>((resolve) => {
      settle = () => resolve(new Response(null, { status: 200 }))
    }))
    renderHook(() => useSessionRefresh())
    expect(refresh).toHaveBeenCalledTimes(1)
    const barrier = beginSignOut()
    // The in-flight refresh is cancelled, not merely awaited.
    expect(inits[0].signal?.aborted).toBe(true)
    // Admission is closed: even past the throttle, a visibility
    // return starts nothing while sign-out owns the lifecycle.
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60_000)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(refresh).toHaveBeenCalledTimes(1)
    now.mockRestore()
    settle()
    await barrier
    endSignOut()
    // Admission restored: still past the throttle, a visibility
    // return refreshes again.
    const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60_000)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(refresh).toHaveBeenCalledTimes(2)
    later.mockRestore()
  })

  it('a failed refresh is silent and does not throw', async () => {
    refresh.mockRejectedValueOnce(new Error('network down'))
    renderHook(() => useSessionRefresh())
    expect(refresh).toHaveBeenCalledTimes(1)
    // Let the rejection settle: nothing surfaces and nothing throws.
    await act(async () => { await Promise.resolve() })
  })
})
