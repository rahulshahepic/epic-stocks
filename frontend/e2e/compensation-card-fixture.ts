import { readFileSync } from 'node:fs'
import type { Page } from '@playwright/test'

const row = {
  year: 2026, salary: 140000, bonus: 28000, comp: 42000,
  taxEquiv: 52000, totalComp: 210000, totalTaxEquiv: 220000,
  totalTaxEquiv3y: 205000, totalTaxEquiv5y: null, isProjected: true,
}

export async function compensationHost(page: Page, theme: 'light' | 'dark', synthetic = false) {
  const html = readFileSync(new URL('../../backend/app/mcp/compensation.html', import.meta.url), 'utf8')
  await page.goto('about:blank')
  await page.evaluate(({ html, theme, row, synthetic }) => {
    document.documentElement.lang = 'en'
    document.title = 'Compensation calculator test host'
    const frame = document.createElement('iframe')
    frame.title = 'Epic Stocks compensation calculator'
    frame.style.cssText = 'display:block;width:100%;height:700px;border:0'
    document.body.style.margin = '0'
    const snapshot = {
      year: row.year, years: [row.year], rows: [row], offer_difference: null as number | null,
      assumptions: { exit_date: null, deduct_interest: false, offer_annual_pretax: null },
      account_context: synthetic ? { synthetic: true, scenario: 'established', fixture_version: 2 } : undefined,
    }
    window.addEventListener('message', event => {
      if (event.source !== frame.contentWindow) return
      const { id, method, params } = event.data
      const send = (message: object) => frame.contentWindow?.postMessage({ jsonrpc: '2.0', ...message }, '*')
      if (method === 'ui/initialize') send({ id, result: { hostContext: { theme } } })
      if (method === 'ui/notifications/initialized') {
        send({ method: 'ui/notifications/tool-result', params: { structuredContent: snapshot } })
      }
      if (method === 'tools/call' && params.name === 'refresh_compensation') {
        Object.assign(window, { compensationRequest: params.arguments })
        const revised = {
          ...snapshot, assumptions: params.arguments,
          offer_difference: params.arguments.offer_annual_pretax - row.totalTaxEquiv,
        }
        send({ id, result: { structuredContent: revised } })
      }
      if (method === 'ui/notifications/size-changed') frame.style.height = params.height + 'px'
    })
    frame.srcdoc = html
    document.body.append(frame)
  }, { html, theme, row, synthetic })
  return page.frameLocator('iframe')
}
