/**
 * E2E tests for admin workflows: user list, delete user, block/unblock email.
 * Requires backend started with E2E_TEST=1 and ADMIN_EMAIL=admin@e2e.test.
 */
import { test, expect, request as playwrightRequest, type Locator, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs, navigateTo } from './helpers'

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']

/** The alert must already be where the administrator is working: this
 * measures the box as it lies, without scrolling to it first — moving
 * the camera to the alert would hide exactly the failure being tested. */
async function expectInViewport(page: Page, locator: Locator) {
  const box = await locator.boundingBox()
  const viewport = page.viewportSize()
  expect(box).not.toBeNull()
  expect(viewport).not.toBeNull()
  expect(box!.y).toBeGreaterThanOrEqual(0)
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport!.height)
}

/** Stronger than expectInViewport: the box must be fully inside the
 * viewport AND the element at its centre must be the element itself
 * (or a descendant/ancestor) — nothing painted over it. Measured as
 * the page lies, with no scrolling first. */
async function expectUnobscured(page: Page, locator: Locator) {
  const box = await locator.boundingBox()
  const viewport = page.viewportSize()
  expect(box).not.toBeNull()
  expect(viewport).not.toBeNull()
  expect(box!.x).toBeGreaterThanOrEqual(0)
  expect(box!.y).toBeGreaterThanOrEqual(0)
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewport!.width)
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport!.height)
  const hit = await locator.evaluate((el, b) => {
    const top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)
    return !!top && (top === el || el.contains(top) || top.contains(el))
  }, box!)
  expect(hit).toBe(true)
}

const ADMIN_EMAIL = 'admin@e2e.test'
const API_BASE = process.env.E2E_API_URL ?? process.env.E2E_BASE_URL ?? 'http://localhost:5173'

/** Create a user without affecting the page's session (uses an isolated API context). */
async function createUser(email: string, name: string) {
  const ctx = await playwrightRequest.newContext()
  await ctx.post(`${API_BASE}/api/auth/test-login`, { data: { email, name } })
  await ctx.dispose()
}

/** Create a user and have them send one sharing invitation. */
async function createUserWithInvitation(email: string, name: string, invitee: string) {
  const ctx = await playwrightRequest.newContext()
  await ctx.post(`${API_BASE}/api/auth/test-login`, { data: { email, name } })
  const invite = await ctx.post(`${API_BASE}/api/sharing/invite`, { data: { email: invitee } })
  expect(invite.ok(), `invite → ${invite.status()}`).toBeTruthy()
  await ctx.dispose()
}

async function openUserModal(page: import('@playwright/test').Page, email: string) {
  await page.getByPlaceholder('Search by email or name...').fill(email)
  await expect(page.getByText(email).first()).toBeVisible()
  await page.getByText(email).first().click()
  await expect(page.getByText('Actions')).toBeVisible()
}

async function lookup(page: import('@playwright/test').Page, email: string) {
  await page.getByPlaceholder('Search by exact email...').fill(email)
  await page.getByRole('button', { name: 'Lookup' }).click()
}

