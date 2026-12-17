/**
 * E2E for the admin email surfaces: the announcement journey
 * (preview → test → approve → delivery status → history) and the
 * sender settings branches. Everything runs against stateful route
 * stubs with fictional data — no real email is ever sent; the
 * backend eligibility, duplicate-approval and dispatch rules are
 * proved in backend/tests/test_email_announcements.py and
 * test_email_sender_settings.py.
 * Requires the E2E backend (E2E_TEST=1, ADMIN_EMAIL=admin@e2e.test).
 */
import { test, expect, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs } from './helpers'

const ADMIN_EMAIL = 'admin@e2e.test'
const FROM = 'Epic Stocks <noreply@example.com>'

const COUNTS = { pending: 0, sending: 0, accepted: 0, skipped: 0, failed: 0, uncertain: 0 }

function draft(overrides: Record<string, unknown> = {}) {
  return {
    id: 5, subject: 'Importer feedback', body: 'Please tell me where you got stuck.',
    from: FROM, audience: 'single', recipient_count: 1, send_round: 0,
    recipient_email: 'person@example.com', status: 'draft',
    created_at: '2026-12-01T12:00:00Z', approved_at: null,
    footer: 'Epic Stocks is an independent project.', delivery_problem: null,
    counts: { ...COUNTS }, delivery_issues: [], next_failure_before_id: null,
    ...overrides,
  }
}

async function axeSection(page: Page, heading: string) {
  const section = page.locator('section').filter({
    has: page.getByRole('heading', { name: heading, exact: true }),
  })
  await section.evaluate(el => el.setAttribute('data-a11y', 'target'))
  const results = await new AxeBuilder({ page }).include('[data-a11y="target"]')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
  expect(results.violations).toEqual([])
}

async function adminPage(browser: import('@playwright/test').Browser) {
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const page = await context.newPage()
  await loginAs(page, ADMIN_EMAIL, 'Admin User')
  return { context, page }
}

