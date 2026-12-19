/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { expect, it } from 'vitest'

const { JSDOM } = createRequire(process.cwd() + '/package.json')('jsdom')
const html = readFileSync('../backend/app/mcp/compensation.html', 'utf8')

it('preserves a draft and hides old compensation results on refusal and late replies', async () => {
  const dom = new JSDOM(html, { runScripts: 'outside-only' })
  const browser = dom.window as Window & typeof globalThis
  const main = browser.document
  const send = (message: object) => browser.dispatchEvent(new browser.MessageEvent('message', {
    source: browser, data: { jsonrpc: '2.0', ...message },
  }))
  const args: object[] = []
  const refreshIds: number[] = []
  browser.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  browser.postMessage = (value: unknown) => {
    const message = value as { method: string; id: number; params: object }
    if (message.method === 'ui/initialize') send({ id: message.id, result: {} })
    if (message.method === 'tools/call') {
      args.push(message.params)
      refreshIds.push(message.id)
    }
  }
  const snapshot = (offer: number | null) => ({
    structuredContent: {
      year: 2024, years: [2024], rows: [{ year: 2024, totalTaxEquiv: 125000 }],
      assumptions: { exit_date: null, deduct_interest: false, offer_annual_pretax: offer },
    },
  })
  const form = main.querySelector('form')!
  const offer = main.querySelector<HTMLInputElement>('#offer')!
  const status = main.querySelector<HTMLElement>('#status')!
  const results = main.querySelector<HTMLElement>('#results')!
  const button = main.querySelector<HTMLButtonElement>('#calculate')!
  const submit = () => form.dispatchEvent(new browser.Event('submit', { cancelable: true }))
  try {
    browser.eval(main.querySelector('script')!.textContent)
    await Promise.resolve()
    send({ method: 'ui/notifications/tool-result', params: snapshot(null) })
    expect(results.hidden).toBe(false)
    offer.value = '150000'
    submit()
    submit()
    expect(args).toHaveLength(1)
    expect(results.hidden).toBe(true)
    expect(button.getAttribute('aria-disabled')).toBe('true')
    send({ id: refreshIds[0], result: { isError: true, content: [{ text: 'Permission refused' }] } })
    await Promise.resolve()
    expect(status.textContent).toBe('Permission refused')
    expect(results.hidden).toBe(true)
    expect(button.hasAttribute('aria-disabled')).toBe(false)
    submit()
    offer.value = '160000'
    send({ id: refreshIds[1], result: snapshot(150000) })
    await Promise.resolve()
    expect(offer.value).toBe('160000')
    expect(results.hidden).toBe(true)
    expect(status.textContent).toContain('Assumptions changed')
    submit()
    send({ id: refreshIds[2], result: snapshot(160000) })
    await Promise.resolve()
    expect(results.hidden).toBe(false)
    expect(status.textContent).toBe('')
    submit()
    send({ method: 'ui/notifications/tool-cancelled' })
    await Promise.resolve()
    send({ id: refreshIds[3], result: snapshot(160000) })
    expect(status.textContent).toContain('Calculation cancelled')
    expect(results.hidden).toBe(true)
    expect(button.hasAttribute('aria-disabled')).toBe(false)
  } finally {
    browser.close()
  }
})
