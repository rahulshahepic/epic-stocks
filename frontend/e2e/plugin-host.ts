/** Host harness for the actual MCP resource. All figures are synthetic. */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Page } from '@playwright/test'
const html = readFileSync(fileURLToPath(new URL('../../backend/app/mcp/portfolio.html', import.meta.url)), 'utf8')
export const snapshots = {
  summary: { view: 'summary', account: 'me', as_of: '2026-10-08', data: {
    net_equity: 225000, total_stock_value: 300000, outstanding_loan_balance: 70000,
    held_vested_shares: 20000, accrued_unbooked_interest: 5000, price_is_estimate: false,
    next_event: { date: '2027-03-01', event_type: 'Vesting' },
  } },
  grants: { view: 'grants', account: 'me', as_of: '2026-10-08', data: {
    grants: [{year: 2023, type: 'Purchase', shares: 10000, periods: 5, vest_start: '2024-03-01'}],
  } },
  loans: { view: 'loans', account: 'me', as_of: '2026-10-08', data: {
    total_outstanding: 70000, loans: [
      {grant_year: 2023, loan_type: 'Purchase', balance: 70000, interest_rate: 0.03, due_date: '2030-12-31', status: 'outstanding'},
      {grant_year: 2021, loan_type: 'Purchase', balance: 0, interest_rate: 0.04, due_date: '2028-12-31', status: 'refinanced'},
    ],
  } },
  import: { view: 'import', data: {can_save:true,blocked:true,payload:{grants:[],prices:[],sales:[]},files:[],findings:[]} },
  events: { view: 'events', account: 'me', as_of: '2026-10-08', data: {
    events: [{ date: '2027-03-01', event_type: 'Vesting', grant_year: 2023, grant_type: 'Purchase', vested_shares: 2000, valuation_is_projected: true }],
    returned: 1, matched: 2, truncated: true, projection_warning: 'Future monetary values are projections. Scheduled dates and share counts are known.',
  } },
}
export const importReviewSnapshot = {view:'import',data:{can_save:true,blocked:false,revision:'synthetic-review',review_token:'synthetic-token',files:[],payload:{grants:[{year:2025,type:'Retention Award',shares:500,price:0,vest_start:'2026-03-01',periods:2,exercise_date:'2025-12-31',dp_shares:0,custom_schedule:true,schedule_confirmed:true,basis_confirmed:true,loans:[]}],prices:[],sales:[]},summary:{grants:1,loans:0,prices:0,sales:0},changes:{grants_added:['2025 Retention Award: 500 shares'],grants_kept:['2023 Purchase']},findings:[]}}
async function openFixtureHost(page: Page) {
  await page.goto('about:blank')
  await page.setContent('<!doctype html><html lang="en"><head><title>Epic Stocks fixture host</title></head><body></body></html>')
}

type ToolCallback = (params: { name: string; arguments: Record<string, unknown> }) => Promise<object>

