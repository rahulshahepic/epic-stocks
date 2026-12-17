/**
 * Client for the no-account trial preview (/api/trial/analyze).
 *
 * No session required — this is the on-ramp for someone who doesn't want to
 * create an account yet. Nothing here is written to a database; the response
 * carries the draft, which after signing up becomes the edits that add it to
 * the new account (/api/epic-import/changes, then /api/changes).
 */
import { productMeasurementAllowed } from './productUsage.ts'
import { api, apiFetch } from '../api.ts'
import { claimMeasurement, measurementToken } from '../scaffold/onboarding.ts'
import type {
  GrantEntry, LoanEntry, PriceEntry, TaxSettings, TimelineEvent,
} from '../api.ts'
import { beginAnalysis, measurementAllowed } from '../scaffold/onboarding.ts'
export { measurementAllowed } from '../scaffold/onboarding.ts'
import { platform } from '../platform/index.ts'

export interface TrialFinding {
  code: string
  severity: 'error' | 'warning' | 'info'
  subject: string
  message: string
}

export interface TrialSummary {
  grants: number
  loans: number
  prices: number
  total_shares: number
  total_loan_balance: number
  grant_years: number[]
}

export interface TrialAnalyzeResponse {
  measurementSequence?: number
  /** True when the newest price in the files is from an earlier year. */
  price_is_stale: boolean
  draft: Record<string, unknown>
  /** The same shapes the signed-in app renders from — ids are negative, nothing is saved. */
  grants: GrantEntry[]
  loans: LoanEntry[]
  prices: PriceEntry[]
  timeline: TimelineEvent[]
  summary: TrialSummary
  /** The rates a new account starts with, so the preview matches what signing up gives. */
  tax_defaults: TaxSettings
  findings: TrialFinding[]
  blocked: boolean
  reconciles: boolean
}


export async function trialAnalyze(
  shareCsv: File | null,
  statementPdf: File | null,
  /** Today's share price, when the files only carry older ones. */
  currentPrice?: number,
): Promise<TrialAnalyzeResponse> {
  const attempt = await beginAnalysis('trial')
  const body = new FormData()
  if (attempt) { body.append('attempt_token', attempt.token); body.append('attempt_sequence', String(attempt.sequence)) }
  body.append('measure_usage', String(measurementAllowed()))
  if (shareCsv) body.append('share_csv', shareCsv)
  if (statementPdf) body.append('statement_pdf', statementPdf)
  if (currentPrice != null && currentPrice > 0) body.append('current_price', String(currentPrice))
  const result = await apiFetch<TrialAnalyzeResponse>('/api/trial/analyze', { method: 'POST', body }, 'Could not read those files')
  return {...result, measurementSequence: attempt?.sequence}
}

/**
 * Funnel pings. Each adds one to an anonymous daily total on the server and
 * carries nothing else — no identity, no payload. Fire-and-forget by design:
 * a count that fails to record must never interrupt what the person was doing.
 */
export function pingSaveIntent(): void {
  if (!measurementAllowed()) return
  void apiFetch('/api/trial/save-intent', { method: 'POST' }).catch(() => {})
}

export function pingConverted(): void {
  if (!measurementAllowed() || !productMeasurementAllowed()) return
  void apiFetch('/api/trial/converted', { method: 'POST' }).catch(() => {})
}

const STORAGE_KEY = 'trial_draft'

export async function discardTrialPreview(): Promise<void> {
  await Promise.all(['trial_draft', 'trial_saved_at', 'trial_preview', 'trial_preview_expired', 'trial_carryover_account', 'trial_carryover_failed', 'trial_carryover_attempted', 'trial_carryover_lineage'].map(key => platform.storage.remove(key)))
}

/**
 * The cleanup a landed manual import performs — scoped to the
 * importing account. A manual import supersedes the retained preview
 * only when the preview is the importer's own (bound to them) or
 * unbound; a preview bound to a DIFFERENT account is that account's
 * only copy and survives untouched, and when the importer's identity
 * cannot be established the stash is left exactly as it is.
 */
export async function discardTrialPreviewForImporter(accountId: string | null): Promise<void> {
  const pending = await pendingCarryoverAccount()
  if (pending && pending !== accountId) return
  if (!pending && !accountId) return
  await discardTrialPreview()
}

// The retained owner binding: the account's immutable ID from
// /api/me, never its email (addresses change, and case-variant
// addresses can be distinct accounts). A legacy email-shaped
// binding simply never matches a current ID, so old stashes fail
// closed — unrestored, unapplied, undiscarded — until they expire.
const PENDING_ACCOUNT_KEY = 'trial_carryover_account'
const FAILED_KEY = 'trial_carryover_failed'
const ATTEMPTED_KEY = 'trial_carryover_attempted'

