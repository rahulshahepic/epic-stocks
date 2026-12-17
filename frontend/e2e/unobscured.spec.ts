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
  // The clearance is verified, not assumed from the title: the cover
  // is gone and the hit at the control's CURRENT centre lands on the
  // control itself.
  const state = await target.evaluate(el => {
    const r = el.getBoundingClientRect()
    const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
    return { coverGone: document.getElementById('cover') === null, hitIsTarget: top === el }
  })
  expect(state).toEqual({ coverGone: true, hitIsTarget: true })
})

test('the stale-frame trap: a split snapshot falsely clears, the coherent sample rejects', async ({ page }) => {
  // The cover spans only the region the button moves INTO (x >= 180).
  // Before the move the button's centre (120,102) is exposed; after
  // the move its centre is (250,102), under the cover, while the OLD
  // centre shows the panel — the button's ancestor.
  await page.setContent(`
    <style>
      body { margin: 0; font-family: sans-serif; }
      #panel { position: absolute; left: 20px; top: 20px; width: 300px; height: 200px; background: #eef; }
      #target { position: absolute; left: 40px; top: 60px; width: 120px; height: 44px; }
      #cover { position: fixed; left: 180px; top: 0; width: 195px; height: 300px; background: rgba(0,0,0,0.35); z-index: 10; }
    </style>
    <div id="panel"><button id="target">Move me</button></div>
    <div id="cover"></div>
  `)
  const target = page.locator('#target')
  await target.focus()

  // Deterministic split-sample probe, replicating the pre-fix
  // helper's two separate reads with the move performed between
  // them — exactly the interleaving the race produced, with no
  // reliance on wall-clock timing: box read first, then the control
  // moves, then the hit test runs against the STALE centre and the
  // old ancestor acceptance (top.contains(el)) is applied.
  const splitCleared = await (async () => {
    const box = await target.boundingBox()
    if (!box) throw new Error('no box for the probe')
    await page.evaluate(() => { document.getElementById('target')!.style.left = '170px' })
    return page.evaluate(({ x, y }) => {
      const el = document.getElementById('target')!
      const top = document.elementFromPoint(x, y)
      return !!top && (top === el || top.contains(el))
    }, { x: box.x + box.width / 2, y: box.y + box.height / 2 })
  })()
  // The split snapshot falsely clears: its stale centre hits the
  // panel, which contains the button.
  expect(splitCleared).toBe(true)

  // Preconditions of the trap, checked on the settled state: the
  // old centre hits the ancestor panel, the current centre hits the
  // cover, and focus never left the target.
  const trap = await target.evaluate(el => {
    const panel = document.getElementById('panel')!
    const cover = document.getElementById('cover')!
    const r = el.getBoundingClientRect()
    return {
      oldCentreHitsPanel: document.elementFromPoint(120, 102) === panel,
      newCentreHitsCover: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === cover,
      stillFocused: document.activeElement === el,
    }
  })
  expect(trap).toEqual({ oldCentreHitsPanel: true, newCentreHitsCover: true, stillFocused: true })

  // The coherent helper samples the CURRENT rect and hit together,
  // so it can never produce that clearance: it rejects.
  await expect(expectUnobscured(page, target, 1500)).rejects.toThrow()
})

test('an unfocused control never clears', async ({ page }) => {
  await page.setContent(SHELL('<button id="target">Not focused</button><button id="other">Other</button>'))
  await page.locator('#other').focus()
  await expect(expectUnobscured(page, page.locator('#target'), 1200)).rejects.toThrow()
})
