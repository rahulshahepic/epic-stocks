import { type Page, expect } from '@playwright/test'

const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:5173'
const API_BASE = process.env.E2E_API_URL ?? BASE_URL

/**
 * Log in as a user. POSTs to test-login via page.request, which shares the
 * browser context so the Set-Cookie response sets the session cookie.
 *
 * Waits for the nav bar to mount before returning. The nav is rendered by
 * the auth-aware shell, so its visibility is a reliable signal that the
 * session cookie has been read and React has hydrated. Without this, a
 * fast-following navigateTo() can race the auth bootstrap.
 */
export async function loginAs(page: Page, email: string, name = 'Test User') {
  const resp = await page.request.post(`${API_BASE}/api/auth/test-login`, {
    data: { email, name },
  })
  const body = await resp.text().catch(() => '(unreadable)')
  expect(resp.ok(), `test-login ${email} → HTTP ${resp.status()}: ${body}`).toBeTruthy()
  await page.goto(BASE_URL)
  await expect(page.getByRole('navigation', { name: 'Mobile navigation' })).toBeVisible({ timeout: 15_000 })
}

/**
 * Navigate to a page via the nav bar. Returns only after:
 *   1. the URL has updated to the link's href, and
 *   2. the new page's "Loading..." placeholder has cleared.
 *
 * Pages render `<p>Loading...</p>` while their initial useApiData fetch is
 * in flight; if we let the caller's next assertion start before that
 * resolves, the assertion sits on `Loading...` and only sees real content
 * once the fetch lands. Under 4-worker CI contention against a single
 * backend, that fetch can take many seconds, which is what previously
 * forced ever-larger per-assertion timeouts in callers. Waiting for the
 * spinner to detach here removes the race entirely and lets callers use
 * tight timeouts that fail fast on real bugs.
 */
export async function navigateTo(page: Page, label: string) {
  // A route reset or viewport change can briefly unmount the responsive shell.
  // Wait for whichever navigation is actually visible, rather than sampling
  // mobile visibility once and then permanently choosing the desktop locator.
  const navigation = page.getByRole('navigation', { name: 'Mobile navigation' })
    .or(page.getByRole('navigation', { name: 'Main navigation' }))
  await expect(navigation).toBeVisible({ timeout: 15_000 })
  if (!['Dashboard', 'Planning', 'Settings'].includes(label)) {
    await navigation.getByRole('button', { name: 'More', exact: true }).click()
  }
  const link = navigation.getByRole('link', { name: label === 'Import' ? 'Import / Export' : label, exact: true })
  // Derive the expected pathname from the link's own href instead of guessing
  // from the label — Dashboard is "/" not "/dashboard", and we don't want to
  // hard-code mappings here.
  const href = await link.getAttribute('href')
  await link.click()
  if (href) {
    await page.waitForURL(url => url.pathname === href)
  }
  // Two-phase wait: first, give the page component up to 2 s to mount and
  // show its "Loading..." placeholder (catching the race where waitForURL
  // resolves before React has rendered the new route). If Loading... never
  // appears within that window the fetch was already done — fine. Then wait
  // for Loading... to detach, which signals the initial API fetch is done.
  const loading = page.getByText('Loading...', { exact: true }).first()
  await loading.waitFor({ state: 'visible', timeout: 2_000 }).catch(() => { /* already gone or never shown */ })
  await expect(loading).toBeHidden({ timeout: 30_000 })
}

/** Reset the current user's data via the API (uses session cookie automatically) */
export async function resetUserData(page: Page) {
  await page.request.post(`${API_BASE}/api/me/reset`)
}

/** The outcome of one POST attempt, reduced to what the
 * synthetic-account busy contract distinguishes on. */
export interface PostOutcome {
  status: number
  retryAfter: string | null
  body: string
}

/** The exact busy details the synthetic-account lock answers with
 * (backend/scaffold/synthetic_accounts.py, via the 409 handler in
 * backend/main.py). Anything else — including a 409 whose detail
 * merely contains the word "busy" — is a different response and
 * must not be retried as lock contention. */