/**
 * The account a carryover attempt is bound to. A signed-in save binds
 * the attempt to the account BEFORE any write, using an identity the
 * client actually established: if the account cannot be established,
 * the save is not attempted at all. A bound stash is only ever offered
 * to, or applied for, that same account.
 */
export async function pendingCarryoverAccount(): Promise<string | null> {
  return platform.storage.get(PENDING_ACCOUNT_KEY)
}

export async function bindCarryoverAccount(account: string): Promise<void> {
  await platform.storage.set(PENDING_ACCOUNT_KEY, account)
}

/** Whether a save of the current stash has already failed once. A
 * failed stash is never replayed automatically — not even for the
 * account it belongs to: its owner retries or discards it explicitly
 * from the dashboard. */
export async function carryoverHasFailed(): Promise<boolean> {
  return !!(await platform.storage.get(FAILED_KEY))
}

export async function markCarryoverFailed(): Promise<void> {
  await platform.storage.set(FAILED_KEY, '1')
}

/** Whether a write of the current stash has ever been STARTED. The
 * stamp is written before the first network call of any save, so a
 * 401 that expires the session mid-write, an interrupted request or
 * a closed tab all leave the same durable fact behind: this draft
 * may already be (partly) saved, and only an explicit retry — which
 * re-derives what is new — may touch it again. Automatic application
 * at a later sign-in is never allowed once this is set. */
export async function carryoverWasAttempted(): Promise<boolean> {
  return !!(await platform.storage.get(ATTEMPTED_KEY))
}

export async function markCarryoverAttempted(): Promise<void> {
  await platform.storage.set(ATTEMPTED_KEY, '1')
}

/**
 * The gate every entry point (sign-in callback, /try, dashboard) must
 * pass before reading, offering or applying a stashed draft:
 * - 'apply': the stash may be saved now. That requires an ESTABLISHED
 *   identity: either the stash is bound to exactly this account and
 *   no write of it has ever been attempted, or it is unbound and the
 *   current account is established (the caller binds it to that
 *   account before writing).
 * - 'wait': a write of this stash was already attempted or failed;
 *   it stays put until its owner explicitly retries or discards it.
 *   Never replayed automatically, however the earlier attempt ended.
 * - 'blocked': the stash is bound to a different account, or the
 *   current account could not be established at all. An unproven
 *   identity never gets a write, so this fails closed and leaves the
 *   stash and its binding untouched.
 */
export async function carryoverGate(accountId: string | null): Promise<'apply' | 'wait' | 'blocked'> {
  const pending = await pendingCarryoverAccount()
  if (pending && pending !== accountId) return 'blocked'
  if (!pending && !accountId) return 'blocked'
  if (await carryoverWasAttempted() || await carryoverHasFailed()) return 'wait'
  return 'apply'
}

/**
 * A preview's lineage: a random identity minted when a fresh analysis
 * produces the preview and kept across edits made through the
 * preview's own controls. Repricing re-derives the draft server-side
 * and appends a price, which changes the serialized payload without
 * changing which preview it is; the lineage is what says so. Content
 * comparison cannot: two genuinely different uploads can share grant
 * years, types and share counts while differing in schedules, nested
 * loans and sales, and only an explicit identity carried by the
 * preview itself separates "the same preview, edited" from "a
 * different preview". The lineage is stored alongside the stash so a
 * restored preview resumes its own.
 */
const LINEAGE_KEY = 'trial_carryover_lineage'

