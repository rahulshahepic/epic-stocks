import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { AppProvider } from '../app/AppProvider.tsx'
import PrivacyPolicy from '../scaffold/pages/PrivacyPolicy.tsx'

function renderPolicy() {
  return render(
    <AppProvider>
      <MemoryRouter><PrivacyPolicy /></MemoryRouter>
    </AppProvider>
  )
}

describe('Privacy policy', () => {
  it('discloses current Railway hosting, retained legacy copies, and R2 storage', () => {
    renderPolicy()
    expect(screen.getByText('Railway', { exact: true }).closest('li')).toHaveTextContent(/current hosting for the application, database, cache and background services/i)
    expect(screen.getByText('Hetzner', { exact: true }).closest('li')).toHaveTextContent(/former VPS hosting.*no longer serves the live application/i)
    expect(screen.getByText('Cloudflare', { exact: true }).closest('li')).toHaveTextContent(/encrypted off-site backups and deletion-ledger storage in R2/i)
    expect(screen.getByText(/Last updated: 2027-01-01/)).toBeInTheDocument()
    const cacheDisclosure = screen.getByText(/the hosted Railway Redis cache is memory-only/i)
    expect(cacheDisclosure).toHaveTextContent(/former Railway Redis cache volumes were removed after verifying they had no volume backups/i)
    expect(cacheDisclosure).toHaveTextContent(/for self-hosted deployments, the operator controls Redis persistence and retention/i)
  })

  it('discloses the anonymous daily counts the preview keeps', () => {
    renderPolicy()
    expect(screen.getByText(/Linking import steps is off until you opt in/i)).toBeInTheDocument()
    expect(screen.getByText(/parse, preview, sign-in, confirmed save and reminder steps/i)).toBeInTheDocument()
  })

  it('is explicit that the counts carry nothing identifying', () => {
    renderPolicy()
    expect(screen.getByText(/no account ID, email, IP, device details, file text, document fingerprint or financial values/i))
      .toBeInTheDocument()
  })

  it('explains operator access and backup retention without a fixed expiry promise', () => {
    renderPolicy()
    expect(screen.getByText(/With server encryption configured/)).toBeInTheDocument()
    expect(screen.getByText(/newest seven complete backups/)).toBeInTheDocument()
    expect(screen.getByText(/technically decrypt stored data/)).toBeInTheDocument()
  })

  it('discloses bounded account-day reports and rules out third-party analytics', () => {
    renderPolicy()
    expect(screen.getByText(/one marker per category per day for 90 days/i)).toBeInTheDocument()
    expect(screen.getByText(/third-party analytics services/i)).toBeInTheDocument()
  })

  it('says uploaded preview files are discarded rather than stored', () => {
    renderPolicy()
    expect(screen.getByText(/read, computed from, and discarded/i)).toBeInTheDocument()
  })
})

it('explains when a sharing request needs approval', () => {
  renderPolicy()
  expect(screen.getByText(/A verified email matching the invitation gives immediate access/))
    .toHaveTextContent(/only view your data after you approve that account/)
})
