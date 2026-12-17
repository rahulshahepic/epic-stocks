import { expect, test } from '@playwright/test'
import {
  deleteOwnedFixture,
  deleteOwnedFixtures,
  postRetryingBusy,
  shiftTabUntilFocused,
  withOwnedFixture,
  type FixtureRequest,
  type PostOutcome,
} from './helpers'

/**
 * Deterministic evidence for the #955 fixture-isolation fixes. The
 * busy-retry cases run against route stubs on an inert page (no app
 * backend) or a fake clock, so the exact branch taken — busy
 * retried, non-busy not retried, budget never crossed — is proven
 * by attempt and request counts rather than inferred from a green
 * cluster. The fixture-ownership cases run the real cleanup helpers
 * against an in-memory stub store, including the failure branches
 * (preview/confirm failure, surviving row) that must gate a test.
 * The tab-walk cases pin the walk helper past the former 20-press
 * cap with an exact press count.
 */

const BUSY_SINGULAR = JSON.stringify({ detail: 'Synthetic account is busy; retry this request shortly.' })
const BUSY_PLURAL = JSON.stringify({ detail: 'Synthetic accounts are busy; retry this request shortly.' })
const DUPLICATE = JSON.stringify({ detail: 'A price already exists for that date' })
const UNRELATED_BUSY = JSON.stringify({ detail: 'Unrelated store busy' })

/** A post function backed by a fetch from the inert page, so route
 * stubs see (and count) every attempt. */
const pagePost = (page: import('@playwright/test').Page) => async (): Promise<PostOutcome> => page.evaluate(async () => {
  const res = await fetch('https://fixture.invalid/api/prices', { method: 'POST' })
  return { status: res.status, retryAfter: res.headers.get('retry-after'), body: await res.text() }
})

const busyThenCreated = (page: import('@playwright/test').Page, busyBody: string, counter: { hits: number }) =>
  page.route('**/api/prices', route => {
    counter.hits++
    if (counter.hits === 1) {
      return route.fulfill({
        status: 409,
        contentType: 'application/json',
        headers: { 'Retry-After': '0', 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Retry-After' },
        body: busyBody,
      })
    }
    return route.fulfill({
      status: 201,
      contentType: 'application/json',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ id: 1 }),
    })
  })

test.beforeEach(async ({ page }) => {
  await page.goto('about:blank')
})

test('the busy 409 (exact singular detail, Retry-After) is retried and the retry succeeds', async ({ page }) => {
  const counter = { hits: 0 }
  await busyThenCreated(page, BUSY_SINGULAR, counter)
  const { outcome, attempts } = await postRetryingBusy(pagePost(page))
  expect(outcome.status).toBe(201)
  expect(attempts).toBe(2)
  expect(counter.hits).toBe(2)
})

