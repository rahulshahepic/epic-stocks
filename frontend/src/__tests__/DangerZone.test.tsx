import { render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api.ts'
import { DangerZone } from '../scaffold/pages/admin/DangerZone.tsx'

afterEach(() => vi.restoreAllMocks())

function renderZone(maintenanceActive: boolean | null = false) {
  const props = {
    maintenanceActive,
    setMaintenanceActive: vi.fn(),
    epicModeActive: false,
    setEpicModeActive: vi.fn(),
    flexiblePayoffActive: false,
    setFlexiblePayoffActive: vi.fn(),
    onSnapshotChanged: vi.fn(),
    onError: vi.fn(),
    onClearError: vi.fn(),
  }
  render(<DangerZone {...props} />)
  return props
}

describe('DangerZone maintenance confirmation', () => {
  it('enabling asks first: opening and cancelling the prompt call nothing', async () => {
    const setMaintenance = vi.spyOn(api, 'adminSetMaintenance')
    const props = renderZone(false)
    const toggle = screen.getByRole('button', { name: 'Enable Maintenance' })
    await userEvent.click(toggle)
    expect(await screen.findByRole('alert')).toHaveTextContent('Enable maintenance mode?')
    expect(setMaintenance).not.toHaveBeenCalled()
    expect(props.setMaintenanceActive).not.toHaveBeenCalled()
    // Focus enters on the safe action, never on Confirm enable.
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(setMaintenance).not.toHaveBeenCalled()
    expect(toggle).toHaveFocus()
  })

  it('confirming enables once and lands the response state', async () => {
    const setMaintenance = vi.spyOn(api, 'adminSetMaintenance').mockResolvedValue({ active: true })
    const props = renderZone(false)
    await userEvent.click(screen.getByRole('button', { name: 'Enable Maintenance' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm enable' }))
    await waitFor(() => expect(props.setMaintenanceActive).toHaveBeenCalledWith(true))
    expect(setMaintenance).toHaveBeenCalledTimes(1)
    expect(setMaintenance).toHaveBeenCalledWith(true)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('a failed enable keeps the prompt open for a retry and reports the failure', async () => {
    vi.spyOn(api, 'adminSetMaintenance').mockRejectedValue(new Error('boom'))
    const props = renderZone(false)
    await userEvent.click(screen.getByRole('button', { name: 'Enable Maintenance' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm enable' }))
    await waitFor(() => expect(props.onError).toHaveBeenCalledWith('Failed to toggle maintenance mode'))
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(props.setMaintenanceActive).not.toHaveBeenCalled()
  })

  it('repeated activation of the opener can never enable: the prompt open disables it', async () => {
    const setMaintenance = vi.spyOn(api, 'adminSetMaintenance')
    renderZone(false)
    const toggle = screen.getByRole('button', { name: 'Enable Maintenance' })
    await userEvent.click(toggle)
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(toggle).toBeDisabled()
    // A second pointer activation lands nowhere: the button is
    // disabled, so user-event cannot click it, and no call is made.
    await userEvent.click(toggle).catch(() => {})
    expect(setMaintenance).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toBeInTheDocument()
  })

  it('holding Enter on the opener opens the prompt and enables nothing', async () => {
    const setMaintenance = vi.spyOn(api, 'adminSetMaintenance')
    renderZone(false)
    const toggle = screen.getByRole('button', { name: 'Enable Maintenance' })
    toggle.focus()
    // The first Enter opens the prompt and focus moves to Cancel, so
    // the repeats land on the safe action and simply close it again.
    await userEvent.keyboard('{Enter>2/}')
    expect(setMaintenance).not.toHaveBeenCalled()
  })

  it('a failed enable returns focus to Confirm enable once the request settles', async () => {
    vi.spyOn(api, 'adminSetMaintenance').mockRejectedValue(new Error('boom'))
    const props = renderZone(false)
    await userEvent.click(screen.getByRole('button', { name: 'Enable Maintenance' }))
    const confirm = await screen.findByRole('button', { name: 'Confirm enable' })
    await userEvent.click(confirm)
    await waitFor(() => expect(props.onError).toHaveBeenCalledWith('Failed to toggle maintenance mode'))
    // The buttons disable while the request runs, which drops focus to
    // the body; the settled failure hands it back to the control the
    // admin just used, inside the still-open prompt.
    await waitFor(() => expect(confirm).toHaveFocus())
  })

  it('disabling restores focus to the toggle once the request settles', async () => {
    vi.spyOn(api, 'adminSetMaintenance').mockResolvedValue({ active: false })
    const props = renderZone(true)
    const toggle = screen.getByRole('button', { name: 'Disable Maintenance' })
    await userEvent.click(toggle)
    await waitFor(() => expect(props.setMaintenanceActive).toHaveBeenCalledWith(false))
    await waitFor(() => expect(toggle).toHaveFocus())
  })

  it('disabling stays one click, with no prompt', async () => {
    const setMaintenance = vi.spyOn(api, 'adminSetMaintenance').mockResolvedValue({ active: false })
    const props = renderZone(true)
    await userEvent.click(screen.getByRole('button', { name: 'Disable Maintenance' }))
    await waitFor(() => expect(props.setMaintenanceActive).toHaveBeenCalledWith(false))
    expect(setMaintenance).toHaveBeenCalledWith(false)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('a failed disable reports the failure', async () => {
    vi.spyOn(api, 'adminSetMaintenance').mockRejectedValue(new Error('boom'))
    const props = renderZone(true)
    await userEvent.click(screen.getByRole('button', { name: 'Disable Maintenance' }))
    await waitFor(() => expect(props.onError).toHaveBeenCalledWith('Failed to toggle maintenance mode'))
    expect(props.setMaintenanceActive).not.toHaveBeenCalled()
  })
})

/** Admin's side of the contract: owns the state and the page alert. */
function StatefulZone({ startActive = false }: { startActive?: boolean }) {
  const [active, setActive] = useState<boolean | null>(startActive)
  const [error, setError] = useState('')
  return (
    <>
      {error && <p role="alert">{error}</p>}
      <button type="button" onClick={() => setActive(true)}>Simulate refresh: now active</button>
      <button type="button" onClick={() => setError('An unrelated failure')}>Simulate unrelated error</button>
      <DangerZone
        maintenanceActive={active} setMaintenanceActive={setActive}
        epicModeActive={false} setEpicModeActive={() => {}}
        flexiblePayoffActive={false} setFlexiblePayoffActive={() => {}}
        onSnapshotChanged={() => {}} onError={setError}
        onClearError={(message: string) => setError(prev => (prev === message ? '' : prev))}
      />
    </>
  )
}

describe('DangerZone against the page contract', () => {
  it('a refresh that turns maintenance on retires the open prompt and leaves Disable working in one click', async () => {
    const setMaintenance = vi.spyOn(api, 'adminSetMaintenance').mockResolvedValue({ active: false })
    render(<StatefulZone />)
    await userEvent.click(screen.getByRole('button', { name: 'Enable Maintenance' }))
    expect(await screen.findByText(/Enable maintenance mode\?/)).toBeInTheDocument()
    // The authoritative state refreshes (a category change, a rotation)
    // while the prompt is open.
    await userEvent.click(screen.getByRole('button', { name: 'Simulate refresh: now active' }))
    expect(screen.queryByText(/Enable maintenance mode\?/)).not.toBeInTheDocument()
    const disable = screen.getByRole('button', { name: 'Disable Maintenance' })
    expect(disable).toBeEnabled()
    await userEvent.click(disable)
    await waitFor(() => expect(setMaintenance).toHaveBeenCalledWith(false))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Enable Maintenance' })).toBeInTheDocument())
    expect(screen.getByRole('status')).toHaveTextContent('Maintenance mode is off.')
  })

  it('a successful retry clears the failure alert and the live status reports the outcome', async () => {
    const setMaintenance = vi.spyOn(api, 'adminSetMaintenance')
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue({ active: true })
    render(<StatefulZone />)
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('Maintenance mode is off.')
    await userEvent.click(screen.getByRole('button', { name: 'Enable Maintenance' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm enable' }))
    // The page-level alert (the prompt is also an alert; select by text).
    expect(await screen.findByText('Failed to toggle maintenance mode')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Confirm enable' }))
    await waitFor(() => expect(setMaintenance).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByText('Failed to toggle maintenance mode')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Disable Maintenance' })).toBeInTheDocument()
    // The same persistent region updated its content; it was not a new
    // element inserted already populated.
    expect(screen.getByRole('status')).toBe(status)
    expect(status).toHaveTextContent('Site is currently in maintenance mode.')
  })

  it('a maintenance success does not clear an unrelated error', async () => {
    vi.spyOn(api, 'adminSetMaintenance')
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue({ active: true })
    render(<StatefulZone />)
    await userEvent.click(screen.getByRole('button', { name: 'Enable Maintenance' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm enable' }))
    expect(await screen.findByText('Failed to toggle maintenance mode')).toBeInTheDocument()
    // Another section reports its own failure before the retry lands.
    await userEvent.click(screen.getByRole('button', { name: 'Simulate unrelated error' }))
    await userEvent.click(screen.getByRole('button', { name: 'Confirm enable' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Disable Maintenance' })).toBeInTheDocument())
    expect(screen.getByText('An unrelated failure')).toBeInTheDocument()
    expect(screen.queryByText('Failed to toggle maintenance mode')).not.toBeInTheDocument()
  })
})

describe('DangerZone races and focus ownership', () => {
  function deferred<T>() {
    let resolve!: (v: T) => void, reject!: (e: unknown) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  }

  it('a success does not erase an unrelated failure reported while the retry was in flight', async () => {
    // Regression (fourth review): the clear must be evaluated against
    // the page error as it stands when the request RESOLVES, not the
    // value captured when the retry was clicked.
    const attempt = deferred<{ active: boolean }>()
    vi.spyOn(api, 'adminSetMaintenance')
      .mockRejectedValueOnce(new Error('boom'))
      .mockReturnValueOnce(attempt.promise)
    render(<StatefulZone />)
    await userEvent.click(screen.getByRole('button', { name: 'Enable Maintenance' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm enable' }))
    expect(await screen.findByText('Failed to toggle maintenance mode')).toBeInTheDocument()
    // Start the retry; it stays in flight.
    await userEvent.click(screen.getByRole('button', { name: 'Confirm enable' }))
    // Another section reports its own failure mid-flight.
    await userEvent.click(screen.getByRole('button', { name: 'Simulate unrelated error' }))
    expect(screen.getByText('An unrelated failure')).toBeInTheDocument()
    attempt.resolve({ active: true })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Disable Maintenance' })).toBeInTheDocument())
    expect(screen.getByText('An unrelated failure')).toBeInTheDocument()
  })

  it('a delayed success does not steal focus the admin moved to another control', async () => {
    const attempt = deferred<{ active: boolean }>()
    vi.spyOn(api, 'adminSetMaintenance').mockReturnValueOnce(attempt.promise)
    render(<StatefulZone />)
    await userEvent.click(screen.getByRole('button', { name: 'Enable Maintenance' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm enable' }))
    // The request is in flight; the admin tabs away to the Epic Mode
    // toggle and parks there deliberately.
    const epic = screen.getByRole('button', { name: 'Enable Epic Mode' })
    for (let i = 0; i < 12 && document.activeElement !== epic; i++) await userEvent.tab()
    expect(epic).toHaveFocus()
    attempt.resolve({ active: true })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Disable Maintenance' })).toBeInTheDocument())
    expect(epic).toHaveFocus()
  })

  it('a delayed failure does not steal focus the admin moved to another control', async () => {
    const attempt = deferred<{ active: boolean }>()
    vi.spyOn(api, 'adminSetMaintenance').mockReturnValueOnce(attempt.promise)
    render(<StatefulZone />)
    await userEvent.click(screen.getByRole('button', { name: 'Enable Maintenance' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm enable' }))
    const epic = screen.getByRole('button', { name: 'Enable Epic Mode' })
    for (let i = 0; i < 12 && document.activeElement !== epic; i++) await userEvent.tab()
    expect(epic).toHaveFocus()
    attempt.reject(new Error('boom'))
    expect(await screen.findByText('Failed to toggle maintenance mode')).toBeInTheDocument()
    expect(epic).toHaveFocus()
  })
})

describe('DangerZone master-key rotation', () => {
  // jsdom has no Element.scrollTo; the component scrolls its
  // rotation log on every streamed event. Stub it the way
  // AiConnectionsDeepLink stubs scrollIntoView, or the deferred
  // scroll throws as an unhandled error after the test. The stub
  // is restored after each test so nothing leaks between files.
  const originalScrollTo = Element.prototype.scrollTo
  beforeEach(() => { Element.prototype.scrollTo = vi.fn() })
  afterEach(() => { Element.prototype.scrollTo = originalScrollTo })

  function mockRotationStatus() {
    return vi.spyOn(api, 'adminRotationStatus').mockResolvedValue({
      maintenance_active: false, snapshot_exists: false,
    } as never)
  }

  it('opening rotation and cancelling the confirmation calls nothing', async () => {
    const rotate = vi.spyOn(api, 'adminRotateKey')
    mockRotationStatus()
    renderZone(false)
    await userEvent.click(screen.getByRole('button', { name: 'Rotate Encryption Master Key' }))
    await userEvent.click(screen.getByRole('button', { name: 'Rotate Master Key' }))
    expect(screen.getByText('Are you sure?')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText('Are you sure?')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Rotate Master Key' })).toBeInTheDocument()
    expect(rotate).not.toHaveBeenCalled()
  })

  it('a deferred rotation shows the running state, streams its log, then lands success', async () => {
    mockRotationStatus()
    let emit: (step: 'snapshot' | 'rotating' | 'done', msg: string) => void = () => {}
    let finish: () => void = () => {}
    const rotate = vi.spyOn(api, 'adminRotateKey').mockImplementation(
      (onEvent: (e: { step: 'snapshot' | 'rotating' | 'done'; msg: string }) => void) => {
        emit = (step, msg) => onEvent({ step, msg })
        return new Promise<void>(resolve => { finish = resolve })
      })
    const status = mockRotationStatus()
    renderZone(false)
    await userEvent.click(screen.getByRole('button', { name: 'Rotate Encryption Master Key' }))
    await userEvent.click(screen.getByRole('button', { name: 'Rotate Master Key' }))
    await userEvent.click(screen.getByRole('button', { name: 'Yes, Rotate' }))
    expect(rotate).toHaveBeenCalledTimes(1)
    // While the stream is in flight the log accumulates and neither
    // the start button nor the confirmation is offered.
    emit('snapshot', 'Snapshot written')
    expect(await screen.findByText(/Snapshot written/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Rotate Master Key' })).not.toBeInTheDocument()
    expect(screen.queryByText('Are you sure?')).not.toBeInTheDocument()
    emit('done', 'New master key is live')
    finish()
    expect(await screen.findByText('Rotation complete. New key is live — no deploy needed.')).toBeInTheDocument()
    // Settling consults the rotation status exactly once.
    await waitFor(() => expect(status).toHaveBeenCalledTimes(1))
  })

  it('an error event offers Try Again, which resets to the first step', async () => {
    mockRotationStatus()
    vi.spyOn(api, 'adminRotateKey').mockImplementation(
      async (onEvent: (e: { step: 'error'; msg: string }) => void) => {
        onEvent({ step: 'error', msg: 'A user key could not be re-wrapped' })
      })
    renderZone(false)
    await userEvent.click(screen.getByRole('button', { name: 'Rotate Encryption Master Key' }))
    await userEvent.click(screen.getByRole('button', { name: 'Rotate Master Key' }))
    await userEvent.click(screen.getByRole('button', { name: 'Yes, Rotate' }))
    expect(await screen.findByText('Rotation failed — all changes were rolled back, no data was modified.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Try Again' }))
    expect(screen.queryByText(/could not be re-wrapped/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Rotate Master Key' })).toBeInTheDocument()
  })

  it('the confirmation takes focus on its safe action and returns it to the opener on cancel', async () => {
    mockRotationStatus()
    renderZone(false)
    await userEvent.click(screen.getByRole('button', { name: 'Rotate Encryption Master Key' }))
    const opener = screen.getByRole('button', { name: 'Rotate Master Key' })
    await userEvent.click(opener)
    // Focus enters on Cancel, never on the destructive Yes.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus())
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Rotate Master Key' })).toHaveFocus())
  })

  it('a failed rotation lands focus on Try Again; a successful one lands it on the section toggle', async () => {
    mockRotationStatus()
    vi.spyOn(api, 'adminRotateKey').mockImplementation(
      async (onEvent: (e: { step: 'error'; msg: string }) => void) => {
        onEvent({ step: 'error', msg: 'A user key could not be re-wrapped' })
      })
    renderZone(false)
    await userEvent.click(screen.getByRole('button', { name: 'Rotate Encryption Master Key' }))
    await userEvent.click(screen.getByRole('button', { name: 'Rotate Master Key' }))
    await userEvent.click(screen.getByRole('button', { name: 'Yes, Rotate' }))
    const tryAgain = await screen.findByRole('button', { name: 'Try Again' })
    await waitFor(() => expect(tryAgain).toHaveFocus())
  })

  it('a successful rotation moves focus to the section toggle once the run settles', async () => {
    mockRotationStatus()
    vi.spyOn(api, 'adminRotateKey').mockImplementation(
      async (onEvent: (e: { step: 'done'; msg: string }) => void) => {
        onEvent({ step: 'done', msg: 'New master key is live' })
      })
    renderZone(false)
    const toggle = screen.getByRole('button', { name: 'Rotate Encryption Master Key' })
    await userEvent.click(toggle)
    await userEvent.click(screen.getByRole('button', { name: 'Rotate Master Key' }))
    await userEvent.click(screen.getByRole('button', { name: 'Yes, Rotate' }))
    expect(await screen.findByText('Rotation complete. New key is live — no deploy needed.')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hide' })).toHaveFocus())
  })

  it('Try Again hands focus to the opener it resets to', async () => {
    mockRotationStatus()
    vi.spyOn(api, 'adminRotateKey').mockImplementation(
      async (onEvent: (e: { step: 'error'; msg: string }) => void) => {
        onEvent({ step: 'error', msg: 'A user key could not be re-wrapped' })
      })
    renderZone(false)
    await userEvent.click(screen.getByRole('button', { name: 'Rotate Encryption Master Key' }))
    await userEvent.click(screen.getByRole('button', { name: 'Rotate Master Key' }))
    await userEvent.click(screen.getByRole('button', { name: 'Yes, Rotate' }))
    const tryAgain = await screen.findByRole('button', { name: 'Try Again' })
    await waitFor(() => expect(tryAgain).toHaveFocus())
    await userEvent.click(tryAgain)
    // The click unmounts Try Again; focus must land on the opener,
    // not drop to the page body.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Rotate Master Key' })).toHaveFocus())
  })

  it('a stream ending without a terminal step returns focus to the opener', async () => {
    mockRotationStatus()
    vi.spyOn(api, 'adminRotateKey').mockImplementation(
      async (onEvent: (e: { step: 'rotating'; msg: string }) => void) => {
        onEvent({ step: 'rotating', msg: 'Re-wrapping user keys' })
      })
    renderZone(false)
    await userEvent.click(screen.getByRole('button', { name: 'Rotate Encryption Master Key' }))
    await userEvent.click(screen.getByRole('button', { name: 'Rotate Master Key' }))
    await userEvent.click(screen.getByRole('button', { name: 'Yes, Rotate' }))
    expect(await screen.findByText(/Re-wrapping user keys/)).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Rotate Master Key' })).toHaveFocus())
  })

  it('focus the admin deliberately moved during a run is not stolen at settle', async () => {
    mockRotationStatus()
    let finish: () => void = () => {}
    vi.spyOn(api, 'adminRotateKey').mockImplementation(
      (onEvent: (e: { step: 'done'; msg: string }) => void) => new Promise<void>(resolve => {
        finish = () => { onEvent({ step: 'done', msg: 'New master key is live' }); resolve() }
      }))
    renderZone(false)
    await userEvent.click(screen.getByRole('button', { name: 'Rotate Encryption Master Key' }))
    await userEvent.click(screen.getByRole('button', { name: 'Rotate Master Key' }))
    await userEvent.click(screen.getByRole('button', { name: 'Yes, Rotate' }))
    // While the run is in flight the admin tabs to the maintenance
    // toggle and stays there; the settle must not pull focus back.
    const maintenanceToggle = screen.getByRole('button', { name: 'Enable Maintenance' })
    maintenanceToggle.focus()
    expect(maintenanceToggle).toHaveFocus()
    finish()
    expect(await screen.findByText('Rotation complete. New key is live — no deploy needed.')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hide' })).toBeInTheDocument())
    expect(maintenanceToggle).toHaveFocus()
  })

  it('Hide resets an open confirmation', async () => {
    const rotate = vi.spyOn(api, 'adminRotateKey')
    mockRotationStatus()
    renderZone(false)
    await userEvent.click(screen.getByRole('button', { name: 'Rotate Encryption Master Key' }))
    await userEvent.click(screen.getByRole('button', { name: 'Rotate Master Key' }))
    expect(screen.getByText('Are you sure?')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Hide' }))
    await userEvent.click(screen.getByRole('button', { name: 'Rotate Encryption Master Key' }))
    expect(screen.queryByText('Are you sure?')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Rotate Master Key' })).toBeInTheDocument()
    expect(rotate).not.toHaveBeenCalled()
  })
})
