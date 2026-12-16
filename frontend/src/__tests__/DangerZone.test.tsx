import { render, screen, waitFor } from '@testing-library/react'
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
    expect(screen.getByRole('button', { name: 'Confirm enable' })).toHaveFocus()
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