export async function pluginHost(page: Page, { resourceHtml = html, toolCallback, ...options }: { view?: keyof typeof snapshots; theme?: 'light' | 'dark'; initial?: object; failure?: boolean; importFailure?: boolean; fileHelpers?: boolean; savePermission?: boolean; resourceHtml?: string; toolCallback?: ToolCallback } = {}) {
  await openFixtureHost(page)
  if (toolCallback) await page.exposeFunction('callPluginTool', toolCallback)
  const initial = options.initial ?? snapshots[options.view ?? 'summary']
  await page.evaluate(({html, snapshots, initial, options, useToolCallback}) => {
    document.body.innerHTML = ''
    const frame = document.createElement('iframe')
    frame.title = 'Epic Stocks plugin'
    frame.style.cssText = 'width:100%;border:0;height:900px;display:block'
    document.body.style.cssText = 'margin:0;background:'+(options.theme === 'dark' ? '#25221f' : '#fffdf9')
    const calls: {method: string; params: Record<string, unknown>}[] = []
    Object.assign(window, { pluginCalls: calls })
    window.addEventListener('message', event => {
      if (event.source !== frame.contentWindow) return
      const msg = event.data
      if (msg.method) calls.push({method: msg.method, params: msg.params})
      const reply = (result: unknown) => frame.contentWindow?.postMessage({jsonrpc:'2.0',id:msg.id,result},'*')
      if (msg.method === 'ui/initialize') reply({hostContext:{theme:options.theme ?? 'light',displayMode:'inline',availableDisplayModes:['inline','fullscreen']}})
      if (msg.method === 'ui/notifications/initialized') frame.contentWindow?.postMessage({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{structuredContent:initial}},'*')
      if (msg.method === 'tools/call') {
        if (useToolCallback) {
          void (window as unknown as { callPluginTool: ToolCallback }).callPluginTool(msg.params).then(reply)
        } else if (options.failure) reply({isError:true,content:[{type:'text',text:'This connection has been disconnected.'}]})
        else if(msg.params.name === 'show_import') reply({structuredContent:{...snapshots.import,data:{...snapshots.import.data,can_save:options.savePermission !== false}}})
        else if(msg.params.name === 'analyze_import_files') reply({structuredContent:{view:'import',data:{can_save:true,blocked:true,revision:'parsed',files:msg.params.arguments.files,payload:{grants:[{year:2025,type:'Retention',shares:500,price:0,vest_start:'2026-03-01',periods:2,exercise_date:'2025-12-31',dp_shares:0,custom_schedule:true,schedule_confirmed:false,basis_confirmed:false,loans:[]}],prices:[],sales:[]},findings:[{message:'Confirm the custom grant schedule and cost basis.'}]}}})
        else if(msg.params.name === 'prepare_import_review') {
          const payload=msg.params.arguments.payload
          const blocked=options.importFailure || payload.grants.some((g: {custom_schedule?:boolean;schedule_confirmed?:boolean;basis_confirmed?:boolean})=>g.custom_schedule && (!g.schedule_confirmed || !g.basis_confirmed))
          reply({structuredContent:{view:'import',data:{payload,can_save:options.savePermission !== false,blocked,revision:'reviewed',review_token:blocked ? undefined : 'review-token',summary:{grants:payload.grants.length,loans:0,prices:payload.prices.length,sales:payload.sales.length},changes:{grants_added:['2025 Retention: 500 shares'],grants_kept:['2023 Purchase']},findings:blocked ? [{message:'Confirm the custom grant schedule and cost basis.'}] : []}}})
        } else if(msg.params.name === 'accept_import_review') reply({structuredContent:{view:'import',data:{saved:true,summary:{grants:1,loans:0,prices:0,sales:0}}}})
        else reply({structuredContent:snapshots[msg.params.arguments.view as keyof typeof snapshots]})
      }
      if (msg.method === 'ui/message') reply({})
      if (msg.method === 'ui/request-display-mode') reply({mode:msg.params.mode})
      if (msg.method === 'ui/notifications/size-changed') frame.style.height=msg.params.height+'px'
    })
    if(options.fileHelpers) {
      const helpers = `<script>window.openai={uploadFile:async f=>({fileId:'file-local'}),selectFiles:async()=>[{fileId:'file-library',fileName:'letter.pdf',mimeType:'application/pdf'}],getFileDownloadUrl:async()=>({downloadUrl:'https://files.oaiusercontent.com/synthetic'})};</script>`
      frame.srcdoc = html.replace('<script>',helpers+'<script>')
    } else frame.srcdoc = html
    document.body.append(frame)
  }, {html: resourceHtml, snapshots, initial, options, useToolCallback: Boolean(toolCallback)})
  const widget = page.frameLocator('iframe')
  await widget.getByRole('button', {name:'Refresh', exact:true}).waitFor()
  return widget
}

const retirementHtml = readFileSync(fileURLToPath(new URL('../../backend/app/mcp/retirement.html', import.meta.url)), 'utf8')
export const retirementSnapshot = {
  retirementDate:'2032-01-02',exitSource:'saved_exit',canProjectExit:true,saved:false,inputOverrides:{} as Record<string, unknown>,
  assumptions:{epicExit:6,taxableAdditional:1,traditional:.5,roth:.2,defaultSpend:180,minSpend:100,healthInsurance:25,stockPct:.7,bondPct:.2,scenario:'cautious',currentAge:48,endAge:91,paths:1000,seed:1729},
  result:{paths:1000,startingTotalM:7.7,pctFundingShortfall:.03,pctExhausted:.01,medianFinalM:12.4,
    wealthByAge:[{age:48,p10:7.7,p50:7.7,p90:7.7},{age:68,p10:4,p50:10,p90:20},{age:91,p10:2,p50:12.4,p90:40}]},
}

