/**
 * useAuth sign-out ordering: a session refresh still in flight must
 * settle before the logout request is sent. The refresh response
 * re-issues the session cookie whenever it lands; a logout that
 * completes first can be undone by that late response, leaving the
 * browser signed in after the user signed out.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'

const calls: string[] = []
let pending: Promise<void> | null = null

vi.mock('../api.ts', () => ({
  apiFetchRaw: (path: string) => {
    calls.push(path)
    return Promise.resolve(new Response(null, { status: 200 }))
  },
  isLoggedIn: () => true,
}))
vi.mock('../scaffold/hooks/useSessionRefresh.ts', () => ({
  pendingSessionRefresh: () => pending,
}))
vi.mock('../platform/index.ts', () => ({
  platform: { auth: { clearSession: () => Promise.resolve(), onUnauthorized: () => {} } },
}))
vi.mock('../scaffold/hooks/useMe.ts', () => ({ resetMeCache: () => {} }))
vi.mock('../scaffold/hooks/useConfig.ts', () => ({ resetConfigCache: () => {} }))
vi.mock('../scaffold/onboarding.ts', () => ({ resetMeasurement: () => Promise.resolve() }))
vi.mock('../app/trialImport.ts', () => ({ discardTrialPreview: () => Promise.resolve() }))

import { useAuth } from '../scaffold/hooks/useAuth.ts'

describe('useAuth logout ordering', () => {
  beforeEach(() => {
    calls.length = 0
    pending = null
  })

  it('sends the logout request only after an in-flight refresh settles', async () => {
    let settle!: () => void
    pending = new Promise<void>((resolve) => { settle = resolve })
    const { result } = renderHook(() => useAuth())
    let done!: Promise<void>
    act(() => { done = result.current.logout() })
    // Flush microtasks: everything except the pending refresh could
    // have run, and the logout request must not be among it.
    await act(async () => { await Promise.resolve() })
    expect(calls).not.toContain('/api/auth/logout')
    settle()
    await act(async () => { await done })
    expect(calls).toContain('/api/auth/logout')
  })

  it('signs out immediately when no refresh is in flight', async () => {
    const { result } = renderHook(() => useAuth())
    await act(async () => { await result.current.logout() })
    expect(calls).toContain('/api/auth/logout')
  })
})
