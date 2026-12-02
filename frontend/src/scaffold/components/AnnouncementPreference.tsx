import { useEffect, useState } from 'react'
import { api } from '../../api.ts'

export function AnnouncementPreference({ emailEnabled }: { emailEnabled: boolean }) {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    api.getAnnouncementPref().then(result => {
      if (active) setEnabled(result.enabled)
    }).catch(() => { if (active) setError('Could not load the announcement preference.') })
    return () => { active = false }
  }, [])

  return (
    <div className="mt-4 border-t border-cs-border pt-3 text-sm text-cs-text-2">
      <label className="flex min-h-11 items-center gap-2">
        <input type="checkbox" checked={emailEnabled && enabled === true} disabled={!emailEnabled || enabled === null || saving}
          onChange={async event => {
            setSaving(true)
            setError('')
            try { setEnabled((await api.setAnnouncementPref(event.target.checked)).enabled) }
            catch { setError('Could not save the announcement preference.') }
            finally { setSaving(false) }
          }} />
        System-wide notices
      </label>
      {!emailEnabled && <p className="text-xs">Turn on email notifications to receive system-wide notices.</p>}
      {error && <p role="alert" className="text-xs">{error}</p>}
    </div>
  )
}
