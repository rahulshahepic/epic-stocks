# Retirement and compensation planning

[← Project overview](../README.md) · [All guides](../README.md#guides)

The web, fictional demo, and ChatGPT retirement editors accept **dollars**. The web planner shows the interpreted amount below
each field. Saved simulation parameters still use millions for assets and
thousands for annual spending, so existing plans keep their units. Web and MCP
share bounds from `backend/app/financial_terms.json`; invalid edits do not
replace a saved value, and invalid legacy plans need correction before running.
The HTTP save boundary checks the same money limits for new and edited amounts.
If an old plan contains an invalid amount, the planner marks it for correction
and still saves edits to the rest of the plan.

That JSON file also supplies plain definitions and meanings to the web, public
demo and MCP `explain` tool. Dotted explanations use existing server figures.
After import, owners can choose a five-step position tour; dismissal is stored
per account on that device. Changed tax and sale assumptions need a second
confirmation before saving. Wisconsin defaults are a starting point, not a recommendation about a person's tax bracket.

## Purchase planning presets

The car editor starts with price, timing and optionality. Its summary stays visible as you refine ownership and purchase rules. Cars use a **Sell after** ownership period (10 years initially). Select **Replace when sold** to reuse that period as the replacement interval. Replacement overrides allow a gap or a different price; otherwise each replacement uses the original real purchase price. Each car's sale repays remaining debt and ends its ownership costs. **Existing car trade-in** is net proceeds after payoff, credited only at the first purchase; later car sales are calculated automatically.

Choose a depreciation schedule instead of entering a rate. The following are approximate **nominal retained values**, with linear interpolation between years. An optional age at each purchase applies the remaining curve relative to the used-car price paid. Collector means an assumed flat nominal price, not a promised investment return. Existing plans keep their custom rates until edited.

| Schedule | Year 1 | Year 5 | Year 10 | Annual loss after year 10 |
| --- | ---: | ---: | ---: | ---: |
| Collector / investment supercar | 100% | 100% | 100% | 0% |
| Strong resale (Toyota / Lexus) | 86% | 65% | 45% | 8% |
| Mainstream car | 80% | 58% | 36% | 10% |
| Enthusiast sports car | 88% | 72% | 54% | 6% |
| Luxury car | 73% | 50% | 31% | 10% |

These are planning curves chosen from broad market evidence, not fitted forecasts or exact published annual schedules. Research checked November 23, 2026: [CarEdge Toyota](https://caredge.com/toyota/depreciation) reports about 35% five-year depreciation, [CarEdge BMW](https://caredge.com/bmw/depreciation) about 50%, [iSeeCars' market study](https://www.iseecars.com/cars-that-hold-their-value-study) about 41.8% overall, and [iSeeCars sports cars](https://www.iseecars.com/resale-value/sports-cars) about 71.9% retained. Intermediate points and extrapolation are our assumptions. Actual cars, age, mileage and markets vary. Resale is deflated separately for inflation; a flat nominal collector price loses real purchasing power.

College starts with **annual tuition and living costs for four years**. Childcare and care also lead with annual costs and allow a duration; optional setup costs are under advanced options. Wedding, travel, renovation, gifts and other expenses lead with one-time cost. Recurring costs and repeat intervals are optional. Houses default to cash; choosing financing starts with a 30-year term, versus five years for a car. Enter the actual loan rate. All categories remain required unless you add purchase conditions.

![Car ownership editor](../screenshots/car-purchase-editor-light-mobile.png)

The purchase chart groups counts into **None**, **1**, **2**, and **3+** so they
fit on phones. Expand **Show exact purchase counts** for individual counts.
Purchase odds and the chance of buying while fully funding retirement appear
together.
![Purchase outcomes in dark mode](../screenshots/retirement-purchase-outcomes-dark-mobile.png)

### Total Comp Calculator

| Mobile | Desktop |
|--------|---------|
| ![Comp Calc Mobile](../screenshots/comp-calculator-light-mobile.png) | ![Comp Calc Desktop](../screenshots/comp-calculator-light-desktop.png) |

Epic's stock purchase program is structured as a low-rate loan to buy stock — not as a salary or RSU grant. That makes it hard to compare an Epic offer against an offer that pays cash + stock. The **Compensation Calculator** gives you a single comparable number, year by year.

Date fields use your browser’s calendar and keyboard controls. Browsers without a date picker accept dates as YYYY-MM-DD. Sliders are reserved for bounded estimates such as ages. Use numeric fields to enter specific dollar amounts and percentages.

Use **Pay** to enter salary and bonuses, **Stock assumptions** to set the exit date and interest treatment, and **Results** to compare years. The selected year’s compensation stays visible as you change sections. [Saved salary and bonus entries (light)](../screenshots/compensation-pay-light.png) · [Dark mode](../screenshots/compensation-pay-dark.png)

In MCP, `calculate_compensation` returns the same annual results and `show_compensation` opens the calculator in chat. Both can compare a pretax annual offer and try a different exit date or interest deduction without saving. To correct saved pay, ask the assistant to show your current salary and bonus entries and preview the correction. Check the before and after values, then confirm the change or cancel and keep the original. The connection needs Compensation write permission to apply a correction. If another edit makes the preview stale, ask for a fresh preview before confirming again. Reopen the calculator to see the updated result.

[Calculator in light mode](../screenshots/mcp-compensation-light-mobile.png) · [Dark mode](../screenshots/mcp-compensation-dark-mobile.png)

[Offer comparison after recalculation](../screenshots/compensation-host-result-light-mobile.png) · [Missing permission and retry](../screenshots/compensation-host-refusal-light-mobile.png)

When using a fictional test account, the calculation card keeps the account notice visible after recalculation. [Light mode](../screenshots/compensation-fictional-light.png) · [Dark mode](../screenshots/compensation-fictional-dark.png)


The math, in plain English: if Epic loaned you $L to buy stock, and that stock grows by *r* % a year, then the appreciation on Epic's loan is *r* × *L*. The January 1 price change applies to outstanding principal as of December 31 of the previous year. Subtract the interest for the compensation year to estimate your comp from the program.

**Why loan principal is the basis.** The compensation benefit being measured is access to Epic's low-interest financing. The comparison assumes that, at another employer, you would not have equivalent financing available to invest the same additional amount. Return on the outstanding loan-funded amount, less financing costs, estimates the incremental annual benefit to compare with another employer paying cash or awarding stock as income. The loan itself remains repayable; its face value is not income.

Using outstanding loan principal is intentional. Paying it down reduces the financing benefit from that point onward, even if you keep the shares. Appreciation on accumulated gains or shares funded with your own money is a return on your existing wealth, outside this financing-benefit measure. Do not replace the loan-principal basis with total share value when maintaining this calculator. Separately awarded shares are a different compensation component and should be identified separately if included in a broader total.

**The view:**

- **Bar chart of net comp by year** — one bar for every year you have price data for, from your first loan year through the latest Dec 31 price. Click a bar to drill into that year's breakdown.
- **Selected year detail** — the year's stock appreciation percentage, outstanding loan principal at the prior Dec 31, gain on principal, interest paid, and resulting net comp. Plus after-capital-gains-tax dollars and the equivalent pretax salary at your ordinary income rate. When salary/bonus data is entered, the detail also shows a **total comp breakdown**: net Epic stock comp + base salary + bonuses for that year.
- **Awarded shares** — zero-cost Catch-Up, Free, and Developer Bonus Shares count at their market value on each vest date, or at exercise with a recorded 83(b) election. Only shares vested by a planned exit count. In pretax comparisons, these amounts are already ordinary compensation. Year-end Bonus grants are entered as cash bonuses under **Pay**.
- **3-year and 5-year rolling-average overlays** — toggleable lines on the chart that smooth out spikes from Epic's annual repricing. They use the opening loan balances for the years in the window and also appear inside the year-detail panel.
- **Projected years** — if you've entered estimated prices for future Dec 31 dates in **Prices**, those years appear as striped, lighter bars and are flagged "Projected" in the detail panel. No separate override input on this page — projections live in the prices table.
- **Optional toggle**: deduct loan interest as investment-interest expense (IRS Form 4952) — reduces effective interest cost by your marginal ordinary income rate. Defaults to your **Settings → Stock, Tax & Loan Assumptions → Taxes** preference.
- **Salary & bonus history** — a collapsible event log (owner only, read-only for viewers) lets you record salary changes and year-end bonuses alongside the stock comp. Salary changes can happen on any date and multiple times in a year — the calculator prorates each rate by the days it was in effect. Bonuses are tied to a year and support an optional note. Data is auto-saved and encrypted.

All math runs locally in your browser — no calculation results are stored. Tax rates come from your **Settings → Stock, Tax & Loan Assumptions → Taxes**.

---

### Retirement simulations with MCP Apps (ChatGPT and Claude)

The Epic Stocks MCP Apps connector can run the **same 1928–2023 historical block-bootstrap Monte Carlo engine** as the browser. Ask a supported assistant to **show my retirement plan**, **run the retirement simulation**, or **compare retiring this year versus next year**. The portable interactive retirement card shows funding-shortfall probability, portfolio-exhaustion probability, initial and median ending wealth, a percentile fan chart, and what-if controls for date, spending, health insurance, stock/bond allocation and market scenario. The card's **Run simulation** and **Compare** actions do not save anything. **Save these inputs** writes only named fields when the connection has `comp:write` permission.

The connector tools are `get_retirement_params`, `update_retirement_params`, `run_retirement_simulation`, `compare_retirement_scenarios`, `plan_life_events`, `show_retirement` and app-only `refresh_retirement_view`. To save through chat, the assistant previews changes with `update_retirement_params` or `set_retirement_accounts` and shows you the proposed values. After you approve, it calls the same tool again with the same inputs and the preview’s confirmation token. The retirement card handles both requests when you press **Save**. For retirement-date comparisons, the connector asks the existing `preview-exit` service for **after-tax, after-loan net cash** at each date. These amounts can depend on assumed future Epic share prices and are projections, not current balances. The connector checks every scenario’s assumptions before starting a comparison. If an assumption is invalid, correct it and submit the comparison again. The simulations use a fixed random seed by default for comparable scenarios, at most 100,000 paths each, and return the percentiles in retirement-year purchasing power. Liquidity shortfalls and full portfolio exhaustion are separate metrics.

The card opens results directly. After **Edit assumptions → Run simulation**, it shows a wealth chart with labeled dollar and age axes, plus **Will the planned purchases happen?** after the core funding and wealth results. Purchase bars show the percentage buying and skipping each conditional event. A distribution chart shows how many paths buy none, one or several purchases, including replacements, and the overall chance of buying at least one. Those overall odds count individual paths once, rather than adding overlapping event probabilities. Required expenses such as college remain listed separately and are never switched off by a purchase condition. These are scheduling probabilities, not a guarantee that all bills are funded. The same results update after **Compare with / without events**. Older hosts without the new summary still show each event's available odds.

![Retirement card with purchase probabilities](../screenshots/mcp-purchase-results-light-mobile.png)
![Retirement purchase results in dark mode](../screenshots/mcp-purchase-results-dark-mobile.png)

When you ask the assistant to compare two or three retirement scenarios, the comparison card shows the dates, Epic payouts, starting assets, shortfall risks and ending wealth side by side. Open **All ending wealth percentiles** for the full range. Hosts without inline cards still receive the comparison as text.

[Comparison card on desktop](../screenshots/mcp-standalone-comparison-light.png) · [Comparison card on mobile](../screenshots/mcp-standalone-comparison-dark.png)

For the host support matrix, scope requirements and real-host acceptance checklist, see [MCP Apps across assistants](mcp-apps.md). The existing portfolio cards have been user-verified in Claude. The new retirement card still needs a separate Claude-host acceptance test.

The Docker build compiles `frontend/src/app/pages/Retirement.math.ts` into `backend/app/retirement.math.mjs` and copies a Node runtime into the Python image. `backend/app/retirement_runner.mjs` runs the exact compiled calculator as a bounded subprocess through `backend/app/retirement_simulation.py`; `backend/app/mcp/retirement_tools.py` and `retirement_ui.py` expose it to the OAuth-scoped MCP server and versioned `retirement.html` planner and `retirement_compare.html` comparison card. No additional network access, secret, database table or environment variable is required.

### Retirement Simulator

**Conditional purchases and car ownership:** Major purchases can require normal
spending (no spending cuts), a minimum current portfolio, and/or a minimum
percentage of starting retirement wealth. The simulator decides using only
state known at the time of purchase. Choose **Skip this purchase** for a single
check, or **Wait until eligible** for monthly retries, optionally with a deadline.
Waiting moves ownership, debt, sale and replacement timing with the actual buy.
The explicit recurring-cost cutoff remains an absolute calendar date. Existing
plans retain skip behavior. Reports show on-time/later/never buying, purchase
counts, first-purchase timing, and buying while funding the whole plan. If a later retirement date moves an existing conditional
purchase before retirement, that ownership period is skipped with a warning;
you can still save and simulate the rest of the plan
([example warning](../screenshots/conditional-purchase-warning-light-mobile.png)). Existing loan and ownership bills continue once committed.
For cars, enter ownership lifetime and annual nominal depreciation (including
zero for a flat nominal price): the model sells at the end, pays remaining debt,
and stops ownership costs. Each scheduled replacement has its own lifetime and
conditional decision. These controls are available in the web planner and the
ChatGPT retirement card; read-only MCP tools accept the same fields. See
[conditions and lifetimes](life-events-planner.md).

**Plan workflow:** Open **Planning → Planned Expenses** to add a purchase or
recurring expense. The yearly funding chart and **Review funding by year and expense**
show cash needed before retirement. If a save fails, the draft stays open in
Planning. Choose **Try saving again** before reloading to save the changes. Use
**Funding options** on an eligible saved expense to review the first bill and
record a savings plan or a tentative sale. The first bill is expressed in the
dollars needed when it is due. The yearly schedule expresses the same expense
in retirement-year dollars.

| Saved funding schedule | Retry a failed expense save |
| --- | --- |
| ![Cash needed by year and saved funding choice](../screenshots/expense-funding-schedule-light-375.png) | ![Expense save alert with a retry button](../screenshots/expense-save-failed-light-375.png) |

**Retirement** puts the core inputs ahead of purchase results. The same saved
expenses carry ongoing costs across retirement. New expenses default to today's
prices and convert on save. Switch the price basis to enter retirement-year
amounts directly. Enter costs as nonnegative amounts. Cash purchases hide loan
fields. Ownership costs stop automatically at sale, and recurring expenses such as
college keep their duration when the start date moves.

The MCP card opens results without a form. **Edit assumptions** and **Compare dates**
are separate views; running returns to results. Chat-specified assumptions survive
reruns, and saving remains a separate explicit action. See [MCP Apps](mcp-apps.md).

Previously published MCP UI URLs remain readable after updates, so cached card
metadata can still load. Refreshing connector metadata discovers the latest
advertised version; it is not required just to resolve an older card URL.

**Compare dates** projects Epic exit proceeds separately for each date by default,
using your saved price estimates, vesting, debt and taxes. Its projection control
is separate from the single-run editor. Turn it off explicitly to hold Epic exit
proceeds fixed; each result shows the amount used. Other starting account balances
stay fixed, and pre-retirement purchases reduce the later starting portfolio;
working-life savings and investment returns are not modeled.

**Navigating your stock records:** Dashboard leads with stock value, estimated
cash if you leave, and the next stock event. Open **Stock records** there or under
**More** to reach Grants, Loans, Sales, and Import / Export. Filter Grants and
Loans by year or type and Sales by date, type, or notes. The active filter shows
the matching count and has a clear action. [See a filtered grants list](../screenshots/grants-filter-light-mobile.png).

**Planning sections:** Use the tabs to switch sections of the Retirement editor
and Compensation Calculator. With a keyboard, use the arrow keys to move between
sections and Enter or Space to open one.

**Reading retirement results:** Edit your assumptions or compare retiring one
year later from the result. The main result shows the chance of fully funding
retirement once, followed by starting and ending wealth. Expand **What do these
terms mean?** for definitions of percentiles, funding shortfall, and portfolio
exhaustion. Expand **Funding risk details** for shortfalls and the difference
between depleted and inaccessible assets. Planned purchases show one headline
probability, a count chart including replacements, and each optional purchase's
timing. **Calculation details** holds
sample counts, the separate *buy + fully fund retirement* measure and its
definition. **Required expenses** are scheduled in every simulation. Dates and
price basis are shown with the relevant inputs; entering today's prices converts
automatically, without a separate price calculator. These changes affect display
only; saved plans and simulation calculations are unchanged.

| Purchase summary | Expanded details |
| --- | --- |
| ![Purchase summary](../screenshots/retirement-purchase-outcomes-dark-mobile.png) | ![Purchase details](../screenshots/retirement-purchase-details-dark-mobile.png) |

[Web funding details](../screenshots/retirement-risk-details-dark-mobile.png) ·
[Connector funding details](../screenshots/mcp-retirement-risk-details-dark-mobile.png)

The web date comparison uses the same market samples for both dates and
recalculates stock proceeds for each date when the plan uses automatic exit.
A comparison leaves the saved retirement date and assumptions in place.

![Retirement date comparison with different automatically projected exit proceeds](../screenshots/retirement-recalculated-comparison-light-375.png)

**Life events and major purchases:** The Retirement tab and MCP Apps card can
compare a baseline with hypothetical homes, cars, weddings, tuition, childcare,
eldercare, renovations, gifts and repeat vacations. Set dates, upfront and
incremental annual costs, mortgage terms, old-home/trade-in proceeds, optional
resale, and a hypothetical funding source. The shared simulation engine
calculates before/after risk using matched seeds. The read-only
`plan_life_events` MCP tool never creates a stock sale or other transaction.
Pre-retirement purchases, mortgage payments and incremental recurring costs
reduce projected retirement wealth; the model does not simulate working-life
income or actual future tax lots. See [Life events planning](life-events-planner.md)
for the limits and the AI/app division of responsibilities.

| Mobile | Desktop |
|--------|---------|
| ![Retirement Mobile](../screenshots/retirement-light-mobile.png) | ![Retirement Desktop](../screenshots/retirement-light-desktop.png) |

| Purchase outcomes | Before retirement |
| --- | --- |
| ![Purchase timing and funded outcomes](../screenshots/retirement-purchase-outcomes-light-mobile.png) | ![Working-life funding needs](../screenshots/before-retirement-light-mobile.png) |

![MCP assumption editor](../screenshots/mcp-retirement-editor-light-mobile.png)

On phones, event summaries keep their Edit and Remove actions in a separate row.
The comparison action is labelled **Compare impact**, and navigation labels wrap
within their buttons on narrow screens. Running a simulation estimates Epic sale
proceeds for the selected retirement date by default. An explicitly supplied sale
amount stays fixed; **Epic sale estimate settings** lets you choose a fixed amount
instead. **Save** updates only your edited inputs unless you explicitly choose
**Also save this Epic sale estimate as a fixed amount** in those settings.
Connections without stock-data access keep using the fixed amount, with the
projection controls disabled and explained. Projections use your saved price
assumptions and are not guarantees.

![Retirement controls](../screenshots/mcp-retirement-controls-dark-mobile.png)

![Fixed amount without stock-data access](../screenshots/mcp-retirement-fixed-dark-mobile.png)

| Event actions | Mobile navigation |
| --- | --- |
| ![Event actions](../screenshots/mcp-event-actions-dark-mobile.png) | ![Mobile navigation](../screenshots/mcp-retirement-tabs-dark-mobile.png) |

| Expense rule | Saved expense |
| --- | --- |
| ![A140% conditional purchase](../screenshots/life-events-planner-light-mobile.png) | ![A saved purchase plan](../screenshots/life-events-review-light-mobile.png) |

[Ownership controls](../screenshots/life-events-ownership-light-mobile.png) · [MCP date comparison](../screenshots/mcp-retirement-comparison-light-mobile.png) · [Dark comparison](../screenshots/mcp-retirement-comparison-dark-mobile.png)


| Life-event planner: mobile | Life-event planner: desktop |
|----------------------------|-----------------------------|
| ![Major purchase planner on mobile](../screenshots/life-events-planner-light-mobile.png) | ![Major purchase planner on desktop](../screenshots/life-events-planner-light-desktop.png) |

The planner accepts amounts in the selected retirement year's purchasing power,
not today's sticker prices. Its built-in converter inflates a current price to
that year using the stated inflation assumption. If a pre-retirement purchase
exceeds available modeled taxable funds, the app reports the unfunded gap and
withholds misleading affordability odds and ending-wealth charts until a
funding source is modeled. Locked retirement accounts are not silently spent.


The **Retirement** tab runs a 100,000-path simulation of your retirement entirely in your browser. It pre-fills the Epic exit value from the dashboard's "If you exited today" net cash, lets you add a separate brokerage / 401k portfolio plus a cash buffer, then projects total wealth over time using **block-bootstrapped real returns from 1928–2023 U.S. history**.

**How returns are sampled.** Each month of every Monte-Carlo path is drawn from a real historical month (S&P 500 total return + 10-year Treasury, both inflation-adjusted using CPI). We start at a random month and walk forward; each subsequent month there's a 1-in-120 chance the path jumps to a new random month, otherwise it advances. This is the **stationary block bootstrap** of Politis & Romano (1994), with mean block length 120 months (~10 years). It preserves crash shapes, recovery patterns, and stock/bond co-movement that an i.i.d. lognormal model can't capture — Oct 1929 is usually followed by Nov 1929, Sep 2008 by Oct 2008 — while still giving plenty of inter-path Monte-Carlo variation. Blocks of ~10 years span most major market cycles (dot-com crash, 2008–09, 2020) while providing more Monte-Carlo variation across the 100,000 paths than the prior 20-year blocks.

**Inputs:**

- **Date of birth** — saved on the user account; used to estimate Social Security claim timing, Medicare eligibility (age 65), and your **age at the chosen retirement date** (which is the simulation start age). When viewing a shared account, the data owner's DOB is used (read-only).
- **Retirement date** — date picker; the Epic exit value auto-fills from the dashboard's "If you exited" net cash for that date, and the simulation horizon starts at your age on that date (so wealth and time horizon stay aligned). Viewers of a shared account can change this date to explore different exit scenarios — changes are not saved to the owner's account.
- **Epic exit value + additional portfolio** ($M) — by default the simulator treats your non-Epic wealth as a single "Additional portfolio" number, **fully appreciated** (zero cost basis) — the conservative assumption for pre-existing brokerage held for years. Click **Account types & basis (advanced)** to break it down into:
  - **Taxable cost basis** — the basis of pre-existing taxable brokerage (default $0). Withdrawals from the taxable bucket realize LTCG only on the gain portion (basis is returned tax-free); Epic exit proceeds enter this bucket with **full basis** (no embedded gain — they were just sold).
  - **Traditional 401(k) / IRA** — locked until age 59½. Withdrawals are taxed as **ordinary income**. Before 59½, a **funding shortfall** can occur even with this bucket full: this model funds the bridge years from cash + taxable only. The shortfall stays flagged, but remaining retirement assets are preserved and continue to grow and fund later withdrawals when accessible. Early-withdrawal exceptions and penalties are not modeled.
  - **Roth IRA / 401(k)** — locked until age 59½. Withdrawals are **tax-free**.
- **Allocation table** — an always-visible table showing Stocks %, Bonds %, and auto-computed Cash % for your portfolio. With a single row it's a fixed allocation for the whole retirement. Click **+ Add reallocation** to schedule allocation shifts over time: each extra row targets an age and the simulator linearly interpolates between rows each month. Useful for modeling a stock-heavy early retirement that gradually shifts toward bonds. Cash is auto-computed as `100 − stocks − bonds`. The cash buffer is funded from the **taxable bucket only**; tax-deferred accounts (Traditional, Roth) are treated as fully invested in stocks/bonds. This matches the typical pattern of holding emergency / spending cash in checking, HYSA, or money market — *not* inside a 401(k) — and keeps cash withdrawals tax-free in the model. If you actually hold a stable-value fund inside your 401(k), the simulator will treat that as invested rather than as a tax-free liquidity buffer; if your cash allocation exceeds your taxable bucket, the remainder stays invested in tax-deferred and a small warning surfaces in the advanced view.
- **Annual rebalancing** — three modes: **None** (let drift compound), **Tax-advantaged only** (rebalance within 401k/IRA each year at zero tax cost), **All accounts** (also rebalances taxable brokerage, realizing any capital gains). The simulator tracks stock and bond sub-buckets separately within each account type (taxable, traditional, Roth) to compute the correct LTCG when rebalancing spills into taxable.
- **Default / minimum spend** ($K/yr real, excluding health insurance) — default-spend defaults to **3%** of total portfolio; minimum-spend (the floor used in negative-return years) defaults to **2%**. A click-to-expand explainer next to "Minimum spend" walks through the formula and notes you can set the floor equal to default spend to model no spending cuts in down years. Both defaults track total portfolio until you edit them.
- **Health insurance** ($K/yr real, default $25K) — pre-Medicare premium estimate. With **Apply Medicare model after age 65** checked (default), post-65 cost is replaced by base Medicare premium (Part B + Part D) plus **IRMAA** surcharges based on each year's MAGI. With **Include spouse** on, both spouses pay separately, and the line uses pre-Medicare cost for whichever spouse is still under 65.
- **Taxes** — computed at the end of each 12-month simulation year from 2026 federal brackets (ordinary + LTCG, MFJ when spouse is included), **NIIT** (3.8% on investment income above MAGI thresholds), Medicare **IRMAA** after 65, and Wisconsin progressive brackets on traditional 401(k)/IRA withdrawals (see WI assumption below). Withdrawal order each month: cash → taxable (LTCG on gain only) → traditional → Roth, with traditional and Roth gated until 59½. Income is accumulated monthly. Spending sales, cash refills, and taxable rebalancing realize gains or losses using proportional cost basis. Losses offset other gains in the same simulation year. Remaining net losses offset up to $3,000 of ordinary income (modeled in retirement-year dollars) and unused amounts carry into later years; federal and Wisconsin carry balances are separate because their deductions differ. Taxable Treasury coupons are ordinary federal income and count toward NIIT and Medicare MAGI, but are exempt from Wisconsin income tax. They are reinvested in the modeled bond bucket and increase its cost basis; subsequent sales recognize price gain or loss, not the already-taxed coupon. The Treasury price gain uses the model's long-term capital gains assumption. The model does not track individual lots, holding periods or other bond types. See [IRS investment income guidance](https://www.irs.gov/publications/p550) and [Wisconsin Schedule WD instructions](https://www.revenue.wi.gov/TaxForms2025/2025-ScheduleWD-Inst.pdf). The tax bill is then funded in the same withdrawal order and with the same age restrictions as spending. Taxable withdrawals made to pay taxes can change the bill. The simulator settles it iteratively to a sub-cent tolerance and returns excess payments to cash. Unpaid taxes remain a liability, reduce reported wealth, and are included in the next annual settlement; late-payment interest and penalties are not modeled. Cost basis is tracked through the path: each month it's eroded by that sampled month's actual CPI from the historical bootstrap (basis is fixed in nominal $ in real life but the sim runs in real $, so basis loses purchasing power over time — inflation reduces nominal returns to real returns and erodes the real value of basis). When the cash buffer gets refilled from taxable equity gains, the gain portion realizes LTCG on top of the year's spending tax — refills are not free.
  - **Wisconsin assumption.** This app targets Epic employees (Verona, WI), so the simulator bakes in WI's tax rules: (a) **Social Security is exempt from state tax** — 85% of SS still counts toward federal taxable income (per IRS rules) but it's not in the WI bracket calc; (b) **state ordinary income tax uses WI's progressive brackets** (3.5%/4.4%/5.3%/7.65%, MFJ thresholds at $20K/$40K/$440K), not a flat marginal rate. The retirement sim knows your full income each year, so each dollar can land in its actual bracket — same justification as for federal brackets. The user's `state_income_rate` from **Settings → Stock, Tax & Loan Assumptions → Taxes** is not consulted by the retirement sim. **State LTCG** uses your `state_lt_cg_rate` flat — set it to your post-30%-WI-exclusion effective rate (~5.36% at the top WI bracket). If we ever ship to a non-WI userbase, the WI brackets and SS exemption should both become per-user toggles.
- **Market outlook** — four options that all share the same bootstrap shape but apply a constant shift to every resampled return:
  - **Historical** — no shift; the raw 1928–2023 distribution. Average real CAGR ≈ 6.7% stocks, 2% 10yr Treasury.
  - **Moderate** — stocks −2pp, bonds −0.5pp. Roughly Vanguard's 2025 10-year outlook given current equity valuations.
  - **Cautious** — stocks −3.5pp, bonds −1pp. Stress test for materially worse forward returns.
  - **Custom** — set the stocks and bonds shifts yourself in percentage points (e.g. `−2.5` trims 2.5pp/yr off historical stock returns).
- **Simulate-until age** (slider) — sets the simulation horizon (years = end_age − age_at_retirement).
- **SS FRA monthly benefit + claim age slider** (62-70) — Social Security adjusted by the SSA early/late formula. SS reduces the portfolio withdrawal in years it's active. [Both claim ages and personalized benefits (light)](../screenshots/retirement-social-security-light-mobile.png) · [Dark mode](../screenshots/retirement-social-security-dark-mobile.png)
- **Include spouse** (toggle) — adds a spouse DOB, spouse FRA monthly benefit, and spouse claim-age slider. The spouse SS stream uses the SSA early/late formula at the spouse's claim age and is added on top of yours; the spouse DOB also drives the Medicare step-down for health insurance. For the spousal-benefit rule (50% of higher earner's PIA), enter that as the spouse's FRA monthly directly.

**Persistence:** Every input change auto-saves (debounced) — there's a single status indicator at the top of the page (`Inputs save automatically` → `Saving…` → `All inputs saved`) and no per-field save annotations. Saved data re-loads on next visit. Shared viewers see the owner's saved scenario as the default; viewer edits run locally but are never written back, and the same header indicator surfaces that explicitly.

**Outputs:**

- Summary cards — % paths above starting wealth, % with any spending or tax funding shortfall, % with a shortfall while assets remain locked, % with a shortfall after assets are exhausted, median final $M, and P10 final $M. The two shortfall categories can overlap when a path encounters both at different times. A zero balance alone is not failure if income pays every bill.
- A fan chart of wealth net of unpaid taxes ($M in retirement-year purchasing power), x-axis in age, with p5–p95 percentile bands and a median line. Includes all paths and preserves remaining assets after a shortfall. Unfunded spending is recorded as a failed plan, not treated as borrowing; later balances do not imply every expense was funded.
- A histogram of final-age wealth, green/red bars marking above/below starting wealth (paths with any funding shortfall excluded, count noted separately).
- A percentile table at p1, p5, p10, p25, p50, p75, p90, p95, p99, including all paths.
- Conditional shortfall analysis includes only paths that have funded the plan through the selected age; cells with no qualifying paths show **No matching runs**.
- Completed results retain the inputs and retirement date used for that run. Editing inputs shows an **Inputs changed** notice; the results' ages and purchasing-power year change only when you rerun.

All values are expressed in **purchasing power in the selected retirement year**, including starting balances and spending inputs; the simulator does not project additional accounts from today to retirement. Cash stays constant in real terms (0% real return), an approximation for savings keeping pace with inflation, without a separate nominal-interest or inflation adjustment. Federal tax brackets are treated as constant real-dollar thresholds. Spending withdrawals happen monthly after market returns; taxes are settled annually. Health insurance is added on top of base spend; post-65 the line switches to base Medicare + IRMAA when **Apply Medicare model after age 65** is checked. Simulation calculations run locally; inputs are saved to your account. Click **Run simulation** to execute; tweak inputs and re-run any time.

**Data sources for the historical bootstrap.** The simulator uses the monthly average S&P Composite price, annual dividend, 10-year Treasury yield, and CPI in [Robert Shiller’s workbook](https://shillerdata.com/). The December 4, 2026 workbook supplied 1,185 complete months from January 1928 through September 2026. October through December 2026 had no published dividend in that workbook. Stock nominal return is `(P_t + D_t/12) / P_{t-1} - 1`. Bond nominal return uses an eight-year duration approximation, `GS10_{t-1}/1200 + 8 * (GS10_{t-1} - GS10_t)/100`. The simulator divides each nominal growth factor by `CPI_t / CPI_{t-1}` to obtain real returns. The embedded table works offline. To split the coupon and price components without altering the original total returns, the engine reconstructs the opening monthly yields backwards from the final published September 2026 yield (4.99% from [FRED GS10](https://fred.stlouisfed.org/series/GS10)); the rounded return data bounds reconstruction error to about 0.0006 percentage point. The coupon is the opening yield divided by 12 and deflated with that month's CPI. Custom market adjustments affect the price component, not the sampled coupon.

**Retirement data update checklist.** Check the next year's schedules each December and check the Shiller workbook for newly complete months.

1. Update the simulator’s modeled brackets, deductions, and Medicare and Social Security parameters in `frontend/src/app/pages/Retirement.math.ts`. Use the [IRS inflation schedules](https://www.irs.gov/irb/2025-45_IRB), [Wisconsin DOR brackets](https://www.revenue.wi.gov/Pages/FAQS/pcs-taxrates.aspx), [SSA COLA fact sheet](https://www.ssa.gov/cola/factsheets/2026.html), and [CMS Medicare schedules](https://www.cms.gov/newsroom/fact-sheets/2026-medicare-parts-b-premiums-deductibles) for the target year. Update the year and source references, and check the bracket boundaries for both filing statuses. The model applies the selected year’s amounts in real dollars across the projection.
2. Download the official `ie_data.xls` workbook. In an isolated Python environment with `xlrd` installed, run `python scripts/generate_retirement_returns.py /path/to/ie_data.xls`. The script prints rows through the last consecutive complete month. Replace the rows in `HISTORICAL_RAW`, update the date range and count, and review changes to existing rows, which may include source revisions.
3. Run the retirement math tests, including the historical coverage and tax threshold checks. Run the same fictional retirement inputs and seed in the web and MCP simulation paths. When replacing the return table, also update LAST_HISTORICAL_YIELD to the final complete month’s published yield, as reported by the generator. Adding months affects the sample even with the same seed.

---

### Retirement planner views and exit assumptions

The planner starts in **basic view**. Use **Show advanced assumptions** for allocation, account types, spending floor, Social Security, spouse and conditional purchases. Both views use one saved plan and the same simulation engine; hiding account details never combines account balances or clears their basis. The basic view summarizes the accounts still included in the calculation. Open **Planning → Planned Expenses** to schedule cars, college or other costs
without picking a retirement date. Amounts entered without a retirement date
keep their original price basis when saved. The **Retirement** view uses the
same expenses, applying costs before the retirement month to starting assets
and later costs to the simulation. **Compare one year later** reuses your plan.
[Mobile Planned Expenses](../screenshots/planning-expenses-light-mobile.png).

For a future expense with **Decide later** selected, the expense card shows
funding options after you save it. Compare the first bill and any ongoing
monthly costs with what you could set aside from pay. If your projected vested
shares, saved prices and loan status support a sale, the planner also estimates
the shares and after-tax cash for the first bill. It shows any amount you'd
still need to save. **Keep as a tip** leaves the options available on the
expense. **Add tentative sale** saves a dated estimate under **Data → Sales**
and links it to the expense. It stays tentative after that date. Editing the
expense or clearing the funding choice removes the linked estimate. The retirement
simulation continues to count the expense once.
[Mobile funding options](../screenshots/expense-funding-light-mobile.png).
`backend/app/expense_funding.py` estimates first-bill funding using the existing
sale and tax services. `ExpenseFunding.tsx` displays the options. Confirmed
choices live with the encrypted retirement plan.

**Automatic Epic exit projection** recalculates for the selected retirement date using saved prices and future estimates. The simulator does not add another share-growth assumption. If the projection fails or no data is available, simulation pauses and offers Retry or an explicit manual amount; it never silently runs with the old date's value. A manual override stays manual when the date changes. For a legacy plan without mode metadata, the saved amount is kept for its original date and clearly identified. The first date change recalculates automatically, matching previous behavior. Choose manual to pin it, or Refresh to project immediately. Saving pauses visibly if an automatic projection fails. New saves include `epicExitMode` (`auto` or `manual`); changing views preserves it. Shared viewers can explore without saving the owner's plan.

![Retirement basic view](../screenshots/retirement-basic-light-mobile.png)

![Retirement advanced view](../screenshots/retirement-advanced-light-mobile.png)
