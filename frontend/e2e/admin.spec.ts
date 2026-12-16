/**
 * E2E tests for admin workflows: user list, delete user, block/unblock email.
 * Requires backend started with E2E_TEST=1 and ADMIN_EMAIL=admin@e2e.test.
 */
import { test, expect, request as playwrightRequest } from '@playwright/test'
import { loginAs, navigateTo } from './helpers'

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

  test('a failed modal action is announced inside the dialog and the retry lands', async ({ page }) => {
    const target = `admin-modalfail-${Date.now()}@e2e.test`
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
    // dialog (the page header sits behind the modal overlay), the action
    // frees up, and the same button retries successfully.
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
    await expect(page.getByRole('button', { name: 'Unblock Sending' })).toBeEnabled()
    await page.getByRole('button', { name: 'Unblock Sending' }).click()
    await expect(page.getByRole('button', { name: 'Block Sending' })).toBeVisible()
    await expect(page.getByText(/Sending invitations:/)).toContainText('Allowed')
    await page.getByRole('button', { name: 'Close' }).click()
  })

  test('a failed email lookup action shows its error and the retry lands', async ({ page }) => {
    const target = `admin-lkfail-${Date.now()}@e2e.test`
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
    await expect(page.getByRole('alert').filter({ hasText: 'unblock unavailable' })).toBeVisible()
    await expect(page.getByText(/Sending blocked:/)).toContainText('Yes')
    await page.getByRole('button', { name: 'unblock', exact: true }).click()
    await expect(page.getByText(/Sending blocked:/)).toContainText('No')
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