test.describe('Admin workflows', () => {
  test('admin sees user list and can search', async ({ page }) => {
    await createUser('admin-search-target@e2e.test', 'Search Target')
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    await navigateTo(page, 'Site Admin')
    await page.getByRole('link', { name: /^Users & Access/ }).click()

    // Target user should appear in the list
    await expect(page.getByText('admin-search-target@e2e.test').first()).toBeVisible()

    // Search narrows the list
    await page.getByPlaceholder('Search by email or name...').fill('admin-search-target')
    await expect(page.getByText('admin-search-target@e2e.test').first()).toBeVisible()

    // Non-matching search hides the user
    await page.getByPlaceholder('Search by email or name...').fill('zzz-no-match-zzz')
    await expect(page.getByText('admin-search-target@e2e.test').first()).not.toBeVisible()
  })

  test('admin can delete a non-admin user (two-click confirm)', async ({ page }) => {
    await createUser('admin-delete-target@e2e.test', 'Delete Target')
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    await navigateTo(page, 'Site Admin')
    await page.getByRole('link', { name: /^Users & Access/ }).click()

    // Search to isolate the target user
    await page.getByPlaceholder('Search by email or name...').fill('admin-delete-target@e2e.test')
    await expect(page.getByText('admin-delete-target@e2e.test').first()).toBeVisible()

    // Click user row to open the detail card
    await page.getByText('admin-delete-target@e2e.test').first().click()
    await expect(page.getByText('Actions')).toBeVisible()

    // First click: button changes to "Confirm Delete"
    await page.getByRole('button', { name: 'Delete User' }).click()
    await expect(page.getByRole('button', { name: 'Confirm Delete' })).toBeVisible()

    // Second click: user is deleted and modal closes
    await page.getByRole('button', { name: 'Confirm Delete' }).click()
    await page.waitForLoadState('networkidle')
    await expect(page.getByText('admin-delete-target@e2e.test').first()).not.toBeVisible()
  })

  test('admin can block and unblock an email address', async ({ page }) => {
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    await navigateTo(page, 'Site Admin')
    await page.getByRole('link', { name: /^Users & Access/ }).click()

    // Block an email — fill the form and click the submit button inside it
    await page.getByPlaceholder('email@example.com').fill('e2e-blocked@example.com')
    await page.getByPlaceholder('Reason (optional)').fill('E2E test block')
    await page.getByPlaceholder('email@example.com').press('Enter')
    await page.waitForLoadState('networkidle')
    await expect(page.getByText('e2e-blocked@example.com').first()).toBeVisible()

    // Unblock it
    await page.getByRole('button', { name: 'Unblock' }).first().click()
    await page.waitForLoadState('networkidle')
    await expect(page.getByText('e2e-blocked@example.com').first()).not.toBeVisible()
  })

  test('admin blocks and unblocks a user\'s sending, read back in the modal and the lookup', async ({ page }) => {
    const target = `admin-sendblock-${Date.now()}@e2e.test`
    await createUser(target, 'Send Block Target')
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    await navigateTo(page, 'Site Admin')
    await page.getByRole('link', { name: /^Users & Access/ }).click()

    // The modal's Block Sending asks for a reason via prompt.
    page.on('dialog', dialog => {
      void dialog.accept(dialog.type() === 'prompt' ? 'E2E block reason' : undefined)
    })
    await openUserModal(page, target)
    await page.getByRole('button', { name: 'Block Sending' }).click()
    await expect(page.getByRole('button', { name: 'Unblock Sending' })).toBeVisible()
    await expect(page.getByText(/Sending invitations:/)).toContainText('Blocked — E2E block reason')
    await page.getByRole('button', { name: 'Close' }).click()

    // The lookup reads the same state back.
    await lookup(page, target)
    await expect(page.getByText(/Sending blocked:/)).toContainText('Yes — E2E block reason')

    await openUserModal(page, target)
    await page.getByRole('button', { name: 'Unblock Sending' }).click()
    await expect(page.getByRole('button', { name: 'Block Sending' })).toBeVisible()
    await page.getByRole('button', { name: 'Close' }).click()

    await lookup(page, target)
    await expect(page.getByText(/Sending blocked:/)).toContainText('No')
  })

  for (const theme of ['light', 'dark'] as const) {
    test(`a failed modal action is announced inside the dialog and the retry lands — ${theme}`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme: theme })
      const target = `admin-modalfail-${theme}-${Date.now()}@e2e.test`
      await createUser(target, 'Modal Failure Target')
      await loginAs(page, ADMIN_EMAIL, 'Admin User')
      await navigateTo(page, 'Site Admin')
      await page.getByRole('link', { name: /^Users & Access/ }).click()
      page.on('dialog', dialog => {
        void dialog.accept(dialog.type() === 'prompt' ? 'E2E block reason' : undefined)
      })
      await openUserModal(page, target)
      await page.getByRole('button', { name: 'Block Sending' }).click()
      await expect(page.getByRole('button', { name: 'Unblock Sending' })).toBeVisible()

      // The unblock call fails once: the error must appear INSIDE the
      // dialog (the page header sits behind the modal overlay), in the
      // viewport, axe-clean, and the action frees up for a retry.
      let failuresLeft = 1
      await page.route('**/api/admin/users/*/block-sending', route => {
        if (route.request().method() === 'DELETE' && failuresLeft > 0) {
          failuresLeft--
          return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'unblock unavailable (test)' }) })
        }
        return route.continue()
      })
      const dialog = page.getByRole('dialog')
      await page.getByRole('button', { name: 'Unblock Sending' }).click()
      await expect(dialog.getByRole('alert')).toContainText('unblock unavailable')
      await expectInViewport(page, dialog.getByRole('alert'))
      expect((await new AxeBuilder({ page }).include('[role="dialog"]').withTags(AXE_TAGS).analyze()).violations).toEqual([])
      await dialog.screenshot({ path: info.outputPath(`admin-modal-unblock-failed-${theme}-mobile.png`) })
      await expect(page.getByRole('button', { name: 'Unblock Sending' })).toBeEnabled()
      // The retry is driven by keyboard, and it lands: the recovered
      // capture is the dialog itself, before closing, showing the
      // flipped state read back in place.
      await page.getByRole('button', { name: 'Unblock Sending' }).press('Enter')
      await expect(page.getByRole('button', { name: 'Block Sending' })).toBeVisible()
      await expect(page.getByText(/Sending invitations:/)).toContainText('Allowed')
      await expect(dialog.getByRole('alert')).toHaveCount(0)
      // The recovered dialog state passes the same four-tag scan.
      expect((await new AxeBuilder({ page }).include('[role="dialog"]').withTags(AXE_TAGS).analyze()).violations).toEqual([])
      await dialog.screenshot({ path: info.outputPath(`admin-modal-unblock-recovered-${theme}-mobile.png`) })
      await page.getByRole('button', { name: 'Close' }).click()
      // Recovery is current: no stale failure stands in the page header
      // after the successful retry and close.
      await expect(page.getByRole('alert').filter({ hasText: 'unblock unavailable' })).toHaveCount(0)
      await page.screenshot({ path: info.outputPath(`admin-modal-unblock-closed-${theme}-mobile.png`) })
    })
  }

  for (const theme of ['light', 'dark'] as const) {
    test(`a failed email lookup action shows its error and the retry lands — ${theme}`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme: theme })
      const target = `admin-lkfail-${theme}-${Date.now()}@e2e.test`
      await createUser(target, 'Email Retry Target')
      await loginAs(page, ADMIN_EMAIL, 'Admin User')
      await navigateTo(page, 'Site Admin')
      await page.getByRole('link', { name: /^Users & Access/ }).click()
      page.on('dialog', dialog => {
        void dialog.accept(dialog.type() === 'prompt' ? 'E2E block reason' : undefined)
      })
      await openUserModal(page, target)
      await page.getByRole('button', { name: 'Block Sending' }).click()
      await expect(page.getByRole('button', { name: 'Unblock Sending' })).toBeVisible()
      await page.getByRole('button', { name: 'Close' }).click()

      // In the lookup, the same unblock fails once: the page-level alert
      // names it, the row state is unchanged, and the retry succeeds.
      let failuresLeft = 1
      await page.route('**/api/admin/users/*/block-sending', route => {
        if (route.request().method() === 'DELETE' && failuresLeft > 0) {
          failuresLeft--
          return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'unblock unavailable (test)' }) })
        }
        return route.continue()
      })
      await lookup(page, target)
      await expect(page.getByText(/Sending blocked:/)).toContainText('Yes')
      await page.getByRole('button', { name: 'unblock', exact: true }).click()
      // The failure is announced inside the lookup section itself, next
      // to the action — measured where it lies, with no scrolling to it.
      const lookupSection = page.locator('section:has(input[placeholder="Search by exact email..."])')
      const alert = lookupSection.getByRole('alert').filter({ hasText: 'unblock unavailable' })
      await expect(alert).toBeVisible()
      await expectInViewport(page, alert)
      // The scoped axe scan covers the section including its alert: the
      // alert IS the changed feedback for this path. (The full admin
      // page still carries pre-existing contrast debt in unrelated
      // sections that this package does not change.)
      expect((await new AxeBuilder({ page }).include('section:has(input[placeholder="Search by exact email..."])').withTags(AXE_TAGS).analyze()).violations).toEqual([])
      await lookupSection.screenshot({ path: info.outputPath(`admin-lookup-unblock-failed-${theme}-mobile.png`) })
      await expect(page.getByText(/Sending blocked:/)).toContainText('Yes')
      // Keyboard retry: the fresh read-back shows the unblock, and the
      // failure alert is gone — recovery feedback is current.
      await page.getByRole('button', { name: 'unblock', exact: true }).press('Enter')
      await expect(page.getByText(/Sending blocked:/)).toContainText('No')
      await expect(lookupSection.getByRole('alert')).toHaveCount(0)
      // The recovered lookup state passes the same four-tag scan.
      expect((await new AxeBuilder({ page }).include('section:has(input[placeholder="Search by exact email..."])').withTags(AXE_TAGS).analyze()).violations).toEqual([])
      await lookupSection.screenshot({ path: info.outputPath(`admin-lookup-unblock-recovered-${theme}-mobile.png`) })
    })
  }

  for (const theme of ['light', 'dark'] as const) {
    test(`a failed blocked-list unblock shows its error and the retry lands — ${theme}`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme: theme })
      const blockedAddress = `admin-listfail-${theme}-${Date.now()}@example.com`
      await loginAs(page, ADMIN_EMAIL, 'Admin User')
      await navigateTo(page, 'Site Admin')
      await page.getByRole('link', { name: /^Users & Access/ }).click()
      await page.getByPlaceholder('email@example.com').fill(blockedAddress)
      await page.getByPlaceholder('Reason (optional)').fill('E2E list failure')
      await page.getByPlaceholder('email@example.com').press('Enter')
      const entry = page.locator('div', { hasText: blockedAddress })
        .filter({ has: page.getByRole('button', { name: 'Unblock' }) }).last()
      await expect(entry).toBeVisible()

      // The blocked list's unblock fails once: the page alert names it,
      // the entry stays, the state passes axe; the keyboard retry lands
      // and the alert clears.
      let failuresLeft = 1
      await page.route('**/api/admin/blocked/*', route => {
        if (route.request().method() === 'DELETE' && failuresLeft > 0) {
          failuresLeft--
          return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'list unavailable (test)' }) })
        }
        return route.continue()
      })
      await entry.getByRole('button', { name: 'Unblock' }).click()
      // The failure is announced inside the blocked-emails section,
      // next to the entry it concerns — no scrolling to find it.
      const blockedSection = page.locator('section:has(input[placeholder="email@example.com"])')
      const alert = blockedSection.getByRole('alert').filter({ hasText: 'Failed to unblock email' })
      await expect(alert).toBeVisible()
      await expectInViewport(page, alert)
      await expect(entry).toBeVisible()
      // The scoped scan includes the section's own alert, the changed
      // feedback for this path.
      expect((await new AxeBuilder({ page }).include('section:has(input[placeholder="email@example.com"])').withTags(AXE_TAGS).analyze()).violations).toEqual([])
      // The capture is the section itself: the entry, its reason and
      // the failure are all in frame.
      await blockedSection.screenshot({ path: info.outputPath(`admin-blocked-unblock-failed-${theme}-mobile.png`) })
      await entry.getByRole('button', { name: 'Unblock' }).press('Enter')
      await expect(entry).toHaveCount(0)
      await expect(blockedSection.getByRole('alert')).toHaveCount(0)
      // And the recovered capture shows the same section with the
      // entry gone.
      // The recovered blocked-list state passes the same four-tag scan.
      expect((await new AxeBuilder({ page }).include('section:has(input[placeholder="email@example.com"])').withTags(AXE_TAGS).analyze()).violations).toEqual([])
      await blockedSection.screenshot({ path: info.outputPath(`admin-blocked-unblock-recovered-${theme}-mobile.png`) })
    })
  }

  for (const cfg of [
    { theme: 'light', desktop: false },
    { theme: 'dark', desktop: true },
  ] as const) {
    test(`a failed unblock on a lower row of a populated blocked list reports in that row — ${cfg.theme}${cfg.desktop ? ' desktop' : ''}`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme: cfg.theme })
      await loginAs(page, ADMIN_EMAIL, 'Admin User')
      if (cfg.desktop) await page.setViewportSize({ width: 1280, height: 800 })
      // A populated list of disposable synthetic entries. The list is
      // ordered newest first, so the OLDEST seeded entry displays as
      // the lowest row, several screens down — that is the target. (An
      // earlier version of this test targeted the newest entry, which
      // displays directly under the block form and proves nothing
      // about lower-row feedback.)
      const stamp = Date.now()
      const createdIds: number[] = []
      let target = ''
      let newest = ''
      try {
        for (let i = 0; i < 14; i++) {
          const email = `admin-pop${cfg.theme}-${stamp}-${i}@example.com`
          const res = await page.request.post(`${API_BASE}/api/admin/blocked`, { data: { email, reason: 'populated list (test)' } })
          expect(res.ok(), `block ${email} → ${res.status()}`).toBeTruthy()
          createdIds.push((await res.json()).id)
          if (i === 0) target = email
          newest = email
        }
        await navigateTo(page, 'Site Admin')
        await page.getByRole('link', { name: /^Users & Access/ }).click()
        const blockedSection = page.locator('section:has(input[placeholder="email@example.com"])')
        const entry = page.locator('div.rounded-md')
          .filter({ hasText: target })
          .filter({ has: page.getByRole('button', { name: 'Unblock' }) }).last()
        const firstRow = page.locator('div.rounded-md')
          .filter({ hasText: newest })
          .filter({ has: page.getByRole('button', { name: 'Unblock' }) }).last()
        await entry.scrollIntoViewIfNeeded()
        await expect(entry).toBeVisible()
        // The target really is a lower row: it sits below the newest
        // entry, and the block form at the top of the section — where
        // a section-level alert would appear — is offscreen by the
        // time the admin has reached the action.
        const targetBox = await entry.boundingBox()
        const firstBox = await firstRow.boundingBox()
        expect(targetBox).not.toBeNull()
        expect(firstBox).not.toBeNull()
        expect(targetBox!.y).toBeGreaterThan(firstBox!.y)
        const formBox = await blockedSection.locator('input[placeholder="email@example.com"]').boundingBox()
        expect(formBox).not.toBeNull()
        expect(formBox!.y + formBox!.height).toBeLessThanOrEqual(0)

        let failuresLeft = 1
        await page.route('**/api/admin/blocked/*', route => {
          if (route.request().method() === 'DELETE' && failuresLeft > 0) {
            failuresLeft--
            return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'list unavailable (test)' }) })
          }
          return route.continue()
        })
        await entry.getByRole('button', { name: 'Unblock' }).click()
        // The failure is announced inside the failing row itself. The
        // test performs no scrolling after the click: the alert must
        // already be in the viewport, beside the row the admin used,
        // with the row still present.
        const rowAlert = entry.getByRole('alert').filter({ hasText: 'Failed to unblock email' })
        await expect(rowAlert).toBeVisible()
        await expectUnobscured(page, rowAlert)
        await expect(entry).toBeVisible()
        expect((await new AxeBuilder({ page }).include('section:has(input[placeholder="email@example.com"])').withTags(AXE_TAGS).analyze()).violations).toEqual([])
        // Capture the viewport as it lies: a section element capture
        // re-scrolls the section to the top and clips the very alert
        // this test is about behind the page chrome.
        await page.screenshot({ path: info.outputPath(`admin-blocked-populated-failed-${cfg.theme}-${cfg.desktop ? 'desktop' : 'mobile'}.png`) })
        // The retry lands: the row is gone (server read-back drives the
        // list) and the row alert retires with it.
        await entry.getByRole('button', { name: 'Unblock' }).press('Enter')
        await expect(entry).toHaveCount(0)
        await expect(blockedSection.getByRole('alert')).toHaveCount(0)
        expect((await new AxeBuilder({ page }).include('section:has(input[placeholder="email@example.com"])').withTags(AXE_TAGS).analyze()).violations).toEqual([])
        await page.screenshot({ path: info.outputPath(`admin-blocked-populated-recovered-${cfg.theme}-${cfg.desktop ? 'desktop' : 'mobile'}.png`) })
      } finally {
        for (const id of createdIds) {
          await page.request.delete(`${API_BASE}/api/admin/blocked/${id}`).catch(() => {})
        }
      }
    })
  }

  test('a failed modal action in a populated, scrolled dialog stays visible under the sticky alert — dark', async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: 'dark' })
    const target = `admin-modalpop-dark-${Date.now()}@e2e.test`
    // A user with enough sent invitations that the dialog's content
    // overflows and actually scrolls.
    const ctx = await playwrightRequest.newContext()
    await ctx.post(`${API_BASE}/api/auth/test-login`, { data: { email: target, name: 'Modal Populated Target' } })
    for (let i = 0; i < 8; i++) {
      const invite = await ctx.post(`${API_BASE}/api/sharing/invite`, { data: { email: `modalpop-${Date.now()}-${i}@example.com` } })
      expect(invite.ok(), `invite ${i} → ${invite.status()}`).toBeTruthy()
    }
    await ctx.dispose()
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    // A shorter viewport makes the populated dialog overflow for real.
    await page.setViewportSize({ width: 375, height: 640 })
    await navigateTo(page, 'Site Admin')
    await page.getByRole('link', { name: /^Users & Access/ }).click()
    page.on('dialog', dialog => { void dialog.accept() })
    await openUserModal(page, target)
    await expect(page.getByText('Invitations Sent (8)')).toBeVisible()
    const dialog = page.getByRole('dialog')
    // The populated dialog genuinely overflows, and scrolling to the
    // bottom leaves a real nonzero offset.
    expect(await dialog.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)
    await dialog.evaluate(el => { el.scrollTop = el.scrollHeight })
    const offset = await dialog.evaluate(el => el.scrollTop)
    expect(offset).toBeGreaterThan(0)
    let failuresLeft = 1
    await page.route('**/api/admin/users/*/reset-invitations', route => {
      if (route.request().method() === 'POST' && failuresLeft > 0) {
        failuresLeft--
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'reset unavailable (test)' }) })
      }
      return route.continue()
    })
    await page.getByRole('button', { name: 'Reset Invitations' }).click()
    // The sticky alert rides the top of the scrolled dialog: visible,
    // in the viewport, unobscured, with the dialog still scrolled.
    await expect(dialog.getByRole('alert')).toContainText('reset unavailable')
    await expectUnobscured(page, dialog.getByRole('alert'))
    expect(await dialog.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
    expect((await new AxeBuilder({ page }).include('[role="dialog"]').withTags(AXE_TAGS).analyze()).violations).toEqual([])
    await dialog.screenshot({ path: info.outputPath('admin-modal-populated-failed-dark-mobile.png') })
    // The retry lands and the dialog reads the result back.
    await page.getByRole('button', { name: 'Reset Invitations' }).press('Enter')
    await expect(page.getByText('revoked', { exact: true }).first()).toBeVisible()
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    expect((await new AxeBuilder({ page }).include('[role="dialog"]').withTags(AXE_TAGS).analyze()).violations).toEqual([])
    await dialog.screenshot({ path: info.outputPath('admin-modal-populated-recovered-dark-mobile.png') })
    await page.getByRole('button', { name: 'Close' }).click()
  })

  test('a failed email lookup action shows its error and the retry lands — desktop', async ({ page }, info) => {
    // The Users & Access category lays out as a sidebar + content grid
    // at the md breakpoint; the failure feedback must work there too.
    // (Log in at the mobile size first: the shared login helper asserts
    // the mobile navigation, which the desktop layout replaces.)
    const target = `admin-lkfail-desktop-${Date.now()}@e2e.test`
    await createUser(target, 'Email Retry Desktop')
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    await page.setViewportSize({ width: 1280, height: 800 })
    await navigateTo(page, 'Site Admin')
    await page.getByRole('link', { name: /^Users & Access/ }).click()
    page.on('dialog', dialog => {
      void dialog.accept(dialog.type() === 'prompt' ? 'E2E block reason' : undefined)
    })
    await openUserModal(page, target)
    await page.getByRole('button', { name: 'Block Sending' }).click()
    await expect(page.getByRole('button', { name: 'Unblock Sending' })).toBeVisible()
    await page.getByRole('button', { name: 'Close' }).click()
    let failuresLeft = 1
    await page.route('**/api/admin/users/*/block-sending', route => {
      if (route.request().method() === 'DELETE' && failuresLeft > 0) {
        failuresLeft--
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'unblock unavailable (test)' }) })
      }
      return route.continue()
    })
    await lookup(page, target)
    await expect(page.getByText(/Sending blocked:/)).toContainText('Yes')
    await page.getByRole('button', { name: 'unblock', exact: true }).click()
    const lookupSection = page.locator('section:has(input[placeholder="Search by exact email..."])')
    const alert = lookupSection.getByRole('alert').filter({ hasText: 'unblock unavailable' })
    await expect(alert).toBeVisible()
    await expectInViewport(page, alert)
    expect((await new AxeBuilder({ page }).include('section:has(input[placeholder="Search by exact email..."])').withTags(AXE_TAGS).analyze()).violations).toEqual([])
    await lookupSection.screenshot({ path: info.outputPath('admin-lookup-unblock-failed-light-desktop.png') })
    await page.getByRole('button', { name: 'unblock', exact: true }).press('Enter')
    await expect(page.getByText(/Sending blocked:/)).toContainText('No')
    await expect(lookupSection.getByRole('alert')).toHaveCount(0)
    expect((await new AxeBuilder({ page }).include('section:has(input[placeholder="Search by exact email..."])').withTags(AXE_TAGS).analyze()).violations).toEqual([])
    await lookupSection.screenshot({ path: info.outputPath('admin-lookup-unblock-recovered-light-desktop.png') })
  })

  test('admin grants and revokes content admin, read back on reopen', async ({ page }) => {
    const target = `admin-content-${Date.now()}@e2e.test`
    await createUser(target, 'Content Target')
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    await navigateTo(page, 'Site Admin')
    await page.getByRole('link', { name: /^Users & Access/ }).click()

    await openUserModal(page, target)
    await page.getByRole('button', { name: 'Make Content Admin' }).click()
    await expect(page.getByRole('button', { name: 'Revoke Content Admin' })).toBeVisible()
    await page.getByRole('button', { name: 'Close' }).click()

    // Reopening reads the persisted flag back from the reloaded list.
    await openUserModal(page, target)
    await expect(page.getByRole('button', { name: 'Revoke Content Admin' })).toBeVisible()
    await page.getByRole('button', { name: 'Revoke Content Admin' }).click()
    await expect(page.getByRole('button', { name: 'Make Content Admin' })).toBeVisible()
    await page.getByRole('button', { name: 'Close' }).click()
  })

  test('admin resets a user\'s invitations and the modal reads the empty state back', async ({ page }) => {
    const target = `admin-invites-${Date.now()}@e2e.test`
    // The invitee address must pass the API's email validation, which
    // rejects special-use domains like e2e.test — example.com is fine.
    await createUserWithInvitation(target, 'Invite Target', `friend-${Date.now()}@example.com`)
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    await navigateTo(page, 'Site Admin')
    await page.getByRole('link', { name: /^Users & Access/ }).click()

    page.on('dialog', dialog => { void dialog.accept() })
    await openUserModal(page, target)
    await expect(page.getByText('Invitations Sent (1)')).toBeVisible()
    await page.getByRole('button', { name: 'Reset Invitations' }).click()
    // The reloaded detail keeps the invitation listed with its status
    // flipped to revoked (the detail endpoint returns every sent
    // invitation), and the Reset action disappears because nothing
    // active remains to reset.
    await expect(page.getByText('revoked', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Reset Invitations' })).toHaveCount(0)
    await page.getByRole('button', { name: 'Close' }).click()
  })

  test('non-admin cannot access admin dashboard', async ({ page }) => {
    await loginAs(page, 'non-admin@e2e.test', 'Regular User')

    // Admin nav link should not be visible
    await expect(page.getByRole('link', { name: 'Site Admin', exact: true })).not.toBeVisible()

    // Direct navigation to /admin should not show admin content
    await page.goto('/admin#users')
    await page.waitForLoadState('networkidle')
    await expect(page.getByPlaceholder('Search by email or name...')).not.toBeVisible()
  })
  test('a content admin grant that fails keeps the prior state and announces it', async ({ page }) => {
    const target = `admin-grantfail-${Date.now()}@e2e.test`
    await createUser(target, 'Grant Target')
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    await navigateTo(page, 'Site Admin')
    await page.getByRole('link', { name: /^Users & Access/ }).click()

    await page.route('**/api/admin/users/*/content-admin', route => {
      if (route.request().method() === 'POST') {
        return route.fulfill({ status: 503, contentType: 'application/json',
          body: JSON.stringify({ detail: 'grant unavailable' }) })
      }
      return route.continue()
    })
    await openUserModal(page, target)
    await page.getByRole('button', { name: 'Make Content Admin' }).click()
    // The failure is announced inside the dialog the operator is
    // using, and the button still offers the grant: nothing was
    // applied behind the error.
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('alert')).toContainText('grant unavailable')
    await expect(page.getByRole('button', { name: 'Make Content Admin' })).toBeVisible()
    await page.getByRole('button', { name: 'Close' }).click()

    // With the stub lifted, the same grant succeeds and reads back.
    await page.unroute('**/api/admin/users/*/content-admin')
    await openUserModal(page, target)
    await page.getByRole('button', { name: 'Make Content Admin' }).click()
    await expect(page.getByRole('button', { name: 'Revoke Content Admin' })).toBeVisible()
    await page.getByRole('button', { name: 'Close' }).click()
  })

  test('a test notification from the user modal reports its delivery counts', async ({ page }) => {
    const target = `admin-notify-${Date.now()}@e2e.test`
    await createUser(target, 'Notify Target')
    await loginAs(page, ADMIN_EMAIL, 'Admin User')
    await navigateTo(page, 'Site Admin')
    await page.getByRole('link', { name: /^Users & Access/ }).click()

    // The request payload is captured so the test asserts what was
    // actually sent for the selected user, not only the canned
    // response it fulfils.
    let sentPayload: { user_id?: number, title?: string, body?: string } | null = null
    await page.route('**/api/admin/test-notify', route => {
      sentPayload = route.request().postDataJSON() as { user_id?: number, title?: string, body?: string }
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ push_sent: 1, push_failed: 0, email_sent: false,
          email_skipped_reason: 'notifications disabled' }),
      })
    })
    await openUserModal(page, target)
    await page.getByRole('button', { name: 'Send Notification' }).click()
    const dialog = page.getByRole('dialog', { name: /Notify/ })
    await expect(dialog).toBeVisible()
    await dialog.getByLabel('Title').fill('Audit hello')
    await dialog.getByLabel('Body').fill('A fictional test notification.')
    await dialog.getByRole('button', { name: 'Send' }).click()
    await expect(dialog).toContainText('Push: 1 sent')
    await expect(dialog).toContainText('Email: not sent — notifications disabled')
    // The payload names the selected user and carries the typed
    // title and body.
    const usersRes = await page.request.get(`${API_BASE}/api/admin/users?q=${encodeURIComponent(target)}`)
    expect(usersRes.ok()).toBeTruthy()
    const users = (await usersRes.json() as { users: Array<{ id: number, email: string }> }).users
    const targetId = users.find(u => u.email === target)?.id
    expect(targetId).toBeDefined()
    expect(sentPayload).toEqual({ user_id: targetId, title: 'Audit hello', body: 'A fictional test notification.' })
  })
})
