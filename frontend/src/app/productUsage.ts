import { apiFetchRaw } from '../api.ts'
import { apiUrl } from '../config.ts'

type PublicEvent =
  | 'preview_load' | 'preview_save_clicked' | 'preview_save_failed'
  | 'demo_opened' | 'demo_explored' | 'demo_import_clicked'

type AccountJob =
  | 'position' | 'vesting' | 'loans' | 'exit_or_sale'
  | 'retirement' | 'planned_expense' | 'compensation'

export function productMeasurementAllowed(): boolean {
  const browser = navigator as Navigator & { globalPrivacyControl?: boolean }
  return browser.doNotTrack !== '1' && browser.globalPrivacyControl !== true
}

export function publicUsage(event: PublicEvent): void {
  if (!productMeasurementAllowed()) return
  void fetch(apiUrl('/api/product-usage/public'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event }),
    credentials: 'omit',
    keepalive: true,
  }).catch(() => {})
}

export function accountUsage(job: AccountJob): void {
  if (!productMeasurementAllowed()) return
  void apiFetchRaw('/api/product-usage/account', {
    method: 'POST',
    body: JSON.stringify({ job }),
    keepalive: true,
  }).catch(() => {})
}
