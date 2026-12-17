import { expect, test } from '@playwright/test'
import { postRetryingBusy, shiftTabUntilFocused, type PostOutcome } from './helpers'

/**
 * Deterministic evidence for the #955 fixture-isolation fixes. The
 * busy-retry cases run against route stubs on an inert page (no app
 * backend), so the exact branch taken — busy retried, non-busy not
 * retried — is proven by attempt and request counts rather than
 * inferred from a green cluster. The tab-walk cases pin the walk
 * helper past the former 20-press cap with an exact press count.
 */

const BUSY_SINGULAR = JSON.stringify({ detail: 'Synthetic account is busy; retry this request shortly.' })
const BUSY_PLURAL = JSON.stringify({ detail: 'Synthetic accounts are busy; retry this request shortly.' })
const DUPLICATE = JSON.stringify({ detail: 'A price already exists for that date' })

/** A post function backed by a fetch from the inert page, so route
 * stubs see (and count) every attempt. */
const pagePost = (page: import('@playwright/test').Page) => async (): Promise<PostOutcome> => page.evaluate(async () => {
  const res = await fetch('https://fixture.invalid/api/prices', { method: 'POST' })
  return { status: res.status, retryAfter: res.headers.get('retry-after'), body: await res.text() }
})

test.beforeEach(async ({ page }) => {
  await page.goto('about:blank')
})

test('the busy 409 (singular detail, Retry-After) is retried and the retry succeeds', async ({ page }) => {
  let hits = 0
  await page.route('**/api/prices', route => {
    hits++
    if (hits === 1) {
      return route.fulfill({
        status: 409,
        contentType: 'application/json',
        headers: { 'Retry-After': '0', 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Retry-After' },
        body: BUSY_SINGULAR,
      })
    }
    return route.fulfill({
      status: 201,
      contentType: 'application/json',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ id: 1 }),
    })
  })
  const { outcome, attempts } = await postRetryingBusy(pagePost(page))
  expect(outcome.status).toBe(201)
  expect(attempts).toBe(2)
  expect(hits).toBe(2)
})

test('the busy 409 (plural detail) is retried the same way', async ({ page }) => {
  let hits = 0
  await page.route('**/api/prices', route => {
    hits++
    if (hits === 1) {
      return route.fulfill({
        status: 409,
        contentType: 'application/json',
        headers: { 'Retry-After': '0', 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Retry-After' },
        body: BUSY_PLURAL,
      })
    }
    return route.fulfill({
      status: 201,
      contentType: 'application/json',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ id: 1 }),
    })
  })
  const { outcome, attempts } = await postRetryingBusy(pagePost(page))
  expect(outcome.status).toBe(201)
  expect(attempts).toBe(2)
  expect(hits).toBe(2)
})

test('a duplicate-date 409 (no Retry-After, no busy detail) is NOT retried', async ({ page }) => {
  let hits = 0
  await page.route('**/api/prices', route => {
    hits++
    return route.fulfill({
      status: 409,
      contentType: 'application/json',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: DUPLICATE,
    })
  })
  const { outcome, attempts } = await postRetryingBusy(pagePost(page))
  expect(outcome.status).toBe(409)
  expect(attempts).toBe(1)
  expect(hits).toBe(1)
})

test('a busy 409 without the Retry-After header is NOT retried', async ({ page }) => {
  let hits = 0
  await page.route('**/api/prices', route => {
    hits++
    return route.fulfill({
      status: 409,
      contentType: 'application/json',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: BUSY_SINGULAR,
    })
  })
  const { outcome, attempts } = await postRetryingBusy(pagePost(page))
  expect(outcome.status).toBe(409)
  expect(attempts).toBe(1)
  expect(hits).toBe(1)
})

test('the tab walk reaches a target past the former 20-press cap, with the count recorded', async ({ page }) => {
  const fillers = Array.from({ length: 30 }, (_, i) => `<button>Filler ${i}</button>`).join('')
  await page.setContent(`<button id="target">Target</button>${fillers}<button id="anchor">Anchor</button>`)
  await page.locator('#anchor').focus()
  const presses = await shiftTabUntilFocused(page, page.locator('#target'))
  // Anchor → 30 fillers → target: exactly 31 presses, beyond the
  // former cap of 20 that stranded the rotate journeys on shared
  // servers with many pre-existing rows.
  expect(presses).toBe(31)
  await expect(page.locator('#target')).toBeFocused()
})

test('the tab walk over a short distance reports its exact count', async ({ page }) => {
  await page.setContent('<button id="target">Target</button><button>F1</button><button>F2</button><button>F3</button><button id="anchor">Anchor</button>')
  await page.locator('#anchor').focus()
  const presses = await shiftTabUntilFocused(page, page.locator('#target'))
  expect(presses).toBe(4)
  await expect(page.locator('#target')).toBeFocused()
})
