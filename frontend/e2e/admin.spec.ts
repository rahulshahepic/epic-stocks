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
      await blockedSection.screenshot({ path: info.outputPath(`admin-blocked-unblock-recovered-${theme}-mobile.png`) })
    })
  }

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
})