const comparisonResult = {
  ...retirementSnapshot.result,
  modelFeasible: true, preRetirementFundingGapM: 0, modelWarning: null,
  pctLiquidityShortfall: .02,
  finalPercentiles: [{ q: .05, value: 1 }, { q: .10, value: 2 },
    { q: .50, value: 12.4 }, { q: .90, value: 40 }, { q: .95, value: 45 }],
}
export const comparisonSnapshot = {
  scenarios: [
    { ...retirementSnapshot, name: 'Retire sooner', exitSource: 'projected_exit', result: comparisonResult },
    { ...retirementSnapshot, name: 'Work one more year', retirementDate: '2033-01-02',
      assumptions: { ...retirementSnapshot.assumptions, epicExit: 7 },
      result: { ...comparisonResult, startingTotalM: 8.7, pctFundingShortfall: .018,
        finalPercentiles: comparisonResult.finalPercentiles.map(row => ({ ...row, value: row.value + 1 })) } },
    { ...retirementSnapshot, name: 'Buy before retiring',
      result: { ...comparisonResult, modelFeasible: false, preRetirementFundingGapM: .45 } },
  ],
  saved: false,
  note: 'All scenarios use the same random seed by default. Epic exit projections use the date-specific price assumptions and are not guarantees.',
}

export const mobileEditorSnapshot = {
  ...retirementSnapshot,
  saved: true,
  assumptions: { ...retirementSnapshot.assumptions, plannedEvents: [
    { id: 'home', title: 'Future home with space for visiting family', kind: 'home', date: '2038-01-01', amountM: 2, annualCostM: 0.03, condition: { requireFullSpending: true, minStartingWealthRatio: 1.3 } },
    { id: 'college', title: 'Four years of private college', kind: 'education', date: '2044-08-01', amountM: 0, annualCostM: 0.1, durationYears: 4 },
    { id: 'car', title: 'Weekend sports car', kind: 'vehicle', date: '2036-01-01', amountM: 0.2, annualCostM: 0.01, lifetimeYears: 15, replacementEveryYears: 15 },
  ] },
}

export const purchaseSnapshot = {
  ...retirementSnapshot,
  assumptions: { ...retirementSnapshot.assumptions, plannedEvents: [
    { id: 'car', title: 'Sports car', kind: 'vehicle', date: '2035-01-02', amountM: 0.2, condition: { minStartingWealthRatio: 1.1 }, conditionFailure: 'defer' },
    { id: 'replacement', title: 'Replacement sports car', kind: 'vehicle', date: '2045-01-02', amountM: 0.2, condition: { minStartingWealthRatio: 1.1 }, conditionFailure: 'defer' },
    { id: 'college', title: 'Private college', kind: 'education', date: '2044-08-01', amountM: 0.1 },
  ] },
  result: { ...retirementSnapshot.result,
    eventOutcomes: [
      { eventId: 'car', title: 'Sports car', purchaseProbability: 0.5, skippedProbability: 0.5, meanPurchases: 0.5, onTimeProbability: 0.3, delayedProbability: 0.2, fundedPurchaseProbability: 0.48, meanDelayMonths: 12, firstPurchaseByYear: [{ year: 2035, probability: 0.3 }, { year: 2037, probability: 0.2 }] },
      { eventId: 'replacement', title: 'Replacement sports car', purchaseProbability: 0.58, skippedProbability: 0.42, meanPurchases: 0.58, onTimeProbability: 0.4, delayedProbability: 0.18, fundedPurchaseProbability: 0.55, meanDelayMonths: 10, firstPurchaseByYear: [{ year: 2045, probability: 0.4 }, { year: 2047, probability: 0.18 }] },
    ],
    purchaseSummary: { paths: 1000, pathsWithPurchase: 680, purchaseProbability: 0.68, fundedPurchaseProbability: 0.65, meanPurchases: 1.08,
      distribution: [{ purchases: 0, paths: 320, probability: 0.32 }, { purchases: 1, paths: 280, probability: 0.28 }, { purchases: 2, paths: 400, probability: 0.4 }] },
  },
}

