/**
 * useAuth sign-out ordering: sign-out takes the refresh barrier
 * (beginSignOut) before sending its request, and releases it
 * (endSignOut) afterwards — including when sign-out-everywhere
 * fails, so a kept session goes on refreshing. The barrier itself
 * is covered with the real hooks in useSignOutBarrier.test.ts.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'

const calls: string[] = []
let barrier: Promise<void> = Promise.resolve()
let everywhereStatus = 200
let logoutStatus = 200

vi.mock('../api.ts', () => ({
  apiFetchRaw: (path: string) => {
    calls.push(path)
    const status = path === '/api/auth/logout-everywhere' ? everywhereStatus
      : path === '/api/auth/logout' ? logoutStatus : 200
    return Promise.resolve(new Response(null, { status }))
  },
  isLoggedIn: () => true,
}))
vi.mock('../scaffold/hooks/useSessionRefresh.ts', () => ({
  beginSignOut: () => { calls.push('beginSignOut'); return barrier },
  endSignOut: () => { calls.push('endSignOut') },
}))
vi.mock('../platform/index.ts', () => ({
  platform: { auth: { clearSession: () => Promise.resolve(), onUnauthorized: () => {} } },
}))
vi.mock('../scaffold/hooks/useMe.ts', () => ({ resetMeCache: () => {} }))
vi.mock('../scaffold/hooks/useConfig.ts', () => ({ resetConfigCache: () => {} }))
vi.mock('../scaffold/onboarding.ts', () => ({ resetMeasurement: () => Promise.resolve() }))
vi.mock('../app/trialImport.ts', () => ({ discardTrialPreview: () => Promise.resolve() }))

import { useAuth } from '../scaffold/hooks/useAuth.ts'

describe('useAuth sign-out barrier', () => {
  beforeEach(() => {
    calls.length = 0
    barrier = Promise.resolve()
    everywhereStatus = 200
    logoutStatus = 200
  })

  it('sends the logout request only after the barrier settles, then releases it', async () => {
    let settle!: () => void
    barrier = new Promise<void>((resolve) => { settle = resolve })
    const { result } = renderHook(() => useAuth())
    let done!: Promise<void>
    act(() => { done = result.current.logout() })
    await act(async () => { await Promise.resolve() })
    expect(calls).toEqual(['beginSignOut'])
    settle()
    await act(async () => { await done })
    expect(calls.indexOf('/api/auth/logout')).toBeGreaterThan(calls.indexOf('beginSignOut'))
    expect(calls[calls.length - 1]).toBe('endSignOut')
  })

  it('a refused local sign-out keeps the session and can be retried', async () => {
    logoutStatus = 500
    const { result } = renderHook(() => useAuth())
    await expect(result.current.logout()).rejects.toThrow('Could not sign out')
    expect(result.current.isAuthenticated).toBe(true)
    expect(calls).toEqual(['beginSignOut', '/api/auth/logout', 'endSignOut'])
    logoutStatus = 200
    await act(async () => { await result.current.logout() })
    expect(calls).toEqual([
      'beginSignOut', '/api/auth/logout', 'endSignOut',
      'beginSignOut', '/api/auth/logout', 'endSignOut',
    ])
  })

  it('forceLocalSignOut cleans up locally with no server call', async () => {
    const { result } = renderHook(() => useAuth())
    await act(async () => { await result.current.forceLocalSignOut() })
    expect(result.current.isAuthenticated).toBe(false)
    expect(calls).toEqual(['beginSignOut', 'endSignOut'])
  })

  it('releases the barrier when sign-out-everywhere is refused, so the kept session can refresh again', async () => {
    everywhereStatus = 500
    const { result } = renderHook(() => useAuth())
    await expect(result.current.logoutEverywhere()).rejects.toThrow('Could not sign out all devices')
    expect(calls).toEqual(['beginSignOut', '/api/auth/logout-everywhere', 'endSignOut'])
  })
})