test('announcement preview, test and approval stay bound to one draft', async ({ browser }) => {
  const { context, page } = await adminPage(browser)
  try {
    let state = draft()
    let testCalls = 0
    let detailGets = 0
    const approveBodies: unknown[] = []
    const createBodies: unknown[] = []
    await page.route('**/api/admin/email-announcements**', async route => {
      const req = route.request()
      const url = new URL(req.url())
      const path = url.pathname
      if (req.method() === 'GET' && path === '/api/admin/email-announcements') {
        return route.fulfill({ json: state.status === 'draft' ? [] : [state] })
      }
      if (req.method() === 'POST' && path === '/api/admin/email-announcements') {
        createBodies.push(req.postDataJSON())
        return route.fulfill({ json: state })
      }
      if (req.method() === 'POST' && path === '/api/admin/email-announcements/5/test') {
        testCalls += 1
        return route.fulfill({ json: { accepted: true } })
      }
      if (req.method() === 'POST' && path === '/api/admin/email-announcements/5/approve') {
        approveBodies.push(req.postDataJSON())
        state = draft({ status: 'pending', approved_at: '2026-12-01T12:05:00Z', counts: { ...COUNTS, pending: 1 } })
        return route.fulfill({ json: state })
      }
      if (req.method() === 'GET' && path === '/api/admin/email-announcements/5') {
        // Each read-back advances the delivery, so a reopen or a
        // refresh that rendered stale state — or never called —
        // cannot pass: pending → accepted → complete.
        detailGets += 1
        if (detailGets === 1) {
          state = draft({ status: 'pending', approved_at: '2026-12-01T12:05:00Z', counts: { ...COUNTS, accepted: 1 } })
        } else {
          state = draft({ status: 'complete', approved_at: '2026-12-01T12:05:00Z', counts: { ...COUNTS, accepted: 1 } })
        }
        return route.fulfill({ json: state })
      }
      return route.fulfill({ status: 404, json: { detail: 'unstubbed' } })
    })
    await page.goto('/admin#email')
    await page.getByLabel('Audience').selectOption('single')
    await page.getByLabel('Recipient email').fill('person@example.com')
    await page.getByLabel('Subject').fill('Importer feedback')
    await page.getByLabel('Message').fill('Please tell me where you got stuck.')
    await page.getByRole('button', { name: 'Preview email' }).click()
    await expect(page.getByRole('heading', { name: 'Email preview' })).toBeVisible()
    await expect(page.getByText(`From ${FROM}`)).toBeVisible()
    await expect(page.getByText('1 recipient · person@example.com')).toBeVisible()
    expect(createBodies).toEqual([{
      subject: 'Importer feedback', body: 'Please tell me where you got stuck.',
      recipient_email: 'person@example.com',
    }])
    await axeSection(page, 'Email preview')

    await page.getByRole('button', { name: 'Send me a test' }).click()
    await expect(page.getByRole('status')).toContainText('The provider accepted the test email to your address.')
    expect(testCalls).toBe(1)
    expect(approveBodies).toEqual([])

    await page.getByRole('button', { name: 'Approve and send to 1' }).click()
    await expect(page.getByRole('status')).toContainText('Email queued for the next scheduled run.')
    expect(approveBodies).toEqual([{ retry: false, expected_round: 0 }])
    await expect(page.getByRole('heading', { name: 'Delivery status' })).toBeVisible()
    // The counts are values, not just labels: one queued, none accepted yet.
    const counts = page.locator('dl')
    await expect(counts.locator('div', { has: page.locator('dt', { hasText: 'Queued' }) }).locator('dd')).toHaveText('1')
    await expect(counts.locator('div', { has: page.locator('dt', { hasText: 'Accepted by provider' }) }).locator('dd')).toHaveText('0')
    await axeSection(page, 'Delivery status')

    // Reopening from history performs the detail read for THIS
    // draft and renders the advanced snapshot it returns.
    await page.getByRole('button', { name: /Importer feedback/ }).click()
    await expect(counts.locator('div', { has: page.locator('dt', { hasText: 'Accepted by provider' }) }).locator('dd')).toHaveText('1')
    await expect(counts.locator('div', { has: page.locator('dt', { hasText: 'Queued' }) }).locator('dd')).toHaveText('0')
    expect(detailGets).toBe(1)
    // Refresh status actually re-reads: a second GET lands the
    // completed snapshot, and none of this re-approves anything.
    await page.getByRole('button', { name: 'Refresh status' }).click()
    await expect.poll(() => detailGets).toBe(2)
    // The completed snapshot is what renders now: history labels
    // the same draft Finished, and nothing re-approved along the way.
    await expect(page.getByRole('button', { name: /Importer feedback Finished/ })).toBeVisible()
    expect(approveBodies).toHaveLength(1)
  } finally {
    await context.close()
  }
})

test('a preview with zero eligible recipients offers no send', async ({ browser }) => {
  const { context, page } = await adminPage(browser)
  try {
    await page.route('**/api/admin/email-announcements**', route => {
      const req = route.request()
      if (req.method() === 'GET') return route.fulfill({ json: [] })
      if (req.method() === 'POST') return route.fulfill({ json: draft({ recipient_count: 0 }) })
      return route.fulfill({ status: 404, json: { detail: 'unstubbed' } })
    })
    await page.goto('/admin#email')
    await page.getByLabel('Subject').fill('Nobody home')
    await page.getByLabel('Message').fill('This audience is fully blocked.')
    await page.getByRole('button', { name: 'Preview email' }).click()
    await expect(page.getByText('No eligible recipients in this preview. Create a fresh preview after changing the audience or notification settings.')).toBeVisible()
    await expect(page.getByRole('button', { name: /Approve and send/ })).toHaveCount(0)
  } finally {
    await context.close()
  }
})

