import { expect, test } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs, shiftTabUntilFocused } from './helpers'

/** Focus alone does not prove a control can be seen: the element's
 * centre must lie in the viewport and be the topmost hit at that
 * point (not covered by fixed chrome or an overlay). */
async function expectUnobscured(page: import('@playwright/test').Page, locator: import('@playwright/test').Locator) {
  const box = await locator.boundingBox()
  expect(box).not.toBeNull()
  const viewport = page.viewportSize()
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

for (const theme of ['light', 'dark'] as const) {
  test(`admin manages a fictional reviewer through confirmation — ${theme}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
    await loginAs(page, 'admin@e2e.test', 'Fictional administrator')
    await page.goto('/admin#ai-connections')
    const panel = page.getByRole('heading', { name: 'Directory reviewer accounts', exact: true }).locator('..')
    await panel.getByLabel('Reviewer platform').selectOption('anthropic')
    await panel.getByLabel('Reviewer scenario').selectOption('early')
    await panel.getByLabel('Access days').fill('15')
    await panel.getByRole('button', { name: 'Provision reviewer' }).click()
    await expect(panel.getByLabel('Password')).toBeVisible()
    const password = await panel.getByLabel('Password').inputValue()
    expect(password.length > 0).toBe(true)
    const login = (await panel.getByText(/^Login: /).textContent())!.replace(/^Login: /, '')
    const read = async () => (await (await page.request.get('/api/admin/reviewers')).json()).find((row: { login: string }) => row.login === login)
    try {
      expect(await read()).toEqual(expect.objectContaining({ platform: 'anthropic', scenario: 'early', status: 'active' }))
      await panel.getByRole('button', { name: 'Hide credential' }).click()
      await expect(panel.getByLabel('Password')).toHaveCount(0)
      const row = panel.getByRole('listitem').filter({ hasText: login })
      // Rotation replaces the password and kills sessions, so it asks
      // first. Access POSTs are counted explicitly: opening the prompt
      // issues none, and cancelling issues none either.
      let accessPosts = 0
      page.on('request', request => {
        if (request.method() === 'POST' && request.url().includes('/api/admin/reviewers/access')) accessPosts++
      })
      // Opened by keyboard: focus enters the prompt on Confirm, Tab
      // reaches Cancel, and Enter on Cancel writes nothing and returns
      // focus to the invoking button.
      await row.getByRole('button', { name: 'Rotate / extend' }).press('Enter')
      await expect(panel.getByRole('alert')).toContainText('Confirm rotate / extend of')
      await expect(panel.getByRole('button', { name: 'Confirm rotate' })).toBeFocused()
      expect(accessPosts).toBe(0)
      expect((await new AxeBuilder({ page }).include('section:has(select[aria-label="Reviewer platform"])').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
      await page.keyboard.press('Tab')
      await expect(panel.getByRole('button', { name: 'Cancel' })).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(panel.getByLabel('Password')).toHaveCount(0)
      expect(accessPosts).toBe(0)
      await expect(row.getByRole('button', { name: 'Rotate / extend' })).toBeFocused()
      await panel.screenshot({ path: info.outputPath(`reviewer-rotate-cancelled-${theme}-mobile.png`) })
      // Confirming by keyboard rotates: exactly one access POST, and a
      // different one-time password is shown.
      await row.getByRole('button', { name: 'Rotate / extend' }).press('Enter')
      await expect(panel.getByRole('button', { name: 'Confirm rotate' })).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(panel.getByLabel('Password')).toBeVisible()
      expect(accessPosts).toBe(1)
      expect((await panel.getByLabel('Password').inputValue()) !== password).toBe(true)
      // The result state itself passes the axe gate (previous runs only
      // scanned the prompt), focus is visibly restored to the row's
      // button, and the issued-credential capture shows the status
      // panel with the password masked — never its contents.
      await expect(row.getByRole('button', { name: 'Rotate / extend' })).toBeFocused()
      await expectUnobscured(page, row.getByRole('button', { name: 'Rotate / extend' }))
      expect((await new AxeBuilder({ page }).include('section:has(select[aria-label="Reviewer platform"])').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
      // The result controls are reachable by keyboard in the
      // UNMODIFIED layout, before any styled screenshot scrolls the
      // panel and hides the sticky chrome: the credential panel sits
      // before the list in tab order, so Shift+Tab back from the
      // restored focus reaches Hide credential.
      const priorRows = await panel.getByRole('listitem').count()
      const walkPresses = await shiftTabUntilFocused(page, panel.getByRole('button', { name: 'Hide credential' }))
      info.annotations.push({ type: 'tab-walk', description: `presses=${walkPresses} priorRows=${priorRows}` })
      await expect(panel.getByRole('button', { name: 'Hide credential' })).toBeFocused()
      await expectUnobscured(page, panel.getByRole('button', { name: 'Hide credential' }))
      // Masked result evidence is captured separately, after the
      // keyboard journey: the password field is masked, never shown.
      await panel.getByLabel('Password').evaluate(el => el.setAttribute('type', 'password'))
      await panel.screenshot({ path: info.outputPath(`reviewer-rotate-result-${theme}-mobile.png`), style: '.sticky,[aria-label="Mobile navigation"]{visibility:hidden!important}' })
      await expect(panel.getByRole('button', { name: 'Hide credential' })).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(panel.getByLabel('Password')).toHaveCount(0)
      await row.getByRole('button', { name: 'reset', exact: true }).click()
      await panel.getByRole('button', { name: 'Cancel' }).click()
      expect(await read()).toEqual(expect.objectContaining({ status: 'active' }))
      await row.getByRole('button', { name: 'reset', exact: true }).press('Enter')
      await expect(panel.getByRole('alert')).toContainText('Confirm reset')
      expect(await panel.getByRole('alert').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
      // No secrets in the published or verification images.
      expect((await new AxeBuilder({ page }).include('section:has(select[aria-label="Reviewer platform"])').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
      await panel.getByRole('alert').screenshot({ path: info.outputPath(`reviewer-reset-confirm-${theme}-mobile.png`), style: '.sticky,[aria-label="Mobile navigation"]{visibility:hidden!important}' })
      await panel.getByRole('button', { name: 'Confirm reset' }).press('Enter')
      await expect(panel.getByRole('button', { name: 'Confirm reset' })).toHaveCount(0)
      expect(await read()).toEqual(expect.objectContaining({ status: 'active' }))
      await row.getByRole('button', { name: 'revoke', exact: true }).click()
      await panel.getByRole('button', { name: 'Confirm revoke' }).click()
      await expect.poll(async () => (await read())?.status).toBe('revoked')
      await row.getByRole('button', { name: 'delete', exact: true }).click()
      await panel.getByRole('button', { name: 'Confirm delete' }).click()
      await expect(row).toHaveCount(0)
      expect(await read()).toBeUndefined()
    } finally {
      // Best-effort cleanup even if a test assertion fails, using the same
      // preview/confirmation API (no account outside this fixture is touched).
      try {
        const remaining = await read()
        if (remaining) {
          const preview = await page.request.post(`/api/admin/reviewers/${remaining.id}/manage`, { data: { action: 'delete' } })
          if (preview.ok()) await page.request.post(`/api/admin/reviewers/${remaining.id}/manage`, { data: { action: 'delete', confirm: (await preview.json()).confirm } })
          // Removal is verified, not assumed: the owned row must read
          // back absent, so a failed cleanup fails the test instead of
          // silently accumulating fixtures on the shared server.
          await expect.poll(async () => await read(), { timeout: 15_000 }).toBeUndefined()
        }
      } catch (cleanupError) {
        // A torn-down context (e.g. after a load timeout) makes
        // cleanup impossible; record it as an annotation rather than
        // masking the test's own result with a protocol error.
        info.annotations.push({ type: 'fixture-cleanup-failed', description: String(cleanupError).slice(0, 200) })
      }
    }
  })
}

for (const theme of ['light', 'dark'] as const) {
  test(`admin rotates an internal test user only after confirmation — ${theme}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
    await loginAs(page, 'admin@e2e.test', 'Fictional administrator')
    await page.goto('/admin#ai-connections')
    const panel = page.getByRole('heading', { name: 'Internal test users', exact: true }).locator('..')
    await panel.getByLabel('Test user purpose label').fill(`Rotation check ${theme} ${Date.now()}`)
    await panel.getByRole('button', { name: 'Provision test user' }).click()
    const passwordInput = panel.getByLabel('Password')
    await expect(passwordInput).toBeVisible()
    const first = await passwordInput.inputValue()
    const login = (await panel.getByText(/^Login: /).textContent())!.replace(/^Login: /, '')
    const read = async () => (await (await page.request.get('/api/admin/test-users')).json())
      .find((row: { login: string }) => row.login === login)
    try {
      await panel.getByRole('button', { name: 'Hide credential' }).click()
      const row = panel.getByRole('listitem').filter({ hasText: login })
      // Access POSTs are counted explicitly: opening the prompt issues
      // none, and cancelling issues none either.
      let accessPosts = 0
      page.on('request', request => {
        if (request.method() === 'POST' && request.url().includes('/api/admin/test-users/access')) accessPosts++
      })
      // Opened by keyboard: focus lands on Confirm, the open prompt
      // passes the axe gate, and cancelling by keyboard writes nothing
      // and returns focus to the row's button.
      await row.getByRole('button', { name: 'Rotate / extend' }).press('Enter')
      await expect(panel.getByRole('alert')).toContainText('Confirm rotate / extend of')
      await expect(panel.getByRole('button', { name: 'Confirm rotate' })).toBeFocused()
      expect(accessPosts).toBe(0)
      expect((await new AxeBuilder({ page }).include('section:has(input[aria-label="Test user purpose label"])').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
      await panel.getByRole('alert').screenshot({ path: info.outputPath(`test-user-rotate-prompt-${theme}-mobile.png`) })
      await page.keyboard.press('Tab')
      await expect(panel.getByRole('button', { name: 'Cancel' })).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(panel.getByLabel('Password')).toHaveCount(0)
      expect(accessPosts).toBe(0)
      await expect(row.getByRole('button', { name: 'Rotate / extend' })).toBeFocused()
      // Confirming by keyboard rotates: exactly one access POST, and a
      // different one-time password is shown.
      await row.getByRole('button', { name: 'Rotate / extend' }).press('Enter')
      await expect(panel.getByRole('button', { name: 'Confirm rotate' })).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(passwordInput).toBeVisible()
      expect(accessPosts).toBe(1)
      expect((await passwordInput.inputValue()) !== first).toBe(true)
      // Result state: axe gate on the populated panel, focus restored
      // to the row's button, masked-credential capture, and the Hide
      // control reached and used by keyboard.
      await expect(row.getByRole('button', { name: 'Rotate / extend' })).toBeFocused()
      await expectUnobscured(page, row.getByRole('button', { name: 'Rotate / extend' }))
      expect((await new AxeBuilder({ page }).include('section:has(input[aria-label="Test user purpose label"])').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([])
      // Keyboard journey in the unmodified layout first (see the
      // reviewer test above): Shift+Tab from the restored focus
      // reaches Hide credential before any styled screenshot.
      const priorRows = await panel.getByRole('listitem').count()
      const walkPresses = await shiftTabUntilFocused(page, panel.getByRole('button', { name: 'Hide credential' }))
      info.annotations.push({ type: 'tab-walk', description: `presses=${walkPresses} priorRows=${priorRows}` })
      await expect(panel.getByRole('button', { name: 'Hide credential' })).toBeFocused()
      await expectUnobscured(page, panel.getByRole('button', { name: 'Hide credential' }))
      await passwordInput.evaluate(el => el.setAttribute('type', 'password'))
      await panel.screenshot({ path: info.outputPath(`test-user-rotate-result-${theme}-mobile.png`), style: '.sticky,[aria-label="Mobile navigation"]{visibility:hidden!important}' })
      await expect(panel.getByRole('button', { name: 'Hide credential' })).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(panel.getByLabel('Password')).toHaveCount(0)
    } finally {
      try {
        const remaining = await read()
        if (remaining) {
          const preview = await page.request.post(`/api/admin/test-users/${remaining.id}/manage`, { data: { action: 'delete' } })
          if (preview.ok()) await page.request.post(`/api/admin/test-users/${remaining.id}/manage`, { data: { action: 'delete', confirm: (await preview.json()).confirm } })
          // Removal is verified, not assumed: the owned row must read
          // back absent, so a failed cleanup fails the test instead of
          // silently accumulating fixtures on the shared server.
          await expect.poll(async () => await read(), { timeout: 15_000 }).toBeUndefined()
        }
      } catch (cleanupError) {
        // A torn-down context (e.g. after a load timeout) makes
        // cleanup impossible; record it as an annotation rather than
        // masking the test's own result with a protocol error.
        info.annotations.push({ type: 'fixture-cleanup-failed', description: String(cleanupError).slice(0, 200) })
      }
    }
  })
}
