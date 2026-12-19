import { useEffect, useRef, useState } from 'react'
import { api } from '../../../api.ts'
import type { RotationEvent } from '../../../api.ts'

/**
 * The switches that change how the whole app behaves, and the master-key
 * rotation. The values themselves come from the page — they are part of the
 * load that gates its "Loading…" screen — but every in-flight flag and the
 * rotation's own log live here.
 */
const MAINTENANCE_ERROR = 'Failed to toggle maintenance mode'

export function DangerZone({
  maintenanceActive, setMaintenanceActive,
  epicModeActive, setEpicModeActive,
  flexiblePayoffActive, setFlexiblePayoffActive,
  onSnapshotChanged, onError, onClearError,
}: {
  maintenanceActive: boolean | null
  setMaintenanceActive: (v: boolean) => void
  epicModeActive: boolean | null
  setEpicModeActive: (v: boolean) => void
  flexiblePayoffActive: boolean | null
  setFlexiblePayoffActive: (v: boolean) => void
  onSnapshotChanged: (exists: boolean) => void
  onError: (message: string) => void
  /** Clear the page error only if it is still exactly `message` at
   *  the moment the clear is applied. The parent implements this as a
   *  functional state update, so the comparison reads the LATEST
   *  error: a different failure reported by another section while
   *  this request was in flight is never erased by its success. */
  onClearError: (message: string) => void
}) {
  const [maintenanceLoading, setMaintenanceLoading] = useState(false)
  const [maintenanceConfirm, setMaintenanceConfirm] = useState(false)
  const enableButtonRef = useRef<HTMLButtonElement>(null)
  const cancelEnableRef = useRef<HTMLButtonElement>(null)
  const confirmEnableRef = useRef<HTMLButtonElement>(null)
  const rotationToggleRef = useRef<HTMLButtonElement>(null)
  const rotateStartRef = useRef<HTMLButtonElement>(null)
  const cancelRotateRef = useRef<HTMLButtonElement>(null)
  const tryAgainRef = useRef<HTMLButtonElement>(null)

  // Focus is only ever restored when it would otherwise be lost:
  // nothing focused, the page body, or a disabled control. Focus the
  // admin deliberately placed on an enabled control is never stolen.
  const focusWasLost = () => {
    const active = document.activeElement
    return active === null || active === document.body
      || (active instanceof HTMLElement && active.hasAttribute('disabled'))
  }

  // The page refreshes the authoritative state (category changes,
  // rotation). If maintenance turns on while the confirmation is open,
  // the prompt is obsolete: retire it, so the toggle returns as the
  // enabled Disable action instead of staying disabled behind a
  // prompt that is no longer rendered.
  useEffect(() => {
    if (maintenanceActive) setMaintenanceConfirm(false)
  }, [maintenanceActive])

  // Enabling maintenance takes the whole site's financial data offline,
  // so it confirms first (disabling stays one click: it is the recovery
  // path). While the prompt is open the opener is disabled, so no
  // repeated activation of it — pointer or keyboard — can reach the
  // enable call; Confirm enable is the only path. Focus enters the
  // prompt on its safe action (Cancel), never on the destructive one.
  // Focus is restored after a close or a settle ONLY when it would
  // otherwise be lost (focusWasLost): while a request runs, the admin
  // may deliberately tab to another control, and that placement is
  // never stolen back. One effect owns every transition so the rules
  // cannot fight each other.
  const focusTrackRef = useRef({ confirm: false, loading: false })
  useEffect(() => {
    const prev = focusTrackRef.current
    focusTrackRef.current = { confirm: maintenanceConfirm, loading: maintenanceLoading }
    if (maintenanceConfirm && !prev.confirm) {
      // The prompt just opened: focus its safe action.
      cancelEnableRef.current?.focus()
    } else if (prev.loading && !maintenanceLoading) {
      // A request just settled: hand focus back only if it was lost
      // with the disabled controls — to Confirm enable when a failed
      // enable left the prompt open, otherwise to the toggle.
      if (focusWasLost()) {
        if (maintenanceConfirm) confirmEnableRef.current?.focus()
        else enableButtonRef.current?.focus()
      }
    } else if (!maintenanceConfirm && prev.confirm && !maintenanceLoading) {
      // The prompt closed without a request (Cancel, or the
      // authoritative-state reconciliation): return focus to the
      // toggle when the prompt's removal dropped it.
      if (focusWasLost()) enableButtonRef.current?.focus()
    }
  }, [maintenanceConfirm, maintenanceLoading])


  /** The opener: opens the confirmation, or disables when on. */
  function handleToggleClick() {
    if (maintenanceActive) {
      void setMaintenance(false)
    } else if (!maintenanceConfirm) {
      setMaintenanceConfirm(true)
    }
  }

  async function setMaintenance(next: boolean) {
    setMaintenanceLoading(true)
    try {
      const res = await api.adminSetMaintenance(next)
      setMaintenanceConfirm(false)
      setMaintenanceActive(res.active)
      // A successful attempt clears this attempt's failure from the
      // page alert — atomically, against the latest page state, so a
      // different failure reported while this request was in flight
      // (another toggle, another section) is never erased by it.
      onClearError(MAINTENANCE_ERROR)
    } catch {
      onError(MAINTENANCE_ERROR)
    } finally {
      setMaintenanceLoading(false)
    }
  }
  const [epicModeLoading, setEpicModeLoading] = useState(false)
  const [flexiblePayoffLoading, setFlexiblePayoffLoading] = useState(false)
  const [rotationOpen, setRotationOpen] = useState(false)
  const [rotationConfirm, setRotationConfirm] = useState(false)
  const [rotationRunning, setRotationRunning] = useState(false)
  const [rotationLog, setRotationLog] = useState<RotationEvent[]>([])

  // Rotation gets the same focus discipline as maintenance, adapted to
  // its shape: the confirmation is inline (Are you sure? / Yes, Rotate /
  // Cancel) rather than a swap of the toggle. Focus enters the prompt
  // on its safe action (Cancel), never on the destructive Yes. When
  // the prompt closes without a run (Cancel, or Hide resetting it),
  // focus returns to the Rotate Master Key opener when it would
  // otherwise be lost. When a run settles, focus goes to the state the
  // run landed in: Try Again after a failure, the section toggle after
  // success (no action remains in the section), the opener if the
  // stream ended without a terminal step. A placement the admin
  // deliberately made on an enabled control is never stolen
  // (focusWasLost), and one effect owns every transition.
  const rotationFocusTrackRef = useRef({ confirm: false, running: false, logLength: 0 })
  useEffect(() => {
    const prev = rotationFocusTrackRef.current
    rotationFocusTrackRef.current = { confirm: rotationConfirm, running: rotationRunning, logLength: rotationLog.length }
    if (rotationConfirm && !prev.confirm) {
      cancelRotateRef.current?.focus()
    } else if (prev.running && !rotationRunning) {
      if (focusWasLost()) {
        const lastStep = rotationLog[rotationLog.length - 1]?.step
        if (lastStep === 'error') tryAgainRef.current?.focus()
        else if (lastStep === 'done') rotationToggleRef.current?.focus()
        else rotateStartRef.current?.focus()
      }
    } else if (!rotationConfirm && prev.confirm && !rotationRunning) {
      if (focusWasLost()) rotateStartRef.current?.focus()
    } else if (prev.logLength > 0 && rotationLog.length === 0 && !rotationRunning && !rotationConfirm) {
      // Try Again clears the log and unmounts itself: hand focus to
      // the opener it resets to when the click dropped it. (A run
      // starting also clears the log, but it flips running in the
      // same batch, so this branch never fires for it.)
      if (focusWasLost()) rotateStartRef.current?.focus()
    }
  }, [rotationConfirm, rotationRunning, rotationLog])
  const rotationLogRef = useRef<HTMLDivElement>(null)

  return (
    <section className="rounded-lg border border-red-200 bg-cs-surface p-4 dark:border-red-900/60 ">
      <h3 className="text-sm font-semibold text-red-700 dark:text-red-400">⚠ Danger Zone</h3>

      {/* Maintenance Mode Toggle */}
      <div className="mt-4">
        <div className="flex items-center justify-between">
          <div>
            <p className="text-xs font-medium text-cs-text">Maintenance Mode</p>
            <p className="text-xs text-cs-muted">
              Financial data becomes unavailable; auth and admin remain accessible.
            </p>
          </div>
          <button
            ref={enableButtonRef}
            disabled={maintenanceActive === null || maintenanceLoading || maintenanceConfirm}
            onClick={handleToggleClick}
            className={`ml-4 shrink-0 rounded-md px-3 py-1.5 text-xs font-semibold text-white transition-colors disabled:opacity-50 ${
              maintenanceActive
                ? 'bg-green-700 hover:bg-green-800'
                : 'bg-red-600 hover:bg-red-700'
            }`}
          >
            {maintenanceLoading
              ? '…'
              : maintenanceActive === null
                ? 'Loading'
                : maintenanceActive
                  ? 'Disable Maintenance'
                  : 'Enable Maintenance'}
          </button>
        </div>
        <p role="status" className={`mt-1.5 text-xs ${maintenanceActive ? 'text-amber-800 dark:text-amber-300' : 'text-cs-muted'}`}>
          {maintenanceActive === null
            ? 'Checking maintenance status…'
            : maintenanceActive
              ? 'Site is currently in maintenance mode. Users see a 503 page.'
              : 'Maintenance mode is off. The site is serving normally.'}
        </p>
        {maintenanceConfirm && !maintenanceActive && (
          <div role="alert" className="mt-3 rounded-md border border-cs-border p-3">
            <p className="text-xs text-cs-text">
              Enable maintenance mode? Financial data becomes unavailable for
              everyone until you turn it off. Sign-in and admin stay accessible.
            </p>
            <button ref={confirmEnableRef} disabled={maintenanceLoading}
              onClick={() => void setMaintenance(true)}
              className="mt-2 min-h-11 px-3 text-xs font-semibold text-red-700 underline disabled:opacity-50 dark:text-red-300">
              Confirm enable
            </button>
            <button ref={cancelEnableRef} disabled={maintenanceLoading} onClick={() => setMaintenanceConfirm(false)}
              className="mt-2 min-h-11 px-3 text-xs underline disabled:opacity-50">
              Cancel
            </button>
          </div>
        )}
      </div>

      <hr className="my-4 border-red-100 dark:border-red-900/40" />

      {/* Epic Mode Toggle */}
      <div className="mt-4">
        <div className="flex items-center justify-between">
          <div>
            <p className="text-xs font-medium text-cs-text">Epic Mode</p>
            <p className="text-xs text-cs-muted">
              Users can view their data but cannot add or edit grants, prices, or loans.
            </p>
          </div>
          <button
            disabled={epicModeActive === null || epicModeLoading}
            onClick={async () => {
              setEpicModeLoading(true)
              try {
                const res = await api.adminSetEpicMode(!epicModeActive)
                setEpicModeActive(res.active)
              } catch {
                onError('Failed to toggle Epic Mode')
              } finally {
                setEpicModeLoading(false)
              }
            }}
            className={`ml-4 shrink-0 rounded-md px-3 py-1.5 text-xs font-semibold text-white transition-colors disabled:opacity-50 ${
              epicModeActive
                ? 'bg-green-700 hover:bg-green-800'
                : 'bg-cs-brand hover:bg-cs-brand-hover'
            }`}
          >
            {epicModeLoading
              ? '…'
              : epicModeActive === null
                ? 'Loading'
                : epicModeActive
                  ? 'Disable Epic Mode'
                  : 'Enable Epic Mode'}
          </button>
        </div>
        {epicModeActive && (
          <p className="mt-1.5 text-xs text-cs-brand">
            Epic Mode is active. Grant/price/loan writes are blocked for all users.
          </p>
        )}
      </div>

      <hr className="my-4 border-red-100 dark:border-red-900/40" />

      {/* Flexible Loan Payoff Methods */}
      <div className="mt-4">
        <div className="flex items-center justify-between">
          <div>
            <p className="text-xs font-medium text-cs-text">Flexible Loan Payoff Methods</p>
            <p className="text-xs text-cs-muted">
              When enabled, users with sufficient stock coverage can choose Epic LIFO, LIFO, FIFO, or manual lot
              selection for payoff sales instead of the default same-tranche method.
            </p>
          </div>
          <button
            disabled={flexiblePayoffActive === null || flexiblePayoffLoading}
            onClick={async () => {
              setFlexiblePayoffLoading(true)
              try {
                const res = await api.adminSetFlexiblePayoff(!flexiblePayoffActive)
                setFlexiblePayoffActive(res.active)
              } catch {
                onError('Failed to toggle flexible payoff')
              } finally {
                setFlexiblePayoffLoading(false)
              }
            }}
            className={`ml-4 shrink-0 rounded-md px-3 py-1.5 text-xs font-semibold text-white transition-colors disabled:opacity-50 ${
              flexiblePayoffActive
                ? 'bg-green-700 hover:bg-green-800'
                : 'bg-cs-brand hover:bg-cs-brand-hover'
            }`}
          >
            {flexiblePayoffLoading
              ? '…'
              : flexiblePayoffActive === null
                ? 'Loading'
                : flexiblePayoffActive
                  ? 'Disable'
                  : 'Enable'}
          </button>
        </div>
      </div>

      <hr className="my-4 border-red-100 dark:border-red-900/40" />

      {/* Encryption Key Rotation */}
      <div>
        <button
          ref={rotationToggleRef}
          onClick={() => { setRotationOpen(o => !o); setRotationConfirm(false) }}
          className="text-xs font-medium text-red-700 underline-offset-2 hover:underline dark:text-red-400"
        >
          {rotationOpen ? 'Hide' : 'Rotate Encryption Master Key'}
        </button>

        {rotationOpen && (
          <div className="mt-3 space-y-3">
            <p className="text-xs text-cs-text-2">
              Generates a new master key, re-wraps all user encryption keys, and saves
              the new key to disk. Triggers a brief maintenance window automatically.
              No deploy needed — the new key is live immediately.
            </p>

            {rotationLog.length > 0 && (
              <div
                ref={rotationLogRef}
                className="max-h-48 overflow-y-auto rounded-md border border-cs-border bg-cs-raised p-2 text-xs font-mono "
              >
                {rotationLog.map((e, i) => (
                  <div
                    key={i}
                    className={
                      e.step === 'error'
                        ? 'text-red-700 dark:text-red-300'
                        : e.step === 'rollback'
                          ? 'text-amber-700 dark:text-amber-300'
                          : e.step === 'done'
                            ? 'text-green-800 dark:text-green-300 font-semibold'
                            : 'text-cs-text-2'
                    }
                  >
                    {e.step === 'done' || e.step === 'persist' || e.step === 'smoke'
                      ? '✓ '
                      : e.step === 'error'
                        ? '✗ '
                        : e.step === 'rollback'
                          ? '↩ '
                          : '› '}
                    {e.msg}
                  </div>
                ))}
              </div>
            )}

            {(() => {
              const lastStep = rotationLog[rotationLog.length - 1]?.step
              if (lastStep === 'done') {
                return (
                  <p role="status" className="text-xs font-medium text-green-700 dark:text-green-300">
                    Rotation complete. New key is live — no deploy needed.
                  </p>
                )
              }
              if (lastStep === 'error') {
                return (
                  <div className="space-y-2">
                    <p role="status" className="text-xs text-red-700 dark:text-red-300">
                      Rotation failed — all changes were rolled back, no data was modified.
                    </p>
                    <button
                      ref={tryAgainRef}
                      onClick={() => { setRotationLog([]); setRotationConfirm(false) }}
                      className="rounded-md border border-red-300 px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 dark:border-red-700 dark:text-red-400 dark:hover:bg-red-900/20"
                    >
                      Try Again
                    </button>
                  </div>
                )
              }
              if (rotationRunning) return null
              if (!rotationConfirm) {
                return (
                  <button
                    ref={rotateStartRef}
                    onClick={() => setRotationConfirm(true)}
                    className="rounded-md bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-700"
                  >
                    Rotate Master Key
                  </button>
                )
              }
              return (
                <div className="flex items-center gap-2">
                  <span className="text-xs text-cs-text-2">Are you sure?</span>
                  <button
                    onClick={async () => {
                      setRotationConfirm(false)
                      setRotationRunning(true)
                      setRotationLog([])
                      try {
                        await api.adminRotateKey(event => {
                          setRotationLog(prev => {
                            const next = [...prev, event]
                            setTimeout(() => {
                              rotationLogRef.current?.scrollTo({ top: 999999, behavior: 'smooth' })
                            }, 0)
                            return next
                          })
                        })
                      } catch (err) {
                        setRotationLog(prev => [
                          ...prev,
                          { step: 'error', msg: err instanceof Error ? err.message : 'Unknown error' },
                        ])
                      } finally {
                        setRotationRunning(false)
                        // Refresh maintenance + snapshot status
                        api.adminRotationStatus().then(rs => {
                          setMaintenanceActive(rs.maintenance_active)
                          onSnapshotChanged(rs.snapshot_exists)
                        }).catch(() => {})
                      }
                    }}
                    className="rounded-md bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-700"
                  >
                    Yes, Rotate
                  </button>
                  <button
                    ref={cancelRotateRef}
                    onClick={() => setRotationConfirm(false)}
                    className="text-xs text-cs-muted hover:text-cs-text-2 "
                  >
                    Cancel
                  </button>
                </div>
              )
            })()}
          </div>
        )}
      </div>
    </section>
  )
}