export function mintTrialLineage(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export async function readTrialLineage(): Promise<string | null> {
  return platform.storage.get(LINEAGE_KEY)
}

/** Stashed before redirecting to sign-in so signup can save it without a re-upload. */
export async function stashTrialPayload(draft: Record<string, unknown>, lineage?: string): Promise<void> {
  const raw = JSON.stringify(draft)
  const existingRaw = await platform.storage.get(STORAGE_KEY)
  let sameDraft = existingRaw === raw
  if (!sameDraft && lineage) {
    sameDraft = (await platform.storage.get(LINEAGE_KEY)) === lineage
  }
  await platform.storage.set(STORAGE_KEY, raw)
  if (lineage) await platform.storage.set(LINEAGE_KEY, lineage)
  else if (!sameDraft) await platform.storage.remove(LINEAGE_KEY)
  if (await platform.storage.get(STORAGE_KEY) !== raw) throw new Error('Could not keep your preview on this device. Sign in first, then import your files from your account.')
  await platform.storage.set('trial_saved_at', String(Date.now()))
  await platform.storage.remove('trial_preview_expired')
  // Re-stashing the SAME draft is not a new draft, and neither is
  // re-stashing an edit of it made through the preview's own controls:
  // the lineage the preview carries decides, never the content. The
  // signed-out detour re-keeps the still-open preview on its way to
  // the sign-in page, fresh or restored: its owner binding and
  // attempted/failed stamps describe THIS preview and must survive,
  // or a later sign-in could pick it up as an unbound, never-attempted
  // draft and apply it to the wrong account. Only a genuinely
  // different preview — a different lineage — supersedes what came
  // before.
  if (!sameDraft) {
    await platform.storage.remove(PENDING_ACCOUNT_KEY)
    await platform.storage.remove(FAILED_KEY)
    await platform.storage.remove(ATTEMPTED_KEY)
    await platform.storage.remove('trial_carryover_result')
  }
}

export async function hasTrialPayload(): Promise<boolean> {
  const stamp = await platform.storage.get('trial_saved_at')
  if (stamp && (!Number.isFinite(Number(stamp)) || Date.now() - Number(stamp) > 30 * 60 * 1000)) {
    // Expiry clears the whole carryover state — payload, binding and
    // failure stamp — so nothing stale attaches to a later draft.
    await platform.storage.remove(STORAGE_KEY)
    await platform.storage.remove('trial_preview')
    await platform.storage.remove('trial_saved_at')
    await platform.storage.remove(PENDING_ACCOUNT_KEY)
    await platform.storage.remove(FAILED_KEY)
    await platform.storage.remove(ATTEMPTED_KEY)
    await platform.storage.set('trial_preview_expired', '1')
    return false
  }
  return !!await platform.storage.get(STORAGE_KEY)
}

/**
 * Read the stashed draft WITHOUT discarding it. The stash is the only
 * copy of the visitor's trial work, so it is cleared by saveTrialDraft
 * only after the save succeeds; a failed save leaves it in place,
 * bound and failure-stamped, for its owner's explicit dashboard retry
 * (the save is addition-only and re-derives what is new, so a retry
 * reconciles instead of duplicating rows). A stash that no longer
 * parses can never be saved:
 * discard it and leave a marker so the callback records the failure
 * instead of losing the work silently.
 */
export async function takeStashedTrialPayload(): Promise<Record<string, unknown> | null> {
  if (!await hasTrialPayload()) return null
  const raw = await platform.storage.get(STORAGE_KEY)
  if (!raw) return null
  try {
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    await discardTrialPreview()
    await platform.storage.set('trial_carryover_failed', '1')
    return null
  }
}

export type TrialSaveOutcome = 'saved' | 'partial' | 'review' | 'matched'

/** Signup and an already signed-in preview follow the same addition-only
 * save. Resolves with the real outcome — new records saved, a mix saved
 * ('partial'), corrections only ('review'), or everything already
 * present ('matched') — so callers report what actually happened. */
export async function saveTrialDraft(draft: Record<string, unknown>, expectedAccount: string): Promise<TrialSaveOutcome> {
  // Stamp the attempt BEFORE the first write of any kind: if this
  // save is interrupted — a 401 expiring the session, a dropped
  // request, a closed tab — the stamp survives and no later sign-in
  // may replay the draft automatically.
  await markCarryoverAttempted()
  await claimMeasurement()
  // The intended account travels with every operation, and each one
  // re-checks it server-side against the account actually making the
  // request: the session cookie is shared across tabs, so if another
  // tab swapped the session after the caller established the identity,
  // the first operation after the swap refuses and nothing is derived
  // or written for the wrong account.
  const { changes, blocked } = await api.draftChanges(draft, expectedAccount)
  if (blocked) throw new Error('Your preview needs review. Import the files again to resolve the findings.')
  const additions = changes.filter(c => c.action === 'create')
  if (additions.length) {
    const preview = await api.previewChanges(additions, expectedAccount)
    if (!preview.confirm) throw new Error('Your preview could not be confirmed. Import the files again to review it.')
    const token = await measurementToken()
    await api.applyChanges(additions, preview.confirm, token, productMeasurementAllowed(), expectedAccount)
    pingConverted()
  }
  const outcome: TrialSaveOutcome = additions.length ? (changes.some(c => c.action !== 'create') ? 'partial' : 'saved') : changes.length ? 'review' : 'matched'
  await platform.storage.remove(PENDING_ACCOUNT_KEY)
  await platform.storage.remove(FAILED_KEY)
  await platform.storage.remove(ATTEMPTED_KEY)
  await platform.storage.set('trial_carryover_result', outcome)
  await platform.storage.remove('trial_preview')
  await platform.storage.remove(STORAGE_KEY)
  return outcome
}