test('the busy 409 (exact plural detail) is retried the same way', async ({ page }) => {
  const counter = { hits: 0 }
  await busyThenCreated(page, BUSY_PLURAL, counter)
  const { outcome, attempts } = await postRetryingBusy(pagePost(page))
  expect(outcome.status).toBe(201)
  expect(attempts).toBe(2)
  expect(counter.hits).toBe(2)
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

test('a 409 whose detail merely mentions "busy" is NOT retried', async ({ page }) => {
  let hits = 0
  await page.route('**/api/prices', route => {
    hits++
    return route.fulfill({
      status: 409,
      contentType: 'application/json',
      headers: { 'Retry-After': '0', 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Retry-After' },
      body: UNRELATED_BUSY,
    })
  })
  const { outcome, attempts } = await postRetryingBusy(pagePost(page))
  expect(outcome.status).toBe(409)
  expect(attempts).toBe(1)
  expect(hits).toBe(1)
})

test('the exact busy detail without the Retry-After header is NOT retried', async ({ page }) => {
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

test('a perpetual busy exhausts the budget without crossing it (fake clock)', async () => {
  let t = 0
  const times: number[] = []
  const { attempts } = await postRetryingBusy(
    async () => {
      times.push(t)
      return { status: 409, retryAfter: '1', body: BUSY_SINGULAR }
    },
    { timeoutMs: 1500, now: () => t, sleep: async (ms: number) => { t += ms } },
  )
  // Attempts at t=0 and t=1000 only: the second wait is bounded by
  // the 500ms remaining, and no third attempt starts at the deadline.
  expect(times).toEqual([0, 1000])
  expect(attempts).toBe(2)
  expect(t).toBe(1500)
})

/** An in-memory admin fixture store behind the FixtureRequest
 * surface, with fault switches for the failure branches. */
function stubRequest(
  rows: Array<{ id: number }>,
  faults: { listStatus?: number; previewStatus?: number; previewRefusedIds?: number[]; confirmStatus?: number; survive?: boolean } = {},
) {
  const store = rows.map(row => ({ ...row }))
  const respond = (status: number, body: unknown) => ({
    ok: () => status >= 200 && status < 300,
    status: () => status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  })
  const request: FixtureRequest = {
    get: async () => (faults.listStatus
      ? respond(faults.listStatus, { detail: 'list refused' })
      : respond(200, store.map(row => ({ ...row })))),
    post: async (url: string, opts: { data: unknown }) => {
      const data = opts.data as { action: string; confirm?: string }
      if (!data.confirm) {
        const targetId = Number(url.match(/\/(\d+)\/manage/)![1])
        if (faults.previewStatus || faults.previewRefusedIds?.includes(targetId)) {
          return respond(faults.previewStatus ?? 500, { detail: 'preview refused' })
        }
        return respond(200, { confirm: 'token-1' })
      }
      if (faults.confirmStatus) return respond(faults.confirmStatus, { detail: 'confirm refused' })
      if (!faults.survive) {
        const id = Number(url.match(/\/(\d+)\/manage/)![1])
        const index = store.findIndex(row => row.id === id)
        if (index >= 0) store.splice(index, 1)
      }
      return respond(200, { ok: true })
    },
  }
  return { request, store }
}

test('deleteOwnedFixture removes exactly the owned row and leaves the others intact', async () => {
  const { request, store } = stubRequest([{ id: 1 }, { id: 2 }, { id: 3 }])
  await deleteOwnedFixture(request, 'http://fixture', 'test-users', 2)
  expect(store.map(row => row.id)).toEqual([1, 3])
})

test('deleteOwnedFixture is a no-op when the owned row is already absent', async () => {
  const { request, store } = stubRequest([{ id: 1 }])
  await deleteOwnedFixture(request, 'http://fixture', 'test-users', 99)
  expect(store.map(row => row.id)).toEqual([1])
})

test('deleteOwnedFixture throws when the preview is refused', async () => {
  const { request } = stubRequest([{ id: 2 }], { previewStatus: 500 })
  await expect(deleteOwnedFixture(request, 'http://fixture', 'test-users', 2)).rejects.toThrow('preview failed (500)')
})

test('deleteOwnedFixture throws when the confirm is refused', async () => {
  const { request } = stubRequest([{ id: 2 }], { confirmStatus: 400 })
  await expect(deleteOwnedFixture(request, 'http://fixture', 'test-users', 2)).rejects.toThrow('confirm failed (400)')
})

test('deleteOwnedFixture throws when the row survives its delete', async () => {
  const { request } = stubRequest([{ id: 2 }], { survive: true })
  await expect(deleteOwnedFixture(request, 'http://fixture', 'test-users', 2)).rejects.toThrow('still present')
})

test('withOwnedFixture fails a passing body when cleanup fails', async () => {
  await expect(withOwnedFixture(
    async () => { throw new Error('cleanup boom') },
    async () => 'done',
  )).rejects.toThrow('cleanup boom')
})

test('withOwnedFixture preserves the body failure when cleanup succeeds', async () => {
  await expect(withOwnedFixture(
    async () => { /* cleanup ok */ },
    async () => { throw new Error('body boom') },
  )).rejects.toThrow('body boom')
})

test('withOwnedFixture names both failures when body and cleanup both fail', async () => {
  await expect(withOwnedFixture(
    async () => { throw new Error('cleanup boom') },
    async () => { throw new Error('body boom') },
  )).rejects.toThrow(/cleanup boom.*body boom/)
})

test('deleteOwnedFixture throws when the list read itself is not OK', async () => {
  const { request } = stubRequest([{ id: 2 }], { listStatus: 500 })
  await expect(deleteOwnedFixture(request, 'http://fixture', 'test-users', 2)).rejects.toThrow('list read failed (500)')
})

test('deleteOwnedFixtures attempts every id: a refused first delete strands nothing else', async () => {
  const { request, store } = stubRequest(
    [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }],
    { previewRefusedIds: [1] },
  )
  await expect(deleteOwnedFixtures(request, 'http://fixture', 'test-users', [1, 2, 3]))
    .rejects.toThrow(/1 of 3 fixtures.*test-users\/1/)
  // The refused row remains, the later owned rows are gone, and the
  // unrelated row was never touched.
  expect(store.map(row => row.id)).toEqual([1, 4])
})

test('a second-provision failure still tears down the first fixture and preserves the error', async () => {
  const { request, store } = stubRequest([{ id: 7 }, { id: 8 }])
  let caught: unknown
  try {
    await withOwnedFixture(
      () => deleteOwnedFixtures(request, 'http://fixture', 'reviewers', [7]),
      async () => { throw new Error('second provision failed') },
    )
  } catch (error) {
    caught = error
  }
  expect(String(caught)).toContain('second provision failed')
  expect(store.map(row => row.id)).toEqual([8])
})

test('an outer teardown removes its bystander when the second provision fails', async () => {
  const { request, store } = stubRequest([{ id: 5 }, { id: 7 }, { id: 9 }])
  let caught: unknown
  try {
    await withOwnedFixture(
      () => deleteOwnedFixture(request, 'http://fixture', 'test-users', 5),
      async () => {
        await withOwnedFixture(
          () => deleteOwnedFixtures(request, 'http://fixture', 'test-users', [7]),
          async () => { throw new Error('second provision failed') },
        )
      },
    )
  } catch (error) {
    caught = error
  }
  expect(String(caught)).toContain('second provision failed')
  // Bystander (5, outer) and first fixture (7, inner) are both gone;
  // the unrelated row (9) is untouched.
  expect(store.map(row => row.id)).toEqual([9])
})

test('an outer teardown removes its bystander when a later readback fails', async () => {
  const { request, store } = stubRequest([{ id: 5 }, { id: 7 }, { id: 9 }])
  let caught: unknown
  try {
    await withOwnedFixture(
      () => deleteOwnedFixture(request, 'http://fixture', 'test-users', 5),
      async () => {
        await withOwnedFixture(
          () => deleteOwnedFixtures(request, 'http://fixture', 'test-users', [7]),
          async () => { /* inner body ok */ },
        )
        throw new Error('final readback failed')
      },
    )
  } catch (error) {
    caught = error
  }
  expect(String(caught)).toContain('final readback failed')
  expect(store.map(row => row.id)).toEqual([9])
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
