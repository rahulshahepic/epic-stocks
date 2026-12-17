import { beforeEach, expect, it, vi } from 'vitest'
import { api } from '../api.ts'
import { platform } from '../platform/index.ts'
import { discardTrialPreview, hasTrialPayload, saveTrialDraft, stashTrialPayload, takeStashedTrialPayload } from '../app/trialImport.ts'
import { suggestedRetirementDate } from '../app/retirementDate.ts'

beforeEach(() => { vi.restoreAllMocks(); sessionStorage.clear(); localStorage.clear() })
it('chooses a future starter date without overwriting a saved date', () => {
  expect(suggestedRetirementDate('2026-11-25')).toBe('2031-11-25')
  expect(suggestedRetirementDate('2026-11-25', '1985-02-01')).toBe('2040-02-01')
  expect(suggestedRetirementDate('2026-11-25', '1960-02-01')).toBe('2031-11-25')
})
it('detects a swallowed device-storage failure before leaving the preview', async () => {
  vi.spyOn(platform.storage, 'set').mockResolvedValue(undefined)
  await expect(stashTrialPayload({grants: []})).rejects.toThrow('Could not keep your preview')
})
it('expires local previews with an explicit recovery marker', async () => {
  await stashTrialPayload({grants: []})
  sessionStorage.setItem('trial_saved_at', String(Date.now() - 31 * 60000))
  expect(await hasTrialPayload()).toBe(false)
  expect(sessionStorage.getItem('trial_preview_expired')).toBe('1')
})
it('starting over clears a pending draft so another sign-in cannot import it', async () => {
  await stashTrialPayload({grants: [{year: 2020}]})
  await platform.storage.set('trial_preview', '{}')
  await discardTrialPreview()
  expect(await hasTrialPayload()).toBe(false)
  expect(await platform.storage.get('trial_preview')).toBeNull()
})
it('does not claim records were saved when only corrections were skipped', async () => {
  vi.spyOn(api, 'draftChanges').mockResolvedValue({blocked: false, findings: [], changes: [{kind: 'price', action: 'update', id: 1, version: 1, values: {price: 20}}]})
  const apply = vi.spyOn(api, 'applyChanges')
  await saveTrialDraft({grants: []}, 'owner@example.com')
  expect(apply).not.toHaveBeenCalled()
  expect(await platform.storage.get('trial_carryover_result')).toBe('review')
})

it('keeps the stash until the save succeeds, then clears it', async () => {
  await stashTrialPayload({grants: []})
  await platform.storage.set('trial_preview', '{}')
  // Taking the payload for a save attempt must not destroy the only
  // copy: a failed save leaves it for the next sign-in to retry.
  expect(await takeStashedTrialPayload()).toEqual({grants: []})
  expect(await platform.storage.get('trial_draft')).not.toBeNull()
  vi.spyOn(api, 'draftChanges').mockResolvedValue({blocked: false, findings: [], changes: []})
  await saveTrialDraft({grants: []}, 'owner@example.com')
  expect(await platform.storage.get('trial_draft')).toBeNull()
  expect(await platform.storage.get('trial_preview')).toBeNull()
  expect(await takeStashedTrialPayload()).toBeNull()
})

it('a corrupt stash is discarded with a failure marker, never silently', async () => {
  await platform.storage.set('trial_draft', '{not json')
  await platform.storage.set('trial_saved_at', String(Date.now()))
  expect(await takeStashedTrialPayload()).toBeNull()
  expect(await platform.storage.get('trial_draft')).toBeNull()
  expect(await platform.storage.get('trial_carryover_failed')).toBe('1')
})

it('re-stashing the same draft preserves its owner and stamps; a different draft resets them', async () => {
  const { bindCarryoverAccount, markCarryoverAttempted, markCarryoverFailed,
    pendingCarryoverAccount, carryoverWasAttempted, carryoverHasFailed } = await import('../app/trialImport.ts')
  const draft = { grants: [{ year: 2020 }] }
  await stashTrialPayload(draft)
  await bindCarryoverAccount('a@example.com')
  await markCarryoverAttempted()
  await markCarryoverFailed()
  // The signed-out detour re-keeps the still-open preview: same draft,
  // so the binding and both stamps survive.
  await stashTrialPayload(draft)
  expect(await pendingCarryoverAccount()).toBe('a@example.com')
  expect(await carryoverWasAttempted()).toBe(true)
  expect(await carryoverHasFailed()).toBe(true)
  // A genuinely new draft supersedes: stamps and binding clear.
  await stashTrialPayload({ grants: [{ year: 2021 }] })
  expect(await pendingCarryoverAccount()).toBeNull()
  expect(await carryoverWasAttempted()).toBe(false)
  expect(await carryoverHasFailed()).toBe(false)
})

