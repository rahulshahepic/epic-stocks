import { render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
    error: '',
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
        onSnapshotChanged={() => {}} onError={setError} error={error}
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