export async function retirementHost(page: Page, theme: 'light' | 'dark' = 'light', options: { initial?: object; refreshed?: object; refreshResponses?: object[]; comparisonFailure?: string; resourceHtml?: string; readyText?: string; toolCallback?: ToolCallback } = {}) {
  await openFixtureHost(page)
  if (options.toolCallback) await page.exposeFunction('callPluginTool', options.toolCallback)
  await page.evaluate(({html,initial,theme,refreshed,refreshResponses,comparisonFailure,useToolCallback}) => {
    document.body.innerHTML=''
    const frame=document.createElement('iframe')
    frame.title='Epic Stocks retirement plugin'
    frame.style.cssText='width:100%;height:1000px;border:0;display:block'
    document.body.style.margin='0'
    let refreshIndex=0
    const calls: {method:string;params:Record<string,unknown>}[]=[]
    Object.assign(window,{pluginCalls:calls})
    window.addEventListener('message',event=>{
      if(event.source!==frame.contentWindow)return
      const msg=event.data
      if(msg.method)calls.push({method:msg.method,params:msg.params})
      const reply=(result:unknown)=>frame.contentWindow?.postMessage({jsonrpc:'2.0',id:msg.id,result},'*')
      if(msg.method==='ui/initialize')reply({hostContext:{theme,displayMode:'inline',availableDisplayModes:['inline','fullscreen']}})
      if(msg.method==='ui/notifications/initialized')frame.contentWindow?.postMessage({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{structuredContent:initial}},'*')
      if(msg.method==='tools/call'){
        if (useToolCallback) {
          void (window as unknown as { callPluginTool: ToolCallback }).callPluginTool(msg.params).then(reply)
          return
        }
        if(msg.params.name==='compare_retirement_scenarios'){if(comparisonFailure){reply({isError:true,content:[{type:'text',text:comparisonFailure}]});return}const args=msg.params.arguments as {scenarios:{name:string;overrides:{retirementDate:string;epicExit?:number};recalculate_exit:boolean}[]};reply({structuredContent:{scenarios:args.scenarios.map((s,index)=>({...initial,...s,retirementDate:s.overrides.retirementDate,exitSource:s.recalculate_exit?'projected_exit':'saved_exit',assumptions:{...initial.assumptions,...s.overrides,epicExit:s.recalculate_exit?6+index*.35:s.overrides.epicExit??6},result:index===0?initial.result:{...initial.result,pctFundingShortfall:.019,pctExhausted:.008,startingTotalM:8.05,medianFinalM:13.2}}))}})}
        else if(msg.params.name==='plan_life_events'){const args=msg.params.arguments as {events:unknown[];overrides?:Record<string,unknown>};reply({structuredContent:{baseline:initial,withEvents:{...initial,inputOverrides:{...args.overrides,plannedEvents:args.events},assumptions:{...initial.assumptions,...args.overrides,plannedEvents:args.events},result:{...initial.result,pctFundingShortfall:.04,medianFinalM:11.8,p10FinalM:2.1}},hypotheticalEpicSales:[],saved:false}})}
        else if(msg.params.name==='update_retirement_params'){
          const args=msg.params.arguments as {confirm?:string}
          reply({structuredContent:args.confirm==='retirement-preview'
            ? {applied:true,saved:true}
            : {applied:false,saved:false,confirm:'retirement-preview'}})
        }
        else {if(refreshResponses?.[refreshIndex]){reply({structuredContent:refreshResponses[refreshIndex++]});return}const args=msg.params.arguments as {overrides?:Record<string,unknown>;recalculate_exit?:boolean},source=refreshed??initial,overrides=args.overrides??{};reply({structuredContent:{...source,retirementDate:overrides.retirementDate??source.retirementDate,exitSource:args.recalculate_exit?'projected_exit':'saved_exit',inputOverrides:overrides,assumptions:{...source.assumptions,...overrides,...(args.recalculate_exit?{epicExit:9}:{})}}})}
      }
      if(msg.method==='ui/request-display-mode')reply({mode:msg.params.mode})
      if(msg.method==='ui/notifications/size-changed')frame.style.height=msg.params.height+'px'
    })
    frame.srcdoc=html
    document.body.append(frame)
  },{html:options.resourceHtml ?? retirementHtml,initial:options.initial ?? retirementSnapshot,theme,refreshed:options.refreshed,refreshResponses:options.refreshResponses,comparisonFailure:options.comparisonFailure,useToolCallback:Boolean(options.toolCallback)})
  const widget=page.frameLocator('iframe')
  await widget.getByText(options.readyText ?? '97.00%', { exact: true }).waitFor()
  return widget
}
