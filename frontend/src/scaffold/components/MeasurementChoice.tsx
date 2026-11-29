import { useId, useState } from 'react'
import { measurementAllowed, setMeasurementAllowed } from '../onboarding.ts'

export default function MeasurementChoice({ preview = false }: { preview?: boolean }) {
  const [enabled, setEnabled] = useState(measurementAllowed)
  const details = useId()
  return <label className="mt-3 flex items-start gap-2 text-xs text-cs-text-2">
    <input type="checkbox" aria-label="Help improve setup (optional)" aria-describedby={details} checked={enabled} disabled={navigator.doNotTrack === '1'} onChange={e => {
      setMeasurementAllowed(e.target.checked)
      setEnabled(measurementAllowed())
    }} />
    <span>
      <span className="block font-semibold">Help improve setup (optional)</span>
      <span id={details} className="mt-1 block">
        Link this import’s steps for up to 24 hours so admins can see where setup gets stuck. Reports show totals and exclude your identity and financial figures. Do Not Track overrides this choice.
        {preview && ' Separate anonymous preview totals are counted either way and respect Do Not Track and Global Privacy Control.'}
      </span>
    </span>
  </label>
}