test('approving in flight cannot double-submit, and a stale round is announced', async ({ browser }) => {
  const { context, page } = await adminPage(browser)
  try {
    let approveCalls = 0
    let release: () => void = () => {}
    let gate = new Promise<void>(resolve => { release = resolve })
    let stale = false
    await page.route('**/api/admin/email-announcements**', async route => {
      const req = route.request()
      const path = new URL(req.url()).pathname
      if (req.method() === 'GET' && path === '/api/admin/email-announcements') return route.fulfill({ json: [] })
      if (req.method() === 'POST' && path === '/api/admin/email-announcements') return route.fulfill({ json: draft() })
      if (req.method() === 'POST' && path.endsWith('/approve')) {
        approveCalls += 1
        if (stale) return route.fulfill({ status: 400, json: { detail: 'Delivery status changed. Refresh the preview before approving' } })
        await gate
        return route.fulfill({ json: draft({ status: 'pending', counts: { ...COUNTS, pending: 1 } }) })
      }
      return route.fulfill({ status: 404, json: { detail: 'unstubbed' } })
    })
    await page.goto('/admin#email')
    await page.getByLabel('Subject').fill('Importer feedback')
    await page.getByLabel('Message').fill('Please tell me where you got stuck.')
    await page.getByRole('button', { name: 'Preview email' }).click()
    const approve = page.getByRole('button', { name: 'Approve and send to 1' })
    await approve.click()
    // While the first approval is in flight the whole form is
    // disabled: a second activation cannot reach the endpoint.
    await expect(approve).toBeDisabled()
    release()
    await expect(page.getByRole('heading', { name: 'Delivery status' })).toBeVisible()
    expect(approveCalls).toBe(1)

    // A stale round on a fresh preview is announced, and nothing queues.
    stale = true
    gate = new Promise<void>(resolve => { release = resolve })
    release()
    await page.getByLabel('Subject').fill('Second try')
    await page.getByRole('button', { name: 'Preview email' }).click()
    await page.getByRole('button', { name: 'Approve and send to 1' }).click()
    await expect(page.getByRole('alert')).toContainText('Delivery status changed. Refresh the preview before approving')
    await expect(page.getByText('Email queued for the next scheduled run.')).toHaveCount(0)
    expect(approveCalls).toBe(2)
  } finally {
    await context.close()
  }
})

