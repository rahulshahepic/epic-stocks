import { test, expect, type Locator } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loginAs } from './helpers'

test.use({ actionTimeout: 10_000 })
const tags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']
for (const theme of ['light', 'dark'] as const) {
  for (const size of ['mobile', 'desktop'] as const) {
    test(`content editors preserve drafts and persist CRUD — ${theme} ${size}`, async ({ page }, info) => {
      test.setTimeout(120_000)
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await loginAs(page, 'admin@e2e.test', 'Admin')
      if (size === 'desktop') await page.setViewportSize({ width: 1280, height: 900 })
      const year = 2080 + (theme === 'dark' ? 4 : 0) + (size === 'desktop' ? 2 : 0) + info.retry
      const configs: { hash: string; add: string; endpoint: string; key: string; row: RegExp; fields: (dialog: Locator) => Promise<void>; change: [string, string]; expected: Record<string, unknown> }[] = [
        {
          hash: 'templates', add: 'Add template', endpoint: 'grant-templates', key: 'grant_templates',
          row: new RegExp(`Edit ${year} Purchase template`),
          fields: async d => { await d.getByLabel('Year', { exact: true }).fill(String(year)); await d.getByRole('combobox', { name: 'Type', exact: true }).selectOption('Purchase'); await d.getByLabel('Vest start').fill(`${year + 1}-01-01`); await d.getByLabel('Exercise date').fill(`${year}-01-01`) },
          change: ['Periods', '5'], expected: { periods: 5 },
        },
        {
          hash: 'variants', add: 'Add variant', endpoint: 'bonus-schedule-variants', key: 'bonus_schedule_variants',
          row: new RegExp(`Edit ${year} AUDIT variant`),
          fields: async d => { await d.getByLabel('Grant year').fill(String(year)); await d.getByRole('combobox', { name: 'Grant type', exact: true }).selectOption('Bonus'); await d.getByLabel('Variant code').fill('AUDIT') },
          change: ['Periods', '4'], expected: { periods: 4 },
        },
        {
          hash: 'rates', add: 'Add rate', endpoint: 'loan-rates', key: 'loan_rates_all',
          row: new RegExp(`Edit ${year} interest rate`),
          fields: async d => { await d.getByLabel('Year').fill(String(year)); await d.getByLabel('Rate (%)').fill('3.25') },
          change: ['Rate (%)', '4.25'], expected: { rate: 0.0425 },
        },
        {
          hash: 'refinances', add: 'Add refinance', endpoint: 'loan-refinances', key: 'loan_refinances_all',
          row: new RegExp(`Edit ${year} ${year + 1}-01-01 refinance`),
          fields: async d => { await d.getByLabel('Grant year').fill(String(year)); await d.getByLabel('Loan year', { exact: true }).fill(String(year + 1)); await d.getByLabel('Refi date').fill(`${year + 1}-01-01`); await d.getByLabel('Due date', { exact: true }).fill(`${year + 2}-01-01`); await d.getByLabel('Rate (%)').fill('3.25') },
          change: ['Rate (%)', '4.25'], expected: { rate: 0.0425 },
        },
      ]
      const readContent = async (key: string) => ((await (await page.request.get('/api/content')).json())[key]) as { id: number; [k: string]: unknown }[]
      for (const config of configs) {
        let createdId: number | undefined
        try {
          await page.goto('/content#' + config.hash)
          const add = page.getByRole('button', { name: new RegExp(config.add) })
          await expect(add).toBeVisible()
          await add.focus()
          await page.keyboard.press('Enter')
          const dialog = page.getByRole('dialog')
          await expect(dialog).toBeVisible()
          await config.fields(dialog)
          await page.route(`**/api/content/${config.endpoint}`, route => route.fulfill({ status: 400, json: { detail: 'Fictional validation rejection' } }), { times: 1 })
          await dialog.getByRole('button', { name: 'Save', exact: true }).click()
          await expect(dialog.getByRole('alert')).toContainText('Fictional validation rejection')
          expect((await new AxeBuilder({ page }).withTags(tags).analyze()).violations).toEqual([])
          if (size === 'mobile' && config.hash === 'rates') await page.screenshot({ path: info.outputPath(`content-rate-retry-${theme}.png`), fullPage: true })
          const [response] = await Promise.all([
            page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/content/' + config.endpoint)),
            dialog.getByRole('button', { name: 'Save', exact: true }).click(),
          ])
          const body = await response.json()
          expect(response.ok(), JSON.stringify(body)).toBe(true)
          createdId = body.id
          await expect(dialog).toBeHidden()
          await expect(add).toBeFocused()
          const editor = page.getByRole('button', { name: config.row })
          await expect(editor).toBeVisible()
          expect((await readContent(config.key)).some(row => row.id === createdId)).toBe(true)
          await editor.focus()
          await page.keyboard.press('Enter')
          await dialog.getByLabel(config.change[0], { exact: true }).fill(config.change[1])
          if (size === 'mobile' && config.hash !== 'rates') {
            await page.screenshot({ path: info.outputPath(`content-${config.hash}-edit-${theme}.png`), fullPage: true })
          }
          await dialog.getByRole('button', { name: 'Save', exact: true }).click()
          await expect(dialog).toBeHidden()
          expect((await readContent(config.key)).find(r => r.id === createdId)).toMatchObject(config.expected)
          await editor.click()
          page.once('dialog', d => d.dismiss())
          await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
          await expect(dialog).toBeVisible()
          expect((await readContent(config.key)).some(row => row.id === createdId)).toBe(true)
          page.once('dialog', d => d.accept())
          await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
          await expect(dialog).toBeHidden()
          expect((await readContent(config.key)).some(row => row.id === createdId)).toBe(false)
          createdId = undefined
        } finally {
          if (createdId != null) await page.request.delete('/api/content/' + config.endpoint + '/' + createdId)
        }
      }
    })
  }
}
