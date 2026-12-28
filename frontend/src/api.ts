import type { PlannedEvent } from './app/pages/Retirement.math.ts'
import type { DashboardSnapshot, DashboardChartsData } from './app/pages/Dashboard.types.ts'
import { apiUrl } from './config.ts'
import { logApiFailure, noteErrorRef, recordFailedWorkflow } from './scaffold/reportLog.ts'
import { platform } from './platform/index.ts'
import type { PushRegistration } from './platform/index.ts'

export interface ExpenseSale {
  date: string
  shares: number
  price_per_share: number
  price_date: string
  price_is_estimate: boolean
  gross_proceeds: number
  estimated_tax: number
  net_proceeds: number
}

interface ExpenseFundingEstimate {
  event_id: string
  title: string
  due_date: string
  initial_cash: number
  first_month_only: boolean
  monthly_cost: number
  months_to_save: number
  sale: ExpenseSale | null
}

export interface ExpenseFundingOptions extends ExpenseFundingEstimate {
  confirmation: string
  sale_unavailable: string | null
}

export interface ExpenseFundingPlan extends ExpenseFundingEstimate {
  method: 'savings' | 'epic'
}

interface RetirementParamsResponse {
  params: Record<string, unknown> | null
  funding_plans?: Record<string, ExpenseFundingPlan>
}

export interface AiConnection {
  id: number
  client_name: string
  scopes: string[]
  created_at: string | null
  last_used_at: string | null
}

export interface AiActivityEntry {
  id: number
  client_name: string
  event: 'tool_call' | 'connected' | 'disconnected'
  tool: string | null
  outcome: string
  at: string | null
}

export interface McpUserUsage {
  user_id: number
  email: string
  connections: number
  clients: string[]
  last_used_at: string | null
  calls_7d: number
  calls_30d: number
}

export interface McpToolUsage {
  tool: string
  calls_7d: number
  calls_30d: number
}

export interface McpUsageReport {
  users: McpUserUsage[]
  tools: McpToolUsage[]
  calls_24h: number
  calls_7d: number
  calls_30d: number
  errors_7d: number
  denied_7d: number
  audit_rows: number
}

export type McpMatchType = 'exact' | 'prefix' | 'host' | 'loopback'

export interface McpHost {
  id: number
  label: string
  pattern: string
  match_type: McpMatchType
  enabled: boolean
}

export interface McpRejectedRedirect {
  id: number
  redirect_uri: string
  client_name: string | null
  reason: string | null
  attempts: number
  first_seen: string | null
  last_seen: string | null
}

export interface McpActionRequest {
  id: number
  action: 'add_redirect_rule' | 'enable_redirect_rule' | string
  description: string
  consequence?: string | null
  label?: string | null
  match_type?: string | null
  pattern?: string | null
  rule_id?: number | null
  announcement?: {
    announcement_id: number
    subject: string
    body: string
    sender: string
    recipient_count: number
    recipient_email: string | null
    retry: boolean
  } | null
  reason: string | null
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'failed' | 'cancelled'
  client_name: string | null
  /** Server-recorded filing connection (#826): the client name on the
   * grant that filed this request and the account that authorized it.
   * Unlike client_name, these are stamped by the server, not claimed. */
  filed_by_account?: string | null
  filed_by_client?: string | null
  filed_connection_active?: boolean
  outcome: string | null
  decided_by: string | null
  requested_at: string | null
  decided_at: string | null
}

export interface McpSettings {
  enabled: boolean
  hosts: McpHost[]
  rejected: McpRejectedRedirect[]
  requests?: McpActionRequest[]
  request_history?: McpActionRequest[]
  connections: number
}

export class ConflictError extends Error {
  currentVersion: number
  constructor(currentVersion: number) {
    super('modified_elsewhere')
    this.name = 'ConflictError'
    this.currentVersion = currentVersion
  }
}

/** True if a session is believed to exist locally. Delegated to the platform. */
export function isLoggedIn(): boolean {
  return platform.auth.isLoggedIn()
}

/**
 * Issue an API request. Resolves the path against API_BASE and applies whatever
 * the platform uses to authenticate. Returns the raw Response with no status
 * handling — callers that want the standard handling use apiFetch/apiFetchBlob.
 */
export async function apiFetchRaw(path: string, init?: RequestInit): Promise<Response> {
  const headers: Record<string, string> = {
    ...Object.fromEntries(new Headers(init?.headers).entries()),
    ...platform.auth.authHeaders(),
  }
  if (init?.body && typeof init.body === 'string') {
    headers['Content-Type'] = 'application/json'
  }

  const send = () => fetch(apiUrl(path), { ...init, headers, credentials: platform.auth.credentials })
  let response = await send()
  const replayable = !(typeof ReadableStream !== 'undefined' && init?.body instanceof ReadableStream)
  // The server emits this hint only when the account guard refused the request
  // before its handler ran. Version conflicts have no retry hint.
  for (let retry = 0; retry < 2 && replayable && response.status === 409 && response.headers.get('Retry-After') === '1'; retry++) {
    await new Promise(resolve => setTimeout(resolve, 1000))
    init?.signal?.throwIfAborted()
    response = await send()
  }
  return response
}

/**
 * Shared non-2xx handling. `fallbackLabel` shapes the message when the server
 * sends no detail, so callers can keep a specific message ("Export failed (500)")
 * instead of a bare status.
 */
async function throwForStatus(
  resp: Response,
  fallbackLabel?: string,
  reqPath?: string,
  method = 'GET',
): Promise<void> {
  if (resp.ok) return

  // Record every failure in the report trail before handling it, so a person
  // who reports a problem two clicks later still carries the evidence.
  const failedPath = reqPath ?? resp.url ?? ''

  if (resp.status === 401) {
    logApiFailure(method, failedPath, 401)
    platform.auth.onUnauthorized()
    throw new Error('Unauthorized')
  }

  // HTTP 409 also represents domain conflicts (duplicate records, attached
  // loans, user-owned repayment sales). Treat only the explicit version
  // marker as an optimistic-concurrency conflict; preserve other details.
  if (resp.status === 409 && !resp.headers.has('Retry-After')) {
    let currentVersion = 0
    let versionConflict = false
    try {
      const body = await resp.clone().json()
      if (typeof body?.current_version === 'number') {
        currentVersion = body.current_version
        versionConflict = true
      }
      if (body?.detail === 'modified_elsewhere') versionConflict = true
    } catch { /* no json body; use the ordinary error fallback */ }
    if (versionConflict) {
      logApiFailure(method, failedPath, 409)
      throw new ConflictError(currentVersion)
    }
  }

  let detail = fallbackLabel ? `${fallbackLabel} (${resp.status})` : `Error ${resp.status}`
  let errorRef: string | null = null
  try {
    const body = await resp.json()
    if (typeof body?.error_ref === 'string') {
      errorRef = body.error_ref
      noteErrorRef(errorRef)
    }
    if (body?.detail) {
      if (typeof body.detail === 'string') {
        detail = body.detail
      } else if (Array.isArray(body.detail)) {
        detail = body.detail.map((e: { msg?: string }) => e.msg ?? JSON.stringify(e)).join('; ')
      } else if (typeof body.detail.message === 'string') {
        detail = body.detail.message
      } else {
        detail = JSON.stringify(body.detail)
      }
    }
  } catch { /* no json body */ }
  logApiFailure(method, failedPath, resp.status, errorRef)
  throw new Error(detail)
}

export async function apiFetch<T>(
  path: string,
  init?: RequestInit,
  fallbackLabel?: string,
): Promise<T> {
  const resp = await apiFetchRaw(path, init)
  if (!resp.ok && typeof window !== 'undefined') recordFailedWorkflow(path, init, resp.status)
  await throwForStatus(resp, fallbackLabel, path, init?.method)
  const result = resp.status === 204 ? undefined : await resp.json()
  if (typeof window !== 'undefined' && ['POST', 'PUT', 'DELETE'].includes(init?.method ?? 'GET')) {
    const record = path.match(/^\/api\/(grants|loans|sales|loan-payments|prices)(?:\/\d+)?(?:\/with-payoff|\/execute-payoff)?(?:\?.*)?$/)
    const flow = path.match(/^\/api\/flows\/(new-purchase|add-bonus|annual-price|growth-price)$/)
    if (record || flow) {
      const title = path.includes('execute-payoff') ? 'Loan payoff recorded.' : `${record?.[1] === 'loan-payments' ? 'Loan payment' : record?.[1] === 'grants' || flow?.[1] === 'add-bonus' ? 'Grant' : flow?.[1] === 'new-purchase' ? 'Purchase and loan' : record?.[1] === 'loans' ? 'Loan' : record?.[1] === 'sales' ? 'Sale' : 'Share price'} ${init?.method === 'DELETE' ? 'removed' : 'saved'}.`
      window.dispatchEvent(new CustomEvent('equity-task-saved', { detail: flow?.[1] === 'growth-price' ? 'Share price estimates saved.' : title }))
    }
  }
  return result as T
}