test('a failed test send is announced and the preview stays approvable', async ({ browser }) => {
  const { context, page } = await adminPage(browser)
  try {
    await page.route('**/api/admin/email-announcements**', route => {
      const req = route.request()
      const path = new URL(req.url()).pathname
      if (req.method() === 'GET') return route.fulfill({ json: [] })
      if (req.method() === 'POST' && path === '/api/admin/email-announcements') return route.fulfill({ json: draft() })
      if (req.method() === 'POST' && path.endsWith('/test')) {
        return route.fulfill({ status: 400, json: { detail: 'The email provider did not confirm acceptance of the test' } })
      }
      return route.fulfill({ status: 404, json: { detail: 'unstubbed' } })
    })
    await page.goto('/admin#email')
    await page.getByLabel('Subject').fill('Importer feedback')
    await page.getByLabel('Message').fill('Please tell me where you got stuck.')
    await page.getByRole('button', { name: 'Preview email' }).click()
    await page.getByRole('button', { name: 'Send me a test' }).click()
    await expect(page.getByRole('alert')).toContainText('The email provider did not confirm acceptance of the test')
    await expect(page.getByRole('heading', { name: 'Email preview' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Approve and send to 1' })).toBeEnabled()
  } finally {
    await context.close()
  }
})

test('delivery issues page with More delivery issues', async ({ browser }) => {
  const { context, page } = await adminPage(browser)
  try {
    const firstPage = Array.from({ length: 20 }, (_, i) => ({
      id: 100 - i, email: `reader-${100 - i}@example.com`, status: 'failed' as const,
    }))
    const complete = draft({
      status: 'complete', recipient_count: 21, audience: 'all', recipient_email: null,
      counts: { ...COUNTS, failed: 21 }, delivery_issues: firstPage, next_failure_before_id: 81,
    })
    let pagedWith: string | null = null
    await page.route('**/api/admin/email-announcements**', route => {
      const req = route.request()
      const url = new URL(req.url())
      if (req.method() === 'GET' && url.pathname === '/api/admin/email-announcements') {
        return route.fulfill({ json: [complete] })
      }
      if (req.method() === 'GET' && url.pathname === '/api/admin/email-announcements/5') {
        pagedWith = url.searchParams.get('failure_before_id')
        if (pagedWith) {
          return route.fulfill({
            json: draft({
              status: 'complete', recipient_count: 21, audience: 'all', recipient_email: null,
              counts: { ...COUNTS, failed: 21 },
              delivery_issues: [{ id: 80, email: 'reader-80@example.com', status: 'failed' }],
              next_failure_before_id: null,
            }),
          })
        }
        return route.fulfill({ json: complete })
      }
      return route.fulfill({ status: 404, json: { detail: 'unstubbed' } })
    })
    await page.goto('/admin#email')
    await page.getByRole('button', { name: /Importer feedback/ }).click()
    await expect(page.getByText('reader-100@example.com · Failed')).toBeVisible()
    await page.getByRole('button', { name: 'More delivery issues' }).click()
    await expect(page.getByText('reader-80@example.com · Failed')).toBeVisible()
    expect(pagedWith).toBe('81')
    await expect(page.getByRole('button', { name: 'More delivery issues' })).toHaveCount(0)
  } finally {
    await context.close()
  }
})

test('editing a preview abandons it locally without approving anything', async ({ browser }) => {
  const { context, page } = await adminPage(browser)
  try {
    let writes = 0
    await page.route('**/api/admin/email-announcements**', route => {
      const req = route.request()
      if (req.method() === 'GET') return route.fulfill({ json: [] })
      if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/admin/email-announcements') {
        return route.fulfill({ json: draft() })
      }
      writes += 1
      return route.fulfill({ status: 404, json: { detail: 'unstubbed' } })
    })
    await page.goto('/admin#email')
    await page.getByLabel('Subject').fill('Importer feedback')
    await page.getByLabel('Message').fill('Please tell me where you got stuck.')
    await page.getByRole('button', { name: 'Preview email' }).click()
    await expect(page.getByRole('heading', { name: 'Email preview' })).toBeVisible()
    // The only abandonment the product has: editing clears the local
    // preview. The persisted draft stays in history; nothing is sent.
    await page.getByLabel('Subject').fill('Importer feedback, revised')
    await expect(page.getByRole('heading', { name: 'Email preview' })).toHaveCount(0)
    expect(writes).toBe(0)
  } finally {
    await context.close()
  }
})

const SENDER = {
  environment: 'staging', provider: 'resend', from: 'Old Name <old@example.com>',
  display_name: 'Old Name', email_address: 'old@example.com',
  source: 'deployment', configured: true,
}

function senderPanel(page: Page) {
  return page.locator('section').filter({
    has: page.getByRole('heading', { name: 'Email sender', exact: true }),
  })
}

test('saving the sender reads back after reload and becomes the announcement From', async ({ browser }) => {
  const { context, page } = await adminPage(browser)
  try {
    let current = { ...SENDER }
    const putBodies: unknown[] = []
    await page.route('**/api/admin/email-sender', async route => {
      const req = route.request()
      if (req.method() === 'GET') return route.fulfill({ json: current })
      if (req.method() === 'PUT') {
        const body = req.postDataJSON() as { display_name: string; email_address: string; expected_from: string }
        putBodies.push(body)
        current = {
          ...current, display_name: body.display_name, email_address: body.email_address,
          from: `${body.display_name} <${body.email_address}>`, source: 'admin',
        }
        return route.fulfill({ json: current })
      }
      return route.continue()
    })
    await page.goto('/admin#health')
    const panel = senderPanel(page)
    await expect(panel.getByRole('textbox', { name: 'From address' })).toHaveValue('old@example.com')
    await expect(panel.getByText('Saving here replaces the deployment sender for this environment.')).toBeVisible()
    await panel.getByLabel('Display name (optional)').fill('New Name')
    await panel.getByRole('textbox', { name: 'From address' }).fill('new@example.com')
    await panel.getByRole('button', { name: 'Save sender' }).click()
    await expect(panel.getByRole('status')).toContainText('Saved New Name <new@example.com>.')
    expect(putBodies).toEqual([{
      display_name: 'New Name', email_address: 'new@example.com',
      expected_from: 'Old Name <old@example.com>',
    }])

    await page.reload()
    const reloaded = senderPanel(page)
    await expect(reloaded.getByLabel('Display name (optional)')).toHaveValue('New Name')
    await expect(reloaded.getByRole('textbox', { name: 'From address' })).toHaveValue('new@example.com')

    // The next announcement preview snapshots the saved sender.
    await page.route('**/api/admin/email-announcements**', route => {
      const req = route.request()
      if (req.method() === 'GET') return route.fulfill({ json: [] })
      if (req.method() === 'POST') return route.fulfill({ json: draft({ from: current.from }) })
      return route.fulfill({ status: 404, json: { detail: 'unstubbed' } })
    })
    await page.goto('/admin#email')
    await page.getByLabel('Subject').fill('Importer feedback')
    await page.getByLabel('Message').fill('Please tell me where you got stuck.')
    await page.getByRole('button', { name: 'Preview email' }).click()
    await expect(page.getByText('From New Name <new@example.com>')).toBeVisible()
  } finally {
    await context.close()
  }
})

test('sender branches: stale conflict keeps the typed values, a generic failure announces, a missing key warns, SMTP is read-only, an invalid address sends nothing', async ({ browser }) => {
  const { context, page } = await adminPage(browser)
  try {
    let mode: 'stale' | 'generic' | 'missing' | 'smtp' = 'stale'
    let putCalls = 0
    await page.route('**/api/admin/email-sender', route => {
      const req = route.request()
      if (req.method() === 'GET') {
        if (mode === 'missing') return route.fulfill({ json: { ...SENDER, configured: false } })
        if (mode === 'smtp') return route.fulfill({ json: { ...SENDER, provider: 'smtp', from: 'SMTP <smtp@example.com>' } })
        return route.fulfill({ json: { ...SENDER } })
      }
      if (req.method() === 'PUT') {
        putCalls += 1
        if (mode === 'stale') return route.fulfill({ status: 409, json: { detail: 'The sender changed since you loaded it. Reload before saving.' } })
        return route.fulfill({ status: 500, json: { detail: 'Sender store unavailable' } })
      }
      return route.continue()
    })
    await page.goto('/admin#health')
    let panel = senderPanel(page)
    await expect(panel.getByRole('textbox', { name: 'From address' })).toHaveValue('old@example.com')
    await panel.getByRole('textbox', { name: 'From address' }).fill('typed@example.com')
    await panel.getByRole('button', { name: 'Save sender' }).click()
    await expect(panel.getByRole('alert')).toContainText('The sender changed since you loaded it. Reload before saving.')
    await expect(panel.getByRole('textbox', { name: 'From address' })).toHaveValue('typed@example.com')
    expect(putCalls).toBe(1)

    mode = 'generic'
    await page.reload()
    panel = senderPanel(page)
    await expect(panel.getByRole('textbox', { name: 'From address' })).toHaveValue('old@example.com')
    await panel.getByRole('button', { name: 'Save sender' }).click()
    await expect(panel.getByRole('alert')).toContainText('Sender store unavailable')
    await expect(panel.getByRole('status')).toHaveCount(0)
    expect(putCalls).toBe(2)

    // An invalid address is stopped by the form itself: no request.
    await panel.getByRole('textbox', { name: 'From address' }).fill('not-an-email')
    await panel.getByRole('button', { name: 'Save sender' }).click()
    expect(putCalls).toBe(2)

    mode = 'missing'
    await page.reload()
    panel = senderPanel(page)
    await expect(panel.getByText('Resend API key is missing.')).toBeVisible()

    mode = 'smtp'
    await page.reload()
    panel = senderPanel(page)
    await expect(panel.getByText(/This environment uses SMTP/)).toBeVisible()
    await expect(panel.getByRole('button', { name: 'Save sender' })).toHaveCount(0)
    await expect(panel.getByRole('textbox', { name: 'From address' })).toHaveCount(0)
  } finally {
    await context.close()
  }
})