export const SYNTHETIC_BUSY_DETAILS = [
  'Synthetic account is busy; retry this request shortly.',
  'Synthetic accounts are busy; retry this request shortly.',
]

export function isSyntheticBusy(outcome: PostOutcome): boolean {
  if (outcome.status !== 409 || outcome.retryAfter === null) return false
  try {
    const detail = (JSON.parse(outcome.body) as { detail?: unknown }).detail
    return typeof detail === 'string' && SYNTHETIC_BUSY_DETAILS.includes(detail)
  } catch {
    return false
  }
}

/**
 * POST, retrying ONLY the synthetic-account busy response (HTTP 409
 * with a Retry-After header and one of the exact busy details
 * above). The wait honors the server's Retry-After, clamped to
 * [250ms, 5s], and is bounded by the REMAINING budget: no wait may
 * cross the deadline and no further attempt starts once the budget
 * is exhausted. Returns the final outcome and the attempt count so
 * tests can prove which branch ran.
 */
export async function postRetryingBusy(
  post: () => Promise<PostOutcome>,
  opts: {
    timeoutMs?: number
    sleep?: (ms: number) => Promise<void>
    now?: () => number
  } = {},
): Promise<{ outcome: PostOutcome; attempts: number }> {
  const timeoutMs = opts.timeoutMs ?? 15_000
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const now = opts.now ?? Date.now
  const deadline = now() + timeoutMs
  let attempts = 0
  for (;;) {
    const outcome = await post()
    attempts++
    if (!isSyntheticBusy(outcome)) return { outcome, attempts }
    const remaining = deadline - now()
    if (remaining <= 0) return { outcome, attempts }
    const serverDelayMs = Number(outcome.retryAfter) * 1000
    const wanted = Number.isFinite(serverDelayMs) ? serverDelayMs : 1000
    const waitMs = Math.min(5000, Math.max(250, wanted), remaining)
    await sleep(waitMs)
    if (now() >= deadline) return { outcome, attempts }
  }
}

/** The request surface the fixture-ownership helpers need;
 * Playwright's APIRequestContext satisfies it, and deterministic
 * stubs can too. */
export interface FixtureRequest {
  get: (url: string) => Promise<{
    ok: () => boolean
    status: () => number
    json: () => Promise<unknown>
    text: () => Promise<string>
  }>
  post: (url: string, opts: { data: unknown }) => Promise<{
    ok: () => boolean
    status: () => number
    json: () => Promise<unknown>
    text: () => Promise<string>
  }>
}

/**
 * Delete exactly one owned synthetic fixture (an internal test user
 * or a directory reviewer) through the preview/confirm manage API,
 * and VERIFY its absence by readback. Every failure — a non-OK list
 * read, preview or confirm, or the row surviving the delete — is
 * thrown, so an unverified cleanup fails the test that owns the
 * fixture instead of silently accumulating rows on the shared
 * server. A fixture that is already absent is a no-op.
 */
export async function deleteOwnedFixture(
  request: FixtureRequest,
  apiBase: string,
  kind: 'test-users' | 'reviewers',
  id: number,
): Promise<void> {
  const readRows = async (): Promise<Array<{ id: number }>> => {
    const res = await request.get(`${apiBase}/api/admin/${kind}?probe=${Date.now()}`)
    if (!res.ok()) throw new Error(`fixture list read failed (${res.status()}) while deleting ${kind}/${id}`)
    return await res.json() as Array<{ id: number }>
  }
  if (!(await readRows()).some(row => row.id === id)) return
  const preview = await request.post(`${apiBase}/api/admin/${kind}/${id}/manage`, { data: { action: 'delete' } })
  if (!preview.ok()) throw new Error(`fixture delete preview failed (${preview.status()}) for ${kind}/${id}: ${await preview.text()}`)
  const confirm = (await preview.json() as { confirm: string }).confirm
  const done = await request.post(`${apiBase}/api/admin/${kind}/${id}/manage`, { data: { action: 'delete', confirm } })
  if (!done.ok()) throw new Error(`fixture delete confirm failed (${done.status()}) for ${kind}/${id}: ${await done.text()}`)
  const deadline = Date.now() + 15_000
  for (;;) {
    if (!(await readRows()).some(row => row.id === id)) return
    if (Date.now() >= deadline) throw new Error(`fixture ${kind}/${id} still present after its delete`)
    await new Promise(resolve => setTimeout(resolve, 250))
  }
}

