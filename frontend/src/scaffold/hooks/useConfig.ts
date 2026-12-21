import { useSyncExternalStore } from 'react'
import { apiFetchRaw } from '../../api.ts'

interface AppConfig {
  vapid_public_key: string
  email_notifications_available: boolean
  resend_from: string
  epic_mode: boolean
  ai_connections: boolean
  staging_demo: boolean
}

let cached: AppConfig | null = null
let inflight: Promise<AppConfig> | null = null
// Every mounted useConfig() consumer subscribes here and is notified when the
// shared fetch resolves. useSyncExternalStore re-reads `cached` after it
// subscribes, so a consumer that rendered before the fetch resolved but
// subscribed after it still picks the result up instead of staying null.
const subscribers = new Set<() => void>()

export function resetConfigCache() {
  cached = null
  inflight = null
}

function fetchConfig(): Promise<AppConfig> {
  if (inflight) return inflight
  inflight = apiFetchRaw('/api/config')
    .then(r => r.json())
    .then(data => ({
      vapid_public_key: data.vapid_public_key || '',
      email_notifications_available: !!data.email_notifications_available,
      resend_from: data.resend_from || '',
      epic_mode: !!data.epic_mode,
      ai_connections: !!data.ai_connections,
      staging_demo: !!data.staging_demo,
    }))
    .catch(() => ({ vapid_public_key: '', email_notifications_available: false, resend_from: '', epic_mode: false, ai_connections: false, staging_demo: false }))
    .then(config => {
      cached = config
      inflight = null
      subscribers.forEach(notify => notify())
      return config
    })
  return inflight
}

function subscribe(notify: () => void) {
  subscribers.add(notify)
  if (!cached) void fetchConfig()
  return () => { subscribers.delete(notify) }
}

const snapshot = () => cached

export function useConfig() {
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}
