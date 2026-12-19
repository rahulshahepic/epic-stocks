import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { loginAs, resetUserData } from './helpers'

test.describe.configure({ mode: 'parallel' })

const mobile = { width: 375, height: 812 }
const desktop = { width: 1280, height: 900 }

async function seedPortfolio(page: Page, scenario: string) {
  await loginAs(page, `contrast-${scenario}@e2e.test`)
  await resetUserData(page)

  const grant = await page.request.post('/api/grants', { data: {
    year: 2023, type: 'Purchase', shares: 1000, price: 20,
    exercise_date: '2023-01-01', vest_start: '2023-12-31',
    periods: 2, dp_shares: 0, election_83b: true,
  } })
  await expect(grant).toBeOK()
  const loan = await page.request.post('/api/loans', { data: {
    grant_year: 2023, grant_type: 'Purchase', loan_type: 'Purchase',
    loan_year: 2023, amount: 20000, interest_rate: 0.03, due_date: '2029-12-31',
  } })
  await expect(loan).toBeOK()
  for (const [year, price] of [[2023, 20], [2024, 30], [2025, 40]]) {
    const response = await page.request.post('/api/prices', { data: {
      effective_date: `${year}-12-31`, price, is_estimate: false,
    } })
    await expect(response).toBeOK()
  }
}

async function expectTextContrast(page: Page, state: string) {
  await page.evaluate(() => document.fonts.ready)
  const audit = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
  const failures = audit.violations.flatMap(violation => violation.nodes.map(node => ({
    target: node.target,
    details: node.failureSummary,
  })))
  expect(failures, `${state} WCAG 2.1 A/AA`).toEqual([])
}