/** Error-checked request returning the body as a Blob, for file downloads. */
export async function apiFetchBlob(
  path: string,
  fallbackLabel?: string,
  init?: RequestInit,
): Promise<Blob> {
  const resp = await apiFetchRaw(path, init)
  await throwForStatus(resp, fallbackLabel, path, init?.method)
  return resp.blob()
}

// --- Types ---

export interface PushStatus {
  /** Whether the calling device itself has a live subscription. */
  registered_here: boolean
  /** How many devices this account has subscribed, including this one. */
  total_devices: number
  /** Whether the person wants push where their devices allow it. */
  intent: boolean
  offer_dismissed?: boolean
}

export interface DashboardData {
  summary_sentences?: string[]
  starter_questions?: string[]
  price_is_estimate?: boolean
  price_effective_date?: string | null
  expected_announcement_date?: string | null
  announced_date?: string | null
  current_price: number | null
  account_empty?: boolean
  next_step?: {tool: string; message: string}
  total_shares: number
  total_income: number
  total_cap_gains: number
  total_loan_principal: number
  total_tax_paid: number
  cash_received: number
  interest_deduction_total?: number
  tax_savings_from_deduction?: number
  loan_payment_by_year: { year: string; payoff_sale: number; cash_in: number }[]
  next_event: { date: string; event_type: string } | null
}

export interface TimelineEvent {
  date: string
  grant_year: number | null
  grant_type: string | null
  event_type: string
  granted_shares: number | null
  grant_price: number | null
  exercise_price: number | null
  vested_shares: number | null
  price_increase: number
  share_price: number
  cum_shares: number
  income: number
  cum_income: number
  vesting_cap_gains: number
  price_cap_gains: number
  total_cap_gains: number
  cum_cap_gains: number
  // Loan Payoff enrichment
  loan_db_id?: number | null
  cash_due?: number | null
  covered_by_sale?: boolean
  status?: 'covered' | 'planned' | 'refinanced'
  // Early Loan Payment fields
  loan_id?: number | null
  amount?: number | null
  notes?: string | null
  // Sale event fields
  gross_proceeds?: number | null
  estimated_tax?: number | null
  st_shares?: number | null
  actual_tax_paid?: number | null
  sale_id?: number | null
  is_generated?: boolean
  // 83(b) election (bonus/free grants with price=0 who elected 83b at grant time)
  election_83b?: boolean
  // Estimated price (Share Price events from projected prices)
  is_estimate?: boolean
  price_is_estimate?: boolean
  expected_announcement_date?: string | null
  announced_date?: string | null
  // Projected liquidation
  is_projected?: boolean
  outstanding_loan_principal?: number | null
  unvested_cost_proceeds?: number | null
  // Refinanced loan payoff
  refinanced?: boolean
  // Investment interest deduction (when enabled in settings)
  interest_deduction_applied?: number
  interest_deduction_on_stcg?: number
  interest_deduction_on_ltcg?: number
  adjusted_total_cap_gains?: number
  adjusted_cum_cap_gains?: number
}

export interface ExitSaleSummary {
  actual_tax_paid?: number | null
  date: string
  shares: number
  price_per_share: number
  proceeds: number
  estimated_tax: number
  loan_payoff: number
  net: number
}

export interface ExitSummary {
  /** Cash from the exit liquidation only, excluding historical sale proceeds. */
  liquidation_net_cash?: number
  liquidation_shortfall?: number
  vested_shares: number
  share_price: number
  gross_vested: number
  unvested_cost_proceeds: number
  liquidation_tax: number
  outstanding_principal: number
  outstanding_accrued_interest: number
  /** Projected Tax loans still open at the exit. */
  outstanding_projected_loans?: number
  /** Projected payoffs before the exit with no real loan to carry their sale. */
  projected_payoffs_before_exit?: number
  interest_paid_through_exit?: number
  interest_deducted?: number
  prior_sales: ExitSaleSummary[]
  prior_sales_net: number
  income_tax: number
  deduction_savings: number
  investment_interest_method?: 'accrual' | 'cash'
  deduction_years: number[]
  deduction_excluded_years: number[]
  net_cash: number
}

export interface GrantEntry {
  id: number
  version: number
  year: number
  type: string
  shares: number
  price: number
  /** First vesting date and number of dates — the summary of `vesting`. */
  vest_start: string
  periods: number
  /** The schedule itself: one row per vesting date. */
  vesting: VestingDate[]
  exercise_date: string
  dp_shares: number
  election_83b: boolean
}

export interface VestingDate {
  date: string
  shares: number
}

/** A new grant: its schedule as rows, or a first date and count for equal yearly parts. */
export type GrantInput = Omit<GrantEntry, 'id' | 'version' | 'vesting' | 'vest_start' | 'periods'> & (
  { vesting: VestingDate[]; vest_start?: never; periods?: never } |
  { vest_start: string; periods: number; vesting?: never }
)

export interface PriceEntry {
  id: number
  version: number
  effective_date: string
  price: number
  is_estimate?: boolean
  expected_announcement_date?: string | null
  announced_date?: string | null
}

export interface LoanEntry {
  id: number
  version: number
  grant_year: number
  grant_type: string
  loan_type: string
  loan_year: number
  amount: number
  interest_rate: number
  due_date: string
  loan_number: string | null
  refinances_loan_id: number | null
  /** When the money was advanced, from the loan agreement; interest accrues from here. */
  disbursed_on?: string | null
}

export interface SmartTip {
  type: 'deduction' | 'method'
  title: string
  description: string
  savings: number
  apply: Record<string, unknown>
}

// --- API ---

function post<T>(path: string, body: object) {
  return apiFetch<T>(path, { method: 'POST', body: JSON.stringify(body) })
}

function put<T>(path: string, body: object, signal?: AbortSignal) {
  return apiFetch<T>(path, { method: 'PUT', body: JSON.stringify(body), ...(signal ? { signal } : {}) })
}

function del(path: string) {
  return apiFetch<void>(path, { method: 'DELETE' })
}

/** Where a report was raised from. Shapes nothing but the admin's triage. */
export type ReportSource = 'manual' | 'toast' | 'crash' | 'import' | 'request'

export interface ReportPayload {
  message: string
  path?: string
  source?: ReportSource
  error_ref?: string | null
  error_message?: string | null
  include_details?: boolean
  email?: string | null
  user_agent?: string | null
  app_version?: string | null
  client_log?: string | null
}

/**
 * Send a problem report. Deliberately outside the `api` object and unauthenticated:
 * it has to work on the login page, and it has to work when the session is the
 * thing that is broken.
 */
export interface ReportConsent {
  share_diagnostics: boolean
  attach_documents: boolean
  workflow?: string
  documents: { name: string; base64: string }[]
}

export function submitReport(body: ReportPayload, consent?: ReportConsent) {
  return apiFetch<{ id: number; error_ref: string | null }>(consent ? '/api/report/with-consent' : '/api/report', {
    method: 'POST',
    body: JSON.stringify({ ...body, ...consent }),
  }, 'Could not send report')
}

