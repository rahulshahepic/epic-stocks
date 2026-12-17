import { expect, test } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { deleteOwnedFixtures, expectUnobscured, loginAs, shiftTabUntilFocused, withOwnedFixture } from './helpers'

/**
 * Reviewer and internal-test-user management journeys, each run in
 * both themes and at two CONTROLLED preceding-row counts (0 and 6).
 * The preceding rows are sentinel fixtures this test provisions
 * itself; the panel's list response is filtered to exactly the
 * owned set (sentinels + the journey's own fixture), so the tab
 * walk's distance is deterministic regardless of what else shares
 * the server. Every fixture — owned and sentinel — is deleted
 * through the preview/confirm manage API with verified absence
 * under protected teardown (withOwnedFixture): a cleanup failure
 * fails the test, and the owned fixture's id is captured from its
 * provisioning response, never rediscovered by a later lookup.
 */

const PRECEDING_COUNTS = [0, 6] as const

/** Restrict the panel's list fetch to the owned id set, so the
 * rendered list — and therefore the keyboard walk — is exactly the
 * controlled fixture set. Only the page's own GET is filtered; the
 * tests' API readbacks go through page.request unfiltered. Once
 * provisioning has started, a list fetch waits (bounded) for the
 * owned id to resolve, so the panel's post-provision refetch can
 * never filter the new row out by racing the capture. */
async function filterPanelList(
  page: import('@playwright/test').Page,
  pattern: RegExp,
  state: { sentinelIds: number[]; provisionStarted: () => boolean; ownedId: () => Promise<number | undefined> },
) {
  await page.route(pattern, async route => {
    if (route.request().method() !== 'GET') return route.continue()
    const res = await route.fetch()
    const rows = await res.json() as Array<{ id: number }>
    const keep = new Set(state.sentinelIds)
    if (state.provisionStarted()) {
      const id = await Promise.race([
        state.ownedId(),
        new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 5000)),
      ])
      if (id) keep.add(id)
    }
    return route.fulfill({ response: res, body: JSON.stringify(rows.filter(row => keep.has(row.id))) })
  })
}

for (const theme of ['light', 'dark'] as const) {
  for (const preceding of PRECEDING_COUNTS) {
    test(`admin manages a fictional reviewer through confirmation — ${theme}, ${preceding} preceding rows`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await loginAs(page, 'admin@e2e.test', 'Fictional administrator')
      const sentinelIds: number[] = []
      let ownedId: number | undefined
      let captureDone: Promise<void> = Promise.resolve()
      const cleanup = async () => {
        // If provisioning's response is still in flight (e.g. the
        // click itself threw after the response arrived), let the
        // capture land first so its id joins the teardown set.
        await Promise.race([captureDone, new Promise(resolve => setTimeout(resolve, 5000))]).catch(() => { /* bounded wait only */ })
        const ids = [...(ownedId ? [ownedId] : []), ...sentinelIds]
        if (ids.length > 0) await deleteOwnedFixtures(page.request, '', 'reviewers', ids)
      }
      await withOwnedFixture(cleanup, async () => {
        // Sentinels first: their ids precede the owned fixture's in
        // the ID-ordered list, which is what makes them preceding
        // rows for the keyboard walk.
        for (let i = 0; i < preceding; i++) {
          const res = await page.request.post('/api/admin/reviewers/access', {
            data: { platform: 'anthropic', scenario: 'early', days: 7 },
          })
          expect(res.ok()).toBeTruthy()
          sentinelIds.push((await res.json() as { id: number }).id)
        }
        // The owned id is captured from the provisioning response
        // itself, as soon as it exists — a failure anywhere after
        // provisioning still tears down the exact fixture.
        let resolveOwned: (id: number) => void = () => { /* replaced below */ }
        const ownedIdPromise = new Promise<number>(resolve => { resolveOwned = resolve })
        let provisionStarted = false
        await filterPanelList(page, /\/api\/admin\/reviewers(\?|$)/, {
          sentinelIds,
          provisionStarted: () => provisionStarted,
          ownedId: () => ownedIdPromise.then(id => id as number | undefined),
        })
        await page.goto('/admin#ai-connections')
        const panel = page.getByRole('heading', { name: 'Directory reviewer accounts', exact: true }).locator('..')
        await panel.getByLabel('Reviewer platform').selectOption('anthropic')
        await panel.getByLabel('Reviewer scenario').selectOption('early')
        await panel.getByLabel('Access days').fill('15')
        provisionStarted = true
        const provisionResponse = page.waitForResponse(res =>
          res.request().method() === 'POST' && res.url().includes('/api/admin/reviewers/access'))
        // The capture chain is attached BEFORE the click, so the id
        // is recorded the moment the response arrives — even if the
        // click itself then throws, teardown already owns the id.
        captureDone = provisionResponse.then(async res => {
          ownedId = (await res.json() as { id: number }).id
          resolveOwned(ownedId)
        }).catch(() => { /* a failed provision surfaces through the click */ })
        await panel.getByRole('button', { name: 'Provision reviewer' }).click()
        await captureDone
        await expect(panel.getByLabel('Password')).toBeVisible()
        const password = await panel.getByLabel('Password').inputValue()
        expect(password.length > 0).toBe(true)
        const login = (await panel.getByText(/^Login: /).textContent())!.replace(/^Login: /, '')
        const read = async () => (await (await page.request.get('/api/admin/reviewers')).json()).find((row: { login: string }) => row.login === login)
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
        // restored focus reaches Hide credential. The rendered list is
        // exactly the controlled set, so the preceding-row count and
        // the press count are both known values, recorded as an
        // annotation; the 6-row case must pass the former 20-press cap.
        await expect(panel.getByRole('listitem')).toHaveCount(preceding + 1)
        const walkPresses = await shiftTabUntilFocused(page, panel.getByRole('button', { name: 'Hide credential' }))
        info.annotations.push({ type: 'tab-walk', description: `presses=${walkPresses} precedingRows=${preceding}` })
        if (preceding > 0) expect(walkPresses).toBeGreaterThan(20)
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
      })
    })
  }
}

