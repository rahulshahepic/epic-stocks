import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { RailwaySystemHealth } from '../scaffold/pages/admin/RailwaySystemHealth.tsx'
import { api, type AdminStats, type RailwayMetrics } from '../api.ts'
import userEvent from '@testing-library/user-event'

const stats = { db_size_bytes: 1048576, hosting: 'railway' } as AdminStats
const live: RailwayMetrics = {
  state: 'available', window_hours: 72, collected_at_utc: '2026-12-27T12:00:00Z', services: [{
    id: 'web', name: 'Web', current: { cpu_cores: 0, memory_bytes: 104857600, volume_bytes: null, reporting_replicas: 2 },
    points: [{ timestamp: '2026-12-27T11:00:00Z', cpu_cores: null, memory_bytes: 104857600 }, { timestamp: '2026-12-27T11:45:00Z', cpu_cores: 0, memory_bytes: 104857600 }],
  }],
}

beforeEach(() => vi.restoreAllMocks())

describe('Railway System Health', () => {
  it('distinguishes zero from missing and reports service replica counts', async () => {
    vi.spyOn(api, 'adminRailwayMetrics').mockResolvedValue(live)
    render(<RailwaySystemHealth stats={stats} hours={72} onWindowChange={vi.fn()} />)
    expect(await screen.findByText('Web')).toBeInTheDocument()
    expect(screen.getByText('0.000', { selector: 'p' })).toBeInTheDocument()
    expect(screen.getByText('Reporting replicas: 2')).toBeInTheDocument()
    expect(screen.queryByText('Volume storage')).not.toBeInTheDocument()
    expect(screen.queryByText('CPU %')).not.toBeInTheDocument()
  })
  it('shows a short-lived device pairing code and fixed verification page for the admin', async () => {
    vi.spyOn(api, 'adminRailwayMetrics').mockResolvedValue({ ...live, state: 'unavailable', services: [],
      reason: 'authorization_required', pairing: { state: 'waiting', code: 'TEST-CODE', expires_at_utc: '2026-12-27T12:05:00Z' } })
    render(<RailwaySystemHealth stats={stats} hours={72} onWindowChange={vi.fn()} />)
    expect(await screen.findByText('Connect Railway monitoring')).toBeInTheDocument()
    expect(screen.getByText('TEST-CODE')).toBeVisible()
    expect(screen.getByRole('link', { name: /Open Railway pairing page/ })).toHaveAttribute('href', 'https://railway.com/activate')
  })
  it('does not use historical telemetry as current and lets an admin retry', async () => {
    const call = vi.spyOn(api, 'adminRailwayMetrics').mockResolvedValueOnce({ ...live, state: 'unavailable', services: [] }).mockResolvedValueOnce({ ...live, state: 'stale', reason: 'authorization_required', pairing: { state: 'waiting', code: 'TEST-CODE' } }).mockResolvedValueOnce(live)
    render(<RailwaySystemHealth stats={stats} hours={72} onWindowChange={vi.fn()} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('unavailable')
    await userEvent.click(screen.getByRole('button', { name: 'Retry Railway metrics' }))
    await waitFor(() => expect(call).toHaveBeenCalledTimes(2))
    expect(await screen.findByRole('alert')).toHaveTextContent('stale')
    expect(screen.queryByText('0.000', { exact: true, selector: 'p' })).not.toBeInTheDocument()
    expect(screen.getByText('Reporting replicas: Not reported')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('needs Railway authorization')
    expect(screen.getByText('TEST-CODE')).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Retry Railway metrics' }))
    await waitFor(() => expect(call).toHaveBeenCalledTimes(3))
    expect(await screen.findByText('Reporting replicas: 2')).toBeVisible()
  })
})
