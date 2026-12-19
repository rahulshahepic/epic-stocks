import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import { loginAs } from './helpers'

test.describe.configure({ mode: 'parallel' })
test.use({ timezoneId: 'America/Chicago', actionTimeout: 8000 })

async function savedPlan(page: Page) {
  const response = await page.request.get('/api/retirement/params')
  await expect(response).toBeOK()
  return response.json()
}

async function audit(page: Page, selector: string) {
  const results = await new AxeBuilder({ page }).include(selector)
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
  expect(results.violations).toEqual([])
}

for (const [theme, width] of [['light', 375], ['dark', 375], ['light', 1280], ['dark', 1280]] as const) {
  test(`saved expense and retirement workflow — ${theme} / ${width}`, async ({ page }, info) => {
    test.setTimeout(90_000)
    await page.emulateMedia({ colorScheme: theme })
    await loginAs(page, `retirement-expenses-${theme}-${width}-${info.retry}@example.test`)
    await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
    await expect(await page.request.patch('/api/me/profile', { data: { date_of_birth: '1988-01-01' } })).toBeOK()
    await expect(await page.request.put('/api/retirement/params', { data: { params: {
      retirementDate: '2032-01-01', epicExitMode: 'manual', epicExit: 0, advanced: true,
      taxableAdditional: 1, additionalBasis: 1, traditional: 0, roth: 0,
      stockPct: 0, bondPct: 1, endAge: 65, defaultSpend: 40, minSpend: 40,
      includeSpouse: false, healthInsurance: 0, ssMonthly: 0, paths: 1000,
      seed: 891, plannedEvents: [], rebalance: 'none', scenario: 'historical',
    } } })).toBeOK()
    await page.goto('/retirement?view=expenses')
    const planner = page.getByRole('region', { name: 'Planned expenses' })
    const add = planner.getByRole('button', { name: 'Add planned expense' })
    const make = planner.getByRole('button', { name: 'Add event', exact: true })
    const price = planner.getByRole('spinbutton', { name: /Purchase price/ })
    const date = planner.getByLabel('Purchase / start date')
    const priceBasis = async () => {
      await planner.getByText(/^Price basis/).press('Enter')
      await planner.getByRole('combobox', { name: 'Prices entered in' }).selectOption('retirement')
    }

    await add.press('Enter')
    await planner.getByRole('textbox', { name: 'Name', exact: true }).fill('Fixture home')
    await date.fill('2030-01-01')
    await priceBasis()
    await price.fill('-25000')
    await make.press('Enter')
    await expect(planner.getByRole('alert')).toContainText('valid nonnegative costs')
    expect((await savedPlan(page)).params.plannedEvents).toEqual([])
    await audit(page, 'section[aria-label="Planned expenses"]')
    await planner.getByRole('button', { name: 'Cancel', exact: true }).press('Enter')

    await add.press('Enter')
    await planner.getByRole('textbox', { name: 'Name', exact: true }).fill('Fixture home')
    await date.fill('2030-01-01')
    await priceBasis()
    await price.fill('25000')
    await page.route('**/api/retirement/params', async route => {
      if (route.request().method() === 'PATCH') {
        await route.fulfill({ status: 503, json: { detail: 'Fictional save outage' } })
      } else await route.fallback()
    })
    await make.press('Enter')
    const saveAlert = page.getByRole('alert').filter({ hasText: 'Planned expenses could not be saved' })
    await expect(saveAlert).toContainText('Fictional save outage')
    expect((await savedPlan(page)).params.plannedEvents).toEqual([])
    await audit(page, '[role="alert"]')
    await saveAlert.screenshot({ path: info.outputPath(`expense-save-failed-${theme}-${width}.png`) })
    await page.unroute('**/api/retirement/params')
    await saveAlert.getByRole('button', { name: 'Try saving again' }).press('Enter')
    await expect(saveAlert).toHaveCount(0)
    const savings = planner.getByRole('button', { name: 'Use savings plan' })
    await expect(savings).toBeVisible()
    const savedHome = (await savedPlan(page)).params.plannedEvents[0]
    expect(savedHome).toMatchObject({ title: 'Fixture home', kind: 'home', date: '2030-01-01', amountM: 0.025 })
    await expect(planner.getByText('$23,795 upfront')).toBeVisible()
    await savings.press('Enter')
    await expect(planner.getByText(/Savings plan · \$23,795 by/)).toBeVisible()
    await expect(planner.getByRole('button', { name: 'Funding options for Fixture home' })).toBeFocused()
    const funding = (await savedPlan(page)).funding_plans
    expect(funding[savedHome.id]).toMatchObject({ method: 'savings', due_date: '2030-01-01' })
    expect(funding[savedHome.id].initial_cash).toBeCloseTo(25_000 / 1.025 ** 2, 2)
    await page.reload()
    await expect(planner.getByText(/Savings plan · \$23,795 by/)).toBeVisible()
    const fundingSchedule = page.getByRole('region', { name: 'Before retirement funding schedule' })
    await fundingSchedule.getByText('Review funding by year and expense').press('Enter')
    await expect(fundingSchedule.getByRole('row', { name: /2030 Fixture home Savings for first bill \$25,000/ })).toBeVisible()
    await audit(page, 'section[aria-label="Before retirement funding schedule"]')
    await fundingSchedule.screenshot({ path: info.outputPath(`expense-funding-schedule-${theme}-${width}.png`) })

    await add.press('Enter')
    await planner.getByRole('combobox', { name: 'Type', exact: true }).selectOption('vehicle')
    await planner.getByRole('textbox', { name: 'Name', exact: true }).fill('Fixture car')
    await date.fill('2034-01-01')
    await priceBasis()
    await price.fill('40000')
    await planner.getByRole('checkbox', { name: 'Optional purchase' }).check()
    await planner.getByText(/^Purchase rule/).press('Enter')
    await planner.getByRole('combobox', { name: 'If conditions are not met' }).selectOption('defer')
    const deadline = planner.getByLabel('Stop waiting after (optional)')
    await deadline.fill('2033-01-01')
    await make.press('Enter')
    await expect(planner.getByRole('alert')).toContainText('waiting deadline cannot precede')
    await deadline.fill('2035-01-01')
    await planner.getByText(/^Ownership and costs/).press('Enter')
    await planner.getByRole('combobox', { name: 'Payment', exact: true }).selectOption('finance')
    await make.press('Enter')
    await expect(planner.getByRole('alert')).toContainText('Enter the loan interest rate')
    await planner.getByRole('spinbutton', { name: 'Loan interest rate (%)' }).fill('0')
    await planner.getByRole('spinbutton', { name: /Sell car after/ }).fill('6')
    await planner.getByRole('checkbox', { name: 'Replace when sold' }).check()
    await make.press('Enter')
    await expect(planner.getByText('Fixture car', { exact: true })).toBeVisible()
    await expect.poll(async () => (await savedPlan(page)).params.plannedEvents).toContainEqual(expect.objectContaining({
      title: 'Fixture car', kind: 'vehicle', amountM: 0.04, loanYears: 5, loanRate: 0,
      downPaymentPct: 0.2, conditionFailure: 'defer', deadlineDate: '2035-01-01', lifetimeYears: 6,
      condition: { requireFullSpending: true }, replacementEveryYears: 6,
    }))

    await add.press('Enter')
    await planner.getByRole('combobox', { name: 'Type', exact: true }).selectOption('education')
    await planner.getByRole('textbox', { name: 'Name', exact: true }).fill('Fixture tuition')
    await date.fill('2036-08-01')
    await priceBasis()
    await planner.getByRole('spinbutton', { name: /Annual tuition and living costs/ }).fill('20000')
    await make.press('Enter')
    const tuition = planner.getByRole('listitem').filter({ hasText: 'Fixture tuition' })
    await tuition.getByRole('button', { name: 'Edit', exact: true }).press('Enter')
    await date.fill('2037-08-01')
    await planner.getByRole('button', { name: 'Update event' }).press('Enter')
    await expect.poll(async () => (await savedPlan(page)).params.plannedEvents).toContainEqual(expect.objectContaining({
      title: 'Fixture tuition', kind: 'education', annualCostM: 0.02, date: '2037-08-01', durationYears: 4,
    }))
    await page.reload()
    await expect(tuition).toContainText('4 years')
    await tuition.getByRole('button', { name: 'Remove', exact: true }).press('Enter')
    await expect(tuition).toHaveCount(0)
    await expect.poll(async () => (await savedPlan(page)).params.plannedEvents.map((event: { title: string }) => event.title))
      .toEqual(['Fixture home', 'Fixture car'])
    await audit(page, 'section[aria-label="Planned expenses"]')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)

    await planner.getByRole('button', { name: 'Compare retirement with these events' }).press('Enter')
    await expect(page.getByText('Typical ending wealth', { exact: true })).toBeVisible()
    await expect(page.getByText('All inputs saved', { exact: true })).toBeVisible()
    const baseline = await savedPlan(page)
    await page.getByRole('button', { name: 'Compare retiring one year later' }).press('Enter')
    const comparison = page.locator('#retirement-comparison')
    await expect(comparison.getByRole('columnheader')).toHaveCount(3)
    await expect(comparison).toContainText('Same market samples')
    await expect(comparison.getByRole('row', { name: /Epic cash in retirement plan/ })).toContainText('$0')
    expect(await savedPlan(page)).toEqual(baseline)
    await audit(page, '#retirement-comparison')
    await comparison.screenshot({ path: info.outputPath(`retirement-expense-comparison-${theme}-${width}.png`) })
  })
}