for (const theme of ['light', 'dark'] as const) {
  for (const preceding of PRECEDING_COUNTS) {
    test(`admin rotates an internal test user only after confirmation — ${theme}, ${preceding} preceding rows`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await loginAs(page, 'admin@e2e.test', 'Fictional administrator')
      const sentinelIds: number[] = []
      let ownedId: number | undefined
      let captureDone: Promise<void> = Promise.resolve()
      const cleanup = async () => {
        // If provisioning's response is still in flight (e.g. the
        // click itself threw after the response arrived), let the
        // capture land first so its id joins the teardown set.
        await Promise.race([captureDone, new Promise(resolve => setTimeout(resolve, 5000))]).catch(() => { /* bounded wait only */ })
        const ids = [...(ownedId ? [ownedId] : []), ...sentinelIds]
        if (ids.length > 0) await deleteOwnedFixtures(page.request, '', 'test-users', ids)
      }
      await withOwnedFixture(cleanup, async () => {
        for (let i = 0; i < preceding; i++) {
          const res = await page.request.post('/api/admin/test-users/access', {
            data: { label: `Walk sentinel ${theme} ${i} ${Date.now()}`, scenario: 'empty', days: 7 },
          })
          expect(res.ok()).toBeTruthy()
          sentinelIds.push((await res.json() as { id: number }).id)
        }
        let resolveOwned: (id: number) => void = () => { /* replaced below */ }
        const ownedIdPromise = new Promise<number>(resolve => { resolveOwned = resolve })
        let provisionStarted = false
        await filterPanelList(page, /\/api\/admin\/test-users(\?|$)/, {
          sentinelIds,
          provisionStarted: () => provisionStarted,
          ownedId: () => ownedIdPromise.then(id => id as number | undefined),
        })
        await page.goto('/admin#ai-connections')
        const panel = page.getByRole('heading', { name: 'Internal test users', exact: true }).locator('..')
        await panel.getByLabel('Test user purpose label').fill(`Rotation check ${theme} ${Date.now()}`)
        provisionStarted = true
        const provisionResponse = page.waitForResponse(res =>
          res.request().method() === 'POST' && res.url().includes('/api/admin/test-users/access'))
        // The capture chain is attached BEFORE the click, so the id
        // is recorded the moment the response arrives — even if the
        // click itself then throws, teardown already owns the id.
        captureDone = provisionResponse.then(async res => {
          ownedId = (await res.json() as { id: number }).id
          resolveOwned(ownedId)
        }).catch(() => { /* a failed provision surfaces through the click */ })
        await panel.getByRole('button', { name: 'Provision test user' }).click()
        await captureDone
        const passwordInput = panel.getByLabel('Password')
        await expect(passwordInput).toBeVisible()
        const first = await passwordInput.inputValue()
        const login = (await panel.getByText(/^Login: /).textContent())!.replace(/^Login: /, '')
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
        // reaches Hide credential before any styled screenshot. The
        // rendered list is exactly the controlled set (asserted), so
        // the preceding-row and press counts are known values.
        await expect(panel.getByRole('listitem')).toHaveCount(preceding + 1)
        const walkPresses = await shiftTabUntilFocused(page, panel.getByRole('button', { name: 'Hide credential' }))
        info.annotations.push({ type: 'tab-walk', description: `presses=${walkPresses} precedingRows=${preceding}` })
        if (preceding > 0) expect(walkPresses).toBeGreaterThan(20)
        await expect(panel.getByRole('button', { name: 'Hide credential' })).toBeFocused()
        await expectUnobscured(page, panel.getByRole('button', { name: 'Hide credential' }))
        await passwordInput.evaluate(el => el.setAttribute('type', 'password'))
        await panel.screenshot({ path: info.outputPath(`test-user-rotate-result-${theme}-mobile.png`), style: '.sticky,[aria-label="Mobile navigation"]{visibility:hidden!important}' })
        await expect(panel.getByRole('button', { name: 'Hide credential' })).toBeFocused()
        await page.keyboard.press('Enter')
        await expect(panel.getByLabel('Password')).toHaveCount(0)
      })
    })
  }
}
