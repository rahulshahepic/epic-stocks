import userEvent from '@testing-library/user-event'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { MemoryRouter } from 'react-router-dom'
import AuthCallback from '../scaffold/pages/AuthCallback.tsx'
import { api } from '../api.ts'
import { platform } from '../platform/index.ts'

const navigate = vi.fn()
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom')
  return { ...actual, useNavigate: () => navigate }
})

function setCallbackUrl(query: string) {
  Object.defineProperty(window, 'location', {
    value: { ...window.location, search: query, origin: 'https://app.example.com' },
    configurable: true,
  })
}

async function seedPendingLogin(state: string) {
  await platform.storage.set('auth_state', state)
  await platform.storage.set('pkce_verifier', 'verifier-abc')
  await platform.storage.set('auth_provider', 'google')
}

function renderCallback(strict = false) {
  const tree = <MemoryRouter><AuthCallback /></MemoryRouter>
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree)
}

describe('AuthCallback', () => {
  beforeEach(() => {
    sessionStorage.clear()
    localStorage.removeItem('onboarding_counts_v1')
    navigate.mockClear()
    vi.restoreAllMocks()
  })

  it('reports when a preview expires during sign-in', async () => {
    vi.spyOn(api, 'exchangeCode').mockResolvedValue({ok: true})
    const apply = vi.spyOn(api, 'applyChanges')
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')
    await platform.storage.set('trial_draft', JSON.stringify({grants: []}))
    await platform.storage.set('trial_saved_at', String(Date.now() - 31 * 60000))
    renderCallback()
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', {replace: true}))
    expect(await platform.storage.get('trial_carryover_result')).toBe('expired')
    expect(apply).not.toHaveBeenCalled()
  })

  it('exchanges the code and lands on the dashboard', async () => {
    const exchange = vi.spyOn(api, 'exchangeCode').mockResolvedValue({ ok: true })
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')

    renderCallback()

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', { replace: true }))
    expect(exchange).toHaveBeenCalledWith('google', 'abc123', 'verifier-abc', 'https://app.example.com/auth/callback')
  })

  it('exchanges the single-use code exactly once under StrictMode', async () => {
    const exchange = vi.spyOn(api, 'exchangeCode').mockResolvedValue({ ok: true })
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')

    renderCallback(true)

    await waitFor(() => expect(navigate).toHaveBeenCalled())
    expect(exchange).toHaveBeenCalledTimes(1)
  })

  it('clears the PKCE material after use', async () => {
    vi.spyOn(api, 'exchangeCode').mockResolvedValue({ ok: true })
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')

    renderCallback()

    await waitFor(() => expect(navigate).toHaveBeenCalled())
    expect(await platform.storage.get('pkce_verifier')).toBeNull()
    expect(await platform.storage.get('auth_state')).toBeNull()
    expect(await platform.storage.get('auth_provider')).toBeNull()
  })

  it('rejects a mismatched state without exchanging', async () => {
    const exchange = vi.spyOn(api, 'exchangeCode')
    setCallbackUrl('?code=abc123&state=attacker')
    await seedPendingLogin('st-1')

    renderCallback()

    expect(await screen.findByRole('alert')).toHaveTextContent(/CSRF/)
    expect(exchange).not.toHaveBeenCalled()
  })

  it('reports missing session data', async () => {
    setCallbackUrl('?code=abc123&state=st-1')
    await platform.storage.set('auth_state', 'st-1')

    renderCallback()

    expect(await screen.findByRole('alert')).toHaveTextContent(/Session data missing/)
  })

  it('surfaces an IdP error without exchanging', async () => {
    const exchange = vi.spyOn(api, 'exchangeCode')
    setCallbackUrl('?error=access_denied&error_description=User+declined')

    renderCallback()

    expect(await screen.findByRole('alert')).toHaveTextContent('User declined')
    expect(exchange).not.toHaveBeenCalled()
  })

  it('surfaces an exchange failure', async () => {
    vi.spyOn(api, 'exchangeCode').mockRejectedValue(new Error('Authentication failed'))
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')

    renderCallback()

    expect(await screen.findByRole('alert')).toHaveTextContent('Authentication failed')
    expect(navigate).not.toHaveBeenCalled()
  })

  it('accepts a pending invitation before navigating home', async () => {
    vi.spyOn(api, 'exchangeCode').mockResolvedValue({ ok: true })
    const accept = vi.spyOn(api, 'acceptInvite').mockResolvedValue({ ok: true } as never)
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')
    await platform.storage.set('invite_token', 'inv-9')

    renderCallback()

    await waitFor(() => expect(navigate).toHaveBeenCalled())
    expect(accept).toHaveBeenCalledWith({ token: 'inv-9', code: undefined })
    expect(await platform.storage.get('invite_token')).toBeNull()
  })

  it('still navigates home when invitation acceptance fails', async () => {
    vi.spyOn(api, 'exchangeCode').mockResolvedValue({ ok: true })
    vi.spyOn(api, 'acceptInvite').mockRejectedValue(new Error('already used'))
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')
    await platform.storage.set('invite_code', 'ABC123')

    renderCallback()

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', { replace: true }))
  })

  const ADD_GRANT = { kind: 'grant' as const, action: 'create' as const, values: { year: 2022 } }
  const KEEP_GRANT = { kind: 'grant' as const, action: 'update' as const, id: 7, version: 2, values: { shares: 1 } }
  const RESULT = { applied: true, changes: [], position_before: {}, position_after: {} }

  it('adds a stashed /try import before navigating home, so signup skips the re-upload', async () => {
    vi.spyOn(api, 'exchangeCode').mockResolvedValue({ ok: true, account_id: 7 })
    vi.spyOn(api, 'getMe').mockResolvedValue({ id: 7, email: 'new@example.com', name: 'New', is_admin: false, is_content_admin: false })
    const draftChanges = vi.spyOn(api, 'draftChanges').mockResolvedValue(
      { changes: [ADD_GRANT, KEEP_GRANT], findings: [], blocked: false })
    const preview = vi.spyOn(api, 'previewChanges').mockResolvedValue({ ...RESULT, applied: false, confirm: 'tok' })
    const apply = vi.spyOn(api, 'applyChanges').mockResolvedValue(RESULT)
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')
    const draft = { grants: [{ year: 2022, type: 'Bonus', shares: 100 }], prices: [] }
    await platform.storage.set('trial_draft', JSON.stringify(draft))

    renderCallback()

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', { replace: true }))
    expect(draftChanges).toHaveBeenCalledWith(draft, '7')
    // Only additions: an account that already had data keeps every row it had.
    expect(preview).toHaveBeenCalledWith([ADD_GRANT], '7')
    expect(apply).toHaveBeenCalledWith([ADD_GRANT], 'tok', undefined, true, '7')
    expect(await platform.storage.get('trial_draft')).toBeNull()
  })

  it('counts the conversion once the trial data is actually saved', async () => {
    localStorage.setItem('onboarding_counts_v1', 'on')
    vi.spyOn(api, 'exchangeCode').mockResolvedValue({ ok: true, account_id: 7 })
    vi.spyOn(api, 'getMe').mockResolvedValue({ id: 7, email: 'new@example.com', name: 'New', is_admin: false, is_content_admin: false })
    vi.spyOn(api, 'draftChanges').mockResolvedValue({ changes: [ADD_GRANT], findings: [], blocked: false })
    vi.spyOn(api, 'previewChanges').mockResolvedValue({ ...RESULT, applied: false, confirm: 'tok' })
    vi.spyOn(api, 'applyChanges').mockResolvedValue(RESULT)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')
    await platform.storage.set('trial_draft', JSON.stringify({ grants: [], prices: [] }))

    renderCallback()

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', { replace: true }))
    await waitFor(() => expect(fetchSpy.mock.calls.some(
      ([input]) => String(input).includes('/api/trial/converted'))).toBe(true))
  })

  it('does not count a conversion when saving the trial data failed', async () => {
    vi.spyOn(api, 'exchangeCode').mockResolvedValue({ ok: true, account_id: 7 })
    vi.spyOn(api, 'getMe').mockResolvedValue({ id: 7, email: 'new@example.com', name: 'New', is_admin: false, is_content_admin: false })
    vi.spyOn(api, 'draftChanges').mockRejectedValue(new Error('save failed'))
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')
    await platform.storage.set('trial_draft', JSON.stringify({ grants: [], prices: [] }))

    renderCallback()

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', { replace: true }))
    expect(fetchSpy.mock.calls.some(
      ([input]) => String(input).includes('/api/trial/converted'))).toBe(false)
  })

  it('still navigates home when saving the stashed /try import fails', async () => {
    vi.spyOn(api, 'exchangeCode').mockResolvedValue({ ok: true, account_id: 7 })
    vi.spyOn(api, 'getMe').mockResolvedValue({ id: 7, email: 'new@example.com', name: 'New', is_admin: false, is_content_admin: false })
    vi.spyOn(api, 'draftChanges').mockRejectedValue(new Error('save failed'))
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')
    await platform.storage.set('trial_draft', JSON.stringify({ grants: [], prices: [] }))

    renderCallback()

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', { replace: true }))
  })

  it('keeps the draft after a failed save, and a later sign-in does NOT replay it', async () => {
    vi.spyOn(api, 'exchangeCode').mockResolvedValue({ ok: true, account_id: 7 })
    vi.spyOn(api, 'getMe').mockResolvedValue({ id: 7, email: 'new@example.com', name: 'New', is_admin: false, is_content_admin: false })
    const draftChanges = vi.spyOn(api, 'draftChanges')
      .mockRejectedValueOnce(new Error('save failed'))
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')
    const draft = { grants: [{ year: 2022, type: 'Bonus', shares: 100 }], prices: [] }
    await platform.storage.set('trial_draft', JSON.stringify(draft))
    await platform.storage.set('trial_saved_at', String(Date.now()))

    const first = renderCallback()
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', { replace: true }))
    // The only copy of the visitor's work survives the failed save,
    // stamped failed so nothing replays it automatically.
    expect(await platform.storage.get('trial_draft')).toBe(JSON.stringify(draft))
    expect(await platform.storage.get('trial_carryover_result')).toBe('failed')
    expect(await platform.storage.get('trial_carryover_failed')).toBe('1')
    first.unmount()
    navigate.mockClear()

    // A later sign-in — even by the same account — leaves the failed
    // draft exactly where it was: no draft/apply calls at all. It
    // waits for the owner's explicit dashboard retry, so rows the
    // owner deliberately deleted or edited in between are never
    // recreated behind their back.
    draftChanges.mockResolvedValue({ changes: [ADD_GRANT], findings: [], blocked: false })
    vi.spyOn(api, 'previewChanges').mockResolvedValue({ ...RESULT, applied: false, confirm: 'tok' })
    const apply = vi.spyOn(api, 'applyChanges').mockResolvedValue(RESULT)
    await seedPendingLogin('st-1')
    renderCallback()
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', { replace: true }))
    expect(draftChanges).toHaveBeenCalledTimes(1)
    expect(apply).not.toHaveBeenCalled()
    expect(await platform.storage.get('trial_draft')).toBe(JSON.stringify(draft))
    expect(await platform.storage.get('trial_carryover_result')).toBe('failed')
  })

  it('never applies an owner-bound draft when the exchange establishes no account', async () => {
    // Regression (independent review): an exchange that does not say
    // which account it authenticated establishes nothing, and the
    // callback fails closed rather than discovering identity from the
    // shared session cookie afterwards. A draft bound to the owner is
    // not evidence that the person who just signed in IS the owner.
    vi.spyOn(api, 'exchangeCode').mockResolvedValue({ ok: true })
    vi.spyOn(api, 'getMe').mockRejectedValue(new Error('identity unavailable'))
    const draftChanges = vi.spyOn(api, 'draftChanges')
      .mockResolvedValue({ changes: [ADD_GRANT], findings: [], blocked: false })
    vi.spyOn(api, 'previewChanges').mockResolvedValue({ ...RESULT, applied: false, confirm: 'tok' })
    const apply = vi.spyOn(api, 'applyChanges').mockResolvedValue(RESULT)
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')
    const draft = { grants: [{ year: 2022, type: 'Bonus', shares: 100 }], prices: [] }
    await platform.storage.set('trial_draft', JSON.stringify(draft))
    await platform.storage.set('trial_saved_at', String(Date.now()))
    await platform.storage.set('trial_carryover_account', '7')

    renderCallback()
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', { replace: true }))
    expect(draftChanges).not.toHaveBeenCalled()
    expect(apply).not.toHaveBeenCalled()
    expect(await platform.storage.get('trial_draft')).toBe(JSON.stringify(draft))
    expect(await platform.storage.get('trial_carryover_account')).toBe('7')
    expect(await platform.storage.get('trial_carryover_result')).toBeNull()
  })

  it('expiry clears the account binding and failure stamp with the draft', async () => {
    vi.spyOn(api, 'exchangeCode').mockResolvedValue({ ok: true })
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')
    await platform.storage.set('trial_draft', JSON.stringify({ grants: [] }))
    await platform.storage.set('trial_saved_at', String(Date.now() - 31 * 60000))
    await platform.storage.set('trial_carryover_account', '7')
    await platform.storage.set('trial_carryover_failed', '1')
    renderCallback()
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', { replace: true }))
    expect(await platform.storage.get('trial_carryover_result')).toBe('expired')
    expect(await platform.storage.get('trial_carryover_account')).toBeNull()
    expect(await platform.storage.get('trial_carryover_failed')).toBeNull()
  })

  it('binds a failed carryover to the account that attempted it', async () => {
    vi.spyOn(api, 'exchangeCode').mockResolvedValue({ ok: true, account_id: 7 })
    vi.spyOn(api, 'getMe').mockResolvedValue({ id: 7, email: 'owner@example.com', name: 'Owner', is_admin: false, is_content_admin: false })
    vi.spyOn(api, 'draftChanges').mockRejectedValue(new Error('save failed'))
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')
    const draft = { grants: [{ year: 2022, type: 'Bonus', shares: 100 }], prices: [] }
    await platform.storage.set('trial_draft', JSON.stringify(draft))
    await platform.storage.set('trial_saved_at', String(Date.now()))

    renderCallback()
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', { replace: true }))
    expect(await platform.storage.get('trial_carryover_account')).toBe('7')
    expect(await platform.storage.get('trial_carryover_failed')).toBe('1')
    expect(await platform.storage.get('trial_draft')).toBe(JSON.stringify(draft))
    expect(await platform.storage.get('trial_carryover_result')).toBe('failed')
  })

  it('never applies a carryover bound to a different account', async () => {
    vi.spyOn(api, 'exchangeCode').mockResolvedValue({ ok: true, account_id: 8 })
    vi.spyOn(api, 'getMe').mockResolvedValue({ id: 8, email: 'someone-else@example.com', name: 'Other', is_admin: false, is_content_admin: false })
    const draftChanges = vi.spyOn(api, 'draftChanges')
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')
    const draft = { grants: [{ year: 2022, type: 'Bonus', shares: 100 }], prices: [] }
    await platform.storage.set('trial_draft', JSON.stringify(draft))
    await platform.storage.set('trial_saved_at', String(Date.now()))
    await platform.storage.set('trial_carryover_account', '7')

    renderCallback()
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', { replace: true }))
    expect(draftChanges).not.toHaveBeenCalled()
    // The owner's recovery copy is untouched, and no failure is recorded
    // against this account.
    expect(await platform.storage.get('trial_draft')).toBe(JSON.stringify(draft))
    expect(await platform.storage.get('trial_carryover_account')).toBe('7')
    expect(await platform.storage.get('trial_carryover_result')).toBeNull()
  })

  it('does not silently replay a failed carryover bound to this account', async () => {
    // The draft is bound to this account AND stamped failed: the
    // callback must not apply it, however available the endpoints are.
    // Only the owner's explicit dashboard retry may run it.
    vi.spyOn(api, 'exchangeCode').mockResolvedValue({ ok: true, account_id: 7 })
    vi.spyOn(api, 'getMe').mockResolvedValue({ id: 7, email: 'owner@example.com', name: 'Owner', is_admin: false, is_content_admin: false })
    const ADD = { kind: 'grant' as const, action: 'create' as const, values: { year: 2022 } }
    const RES = { applied: true, changes: [], position_before: {}, position_after: {} }
    const draftChanges = vi.spyOn(api, 'draftChanges').mockResolvedValue({ changes: [ADD], findings: [], blocked: false })
    vi.spyOn(api, 'previewChanges').mockResolvedValue({ ...RES, applied: false, confirm: 'tok' })
    const apply = vi.spyOn(api, 'applyChanges').mockResolvedValue(RES)
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')
    const draft = { grants: [{ year: 2022, type: 'Bonus', shares: 100 }], prices: [] }
    await platform.storage.set('trial_draft', JSON.stringify(draft))
    await platform.storage.set('trial_saved_at', String(Date.now()))
    await platform.storage.set('trial_carryover_account', '7')
    await platform.storage.set('trial_carryover_failed', '1')

    renderCallback()
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', { replace: true }))
    expect(draftChanges).not.toHaveBeenCalled()
    expect(apply).not.toHaveBeenCalled()
    expect(await platform.storage.get('trial_draft')).toBe(JSON.stringify(draft))
    expect(await platform.storage.get('trial_carryover_account')).toBe('7')
    expect(await platform.storage.get('trial_carryover_result')).toBe('failed')
  })

  it('never applies an UNBOUND draft when the exchange establishes no account', async () => {
    // Regression (third review): the gate used to return 'apply' for a
    // fresh unbound draft even with no established identity, so the
    // callback wrote it and left an unbound failure behind for any
    // later account. An unproven identity never gets a write.
    vi.spyOn(api, 'exchangeCode').mockResolvedValue({ ok: true })
    vi.spyOn(api, 'getMe').mockRejectedValue(new Error('identity unavailable'))
    const draftChanges = vi.spyOn(api, 'draftChanges')
      .mockResolvedValue({ changes: [ADD_GRANT], findings: [], blocked: false })
    vi.spyOn(api, 'previewChanges').mockResolvedValue({ ...RESULT, applied: false, confirm: 'tok' })
    const apply = vi.spyOn(api, 'applyChanges').mockResolvedValue(RESULT)
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')
    const draft = { grants: [{ year: 2022, type: 'Bonus', shares: 100 }], prices: [] }
    await platform.storage.set('trial_draft', JSON.stringify(draft))
    await platform.storage.set('trial_saved_at', String(Date.now()))

    renderCallback()
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', { replace: true }))
    expect(draftChanges).not.toHaveBeenCalled()
    expect(apply).not.toHaveBeenCalled()
    // The stash is untouched and still unbound: nothing was recorded
    // against an account that was never established.
    expect(await platform.storage.get('trial_draft')).toBe(JSON.stringify(draft))
    expect(await platform.storage.get('trial_carryover_account')).toBeNull()
    expect(await platform.storage.get('trial_carryover_result')).toBeNull()
  })

  it('a post-exchange session swap rejects as the other account: nothing is written, the owner’s stash is retained, and the owner’s retry lands it', async () => {
    // Regression (tenth review): the exchange authenticated the owner
    // (account 7), then the shared session cookie changed hands to
    // account 8 before the guarded operations ran. Those operations
    // execute under the live session, so the server refuses them for
    // expected account 7 — modelled here by the derive step rejecting
    // with the account-mismatch refusal. The callback must write
    // nothing for either account, keep the draft bound to its owner
    // with the attempt stamped, and the owner's later explicit retry
    // (the dashboard recovery's engine) must land it and clear it.
    vi.spyOn(api, 'exchangeCode').mockResolvedValue({ ok: true, account_id: 7 })
    const draftChanges = vi.spyOn(api, 'draftChanges')
      .mockRejectedValue(new Error('This draft was prepared for a different account; nothing was derived.'))
    const preview = vi.spyOn(api, 'previewChanges').mockResolvedValue({ ...RESULT, applied: false, confirm: 'tok' })
    const apply = vi.spyOn(api, 'applyChanges').mockResolvedValue(RESULT)
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')
    const draft = { grants: [{ year: 2022, type: 'Bonus', shares: 100 }], prices: [] }
    await platform.storage.set('trial_draft', JSON.stringify(draft))
    await platform.storage.set('trial_saved_at', String(Date.now()))

    renderCallback()

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', { replace: true }))
    // The one attempted operation carried the owner's ID and was
    // refused under the swapped session; nothing downstream ran and
    // nothing was written for the other account.
    expect(draftChanges).toHaveBeenCalledWith(draft, '7')
    expect(preview).not.toHaveBeenCalled()
    expect(apply).not.toHaveBeenCalled()
    // The stash is retained for its owner: draft intact, bound to 7,
    // attempt and failure stamped.
    expect(await platform.storage.get('trial_draft')).toBe(JSON.stringify(draft))
    expect(await platform.storage.get('trial_carryover_account')).toBe('7')
    expect(await platform.storage.get('trial_carryover_attempted')).toBe('1')
    expect(await platform.storage.get('trial_carryover_failed')).toBe('1')
    expect(await platform.storage.get('trial_carryover_result')).toBe('failed')

    // The owner's explicit retry: the session is the owner's again,
    // the same retained draft lands, and the stash clears.
    draftChanges.mockResolvedValue({ changes: [ADD_GRANT, KEEP_GRANT], findings: [], blocked: false })
    const { saveTrialDraft } = await import('../app/trialImport')
    const outcome = await saveTrialDraft(draft, '7')
    expect(outcome).toBe('partial')
    expect(preview).toHaveBeenCalledWith([ADD_GRANT], '7')
    expect(apply).toHaveBeenCalledWith([ADD_GRANT], 'tok', undefined, true, '7')
    expect(await platform.storage.get('trial_draft')).toBeNull()
    expect(await platform.storage.get('trial_carryover_account')).toBeNull()
  })

  it('binds and saves from the exchange alone: the callback never consults /api/me', async () => {
    // Regression (ninth review): the owner's exchange succeeded but
    // the identity lookup used to fail, leaving the unbound stash
    // unstamped for a later, unrelated sign-in to pick up. The
    // exchange's own account now binds it immediately, and no
    // /api/me call is made at all.
    vi.spyOn(api, 'exchangeCode').mockResolvedValue({ ok: true, account_id: 7 })
    const getMe = vi.spyOn(api, 'getMe').mockRejectedValue(new Error('identity unavailable'))
    const draftChanges = vi.spyOn(api, 'draftChanges').mockResolvedValue(
      { changes: [ADD_GRANT, KEEP_GRANT], findings: [], blocked: false })
    vi.spyOn(api, 'previewChanges').mockResolvedValue({ ...RESULT, applied: false, confirm: 'tok' })
    const apply = vi.spyOn(api, 'applyChanges').mockResolvedValue(RESULT)
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')
    const draft = { grants: [{ year: 2022, type: 'Bonus', shares: 100 }], prices: [] }
    await platform.storage.set('trial_draft', JSON.stringify(draft))
    await platform.storage.set('trial_saved_at', String(Date.now()))

    renderCallback()

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', { replace: true }))
    expect(getMe).not.toHaveBeenCalled()
    expect(draftChanges).toHaveBeenCalledWith(draft, '7')
    expect(apply).toHaveBeenCalledWith([ADD_GRANT], 'tok', undefined, true, '7')
    expect(await platform.storage.get('trial_draft')).toBeNull()
  })

  it('a 401 mid-apply stamps the attempt, and a later sign-in does NOT replay it', async () => {
    // Regression (third review): a 401 during the signed-in save
    // expires the session hint, so failure-stamping that depended on
    // the session looking alive never happened and the next callback
    // replayed the write. The attempted stamp is now written before
    // the first network call, inside saveTrialDraft itself.
    vi.spyOn(api, 'exchangeCode').mockResolvedValue({ ok: true, account_id: 7 })
    vi.spyOn(api, 'getMe').mockResolvedValue({ id: 7, email: 'owner@example.com', name: 'Owner', is_admin: false, is_content_admin: false })
    vi.spyOn(api, 'draftChanges').mockResolvedValue({ changes: [ADD_GRANT], findings: [], blocked: false })
    vi.spyOn(api, 'previewChanges').mockResolvedValue({ ...RESULT, applied: false, confirm: 'tok' })
    const apply = vi.spyOn(api, 'applyChanges').mockRejectedValueOnce(new Error('401'))
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')
    const draft = { grants: [{ year: 2022, type: 'Bonus', shares: 100 }], prices: [] }
    await platform.storage.set('trial_draft', JSON.stringify(draft))
    await platform.storage.set('trial_saved_at', String(Date.now()))

    const first = renderCallback()
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', { replace: true }))
    expect(apply).toHaveBeenCalledTimes(1)
    expect(await platform.storage.get('trial_carryover_attempted')).toBe('1')
    expect(await platform.storage.get('trial_carryover_failed')).toBe('1')
    // The failed attempt is bound to the account that attempted it.
    expect(await platform.storage.get('trial_carryover_account')).toBe('7')
    expect(await platform.storage.get('trial_draft')).toBe(JSON.stringify(draft))
    first.unmount()
    navigate.mockClear()

    // A later sign-in by the same account must not replay the write:
    // the gate sees the attempt stamp and waits for the owner's
    // explicit dashboard retry instead.
    apply.mockResolvedValue(RESULT)
    await seedPendingLogin('st-1')
    renderCallback()
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', { replace: true }))
    expect(apply).toHaveBeenCalledTimes(1)
    expect(await platform.storage.get('trial_draft')).toBe(JSON.stringify(draft))
  })

  it('records a corrupt stash as failed instead of losing it silently', async () => {
    vi.spyOn(api, 'exchangeCode').mockResolvedValue({ ok: true })
    const draftChanges = vi.spyOn(api, 'draftChanges')
    setCallbackUrl('?code=abc123&state=st-1')
    await seedPendingLogin('st-1')
    await platform.storage.set('trial_draft', '{corrupt')
    await platform.storage.set('trial_saved_at', String(Date.now()))

    renderCallback()

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', { replace: true }))
    expect(draftChanges).not.toHaveBeenCalled()
    expect(await platform.storage.get('trial_carryover_result')).toBe('failed')
    expect(await platform.storage.get('trial_draft')).toBeNull()
  })

  it('clears the PKCE material when the returned state does not match', async () => {
    const exchange = vi.spyOn(api, 'exchangeCode')
    setCallbackUrl('?code=abc123&state=attacker')
    await seedPendingLogin('st-1')

    renderCallback()

    expect(await screen.findByRole('alert')).toHaveTextContent(/CSRF/)
    expect(exchange).not.toHaveBeenCalled()
    expect(await platform.storage.get('pkce_verifier')).toBeNull()
    expect(await platform.storage.get('auth_state')).toBeNull()
  })
})

it('waits for consent after login and preserves the original destination', async () => {
  vi.restoreAllMocks()
  navigate.mockClear()
  await seedPendingLogin('fresh')
  setCallbackUrl('?code=auth&state=fresh')
  await platform.storage.set('invite_code', 'DEMO-1234')
  await platform.storage.set('post_login_next', '/import')
  vi.spyOn(api, 'exchangeCode').mockResolvedValue({ ok: true })
  const accept = vi.spyOn(api, 'acceptInvite').mockResolvedValue({
    status: 'confirmation_required', message: '', invitation_id: 9, invitee_account_email: 'guest@example.org',
  })
  renderCallback(true)
  await waitFor(() => expect(screen.getByRole('button', { name: 'Request access' })).toHaveFocus())
  expect(navigate).not.toHaveBeenCalled()
  expect(await platform.storage.get('invite_code')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(accept).toHaveBeenCalledOnce()
  expect(navigate).toHaveBeenCalledWith('/import', { replace: true })
})