for (const [theme, width] of [['light', 375], ['dark', 1280]] as const) {
  test(`planner recovers a failed simulation and keeps date comparisons separate — ${theme} / ${width}`, async ({ page }, info) => {
    test.setTimeout(60_000)
    await page.emulateMedia({ colorScheme: theme })
    await loginAs(page, `retirement-worker-${theme}-${info.retry}@example.test`)
    await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
    await expect(await page.request.patch('/api/me/profile', { data: { date_of_birth: '1988-01-01' } })).toBeOK()
    await expect(await page.request.post('/api/grants', { data: {
      year: 2022, type: 'Purchase', shares: 10000, price: 10,
      exercise_date: '2022-01-01', vesting: [{ date: '2022-01-01', shares: 10000 }],
    } })).toBeOK()
    for (const [effective_date, price] of [['2025-01-01', 10], ['2032-01-01', 100], ['2033-01-01', 125]] as const) {
      await expect(await page.request.post('/api/prices', { data: { effective_date, price } })).toBeOK()
    }
    await expect(await page.request.put('/api/retirement/params', { data: { params: {
      retirementDate: '2032-01-01', epicExitMode: 'auto',
      taxableAdditional: 1, additionalBasis: 1, traditional: 0, roth: 0,
      endAge: 65, defaultSpend: 40, minSpend: 40, includeSpouse: false,
      healthInsurance: 5, ssMonthly: 0, paths: 100, seed: 891,
    } } })).toBeOK()
    await page.addInitScript(() => {
      const NativeWorker = window.Worker
      let failFirstSimulation = !sessionStorage.getItem('retirement-worker-failed')
      window.Worker = new Proxy(NativeWorker, {
        construct(target, args) {
          const worker = Reflect.construct(target, args) as Worker
          if (!failFirstSimulation) return worker
          failFirstSimulation = false
          sessionStorage.setItem('retirement-worker-failed', 'yes')
          worker.postMessage = () => setTimeout(() => {
            worker.onerror?.call(worker, new ErrorEvent('error'))
          }, 0)
          return worker
        },
      })
    })
    await page.goto('/retirement')
    const run = page.getByRole('button', { name: /Simulate.*retirements|Re-run simulation/ })
    const failure = page.getByRole('alert').filter({ hasText: 'The simulation could not run' })
    await expect(failure).toBeVisible()
    await expect(page.getByText('Typical ending wealth', { exact: true })).toHaveCount(0)
    await audit(page, '[role="alert"]')
    await run.press('Enter')
    await expect(failure).toHaveCount(0)
    await expect(page.getByText('Typical ending wealth', { exact: true })).toBeVisible()

    await page.getByRole('button', { name: 'Edit plan assumptions' }).press('Enter')
    await page.getByRole('tab', { name: 'Advanced assumptions' }).press('Enter')
    await page.getByRole('button', { name: 'Add reallocation' }).press('Enter')
    await expect.poll(async () => (await savedPlan(page)).params.glidePoints).toHaveLength(2)
    await page.getByRole('link', { name: 'Spending & health' }).press('Enter')
    const health = page.getByRole('spinbutton', { name: /^Health insurance/ })
    await health.fill('6000')
    await health.press('Tab')
    await expect.poll(async () => (await savedPlan(page)).params.healthInsurance).toBe(6)
    await page.getByRole('link', { name: 'Timing & spouse' }).press('Enter')
    await page.getByRole('checkbox', { name: /Include spouse/ }).check()
    await page.getByLabel('Spouse date of birth').fill('1989-05-01')
    await page.getByRole('link', { name: 'Social Security', exact: true }).press('Enter')
    const income = page.getByRole('spinbutton', { name: /^Annual gross income/ })
    await income.fill('50000')
    await income.press('Tab')
    await expect.poll(async () => (await savedPlan(page)).params).toMatchObject({
      includeSpouse: true, spouseDOB: '1989-05-01', spouseWorkIncome: 50, healthInsurance: 6,
    })
    await expect(page.getByRole('status').filter({ hasText: 'Inputs changed. Re-run' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Compare retiring one year later' })).toHaveCount(0)
    await run.press('Enter')
    await expect(page.getByRole('status').filter({ hasText: 'Inputs changed. Re-run' })).toHaveCount(0)
    await expect(page.getByText('Typical ending wealth', { exact: true })).toBeVisible()
    await expect(page.getByText('All inputs saved', { exact: true })).toBeVisible()
    const baseline = await savedPlan(page)
    const compare = page.getByRole('button', { name: 'Compare retiring one year later' })
    await compare.press('Enter')
    const comparison = page.getByRole('table', { name: 'Comparison of retirement dates' })
    const cash = comparison.getByRole('row', { name: /Epic cash in retirement plan/ }).getByRole('cell')
    await expect(cash).toHaveCount(2)
    await expect(cash).toHaveText(['$738K', '$915K'])
    const priorComparison = await comparison.innerText()
    await compare.press('Enter')
    await expect(compare).toBeVisible()
    await expect.poll(() => comparison.innerText()).toBe(priorComparison)
    expect(await savedPlan(page)).toEqual(baseline)
    await audit(page, '#retirement-comparison')
    await page.locator('#retirement-comparison')
      .screenshot({
        path: info.outputPath(`retirement-recalculated-comparison-${theme}-${width}.png`),
        style: '[aria-label="Mobile navigation"]{visibility:hidden!important}',
      })
  })

  test(`saved spouse employment timing changes the retirement result — ${theme} / ${width}`, async ({ page }, info) => {
    test.setTimeout(60_000)
    await page.emulateMedia({ colorScheme: theme })
    await loginAs(page, `retirement-employment-${theme}-${info.retry}@example.test`)
    await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
    await expect(await page.request.patch('/api/me/profile', { data: { date_of_birth: '1975-01-01' } })).toBeOK()
    await expect(await page.request.put('/api/retirement/params', { data: { params: {
      retirementDate: '2032-01-01', epicExitMode: 'manual', epicExit: 0,
      taxableAdditional: 2, additionalBasis: 2, traditional: 0, roth: 0,
      endAge: 66, defaultSpend: 60, minSpend: 60, ssMonthly: 0, healthInsurance: 24,
      includeSpouse: true, spouseDOB: '1975-01-01', spouseSsMonthly: 0,
      spouseWorkIncome: 100, spouseStopWorkAge: 59, spouseHasEmployerHI: false,
      paths: 100, seed: 891,
    } } })).toBeOK()

    await page.goto('/retirement')
    const wealth = page.getByText('Typical ending wealth', { exact: true }).locator('xpath=following-sibling::p[1]')
    await expect(wealth).toHaveText(/^\$[\d.]+M$/)
    const earlyWealth = Number((await wealth.innerText()).slice(1, -1))
    const edit = page.getByRole('button', { name: 'Edit plan assumptions' })
    const advanced = page.getByRole('tab', { name: 'Advanced assumptions' })
    const socialSecurity = page.getByRole('link', { name: 'Social Security', exact: true })
    const stopWorkAge = page.getByRole('spinbutton', { name: /^Stops working at age/ })
    const employerCoverage = page.getByRole('checkbox', { name: /^Spouse's employer covers health insurance/ })
    await edit.press('Enter')
    await advanced.press('Enter')
    await socialSecurity.press('Enter')
    await expect(stopWorkAge).toHaveValue('59')
    await expect(employerCoverage).not.toBeChecked()
    await stopWorkAge.fill('64')
    await stopWorkAge.press('Tab')
    await expect(employerCoverage).toBeFocused()
    await employerCoverage.press('Space')
    await expect.poll(async () => (await savedPlan(page)).params).toMatchObject({
      spouseWorkIncome: 100, spouseStopWorkAge: 64, spouseHasEmployerHI: true, seed: 891,
    })
    await expect(page.getByText('All inputs saved', { exact: true })).toBeVisible()

    await page.reload()
    await expect(wealth).toHaveText(/^\$[\d.]+M$/)
    expect(Number((await wealth.innerText()).slice(1, -1))).toBeGreaterThan(earlyWealth)
    await edit.press('Enter')
    await advanced.press('Enter')
    await socialSecurity.press('Enter')
    await expect(stopWorkAge).toHaveValue('64')
    await expect(employerCoverage).toBeChecked()
    await expect(page.getByText(/saves ~\$24K\/yr until age 64/)).toBeVisible()
    await audit(page, '#retirement-social-security')
  })
}