async function expectChartAxisContrast(chart: Locator) {
  // axe's HTML text-contrast rule does not measure SVG axis ticks.
  const ticks = chart.locator('text.recharts-cartesian-axis-tick-value:visible')
  await expect(ticks.first()).toBeVisible()
  const failures = await ticks.evaluateAll(labels => {
    // Canvas resolves browser CSS colors (including modern color spaces) to sRGB
    // and composites alpha. Check the chart surface's base background color.
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const pixel = canvas.getContext('2d', { willReadFrequently: true })!
    const luminance = () => {
      const [red, green, blue] = Array.from(pixel.getImageData(0, 0, 1, 1).data).map(channel => {
        const srgb = channel / 255
        return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue
    }
    return labels.flatMap(label => {
      const backgrounds: string[] = []
      for (let layer: Element | null = label; layer; layer = layer.parentElement) {
        backgrounds.push(getComputedStyle(layer).backgroundColor)
      }
      pixel.fillStyle = getComputedStyle(document.documentElement).colorScheme.includes('dark') ? '#000' : '#fff'
      pixel.fillRect(0, 0, 1, 1)
      for (const color of backgrounds.reverse()) {
        pixel.fillStyle = color
        pixel.fillRect(0, 0, 1, 1)
      }
      const background = luminance()
      const style = getComputedStyle(label)
      pixel.fillStyle = 'transparent'
      pixel.fillStyle = style.fill
      pixel.globalAlpha = Number(style.fillOpacity) * Number(style.opacity)
      pixel.fillRect(0, 0, 1, 1)
      pixel.globalAlpha = 1
      const foreground = luminance()
      const contrast = (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05)
      return contrast < 4.5 ? [{ label: label.textContent, contrast: contrast.toFixed(2), fill: style.fill }] : []
    })
  })
  expect(failures, 'Small chart-axis text must have at least 4.5:1 contrast').toEqual([])
}

for (const theme of ['light', 'dark'] as const) {
  for (const [size, viewport] of [['mobile', mobile], ['desktop', desktop]] as const) {
    test(`populated Dashboard contrast — ${theme} / ${size}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      // The stale-price notice appears after the spring announcement window.
      await page.clock.setFixedTime(new Date('2026-06-15T12:00:00'))
      await seedPortfolio(page, `dashboard-${theme}-${size}`)
      await page.setViewportSize(viewport)
      await page.reload()
      await expect(page.locator('html')).toHaveCSS('color-scheme', theme)

      const hero = page.getByRole('region', { name: 'Your stock at a glance' })
      await expect(hero.getByText(/^\$40,000$/).first()).toBeVisible()
      const warning = page.getByRole('region', { name: 'Stale share price' })
      await warning.locator('summary').filter({ hasText: 'Last recorded share price: 2025' }).press('Enter')
      await expect(warning.getByText(/announced price has not been recorded/)).toBeVisible()
      const position = page.getByRole('region', { name: 'Your position' })
      await position.locator('summary').filter({ hasText: /^Earnings and borrowing costs$/ }).press('Enter')
      const charts = page.getByRole('region', { name: 'Stock over time' })
      await charts.locator('summary').filter({ hasText: /^More charts/ }).press('Enter')
      await expect(charts.getByText('Share Price History', { exact: true })).toBeVisible()
      await expectChartAxisContrast(charts)
      await expectTextContrast(page, 'Populated Dashboard with expanded charts and stale-price notice')
    })

    test(`Compensation Calculator results contrast — ${theme} / ${size}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await seedPortfolio(page, `compensation-${theme}-${size}`)
      await page.setViewportSize(viewport)
      await page.goto('/comp-calculator')
      await expect(page.locator('html')).toHaveCSS('color-scheme', theme)
      await page.getByRole('combobox', { name: /^Year/ }).selectOption('2025')
      const comp = page.getByRole('region', { name: 'Selected year compensation' })
      await expect(comp).toContainText('stock compensation')
      const yearGain = page.getByText('Gain on principal', { exact: true }).locator('..')
      await expect(yearGain).toContainText('$6,667')
      await expectChartAxisContrast(page.locator('main'))
      await expectTextContrast(page, 'Compensation Calculator with annual chart and breakdown')
    })

    test(`Retirement assumptions, warning and results contrast — ${theme} / ${size}`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await loginAs(page, `contrast-retirement-${theme}-${size}-${info.retry}@e2e.test`)
      await page.setViewportSize(viewport)
      await resetUserData(page)
      const grant = await page.request.post('/api/grants', { data: {
        year: 2023, type: 'Purchase', shares: 1000, price: 0,
        exercise_date: '2023-01-01', vest_start: '2023-12-31',
        periods: 2, dp_shares: 0, election_83b: true,
      } })
      await expect(grant).toBeOK()
      const profile = await page.request.patch('/api/me/profile', { data: { date_of_birth: '1976-04-15' } })
      await expect(profile).toBeOK()
      const plan = await page.request.put('/api/retirement/params', { data: { params: {
        epicExitMode: 'auto', taxableAdditional: 1, defaultSpend: 90, minSpend: 60,
        retirementDate: '2032-01-01', paths: 50, seed: 1729,
      } } })
      await expect(plan).toBeOK()

      await page.goto('/retirement#money')
      await expect(page.locator('html')).toHaveCSS('color-scheme', theme)
      await expect(page.getByText(/Add a share price to project your exit/)).toBeVisible()
      await expectTextContrast(page, 'Retirement assumptions with a missing-price warning')
      await page.getByRole('tab', { name: /^Spending/ }).click()
      await expect(page.getByLabel(/^Default spend/)).toHaveValue('90000')
      await expectTextContrast(page, 'Populated retirement spending assumptions')

      const price = await page.request.post('/api/prices', { data: {
        effective_date: '2025-12-31', price: 40, is_estimate: false,
      } })
      await expect(price).toBeOK()
      await page.reload()
      await expect(page.getByText('Ended richer than you started')).toBeVisible({ timeout: 15_000 })
      await page.locator('summary').filter({ hasText: /^Funding risk details$/ }).press('Enter')
      await expect(page.getByText('Shortfall with assets remaining', { exact: true })).toBeVisible()
      await expectChartAxisContrast(page.locator('main'))
      await expectTextContrast(page, 'Retirement results with funding risk details')
    })
  }
}