it('saveTrialDraft carries the intended account into every operation', async () => {
  const draftChanges = vi.spyOn(api, 'draftChanges').mockResolvedValue({
    blocked: false, findings: [],
    changes: [{ kind: 'price', action: 'create', values: { effective_date: '2026-01-01', price: 3 } }],
  })
  const previewChanges = vi.spyOn(api, 'previewChanges').mockResolvedValue({
    applied: false, changes: [], confirm: 'tok', position_before: {}, position_after: {},
  } as never)
  const applyChanges = vi.spyOn(api, 'applyChanges').mockResolvedValue({
    applied: true, changes: [], position_before: {}, position_after: {},
  } as never)
  await saveTrialDraft({ grants: [] }, 'owner@example.com')
  expect(draftChanges).toHaveBeenCalledWith({ grants: [] }, 'owner@example.com')
  expect(previewChanges).toHaveBeenCalledWith(expect.anything(), 'owner@example.com')
  expect(applyChanges).toHaveBeenCalledWith(expect.anything(), 'tok', undefined, expect.anything(), 'owner@example.com')
})

it('repricing the same position preserves its owner and stamps; a different position resets them', async () => {
  const { bindCarryoverAccount, markCarryoverAttempted, markCarryoverFailed,
    pendingCarryoverAccount, carryoverWasAttempted, carryoverHasFailed } = await import('../app/trialImport.ts')
  const draft = {
    grants: [{ year: 2020, type: 'Purchase', shares: 1000, price: 10 }],
    loans: [{ loan_number: '100001', grant_year: 2020, grant_type: 'Purchase', loan_type: 'Purchase', loan_year: 2020, amount: 5000 }],
    prices: [{ effective_date: '2020-01-01', price: 10 }],
  }
  await stashTrialPayload(draft)
  await bindCarryoverAccount('a@example.com')
  await markCarryoverAttempted()
  await markCarryoverFailed()
  // The current-price control re-derives the same files server-side:
  // a price is appended and the grant's pre-filled basis follows it.
  // The position is unchanged, so the owner and both stamps survive.
  await stashTrialPayload({
    ...draft,
    grants: [{ year: 2020, type: 'Purchase', shares: 1000, price: 12 }],
    prices: [...draft.prices, { effective_date: '2026-01-01', price: 12 }],
  })
  expect(await pendingCarryoverAccount()).toBe('a@example.com')
  expect(await carryoverWasAttempted()).toBe(true)
  expect(await carryoverHasFailed()).toBe(true)
  // A different position (different shares) is a new draft: it resets.
  await stashTrialPayload({ ...draft, grants: [{ year: 2020, type: 'Purchase', shares: 2000, price: 10 }] })
  expect(await pendingCarryoverAccount()).toBeNull()
  expect(await carryoverWasAttempted()).toBe(false)
  expect(await carryoverHasFailed()).toBe(false)
})

it('manual-import cleanup is scoped to the importing account', async () => {
  const { bindCarryoverAccount, discardTrialPreviewForImporter, pendingCarryoverAccount } = await import('../app/trialImport.ts')
  const draft = { grants: [{ year: 2020, type: 'Purchase', shares: 1000 }] }
  // Bound to A: B's manual import leaves A's only copy untouched.
  await stashTrialPayload(draft)
  await bindCarryoverAccount('a@example.com')
  await discardTrialPreviewForImporter('b@example.com')
  expect(await hasTrialPayload()).toBe(true)
  expect(await pendingCarryoverAccount()).toBe('a@example.com')
  // An unverifiable importer leaves it untouched too.
  await discardTrialPreviewForImporter(null)
  expect(await hasTrialPayload()).toBe(true)
  // A's own manual import still clears it.
  await discardTrialPreviewForImporter('a@example.com')
  expect(await hasTrialPayload()).toBe(false)
  // Unbound: the profile's manual import supersedes the stash.
  await stashTrialPayload(draft)
  await discardTrialPreviewForImporter('b@example.com')
  expect(await hasTrialPayload()).toBe(false)
})
