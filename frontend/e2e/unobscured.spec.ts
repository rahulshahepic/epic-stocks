import { expect, test } from '@playwright/test'
import { expectUnobscured } from './helpers'

/**
 * Synthetic regression coverage for the shared expectUnobscured
 * gate. The pages are inert fixtures (no app backend involved):
 * they pin the verdict's semantics — a coherent in-page sample,
 * target-or-descendant acceptance only, and no clearance for a
 * persistently covered or out-of-viewport control, including the
 * stale-frame trap where the control moves and its OLD centre
 * lands on a containing ancestor while its current centre stays
 * covered.
 */

const SHELL = (inner: string) => `
  <style>
    body { margin: 0; font-family: sans-serif; }
    #panel { position: absolute; left: 20px; top: 20px; width: 300px; height: 200px; background: #eef; }
    #target { position: absolute; left: 40px; top: 60px; width: 120px; height: 44px; }
    #cover { position: fixed; left: 0; top: 0; width: 375px; height: 300px; background: rgba(0,0,0,0.35); z-index: 10; }
  </style>
  <div id="panel">${inner}</div>
`

test.beforeEach(async ({ page }) => {
  await page.goto('about:blank')
})

test('a visible focused control clears, including a descendant hit', async ({ page }) => {
  await page.setContent(SHELL('<button id="target"><span>Inner label</span></button>'))
  const target = page.locator('#target')
  await target.focus()
  // The centre hit lands on the inner span — a descendant — which
  // the gate accepts.
  await expectUnobscured(page, target)
})

test('a persistently covered control never clears', async ({ page }) => {
  await page.setContent(SHELL('<button id="target">Covered</button><div id="cover"></div>'))
  const target = page.locator('#target')
  await target.focus()
  await expect(expectUnobscured(page, target, 1200)).rejects.toThrow()
})

test('an out-of-viewport control never clears', async ({ page }) => {
  await page.setContent(`
    <style>body { margin: 0; } #target { position: absolute; left: 40px; top: 2000px; width: 120px; height: 44px; }</style>
    <button id="target">Below the fold</button>
  `)
  const target = page.locator('#target')
  // preventScroll: an ordinary focus would scroll the control into
  // view, which is exactly the state this case must NOT create.
  await target.evaluate(el => (el as HTMLElement).focus({ preventScroll: true }))
  await expect(expectUnobscured(page, target, 1200)).rejects.toThrow()
})

test('a control whose cover lifts clears only once actually visible', async ({ page }) => {
  await page.setContent(SHELL('<button id="target">Wait for it</button><div id="cover"></div>'))
  const target = page.locator('#target')
  await target.focus()
  await page.evaluate(() => setTimeout(() => document.getElementById('cover')!.remove(), 400))
  await expectUnobscured(page, target)
})

test('the stale-frame trap cannot clear: a moved control whose old centre hits its ancestor stays rejected while covered', async ({ page }) => {
  await page.setContent(SHELL('<button id="target">Move me</button><div id="cover"></div>'))
  const target = page.locator('#target')
  await target.focus()
  // After 300ms the button shifts right, still under the wide
  // cover; its ORIGINAL centre now shows the panel (its ancestor).
  // A split snapshot (stale box + fresh hit + ancestor acceptance)
  // would clear here; the coherent sample must not.
  await page.evaluate(() => setTimeout(() => {
    document.getElementById('target')!.style.left = '170px'
  }, 300))
  await expect(expectUnobscured(page, target, 1500)).rejects.toThrow()
})

test('an unfocused control never clears', async ({ page }) => {
  await page.setContent(SHELL('<button id="target">Not focused</button><button id="other">Other</button>'))
  await page.locator('#other').focus()
  await expect(expectUnobscured(page, page.locator('#target'), 1200)).rejects.toThrow()
})