export const api = {
  // OIDC / PKCE auth flow
  getProviders: () =>
    apiFetch<Array<{ name: string; label: string }>>('/api/auth/providers'),
  getLoginUrl: (provider: string, codeChallenge: string, redirectUri: string, state: string) => {
    const params = new URLSearchParams({ provider, code_challenge: codeChallenge, redirect_uri: redirectUri, state })
    return apiFetch<{ authorization_url: string }>(`/api/auth/login?${params}`)
  },
  exchangeCode: (provider: string, code: string, codeVerifier: string, redirectUri: string) =>
    // The web flow gets its credential as an HttpOnly cookie; access_token is
    // reserved for clients that cannot use cookies (a native shell).
    post<{ ok: boolean; access_token?: string; account_id?: number }>('/api/auth/callback', { provider, code, code_verifier: codeVerifier, redirect_uri: redirectUri }),
  refreshSession: () => post<{ ok: boolean }>('/api/auth/refresh', {}),
  logoutEverywhere: () => post<{ ok: boolean }>('/api/auth/logout-everywhere', {}),

  getDashboard: () => apiFetch<DashboardData>('/api/dashboard'),
  getDashboardCharts: () => apiFetch<DashboardChartsData>('/api/dashboard/charts'),
  getSharedDashboardCharts: (invId: number) => apiFetch<DashboardChartsData>(`/api/sharing/view/${invId}/dashboard/charts`),
  getDashboardSnapshot: (asOf: string) => apiFetch<DashboardSnapshot>(`/api/dashboard?as_of=${encodeURIComponent(asOf)}&include_charts=false`),
  getEvents: () => apiFetch<TimelineEvent[]>('/api/events'),

  // Grants
  getGrants: () => apiFetch<GrantEntry[]>('/api/grants'),
  createGrant: (data: GrantInput) => post<GrantEntry>('/api/grants', data),
  updateGrant: (id: number, data: Partial<Omit<GrantEntry, 'id'>>) => put<GrantEntry>(`/api/grants/${id}`, data),

  // Change sets: several edits previewed, then applied all or nothing.
  previewChanges: (changes: Change[], expectedAccount?: string) =>
    post<ChangeResult>('/api/changes/preview', { changes, ...(expectedAccount ? { expected_account: expectedAccount } : {}) }),
  applyChanges: (changes: Change[], confirm: string, onboardingToken?: string, fromTrial = false, expectedAccount?: string) =>
    post<ChangeResult>('/api/changes/apply', { changes, confirm, ...(onboardingToken ? {onboarding_token: onboardingToken} : {}), ...(fromTrial ? {from_trial: true} : {}), ...(expectedAccount ? { expected_account: expectedAccount } : {}) }),
  draftChanges: (draft: Record<string, unknown>, expectedAccount?: string) =>
    post<DraftChanges>('/api/epic-import/changes', { draft, ...(expectedAccount ? { expected_account: expectedAccount } : {}) }),
  deleteGrant: (id: number) => del(`/api/grants/${id}`),

  // Loans
  getLoans: () => apiFetch<LoanEntry[]>('/api/loans'),
  createLoan: (data: Omit<LoanEntry, 'id' | 'version'>, generatePayoffSale = true) =>
    post<LoanEntry>(`/api/loans?generate_payoff_sale=${generatePayoffSale}`, data),
  createLoanWithPayoff: (data: Omit<LoanEntry, 'id' | 'version'>, payoffSale: PayoffSaleOptions) =>
    post<LoanEntry>('/api/loans/with-payoff', { loan: data, payoff_sale: payoffSale }),
  updateLoan: (id: number, data: Partial<Omit<LoanEntry, 'id'>>, regeneratePayoffSale = false) =>
    put<LoanEntry>(`/api/loans/${id}?regenerate_payoff_sale=${regeneratePayoffSale}`, data),
  updateLoanWithPayoff: (id: number, data: Partial<Omit<LoanEntry, 'id'>>, payoffSale: PayoffSaleOptions) =>
    put<LoanEntry>(`/api/loans/${id}/with-payoff`, { loan: data, payoff_sale: payoffSale }),
  deleteLoan: (id: number) => del(`/api/loans/${id}`),
  regenerateAllPayoffSales: () => apiFetch<{ updated: number; created: number; skipped_user_owned: number }>('/api/loans/regenerate-all-payoff-sales', { method: 'POST' }),
  getLoanPayoffSuggestion: (loanId: number, payoffDate?: string) => apiFetch<LoanPayoffSuggestion>(`/api/loans/${loanId}/payoff-sale-suggestion${payoffDate ? `?payoff_date=${payoffDate}` : ''}`),
  executePayoff: (loanId: number, payoffDate?: string) => apiFetch<SaleEntry>(`/api/loans/${loanId}/execute-payoff${payoffDate ? `?payoff_date=${payoffDate}` : ''}`, { method: 'POST' }),

  // Loan Payments
  getLoanPayments: (loanId?: number) =>
    apiFetch<LoanPaymentEntry[]>(loanId != null ? `/api/loan-payments?loan_id=${loanId}` : '/api/loan-payments'),
  createLoanPayment: (data: Omit<LoanPaymentEntry, 'id' | 'version'>) =>
    post<LoanPaymentEntry>('/api/loan-payments', data),
  updateLoanPayment: (id: number, data: Partial<Omit<LoanPaymentEntry, 'id'>>) =>
    put<LoanPaymentEntry>(`/api/loan-payments/${id}`, data),
  deleteLoanPayment: (id: number) => del(`/api/loan-payments/${id}`),

  // Prices
  getPrices: () => apiFetch<PriceEntry[]>('/api/prices'),
  createPrice: (data: Omit<PriceEntry, 'id' | 'version'>) => post<PriceEntry>('/api/prices', data),
  updatePrice: (id: number, data: Partial<Omit<PriceEntry, 'id'>>) => put<PriceEntry>(`/api/prices/${id}`, data),
  deletePrice: (id: number) => del(`/api/prices/${id}`),
  growthPrice: (data: { annual_growth_pct: number; first_date: string; through_date: string; announcement_month?: number; announcement_day?: number }) =>
    post<PriceEntry[]>('/api/flows/growth-price', data),

  // Quick flows
  newPurchase: (data: {
    year: number; shares: number; price: number; vest_start: string;
    periods: number; exercise_date: string; dp_shares?: number;
    loan_amount?: number; loan_rate?: number; loan_due_date?: string; loan_number?: string;
    generate_payoff_sale?: boolean;
    payoff_sale?: PayoffSaleOptions;
  }) => post<{ grant: GrantEntry; loan?: LoanEntry }>('/api/flows/new-purchase', data),

  addBonus: (data: {
    year: number; shares: number; price?: number; vest_start: string;
    periods: number; exercise_date: string; election_83b?: boolean;
  }) => post<GrantEntry>('/api/flows/add-bonus', data),

  annualPrice: (data: Omit<PriceEntry, 'id' | 'version'>) =>
    post<PriceEntry>('/api/flows/annual-price', data),

  // User info
  getMe: () => apiFetch<{ id: number; email: string; name: string; is_admin: boolean; is_content_admin: boolean; shared_accounts?: SharedAccount[]; date_of_birth?: string | null; reviewer_account?: { platform: string; scenario: string; status: string }; staging_account?: { initialized: boolean; synthetic: boolean; scenario: string | null; generation: string | null } }>('/api/me'),
  updateProfile: (body: { date_of_birth?: string | null }, signal?: AbortSignal) => apiFetch<{ date_of_birth: string | null }>('/api/me/profile', { method: 'PATCH', body: JSON.stringify(body), ...(signal ? { signal } : {}) }),
  getRetirementParams: () => apiFetch<RetirementParamsResponse>('/api/retirement/params'),
  saveRetirementParams: (params: Record<string, unknown>, signal?: AbortSignal) => put<RetirementParamsResponse>('/api/retirement/params', { params, preserve_planned_expenses: true }, signal),
  savePlannedExpenses: (plannedEvents: PlannedEvent[]) =>
    apiFetch<RetirementParamsResponse>('/api/retirement/params', { method: 'PATCH', body: JSON.stringify({ plannedEvents }) }),
  getExpenseFundingPlans: () => apiFetch<Record<string, ExpenseFundingPlan>>('/api/retirement/expense-funding'),
  getExpenseFundingOptions: (expenseId: string, signal: AbortSignal) =>
    apiFetch<ExpenseFundingOptions>(`/api/retirement/expense-funding/${encodeURIComponent(expenseId)}`, { signal }),
  confirmExpenseFunding: (expenseId: string, method: ExpenseFundingPlan['method'], confirmation: string) =>
    post<ExpenseFundingPlan>(`/api/retirement/expense-funding/${encodeURIComponent(expenseId)}`, { method, confirmation }),
  clearExpenseFunding: (expenseId: string) =>
    apiFetch<void>(`/api/retirement/expense-funding/${encodeURIComponent(expenseId)}`, { method: 'DELETE' }),
  getCompEntries: () => apiFetch<{ entries: unknown }>('/api/retirement/comp-entries'),
  saveCompEntries: (entries: unknown, signal?: AbortSignal) => put<{ entries: unknown }>('/api/retirement/comp-entries', { entries }, signal),
  getDashboardPrefs: () => apiFetch<{ prefs: Record<string, unknown> }>('/api/dashboard-prefs'),
  saveDashboardPrefs: (prefs: Record<string, unknown>, signal?: AbortSignal) => put<{ prefs: Record<string, unknown> }>('/api/dashboard-prefs', { prefs }, signal),
  getSharedProfile: (invId: number) => apiFetch<{ name: string | null; date_of_birth: string | null }>(`/api/sharing/view/${invId}/profile`),
  getSharedRetirementParams: (invId: number) => apiFetch<RetirementParamsResponse>(`/api/sharing/view/${invId}/retirement-params`),
  getSharedCompEntries: (invId: number) => apiFetch<{ entries: unknown }>(`/api/sharing/view/${invId}/comp-entries`),
  getSharedDashboardPrefs: (invId: number) => apiFetch<{ prefs: Record<string, unknown> }>(`/api/sharing/view/${invId}/dashboard-prefs`),

  // Push notifications
  pushSubscribe: (subscription: PushRegistration) =>
    post<{ id: number; endpoint: string }>('/api/push/subscribe', subscription),
  pushUnsubscribe: (subscription: PushRegistration) =>
    apiFetch<void>('/api/push/subscribe', { method: 'DELETE', body: JSON.stringify(subscription) }),
  /** Device truth (registered_here) plus account context (total_devices, intent).
   *  POST because the body carries this device's push endpoint, which we keep
   *  out of URLs and therefore out of access logs. */
  pushStatus: (endpoint?: string) =>
    post<PushStatus>('/api/push/status', endpoint ? { endpoint } : {}),
  pushSetIntent: (enabled: boolean) => put<{ intent: boolean }>('/api/push/intent', { enabled }),
  pushTest: () => post<{ sent: number }>('/api/push/test', {}),

  // Email notifications
  getAnnouncementPref: () => apiFetch<{ enabled: boolean }>('/api/notifications/announcements'),
  setAnnouncementPref: (enabled: boolean) =>
    put<{ enabled: boolean }>(`/api/notifications/announcements?enabled=${enabled}`, {}),
  setAnnualSummaryPref: (enabled: boolean) => put<{ annual_summary_enabled: boolean }>(`/api/notifications/annual-summary?enabled=${enabled}`, {}),
  getEmailPref: () => apiFetch<{ enabled: boolean; advance_days: number; annual_summary_enabled?: boolean; offers_dismissed?: boolean }>('/api/notifications/email'),
  setEmailPref: (enabled: boolean) =>
    put<{ enabled: boolean; advance_days: number }>(`/api/notifications/email?enabled=${enabled}`, {}),
  setAdvanceDays: (advance_days: number) =>
    put<{ enabled: boolean; advance_days: number }>(`/api/notifications/advance-days?advance_days=${advance_days}`, {}),

  // Account
  resetMyData: () => apiFetch<void>('/api/me/reset', { method: 'POST' }),
  deleteMyAccount: () => apiFetch<void>('/api/me', { method: 'DELETE' }),

  // Sales
  getSaleLots: (sale_date: string) =>
    apiFetch<SaleLots>(`/api/sales/lots?sale_date=${encodeURIComponent(sale_date)}`),
  previewSale: (data: Partial<SaleEntry> & { target_net_cash?: number; exclude_sale_id?: number }) =>
    post<SaleEstimate>('/api/sales/estimate', data),
  getTrancheAllocation: (params: { loan_id?: number; use_payoff_default?: boolean; exclude_sale_id?: number; lt_holding_days?: number; sale_date: string; shares: number; method: string; grant_year?: number; grant_type?: string }) => {
    const q = new URLSearchParams({ sale_date: params.sale_date, shares: String(params.shares), method: params.method })
    if (params.loan_id != null) q.set('loan_id', String(params.loan_id))
    if (params.use_payoff_default) q.set('use_payoff_default', 'true')
    if (params.exclude_sale_id != null) q.set('exclude_sale_id', String(params.exclude_sale_id))
    if (params.lt_holding_days != null) q.set('lt_holding_days', String(params.lt_holding_days))
    if (params.grant_year != null) q.set('grant_year', String(params.grant_year))
    if (params.grant_type != null) q.set('grant_type', params.grant_type)
    return apiFetch<TrancheAllocation>(`/api/sales/tranche-allocation?${q}`)
  },
  estimateSale: (params: { price_per_share: number; target_net_cash?: number; shares?: number; sale_date?: string; loan_id?: number; grant_year?: number; grant_type?: string }) => {
    const q = new URLSearchParams({
      price_per_share: String(params.price_per_share),
      ...(params.target_net_cash != null ? { target_net_cash: String(params.target_net_cash) } : {}),
      ...(params.shares != null ? { shares: String(params.shares) } : {}),
      ...(params.sale_date != null ? { sale_date: params.sale_date } : {}),
      ...(params.loan_id != null ? { loan_id: String(params.loan_id) } : {}),
      ...(params.grant_year != null ? { grant_year: String(params.grant_year) } : {}),
      ...(params.grant_type != null ? { grant_type: params.grant_type } : {}),
    })
    return apiFetch<SaleEstimate>(`/api/sales/estimate?${q}`)
  },
  getSales: () => apiFetch<SaleEntry[]>('/api/sales'),
  createSale: (data: Omit<SaleEntry, 'id' | 'version'>) => post<SaleEntry>('/api/sales', data),
  updateSale: (id: number, data: Partial<Omit<SaleEntry, 'id'>>) => put<SaleEntry>(`/api/sales/${id}`, data),
  deleteSale: (id: number) => del(`/api/sales/${id}`),
  getSaleTax: (id: number) => apiFetch<TaxBreakdown>(`/api/sales/${id}/tax`),
  getAllSaleTaxes: () => apiFetch<Record<number, TaxBreakdown>>('/api/sales/tax'),
  getRemainingHoldings: (asOf: string) =>
    apiFetch<GrantHoldingShares[]>(`/api/sales/holdings?as_of=${encodeURIComponent(asOf)}`),

  // Tax Settings
  getTaxSettings: () => apiFetch<TaxSettings>('/api/tax-settings'),
  updateTaxSettings: (data: Partial<TaxSettings>) => put<TaxSettings>('/api/tax-settings', data),

  previewExitPriceScenario: (date: string, appreciation: number) => {
    const query = new URLSearchParams({ date, annual_appreciation: String(appreciation) })
    return apiFetch<ExitPreview | null>(`/api/preview-exit/price-scenario?${query}`)
  },
  previewExit: (date: string) => apiFetch<ExitPreview | null>(`/api/preview-exit?date=${encodeURIComponent(date)}`),
  previewDeduction: (enabled: boolean, asOf: string, includeExit: boolean, pastYearCutoff?: number) => {
    const query = new URLSearchParams({enabled: String(enabled), as_of: asOf, include_exit: String(includeExit)})
    if (pastYearCutoff != null) {
      query.set('exclude_past', 'true')
      query.set('past_year_cutoff', String(pastYearCutoff))
    }
    return apiFetch<DeductionPreview | null>(`/api/preview-deduction?${query}`)
  },

  // Wizard content (read by any logged-in user; writes gated by content-admin)
  getContent: () => apiFetch<ContentBlob>('/api/content'),
  createGrantTemplate: (data: GrantTemplateCreate) =>
    post<{ id: number }>('/api/content/grant-templates', data),
  updateGrantTemplate: (id: number, data: Partial<GrantTemplateCreate>) =>
    put<{ id: number }>(`/api/content/grant-templates/${id}`, data),
  deleteGrantTemplate: (id: number) => del(`/api/content/grant-templates/${id}`),
  createBonusVariant: (data: Omit<BonusScheduleVariant, 'id'>) =>
    post<{ id: number }>('/api/content/bonus-schedule-variants', data),
  updateBonusVariant: (id: number, data: Partial<Omit<BonusScheduleVariant, 'id'>>) =>
    put<{ id: number }>(`/api/content/bonus-schedule-variants/${id}`, data),
  deleteBonusVariant: (id: number) => del(`/api/content/bonus-schedule-variants/${id}`),
  createLoanRate: (data: LoanRateCreate) =>
    post<{ id: number }>('/api/content/loan-rates', data),
  updateLoanRate: (id: number, data: Partial<LoanRateCreate>) =>
    put<{ id: number }>(`/api/content/loan-rates/${id}`, data),
  deleteLoanRate: (id: number) => del(`/api/content/loan-rates/${id}`),
  createLoanRefinance: (data: LoanRefinanceCreate) =>
    post<{ id: number }>('/api/content/loan-refinances', data),
  updateLoanRefinance: (id: number, data: Partial<LoanRefinanceCreate>) =>
    put<{ id: number }>(`/api/content/loan-refinances/${id}`, data),
  deleteLoanRefinance: (id: number) => del(`/api/content/loan-refinances/${id}`),
  updateGrantProgramSettings: (data: Partial<GrantProgramSettings>) =>
    put<{ id: number }>('/api/content/grant-program-settings', data),

  // Admin: content-admin role management
  setContentAdmin: (userId: number, enabled: boolean) =>
    enabled
      ? apiFetch<void>(`/api/admin/users/${userId}/content-admin`, { method: 'POST' })
      : del(`/api/admin/users/${userId}/content-admin`),

  // Smart Tips
  getTips: () => apiFetch<SmartTip[]>('/api/tips'),
  recordTipAcceptance: (tip_type: string, savings_estimate: number) =>
    post<void>('/api/tips/accept', { tip_type, savings_estimate }),

  // Admin
  adminStats: () => apiFetch<AdminStats>('/api/admin/stats'),
  adminEmailSender: () => apiFetch<EmailSenderStatus>('/api/admin/email-sender'),
  adminSetEmailSender: (body: { display_name: string; email_address: string; expected_from: string }) =>
    put<EmailSenderStatus>('/api/admin/email-sender', body),
  adminEmailAnnouncements: (beforeId?: number) =>
    apiFetch<EmailAnnouncementSummary[]>(`/api/admin/email-announcements${beforeId ? `?before_id=${beforeId}` : ''}`),
  adminEmailAnnouncement: (id: number, failureBeforeId?: number) =>
    apiFetch<EmailAnnouncement>(`/api/admin/email-announcements/${id}${failureBeforeId ? `?failure_before_id=${failureBeforeId}` : ''}`),
  adminPreviewEmailAnnouncement: (body: { subject: string; body: string; recipient_email?: string }) =>
    post<EmailAnnouncement>('/api/admin/email-announcements', body),
  adminTestEmailAnnouncement: (id: number) =>
    post<{ accepted: boolean }>(`/api/admin/email-announcements/${id}/test`, {}),
  adminApproveEmailAnnouncement: (id: number, retry: boolean, expectedRound: number) =>
    post<EmailAnnouncement>(`/api/admin/email-announcements/${id}/approve`, { retry, expected_round: expectedRound }),
  adminDeploymentStatus: () => apiFetch<DeploymentStatus>('/api/admin/deployment-status'),
  adminEdgeSummary: () => apiFetch<EdgeSummary>('/api/admin/edge-summary'),
  adminBackupStatus: () => apiFetch<BackupStatus>('/api/admin/backups'),
  adminRecoveryStatus: () => apiFetch<RecoveryStatus>('/api/admin/backups/recovery/status'),
  adminRecoveryTest: (request: SealedRecoveryRequest) => apiFetch<{ queued: boolean; job_id: string; run_id: string }>(
    '/api/admin/backups/recovery/test', { method: 'POST', body: JSON.stringify(request) }),
  adminSaveBackupSettings: (settings: BackupSettings, expected_revision: string | null) =>
    apiFetch<BackupStatus>('/api/admin/backups/settings', { method: 'PUT', body: JSON.stringify({ ...settings, expected_revision }) }),
  adminRunBackup: () => apiFetch<{ queued: boolean }>('/api/admin/backups/run', { method: 'POST' }),
  adminRecordRestoreTest: (run_id: string) => apiFetch<BackupStatus>('/api/admin/backups/restore-test', {
    method: 'POST', body: JSON.stringify({ run_id, confirmed: true }),
  }),
  adminUsers: (q = '', limit = 10, offset = 0) =>
    apiFetch<AdminUserListResponse>(`/api/admin/users?q=${encodeURIComponent(q)}&limit=${limit}&offset=${offset}`),
  adminDeleteUser: (id: number) => del(`/api/admin/users/${id}`),
  adminListBlocked: () => apiFetch<BlockedEmailEntry[]>('/api/admin/blocked'),
  adminBlockEmail: (email: string, reason: string) =>
    post<BlockedEmailEntry>('/api/admin/blocked', { email, reason }),
  adminUnblock: (id: number) => del(`/api/admin/blocked/${id}`),
  adminErrors: (limit = 50) => apiFetch<ErrorLogEntry[]>(`/api/admin/errors?limit=${limit}`),
  adminClearErrors: () => del('/api/admin/errors'),
  adminReports: (status = '', limit = 50) =>
    apiFetch<UserReportEntry[]>(`/api/admin/reports?limit=${limit}${status ? `&status=${status}` : ''}`),
  adminPrivateReport: (id: number, signal?: AbortSignal) =>
    apiFetch<PrivateReport>(`/api/admin/reports/${id}/sensitive`, { signal, cache: 'no-store' }),
  adminPrivateReportDocument: (id: number, documentId: number) =>
    apiFetchBlob(`/api/admin/reports/${id}/sensitive/documents/${documentId}`, 'Could not download document', { cache: 'no-store' }),
  adminPrivateReportText: (id: number, documentId: number, signal?: AbortSignal) =>
    apiFetch<{ text: string; truncated: boolean }>(`/api/admin/reports/${id}/sensitive/documents/${documentId}?as_text=true`, { signal, cache: 'no-store' }),
  adminPurgePrivateReport: (id: number) => del(`/api/admin/reports/${id}/sensitive`),
  adminSetReportStatus: (id: number, status: 'new' | 'resolved') =>
    apiFetch<void>(`/api/admin/reports/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) }),
  adminDeleteReport: (id: number) => del(`/api/admin/reports/${id}`),
  adminTestNotify: (user_id: number, title: string, body: string) =>
    post<TestNotifyResult>('/api/admin/test-notify', { user_id, title, body }),
  adminMetrics: (hours = 72) => apiFetch<SystemMetricPoint[]>(`/api/admin/metrics?hours=${hours}`),
  adminRailwayMetrics: (hours = 72) => apiFetch<RailwayMetrics>(`/api/admin/railway-metrics?hours=${hours}`),
  adminDbTables: () => apiFetch<DbTableInfo[]>('/api/admin/db-tables'),
  adminTipsReport: () => apiFetch<TipsReport>('/api/admin/tips-report'),
  adminOnboardingFunnel: (days = 30) => apiFetch<OnboardingFunnel>(`/api/admin/onboarding-funnel?days=${days}`),
  adminOnboardingAction: (action: 'pause' | 'resume' | 'cleanup') => post('/api/admin/onboarding-action', {action, confirm: true}),
  adminTrialFunnel: (days = 30) => apiFetch<TrialFunnelReport>(`/api/admin/trial-funnel?days=${days}`),

  // Email & invitation admin
  adminEmailLookup: (email: string) =>
    apiFetch<EmailLookupResult>(`/api/admin/email-lookup?email=${encodeURIComponent(email)}`),
  adminUserDetail: (id: number) => apiFetch<UserDetail>(`/api/admin/users/${id}/detail`),
  adminClearOptOut: (id: number) => del(`/api/admin/opt-outs/${id}`),
  adminClearOptOutByEmail: (email: string) =>
    del(`/api/admin/opt-outs?email=${encodeURIComponent(email)}`),
  adminBlockSending: (userId: number, reason: string) =>
    post<{ blocked: boolean }>(`/api/admin/users/${userId}/block-sending`, { reason }),
  adminUnblockSending: (userId: number) =>
    del(`/api/admin/users/${userId}/block-sending`),
  adminResetInvitations: (userId: number) =>
    post<{ revoked_sent: number; access_removed: number }>(`/api/admin/users/${userId}/reset-invitations`, {}),
  adminReenableEmail: (userId: number) =>
    post<{ enabled: boolean }>(`/api/admin/users/${userId}/reenable-email`, {}),

  // Operational status — no auth required, polled by App.tsx
  status: () => apiFetch<{ maintenance: boolean }>('/api/status'),

  // Maintenance + key rotation
  adminGetMaintenance: () => apiFetch<{ active: boolean }>('/api/admin/maintenance'),
  adminSetMaintenance: (active: boolean) =>
    post<{ active: boolean }>('/api/admin/maintenance', { active }),
  adminGetEpicMode: () => apiFetch<{ active: boolean }>('/api/admin/epic-mode'),
  adminSetEpicMode: (active: boolean) =>
    post<{ active: boolean }>('/api/admin/epic-mode', { active }),
  adminGetFlexiblePayoff: () => apiFetch<{ active: boolean }>('/api/admin/flexible-payoff'),
  adminSetFlexiblePayoff: (active: boolean) =>
    post<{ active: boolean }>('/api/admin/flexible-payoff', { active }),
  // AI connections a user has authorized against their own account.
  getAiConnections: () => apiFetch<AiConnection[]>('/api/oauth/connections'),
  getAiActivity: () => apiFetch<AiActivityEntry[]>('/api/oauth/activity'),

  disconnectAi: (id: number) =>
    apiFetch<void>(`/api/oauth/connections/${id}`, { method: 'DELETE' }),

  // AI connections (MCP). Which providers may connect, and whether any may —
  // admin policy, so it lives in the database rather than the environment.
  adminGetMcp: () => apiFetch<McpSettings>('/api/admin/mcp'),
  adminGetMcpUsage: () => apiFetch<McpUsageReport>('/api/admin/mcp/usage'),
  adminSetMcpEnabled: (enabled: boolean) =>
    post<McpSettings>('/api/admin/mcp', { enabled }),
  adminAddMcpHost: (label: string, pattern: string, matchType?: McpMatchType) =>
    post<McpSettings>('/api/admin/mcp/hosts', { label, pattern, match_type: matchType ?? null }),
  adminDecideMcpRequest: (id: number, approve: boolean) =>
    post<McpSettings>(`/api/admin/mcp/requests/${id}/${approve ? 'approve' : 'reject'}`, {}),
  adminDismissRejectedRedirect: (id: number) =>
    apiFetch<McpSettings>(`/api/admin/mcp/rejected/${id}`, { method: 'DELETE' }),
  adminToggleMcpHost: (id: number, enabled: boolean) =>
    apiFetch<McpSettings>(`/api/admin/mcp/hosts/${id}`, {
      method: 'PATCH', body: JSON.stringify({ enabled }),
    }),
  adminDeleteMcpHost: (id: number) =>
    apiFetch<McpSettings>(`/api/admin/mcp/hosts/${id}`, { method: 'DELETE' }),

  adminRotationStatus: () =>
    apiFetch<{ snapshot_exists: boolean; maintenance_active: boolean }>('/api/admin/rotation-status'),
  adminRotationRestore: () =>
    post<{ restored: number }>('/api/admin/rotation-restore', {}),

  // ── Sharing ──────────────────────────────────────────────────────────────

  // Inviter actions
  sendInvite: (email: string) => post<InvitationEntry>('/api/sharing/invite', { email }),
  getSentInvitations: () => apiFetch<InvitationEntry[]>('/api/sharing/sent'),
  resendInvitation: (id: number) => post<InvitationEntry>(`/api/sharing/invite/${id}/resend`, {}),
  approveInvitation: (id: number, invitee_id: number, invitee_account_email: string) =>
    post<InvitationEntry>(`/api/sharing/invite/${id}/approve`, { invitee_id, invitee_account_email }),
  revokeInvitation: (id: number) => apiFetch<void>(`/api/sharing/invite/${id}`, { method: 'DELETE' }),

  // Invitee actions
  acceptInvite: (data: InvitationInput) => post<AcceptInviteResult>('/api/sharing/accept', data),
  getReceivedInvitations: () => apiFetch<ReceivedInvitation[]>('/api/sharing/received'),
  declineInvitation: (id: number) => apiFetch<void>(`/api/sharing/decline/${id}`, { method: 'POST' }),
  removeSharedAccess: (id: number) => apiFetch<void>(`/api/sharing/access/${id}`, { method: 'DELETE' }),
  setSharedNotify: (id: number, enabled: boolean) => put<{ enabled: boolean }>(`/api/sharing/access/${id}/notify`, { enabled }),

  // Public invite info (no auth)
  getInviteInfo: (params: { token?: string; code?: string }) => {
    const q = new URLSearchParams()
    if (params.token) q.set('token', params.token)
    if (params.code) q.set('code', params.code)
    return apiFetch<InviteInfoResult>(`/api/sharing/invite-info?${q}`)
  },

  // Shared data view (read-only, viewing another user's data)
  getSharedDashboardSnapshot: (invId: number, asOf: string) => apiFetch<DashboardSnapshot>(`/api/sharing/view/${invId}/dashboard?as_of=${encodeURIComponent(asOf)}&include_charts=false`),
  getSharedDashboard: (invId: number) => apiFetch<DashboardData>(`/api/sharing/view/${invId}/dashboard`),
  getSharedEvents: (invId: number) => apiFetch<TimelineEvent[]>(`/api/sharing/view/${invId}/events`),
  getSharedGrants: (invId: number) => apiFetch<GrantEntry[]>(`/api/sharing/view/${invId}/grants`),
  getSharedLoans: (invId: number) => apiFetch<LoanEntry[]>(`/api/sharing/view/${invId}/loans`),
  getSharedPrices: (invId: number) => apiFetch<PriceEntry[]>(`/api/sharing/view/${invId}/prices`),
  getSharedSales: (invId: number) => apiFetch<SaleEntry[]>(`/api/sharing/view/${invId}/sales`),
  getSharedRemainingHoldings: (invId: number, asOf: string) =>
    apiFetch<GrantHoldingShares[]>(`/api/sharing/view/${invId}/holdings?as_of=${encodeURIComponent(asOf)}`),
  getSharedTaxSettings: (invId: number) => apiFetch<TaxSettings>(`/api/sharing/view/${invId}/tax-settings`),
  getSharedSaleTax: (invId: number, saleId: number) => apiFetch<TaxBreakdown>(`/api/sharing/view/${invId}/sales/${saleId}/tax`),
  getSharedPreviewExit: (invId: number, date: string) => apiFetch<ExitPreview | null>(`/api/sharing/view/${invId}/preview-exit?date=${encodeURIComponent(date)}`),
  exportSharedExcel: (invId: number) => apiFetchRaw(`/api/sharing/view/${invId}/export/excel`),

  /** Stream SSE events from the key-rotation endpoint.
   *  Calls onEvent for each parsed event object.  Resolves when the stream ends.
   */
  adminRotateKey: async (onEvent: (e: RotationEvent) => void): Promise<void> => {
    const resp = await apiFetchRaw('/api/admin/rotate-key', { method: 'POST' })
    if (!resp.ok || !resp.body) {
      throw new Error(`HTTP ${resp.status}`)
    }
    const reader = resp.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        if (line.startsWith('data: ')) {
          try { onEvent(JSON.parse(line.slice(6))) } catch { /* skip malformed */ }
        }
      }
    }
  },
}

export interface TipTypeReport {
  type: string
  unique_users: number
  total_savings: number
}

export interface TipsReport {
  unique_users_accepted: number
  total_estimated_savings: number
  by_type: TipTypeReport[]
}

/** Anonymous daily totals for the no-account preview funnel (/try). */
export interface OnboardingFunnel {
  schema_version: number
  window_days: number
  collection_paused: boolean
  attempt_ttl_hours: number
  aggregate_retention_days: number
  cleanup_last_at: string | null
  last_measurement_failure_at: string | null
  active_attempts: number
  expired_attempts: number
  attempt_capacity: number
  totals: Record<string, number>
  rates_per_attempt: Record<string, number | null>
  cohorts: {day: string; entrypoint: string; provisional: boolean; counts: Record<string, number>}[]
  actions: {action: string; tool: string | null; requires_approval: boolean}[]
  definitions: Record<string, string>
}

export interface TrialFunnelReport {
  activation?: OnboardingFunnel
  import_starts?: number
  valid_uploads?: number
  source_checks_passed?: number
  format_rejections?: number
  processing_le_5s?: number
  processing_gt_5s?: number

  days: { day: string; previews: number; save_clicked: number; signups_from_trial: number }[]
  previews: number
  save_clicked: number
  signups_from_trial: number
  conversion_rate: number | null
}

export interface AdminStats {
  hosting?: 'railway' | 'vps'
  total_users: number
  active_users_30d: number
  total_grants: number
  total_loans: number
  total_prices: number
  db_size_bytes: number
  cpu_percent: number | null
  ram_used_mb: number | null
  ram_total_mb: number | null
}

export interface EmailSenderStatus {
  environment: string
  provider: 'resend' | 'smtp'
  from: string
  display_name: string
  email_address: string
  source: 'admin' | 'deployment' | 'unset'
  configured: boolean
}

export interface EmailAnnouncementSummary {
  id: number
  subject: string
  from: string
  audience: 'all' | 'single'
  recipient_count: number
  send_round: number
  status: 'draft' | 'pending' | 'complete'
  created_at: string
  approved_at: string | null
  counts: Record<'pending' | 'sending' | 'accepted' | 'failed' | 'skipped' | 'uncertain', number>
}

export interface EmailAnnouncement extends EmailAnnouncementSummary {
  body: string
  footer: string
  recipient_email?: string | null
  delivery_problem: string | null
  delivery_issues: { id: number; email: string | null; status: 'failed' | 'uncertain' }[]
  next_failure_before_id: number | null
}

export interface DeploymentStatus {
  build: string | null
  environment: string
  state: 'healthy' | 'running' | 'pending' | 'failed' | 'stale'
  last_started_at: string | null
  last_checked_at: string | null
  jobs: { name: string; due_utc: string; last_completed_day: string | null; last_completed_at: string | null; last_result: string | null }[]
}

export interface EdgeSummary {
  environment: string
  state: 'available' | 'unavailable'
  reason: 'not_configured' | 'denied' | 'rejected' | 'provider_error' | null
  collected_at_utc: string | null
  window_start_utc: string | null
  window_end_utc: string | null
  records: { action: string; count: number }[]
  record_limit_reached: boolean
  cache_age_seconds: number | null
}

export interface SealedRecoveryRequest {
  version: 1
  environment: 'staging' | 'production'
  run_id: string
  destination_id: string
  challenge_id: string
  sealed_identity: string
  mode?: 'recover' | 'railway'
}

export interface RecoveryWorkerStatus {
  collected_at: string
  environment: 'staging' | 'production'
  recover_available?: boolean
  challenge: { id: string; public_key: string; expires_at: string } | null
  job: { id: string; run_id: string; destination_id: string; source?: 'fixture'; state: 'queued' | 'checking' | 'restoring' | 'verifying' | 'succeeded' | 'awaiting_approval' | 'cutover' | 'recovered' | 'rolled_back' | 'railway_verified' | 'failed'; updated_at: string; error: string | null } | null
}

export interface RecoveryStatus {
  environment: 'staging' | 'production'
  controls_available: boolean
  inventory: { observed_at_utc: string; destination_id: string; runs: string[]; truncated: boolean } | null
  worker: RecoveryWorkerStatus | null
  railway_worker?: (RecoveryWorkerStatus & { destination_id: string }) | null
}

export interface BackupSettings {
  enabled: boolean
  account_id: string
  bucket: string
  recipient: string
  retention_days: number
}

export interface BackupStatus {
  environment: string
  controls_available: boolean
  settings: BackupSettings
  settings_source: 'admin' | 'deployment'
  revision: string | null
  state: 'disabled' | 'unconfigured' | 'unavailable' | 'invalid_settings' | 'pending' | 'running' | 'failed' | 'succeeded' | 'overdue'
  collected_at_utc: string | null
  backup: {
    credentials_configured: boolean | null
    last_attempt_utc: string | null
    last_success_utc: string | null
    last_success_run: string | null
    last_result: string | null
    database_plaintext_bytes: number | null
    database_encrypted_bytes: number | null
    secrets_encrypted_bytes: number | null
    duration_seconds: number | null
    last_success_duration_seconds: number | null
    pruned_runs: number | null
    error: string | null
    prune_error: string | null
  } | null
  restore_inventory?: { observed_at_utc: string; destination_id: string; runs: string[]; truncated: boolean } | null
  restore_test: { tested_at_utc: string; run_id: string; source: 'admin_recorded' } | null
}

export type RailwayMetricKey = 'cpu_cores' | 'memory_bytes' | 'volume_bytes'
export type RailwayMetricPoint = { timestamp: string } & Partial<Record<RailwayMetricKey, number | null>>
export interface RailwayMetrics {
  state: 'available' | 'stale' | 'unavailable'
  reason?: 'not_configured' | 'authorization_required' | 'provider_error'
  pairing?: { state: 'waiting' | 'connected' | 'required' | 'failed'; code?: string; expires_at_utc?: string } | null
  collected_at_utc: string | null
  window_hours: number
  services: {
    id: string
    name: string
    deployment_status?: string | null
    points: RailwayMetricPoint[]
    current: (Record<RailwayMetricKey, number | null> & { reporting_replicas: number | null }) | null
  }[]
}

export interface SystemMetricPoint {
  timestamp: string
  cpu_percent: number
  ram_used_mb: number
  ram_total_mb: number
  db_size_bytes: number
  error_log_count: number
  cache_l1_hits: number | null
  cache_l2_hits: number | null
  cache_misses: number | null
  cache_l2_key_count: number | null
}

export interface DbTableInfo {
  table_name: string
  size_bytes: number
  row_estimate: number
}

export interface AdminUser {
  id: number
  email: string
  name: string | null
  is_admin: boolean
  is_content_admin: boolean
  created_at: string
  last_login: string | null
  grant_count: number
  loan_count: number
  price_count: number
}

export interface AdminUserListResponse {
  users: AdminUser[]
  total: number
}

export interface BlockedEmailEntry {
  id: number
  email: string
  reason: string | null
  blocked_at: string
}

export interface EmailLookupResult {
  email: string
  has_account: boolean
  user_id: number | null
  user_name: string | null
  is_admin: boolean
  email_notifications_enabled: boolean | null
  invitation_opt_out: boolean
  opt_out_id: number | null
  blocked_from_receiving: boolean
  blocked_id: number | null
  blocked_reason: string | null
  sending_blocked: boolean
  sending_block_id: number | null
  sending_block_reason: string | null
  invitations_sent: number
  invitations_received: number
}

export interface InvitationSummary {
  id: number
  invitee_email: string
  status: string
  created_at: string | null
  accepted_at: string | null
  invitee_name: string | null
}

export interface ReceivedInvitationSummary {
  id: number
  inviter_email: string
  inviter_name: string | null
  status: string
  accepted_at: string | null
}

export interface UserDetail {
  id: number
  email: string
  name: string | null
  is_admin: boolean
  created_at: string
  last_login: string | null
  grant_count: number
  loan_count: number
  price_count: number
  email_notifications_enabled: boolean | null
  push_subscriptions: number
  invitation_opt_out: boolean
  sending_blocked: boolean
  sending_block_reason: string | null
  invitations_sent: InvitationSummary[]
  invitations_received: ReceivedInvitationSummary[]
}

/** A problem report submitted by a person, as the admin view sees it. */
export interface UserReportEntry {
  id: number
  timestamp: string
  message: string
  path: string | null
  source: ReportSource
  error_ref: string | null
  error_message: string | null
  include_details: boolean
  user_id: number | null
  email: string | null
  user_agent: string | null
  app_version: string | null
  client_log: string | null
  status: 'new' | 'resolved'
  has_sensitive_material: boolean
  error_traceback: string | null
}

export interface PrivateReport {
  expires_at_utc: string
  details: {
    message: string
    email: string | null
    account?: { id?: number; email?: string; environment?: string }
    path: string | null
    app_version: string | null
    error_ref: string | null
    error_shown?: string | null
    user_agent?: string | null
    recent_activity?: string | null
    workflow?: string | null
  }
  documents: { id: number; name: string; size: number; mime_type: string; sha256: string }[]
}

export interface ErrorLogEntry {
  id: number
  timestamp: string
  method: string | null
  path: string | null
  error_type: string | null
  error_message: string | null
  traceback: string | null
  user_id: number | null
}

export interface TestNotifyResult {
  push_sent: number
  push_failed: number
  email_sent: boolean
  email_skipped_reason?: string | null
}

export interface SaleEntry {
  id: number
  version: number
  date: string
  shares: number
  price_per_share: number
  notes: string
  loan_id: number | null
  /** True while the app still maintains this payoff figure; cleared once the
   *  user edits the date, shares or price, after which it is never rewritten. */
  is_generated?: boolean
  // Per-sale tax rate overrides (null = use user TaxSettings)
  federal_income_rate?: number | null
  federal_lt_cg_rate?: number | null
  federal_st_cg_rate?: number | null
  niit_rate?: number | null
  state_income_rate?: number | null
  state_lt_cg_rate?: number | null
  state_st_cg_rate?: number | null
  lt_holding_days?: number | null
  // Lot allocation + plan grouping + actual tax
  lot_selection_method?: "fifo" | "lifo" | "epic_lifo" | null
  lot_overrides?: Array<{ vest_date: string; grant_year: number | null; grant_type: string | null; basis_price: number; shares: number }> | null
  sale_plan_id?: number | null
  actual_tax_paid?: number | null
  niit_filing_status?: NiitFilingStatus | null
  niit_pre_sale_magi?: number | null
  niit_income_source?: 'compensation' | 'direct' | null
}

export type NiitFilingStatus =
  | 'single'
  | 'married_filing_jointly'
  | 'married_filing_separately'
  | 'head_of_household'
  | 'qualifying_surviving_spouse'

export interface PayoffSaleOptions {
  enabled: boolean
  federal_income_rate?: number | null
  federal_lt_cg_rate?: number | null
  federal_st_cg_rate?: number | null
  niit_rate?: number | null
  state_income_rate?: number | null
  state_lt_cg_rate?: number | null
  state_st_cg_rate?: number | null
  lt_holding_days?: number | null
}

export interface GrantHoldingShares {
  grant_year: number | null
  grant_type: string | null
  vested_shares: number
}

export interface LoanPaymentEntry {
  id: number
  version: number
  loan_id: number
  date: string
  amount: number
  notes: string
}

export interface SaleEstimate {
  shares_needed: number
  gross_proceeds: number
  estimated_tax: number
  net_proceeds: number
  covers_loan: boolean | null
  loan_balance: number | null
  niit_taxable_gain: number
  niit_tax: number
  niit_threshold: number | null
  niit_pre_sale_magi: number | null
  niit_filing_status: NiitFilingStatus | null
  niit_assumption: 'threshold' | 'maximum'
}

export interface SaleLots {
  lots: { cost_basis: number; shares: number }[]
  total_shares: number
}

export interface LoanPayoffSuggestion {
  date: string
  shares: number
  price_per_share: number
  loan_id: number
  notes: string
  cash_due: number
}

export interface TaxSettings {
  federal_income_rate: number
  federal_lt_cg_rate: number
  federal_st_cg_rate: number
  niit_rate: number
  state_income_rate: number
  state_lt_cg_rate: number
  state_st_cg_rate: number
  lt_holding_days: number
  lot_selection_method: 'fifo' | 'lifo' | 'epic_lifo' | 'manual_tranche'
  loan_payoff_method: 'epic_lifo' | 'same_tranche' | 'lifo' | 'fifo'
  flexible_payoff_enabled: boolean
  prefer_stock_dp: boolean
  deduct_investment_interest: boolean
  investment_interest_method?: 'accrual' | 'cash'
  deduction_excluded_years: number[] | null
  /** Null means the 0.52 default. */
  tax_withholding_rate?: number | null
  /** Null means the latest Interest-loan rate on record (default_projected_loan_rate). */
  projected_loan_rate?: number | null
  exit_payoff_lag_days?: number
  default_projected_loan_rate?: number | null
  taxable_years: number[]
}

export interface TrancheLine {
  vest_date: string
  grant_year: number | null
  grant_type: string | null
  basis_price: number
  available_shares: number
  allocated_shares: number
  hold_start_date: string
  is_lt: boolean
}

export interface TrancheAllocation {
  lines: TrancheLine[]
  total_available: number
  total_allocated: number
}

export interface DeductionPreview {
  interest_deduction_total: number
  tax_savings_from_deduction: number
}

export interface ScenarioValuation {
  price: number
  price_effective_date: string
  price_is_estimate: boolean
  expected_announcement_date: string | null
  announced_date: string | null
}

export interface ExitPreview extends ExitSummary {
  price_path?: ScenarioValuation[]

  date: string
  price_effective_date?: string | null
  price_is_estimate?: boolean
}

export interface LotSummary {
  grant_year: number | null
  grant_type: string | null
  shares: number
  lt_shares: number
  st_shares: number
}

// Change sets
export type ChangeKind = 'grant' | 'loan' | 'price' | 'sale' | 'loan_payment'

/** One edit. `label`, `detail`, `selected` and `group` are for display only. */
export interface Change {
  kind: ChangeKind
  action: 'create' | 'update' | 'delete'
  id?: number
  version?: number
  values?: Record<string, unknown>
  note?: string
  label?: string
  detail?: string
  selected?: boolean
  group?: 'add' | 'update' | 'remove'
}

export interface ChangePosition {
  vested_shares?: number
  held_vested_shares?: number
  shares_at_end_of_schedule?: number
  total_stock_value?: number | null
  outstanding_loan_balance?: number
  net_equity?: number | null
}

export interface ChangeResult {
  applied: boolean
  changes: { kind: ChangeKind; action: string; id: number; label: string;
    changes?: Record<string, { from: unknown; to: unknown }> }[]
  position_before: ChangePosition
  position_after: ChangePosition
  confirm?: string
}

export interface DraftChanges {
  changes: Change[]
  findings: { code: string; severity: 'error' | 'warning' | 'info'; subject: string; message: string }[]
  blocked: boolean
}

export interface RotationEvent {
  step: 'snapshot' | 'maintenance' | 'rotating' | 'smoke' | 'persist' | 'done' | 'rollback' | 'error'
  msg: string
}

export interface TaxBreakdown {
  actual_tax_paid?: number | null
  gross_proceeds: number
  cost_basis: number
  net_gain: number
  lt_shares: number
  lt_gain: number
  taxable_lt_gain: number
  lt_rate: number
  lt_tax: number
  st_shares: number
  st_gain: number
  taxable_st_gain: number
  st_rate: number
  st_tax: number
  niit_rate: number
  niit_taxable_gain: number
  niit_tax: number
  niit_threshold: number | null
  niit_pre_sale_magi: number | null
  niit_filing_status: NiitFilingStatus | null
  niit_assumption: 'threshold' | 'maximum'
  /** Previously selected manual-lot shares no longer available on the sale date. */
  manual_lot_shortfall?: number
  unvested_shares: number
  unvested_proceeds: number
  unvested_rate: number
  unvested_tax: number
  estimated_tax: number
  net_proceeds: number
  lots: LotSummary[]
}

// ── Sharing types ───────────────────────────────────────────────────────────

export interface InvitationEntry {
  id: number
  invitee_email: string
  status: 'pending' | 'requested' | 'accepted' | 'declined' | 'revoked'
  invitee_id: number | null
  // Null when the server cannot recover the code — it is stored sealed under a
  // key held in the environment, so a rotated secret makes it undisplayable.
  // The invitation still works; it just has to be revoked and re-sent.
  short_code: string | null
  created_at: string
  expires_at: string
  accepted_at: string | null
  last_viewed_at: string | null
  invitee_account_email: string | null
  invitee_name: string | null
  email_sent?: boolean
}

export interface InvitationInput {
  token?: string
  code?: string
  request_access?: boolean
  invitee_account_email?: string
}

export interface AcceptInviteResult {
  status: 'confirmation_required' | 'requested' | 'accepted'
  invitee_account_email?: string
  message: string
  invitation_id: number
  inviter_name?: string
}

export interface ReceivedInvitation {
  id: number
  inviter_name: string | null
  inviter_email: string | null
  accepted_at: string | null
  last_viewed_at: string | null
  notify_enabled: boolean
}

export interface InviteInfoResult {
  valid: boolean
  inviter_name?: string
  status?: string
  reason?: string
}

export interface SharedAccount {
  invitation_id: number
  inviter_name: string
  inviter_email: string
}


// ── Grant program content (from GET /api/content) ──────────────────────────

export interface GrantTemplate {
  id: number
  year: number
  type: string
  vest_start: string
  periods: number
  exercise_date: string
  default_catch_up: boolean
  show_dp_shares: boolean
  default_purchase_due_date: string | null
  default_tax_due_date: string | null
  display_order: number
}

export interface BonusScheduleVariant {
  id: number
  grant_year: number
  grant_type: string
  variant_code: string
  periods: number
  label: string
  is_default: boolean
}

export interface LoanRateRow {
  id: number
  loan_kind: 'interest' | 'tax' | 'purchase_original'
  grant_type: string | null
  year: number
  rate: number
}

export interface LoanRefinanceRow {
  id: number
  chain_kind: 'purchase' | 'tax'
  grant_year: number
  grant_type: string | null
  orig_loan_year: number | null
  order_idx: number
  date: string
  rate: number
  loan_year: number
  due_date: string
  orig_due_date: string | null
}

export interface PurchaseOriginalLoan {
  rate: number
  due_date: string
}

export interface LoanRefinance {
  date: string
  rate: number
  loan_year: number
  due_date: string
}

export interface TaxLoanRefinance extends LoanRefinance {
  orig_due_date: string
}

export interface GrantProgramSettings {
  tax_fallback_federal: number
  tax_fallback_state: number
  dp_min_percent: number
  dp_min_cap: number
  flexible_payoff_enabled?: boolean
  // Derived (read-only) on the server from grant_templates / loan_rates.
  price_years_start: number
  price_years_end: number
}

// Create/Update payloads for content-admin write endpoints
export interface GrantTemplateCreate {
  year: number
  type: string
  vest_start: string
  periods: number
  exercise_date: string
  default_catch_up?: boolean
  show_dp_shares?: boolean
  default_purchase_due_date?: string | null
  default_tax_due_date?: string | null
  display_order?: number
  active?: boolean
  notes?: string | null
}

export interface LoanRateCreate {
  loan_kind: 'interest' | 'tax' | 'purchase_original'
  grant_type?: string | null
  year: number
  rate: number
}

export interface LoanRefinanceCreate {
  chain_kind: 'purchase' | 'tax'
  grant_year: number
  grant_type?: string | null
  orig_loan_year?: number | null
  order_idx: number
  date: string
  rate: number
  loan_year: number
  due_date: string
  orig_due_date?: string | null
}

export interface ContentBlob {
  grant_templates: GrantTemplate[]
  bonus_schedule_variants: BonusScheduleVariant[]
  loan_rates: {
    interest: Record<string, number>
    tax: Record<string, Record<string, number>>
    purchase_original: Record<string, PurchaseOriginalLoan>
  }
  loan_rates_all: LoanRateRow[]
  loan_refinances: {
    purchase: Record<string, LoanRefinance[]>
    tax: Record<string, TaxLoanRefinance[]>
  }
  loan_refinances_all: LoanRefinanceRow[]
  grant_program_settings: GrantProgramSettings
}
