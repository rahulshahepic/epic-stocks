import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { webcrypto, generateKeyPairSync, privateDecrypt, constants } from 'node:crypto'
import { api, type RecoveryStatus } from '../api.ts'
import { RecoveryTest } from '../scaffold/pages/admin/RecoveryTest.tsx'
import { sealRecoveryIdentity } from '../scaffold/pages/admin/recoverySeal.ts'

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 })
const RUN = '20261220T031700Z'
const TARGET = 'a'.repeat(64)
const CHALLENGE = 'b'.repeat(32)
const IDENTITY = 'AGE-SECRET-KEY-1' + 'A'.repeat(58) // fictional identity-shaped bytes, not a real key

function status(): RecoveryStatus {
  return {
    environment: 'staging', controls_available: true,
    inventory: { observed_at_utc: new Date().toISOString(), destination_id: TARGET,
      runs: [RUN, '20261219T031700Z'], truncated: false },
    worker: { environment: 'staging', collected_at: new Date().toISOString(), job: null,
      challenge: { id: CHALLENGE, public_key: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        expires_at: new Date(Date.now() + 600_000).toISOString() } },
  }
}
beforeEach(() => {
  vi.restoreAllMocks()
  vi.stubGlobal('crypto', webcrypto)
  vi.spyOn(api, 'adminRecoveryStatus').mockResolvedValue(status())
})

describe('isolated recovery test', () => {
  it('seals only the exact run, environment, destination and challenge', async () => {
    const value = await sealRecoveryIdentity(status(), RUN, IDENTITY)
    expect(JSON.stringify(value)).not.toContain(IDENTITY)
    const label = Buffer.from(['staging', RUN, TARGET, CHALLENGE].join('|'))
    expect(privateDecrypt({ key: keys.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256', oaepLabel: label }, Buffer.from(value.sealed_identity, 'base64')).toString()).toBe(IDENTITY)
    await expect(sealRecoveryIdentity(status(), 'not-a-run', IDENTITY)).rejects.toThrow()
    await expect(sealRecoveryIdentity(status(), RUN, 'plaintext')).rejects.toThrow()
    const expired = status(); expired.worker!.challenge!.expires_at = new Date(Date.now() - 1).toISOString()
    await expect(sealRecoveryIdentity(expired, RUN, IDENTITY)).rejects.toThrow()
  })

  it('clears key input and sends only ciphertext; success comes from the host', async () => {
    const send = vi.spyOn(api, 'adminRecoveryTest').mockResolvedValue({ queued: true, job_id: CHALLENGE, run_id: RUN })
    render(<RecoveryTest />)
    await userEvent.click(screen.getByRole('button', { name: 'Open recovery test' }))
    const input = await screen.findByLabelText('Offline decryption identity')
    await userEvent.type(input, IDENTITY)
    await userEvent.click(screen.getByRole('button', { name: 'Test restore' }))
    await waitFor(() => expect(send).toHaveBeenCalledOnce())
    expect(input).toHaveValue('')
    expect(JSON.stringify(send.mock.calls)).not.toContain(IDENTITY)
    expect(await screen.findByText(/Test request queued/)).toBeInTheDocument()
    expect(screen.queryByText('Isolated restore verified')).not.toBeInTheDocument()
    const succeeded = status()
    succeeded.worker!.job = { id: CHALLENGE, run_id: RUN, destination_id: TARGET,
      state: 'succeeded', updated_at: new Date().toISOString(), error: null }
    vi.mocked(api.adminRecoveryStatus).mockResolvedValue(succeeded)
    await userEvent.click(screen.getByRole('button', { name: 'Refresh recovery status' }))
    expect(await screen.findByText('Isolated restore verified')).toBeInTheDocument()
  })
})

it('prepares recovery with a distinct sealed mode and shows the approval ID', async () => {
  const allowed = status()
  allowed.worker!.recover_available = true
  vi.mocked(api.adminRecoveryStatus).mockResolvedValue(allowed)
  const send = vi.spyOn(api, 'adminRecoveryTest').mockResolvedValue({ queued: true, job_id: CHALLENGE, run_id: RUN })
  render(<RecoveryTest />)
  await userEvent.click(screen.getByRole('button', { name: 'Open recovery test' }))
  await userEvent.type(await screen.findByLabelText('Offline decryption identity'), IDENTITY)
  await userEvent.click(screen.getByRole('button', { name: 'Prepare recovery' }))
  await waitFor(() => expect(send).toHaveBeenCalledOnce())
  const [request] = send.mock.calls[0]
  expect(request.mode).toBe('recover')
  expect(privateDecrypt({ key: keys.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING,
    oaepHash: 'sha256', oaepLabel: Buffer.from(['staging', RUN, TARGET, CHALLENGE, 'recover'].join('|')) },
  Buffer.from(request.sealed_identity, 'base64')).toString()).toBe(IDENTITY)
  const prepared = structuredClone(allowed)
  prepared.worker!.job = { id: CHALLENGE, run_id: RUN, destination_id: TARGET,
    state: 'awaiting_approval', updated_at: new Date().toISOString(), error: null }
  vi.mocked(api.adminRecoveryStatus).mockResolvedValue(prepared)
  await userEvent.click(screen.getByRole('button', { name: 'Refresh recovery status' }))
  expect(await screen.findByText('Candidate verified and awaiting owner approval')).toBeInTheDocument()
  expect(screen.getByText(CHALLENGE)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Prepare recovery' })).toBeDisabled()
})

it('identifies a fictional restore in the announced job status', async () => {
  const fixture = status()
  fixture.worker!.job = { id: CHALLENGE, run_id: RUN, destination_id: TARGET,
    source: 'fixture', state: 'succeeded', updated_at: new Date().toISOString(), error: null }
  vi.mocked(api.adminRecoveryStatus).mockResolvedValue(fixture)
  render(<RecoveryTest />)
  await userEvent.click(screen.getByRole('button', { name: 'Open recovery test' }))
  expect(await screen.findByRole('status')).toHaveTextContent('Fictional test backup')
})