/**
 * Delete several owned fixtures of one kind, attempting EVERY id
 * even when an earlier delete fails: a refused delete must not
 * strand the remaining cleanable fixtures behind it. All failures
 * are collected and thrown together at the end, naming each id.
 */
export async function deleteOwnedFixtures(
  request: FixtureRequest,
  apiBase: string,
  kind: 'test-users' | 'reviewers',
  ids: number[],
): Promise<void> {
  const failures: string[] = []
  for (const id of ids) {
    try {
      await deleteOwnedFixture(request, apiBase, kind, id)
    } catch (error) {
      failures.push(`${kind}/${id}: ${String(error)}`)
    }
  }
  if (failures.length > 0) {
    throw new Error(`fixture cleanup failed for ${failures.length} of ${ids.length} fixtures — ${failures.join('; ')}`)
  }
}

/**
 * Run a test body under protected fixture teardown: the cleanup
 * ALWAYS runs, a cleanup failure fails the test even when the body
 * passed, and when both fail the thrown error names both, so the
 * original failure evidence is preserved alongside the cleanup
 * failure instead of being masked by it.
 */
export async function withOwnedFixture<T>(cleanup: () => Promise<void>, body: () => Promise<T>): Promise<T> {
  let bodyError: unknown
  let result: T | undefined
  try {
    result = await body()
  } catch (error) {
    bodyError = error
  }
  try {
    await cleanup()
  } catch (cleanupError) {
    if (bodyError !== undefined) {
      throw new Error(`fixture cleanup failed (${String(cleanupError)}) after the test body had already failed (${String(bodyError)})`)
    }
    throw cleanupError
  }
  if (bodyError !== undefined) throw bodyError
  return result as T
}

/**
 * Walk Shift+Tab until the locator holds focus, returning how many
 * presses it took. The walk length on the admin panels grows with
 * the number of pre-existing rows, so callers record the count
 * instead of assuming it; maxPresses bounds the walk and the
 * caller's own toBeFocused assertion remains the gate.
 */
export async function shiftTabUntilFocused(
  page: Page,
  locator: import('@playwright/test').Locator,
  maxPresses = 80,
): Promise<number> {
  let presses = 0
  while (presses < maxPresses) {
    if (await locator.evaluate(el => el === document.activeElement)) break
    await page.keyboard.press('Shift+Tab')
    presses++
  }
  return presses
}

/**
 * Focus alone does not prove a control can be seen: the focused
 * element's centre must lie in the viewport and be the topmost hit
 * at that point (not covered by fixed chrome or an overlay). The
 * verdict is sampled coherently: ONE in-page evaluation reads the
 * current rectangle, the viewport, the active focus and the
 * hit-test against that same rectangle, so a sample can never mix
 * a stale position with a fresh hit. Only the target itself or one
 * of its descendants may be topmost — an ancestor on top means
 * something else occupies the point. The poll repeats the coherent
 * sample until it holds or the bounded wait expires; a transient
 * unsettled frame cannot clear it, and a persistently covered or
 * out-of-viewport control never does.
 */
export async function expectUnobscured(page: Page, locator: import('@playwright/test').Locator, timeoutMs = 5000) {
  await expect.poll(async () => locator.evaluate(el => {
    if (document.activeElement !== el) return false
    const r = el.getBoundingClientRect()
    if (r.width === 0 || r.height === 0) return false
    if (r.left < 0 || r.top < 0 || r.right > window.innerWidth || r.bottom > window.innerHeight) return false
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return !!top && (top === el || el.contains(top))
  }), { timeout: timeoutMs }).toBe(true)
}
