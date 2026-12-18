/**
 * useSessionRefresh: the sliding-session hook posts /api/auth/refresh
 * on mount and on visibility returns, throttled to one call an hour,
 * only while a session hint exists and the page is visible. Failures
 * are silent by design.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'

const refresh = vi.fn(() => Promise.resolve(new Response(null, { status: 200 })))
const inits: unknown[] = []
let loggedIn = true
vi.mock('../api.ts', () => ({
  apiFetchRaw: (path: string, init?: unknown) => {
    if (path === '/api/auth/refresh') { inits.push(init); return refresh() }
    return Promise.resolve(new Response(null, { status: 200 }))
  },
  isLoggedIn: () => loggedIn,
}))

import { useSessionRefresh, pendingSessionRefresh } from '../scaffold/hooks/useSessionRefresh.ts'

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
    expect(inits).toEqual([{ method: 'POST' }])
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

  it('exposes the in-flight refresh until it settles, so sign-out can order itself after it', async () => {
    let settle!: () => void
    refresh.mockImplementationOnce(() => new Promise<Response>((resolve) => {
      settle = () => resolve(new Response(null, { status: 200 }))
    }))
    renderHook(() => useSessionRefresh())
    const pending = pendingSessionRefresh()
    expect(pending).not.toBeNull()
    settle()
    await pending
    expect(pendingSessionRefresh()).toBeNull()
  })

  it('a failed refresh is silent and does not throw', async () => {
    refresh.mockRejectedValueOnce(new Error('network down'))
    renderHook(() => useSessionRefresh())
    expect(refresh).toHaveBeenCalledTimes(1)
    // Let the rejection settle: nothing surfaces and nothing throws.
    await act(async () => { await Promise.resolve() })
  })
})
