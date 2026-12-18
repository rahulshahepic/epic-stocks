import { useState, useCallback } from 'react'
import { apiFetchRaw, isLoggedIn } from '../../api.ts'
import { platform } from '../../platform/index.ts'
import { beginSignOut, endSignOut } from './useSessionRefresh.ts'
import { resetMeCache } from './useMe.ts'
import { resetConfigCache } from './useConfig.ts'
import { resetMeasurement } from '../onboarding.ts'
import { discardTrialPreview } from '../../app/trialImport.ts'

function clearLocalSessionState() {
  resetMeCache()
  resetConfigCache()
  sessionStorage.removeItem('viewing_context')
  localStorage.removeItem('dashboard_range')
  localStorage.removeItem('dashboard_holdingsOpen')
  localStorage.removeItem('dashboard_loansOpen')
  localStorage.removeItem('dashboard_cardDate')
}

export function useAuth() {
  const [authenticated, setAuthenticated] = useState<boolean>(isLoggedIn)

  const logout = useCallback(async () => {
    // Own the refresh lifecycle first: no new refresh may start,
    // and any refresh already in flight is cancelled and settled
    // before the clearing request, so its response can never land
    // afterwards and re-issue the session cookie.
    await beginSignOut()
    try {
      // The server ends the session lineage itself; the sign-out is
      // only complete when it says so. A failed request (or a 500
      // from a failed invalidation) leaves the session live, so
      // announce nothing and keep the local state: the caller can
      // retry from the still-signed-in page.
      const response = await apiFetchRaw('/api/auth/logout', { method: 'POST' })
      if (!response.ok) throw new Error('Could not sign out')
      await completeLocalSignOut()
    } finally {
      endSignOut()
    }
  }, [])

  // The local half of signing out, shared by logout (after the
  // server confirms) and by the post-erasure path below.
  async function completeLocalSignOut() {
    await resetMeasurement()
    clearLocalSessionState()
    // A retained trial preview belongs to this account's journey;
    // signing out discards it so the next account on this tab never
    // inherits it.
    await discardTrialPreview().catch(() => {})
    await platform.auth.clearSession()
    setAuthenticated(false)
    platform.auth.onUnauthorized()
  }

  // For flows where the server-side end is already committed by
  // another call — account erasure deletes the account and its
  // sessions with it — the local cleanup must follow that committed
  // result even if a follow-up sign-out request would fail. There
  // is no server call here to refuse.
  const forceLocalSignOut = useCallback(async () => {
    await beginSignOut()
    try {
      await completeLocalSignOut()
    } finally {
      endSignOut()
    }
  }, [])

  const logoutEverywhere = useCallback(async () => {
    await beginSignOut()
    try {
      // A local sign-out is not proof that the other sessions were revoked.
      // Leave the current session intact and the confirmation retryable unless
      // the server actually acknowledges invalidating every device.
      const response = await apiFetchRaw('/api/auth/logout-everywhere', { method: 'POST' })
      if (!response.ok) throw new Error('Could not sign out all devices')
      await resetMeasurement()
      clearLocalSessionState()
      await discardTrialPreview().catch(() => {})
      await platform.auth.clearSession()
      setAuthenticated(false)
      platform.auth.onUnauthorized()
    } finally {
      // Success navigates away; failure keeps this session, and the
      // finally reopens refresh admission either way.
      endSignOut()
    }
  }, [])

  return { isAuthenticated: authenticated, logout, logoutEverywhere, forceLocalSignOut }
}
