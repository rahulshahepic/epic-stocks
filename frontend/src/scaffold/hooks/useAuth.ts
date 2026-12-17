import { useState, useCallback } from 'react'
import { apiFetchRaw, isLoggedIn } from '../../api.ts'
import { platform } from '../../platform/index.ts'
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
    await resetMeasurement()
    clearLocalSessionState()
    // A retained trial preview belongs to this account's journey;
    // signing out discards it so the next account on this tab never
    // inherits it.
    await discardTrialPreview().catch(() => {})
    await apiFetchRaw('/api/auth/logout', { method: 'POST' }).catch(() => {})
    await platform.auth.clearSession()
    setAuthenticated(false)
    platform.auth.onUnauthorized()
  }, [])

  const logoutEverywhere = useCallback(async () => {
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
  }, [])

  return { isAuthenticated: authenticated, logout, logoutEverywhere }
}
