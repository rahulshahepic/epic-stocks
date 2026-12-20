# Equity, sales and loans

[← Project overview](../README.md) · [All guides](../README.md#guides)

### Applicable prices and announcements

Share prices have an **applicable date**, an **expected announcement date**, and an optional **actual announcement date**. Annual growth estimates normally apply January 1 with an expected announcement March 1. They affect planning values immediately on their applicable date but remain **tentative**, even after the expected announcement date passes. On the Share Prices page, select **Tentative estimate** for a guess. To confirm it, edit that row, clear Tentative estimate, and enter the actual announced price and announcement date. This replaces the estimate for that applicable date and recalculates values back to January 1; it does not add a second increase. Annual growth can start on a date already passed. Existing later price estimates remain the explicitly saved amounts; use the growth estimator to regenerate them from the announced price when needed.

Editing the amount on a confirmed price leaves unknown announcement dates blank. If a price changed elsewhere while you were editing, your draft stays on screen. Copy any changes you want to keep, select **Cancel**, and check the latest saved price before editing again. If the list failed to refresh, reload the page first. A duplicate date on a confirmed price requires correcting the date or editing the existing row.

When correcting an applicable date, moving a confirmed price onto a tentative estimate replaces that estimate. A date already occupied by a confirmed price rejects the move. Both entries stay unchanged if the move fails.

The ChatGPT plugin uses the same price writes and shows applicable/announcement dates in its portfolio and import review. A chat estimate must set `is_estimate: true`; recording `announced_date` confirms that row. Passing either date never confirms a guess. Excel exports retain tentative status and both announcement dates in optional columns after Date and Price; older two-column workbooks remain supported. Legacy confirmed prices keep their status with an unknown announcement date rather than inventing one.

Nothing is sent on a price's applicable date (January 1): Epic announces the price later and backdates it. Once a price's expected announcement date (March 1 by default) has passed and it is still a tentative estimate, the daily notification sends one **Update your share price** reminder that opens the Prices page; it is not sent if you have already confirmed the price, and moving the expected announcement date re-arms it. Several overdue estimates produce one reminder. A reminder that fails to deliver stays pending for the next run. Shared viewers do not get it. Other event notifications identify monetary values using a tentative price. On the dashboard, a **Next Event** that is an estimated price change reads *Share Price (est.)* with the expected announcement date. The shared `backend/services/price_state.py` handles status validation and price metadata; the Alembic migration adds announcement dates without changing encrypted price values.

Use **+ Estimate** to project annual growth from the latest prior price. Review the projected amounts and any replacements before applying. A failed request keeps the preview available for retry without changing saved prices.

![Growth estimator retaining its preview after a fictional test rejection](../screenshots/growth-retry-light.png)

## Understanding Your Equity

A quick primer on the concepts the app uses throughout. If you're already familiar with equity compensation, skip ahead to [For Users](getting-started.md#for-users).

### Grants

An equity **grant** is a promise from your employer to give you company shares under specific conditions. This app handles four kinds:

| Type | What it is |
|------|-----------|
| **Purchase grant** | You buy shares at the current fair market value (the *grant price* or *purchase price*) — there's no discount; you pay the actual share price. The purchase settles on the *exercise date* a few weeks after the grant, usually funded by a loan from Epic. The shares then vest in tranches over several years; until each tranche vests, the shares stay valued at your purchase price (no income event) and you can't sell them. |
| **Catch-up grant** | $0 cost basis; FMV at each vest is taxed as ordinary income. Offered for a few years starting in 2017 when Epic restarted its stock program after a period of issuing SARs instead (a switch driven by shareholder-count disclosure rules that later relaxed). The catch-up amount was a per-employee multiple of the purchase-grant shares, to compensate folks who missed out during the SARs era. |
| **Free grant** | Same tax treatment as a catch-up grant — $0 cost basis, FMV at vest taxed as ordinary income. |
| **Bonus / RSU grant** | Shares awarded as bonus compensation on a vesting schedule. The first bonus was issued pre-tax with $0 cost basis, so FMV at each vest is taxed as ordinary income. Later bonus grants were issued post-tax at FMV — effectively a purchase funded by your bonus — so the cost basis equals the grant-time price and vesting only lifts the sale restriction. A three-year bonus from 2021 on vests 34%, 33%, then the rest, each part rounded down, as the agreements word it. |
| **Developer Bonus Shares** | A developer-specific bonus offered to people who started in 2020 and 2021. $0 cost basis, so FMV at each vest is taxed as ordinary income. Vests 20% a year over five years; both cohorts share a first vest date of 30 September 2022. |

For a purchase, use **+ Purchase** and enter the shares, exercise date and vesting interval. You can include Catch-Up shares and create an optional purchase loan with its planned payoff sale at the same time. After saving, expand **Loan and sale details** on the purchase grant to inspect the linked records.

![Fictional purchase grant with Catch-Up shares, loan and planned payoff](../screenshots/grant-create-light-mobile.png)

Use **Edit** to adjust the share total or individual vesting dates and share counts. Use **Add a date** or the × beside a row to match the actual grant agreement. The rows must sum to the grant's share count and have distinct dates. After saving, expand the vesting schedule on the grant row to verify the saved dates and shares. A zero-basis grant without an 83(b) election generates ordinary income at each saved vest date, using the share price effective on that date; a zero-basis grant with an election generates ordinary income at exercise instead. A purchase or paid-basis Bonus does not generate income at vesting. See **Events** for individual vests and **If you leave** for the income tax estimate using your saved tax rates.

![Fictional custom Free grant with 49 shares split across three unequal, irregularly spaced vest dates, without an 83(b) election](../screenshots/grant-custom-vesting-light-mobile.png)

If saving fails, your edits remain available for retry; a concurrent edit must be reconciled using **Reload latest** or **Discard my changes**.

![Fictional edited grant schedule with the entered values retained after a rejected save](../screenshots/grant-edit-retry-light-mobile.png)

If a grant has an attached loan, deletion is rejected. Remove or reassign the loan first; the grant remains available for editing while you resolve the dependency.

In Epic-provided read-only grant mode, use **Record a sale** on the grant to estimate shares needed for a cash target. For a regular sale, the estimate follows your saved account-wide lot order, not just the grant you opened it from; a loan-linked sale uses the saved payoff rules. Changing the date, price or target invalidates the previous estimate; Save is unavailable until the new estimate succeeds. If estimation fails, select **Retry estimate**. Review the new shares, proceeds and estimated tax before saving.

![Fictional grant sale estimate for a $60 cash target at $10 per share](../screenshots/grant-sale-preview-light-mobile.png)

To plan a sale to cover a matching purchase loan, open **Record a sale** on that grant and confirm or choose the loan under **Loan to repay**. The current principal less payments to date fills the target; change the date or target if needed and review the new estimate. A loan with a replacement refinance is not offered. Choose **No loan (cash-out sale)** for a regular sale instead, then enter the desired cash target. The loan-linked quote displays the balance and whether the sale covers it; Save is unavailable if the quote falls short.

![Fictional linked payoff sale quote showing the selected $40 loan and four shares at $10 each, with no estimated tax and sufficient net proceeds](../screenshots/grant-linked-sale-preview-light-mobile.png)

Select **Save sale record**. After saving, expand **Loan and sale details** to verify the linked sale; the saved sale also appears under **Sales**. Recording a planned sale does not change the loan principal or record a cash payment. A second payoff sale for the same loan is refused; revisit the existing record under Sales instead.

![Fictional purchase grant showing its saved linked four-share sale on January 1, 2030 and the original $40 loan](../screenshots/grant-linked-sale-saved-light-mobile.png)

### Vesting

**Vesting** is the process by which you gain full ownership of your shares over time, according to a schedule in your grant agreement. Until a tranche vests, you generally can't sell those shares. After it vests, they're yours.

### Two prices are always in play

Every calculation in this app involves two prices:

| | Name | What it is |
|--|------|-----------|
| **Fixed at grant** | Grant price / purchase price | What you paid per share. $0 for Catch-up, Free, Developer Bonus Shares, and pre-tax Bonus grants (FMV at vest is taxed as income); otherwise the grant-time FMV. |
| **Changes over time** | Share price / FMV | The current fair market value per share. For private companies, this is typically set once a year by the company. |

The spread between these two prices drives all tax calculations.

### How taxes work on equity

- **Ordinary income (zero-basis grants)** — on each vest date, the fair market value (FMV) of the shares that vest is treated as ordinary income and taxed at your regular income rate. The FMV at vest becomes your *cost basis* — the starting point for future capital gains. This applies to Catch-up grants, Free grants, Developer Bonus Shares, and pre-tax Bonus grants. Purchase grants and post-tax Bonus grants skip this step: vesting just lifts the sale restriction.
- **Capital gains (all grants)** — when you sell shares, the profit above your cost basis is a capital gain. For grants with a non-zero purchase price (Purchase grants and post-tax Bonus grants), cost basis is that purchase price. For zero-basis grants (Catch-up, Free, Developer Bonus Shares, pre-tax Bonus), cost basis is the FMV at the vest date (already taxed as income).
- **Long-term vs. short-term** — a lot held ≥ 365 days from its vest date qualifies for the lower *long-term capital gains* rate. Lots held less than that are *short-term* and taxed at the same rate as ordinary income.

### Lots

A **lot** is a bundle of shares from a single vesting event — same grant, same vest date, same cost basis. When you sell, the app needs to know which lots are consumed first, because it affects your tax bill. This is called *lot selection*.

### Events are computed, not stored

The app never saves vesting or payoff events to the database. Every time you open the dashboard or events page, the backend runs the same calculation over your grants + prices + loans. This means the timeline is always consistent — changing a price or grant date recalculates everything immediately, with no stale data.

### The four source tables

Everything in the app is derived from these four tables at request time:

| Table | What it holds |
|-------|--------------|
| **Grants** | Your equity grants: year, type, share count, purchase price, vesting schedule, exercise date |
| **Prices** | Share price history: a date and a price per share. Each entry applies forward until the next one. |
| **Loans** | Margin-style loans tied to specific grants: amount, interest rate, due date |
| **Sales** | Recorded or planned share sales: date, shares, price per share, lot selection method |

---

### The Dashboard

| Mobile | Desktop |
|--------|---------|
| ![Dashboard Mobile](../screenshots/dashboard-light-mobile.png) | ![Dashboard Desktop](../screenshots/dashboard-light-desktop.png) |

Pick a date to see **Your position**, including your shares, earnings and borrowing costs. **If you leave** shows estimated departure cash, the breakdown and the effect of staying another year. **Upcoming stock events** and **Stock over time** show what comes next and how your position has changed.

**Last event** ignores tentative share-price estimates, so extending price assumptions
does not move that shortcut past your last vesting, payment or sale. Confirmed
price updates still count. Estimates remain visible in the timeline and charts.

#### Your position

Summary cards showing everything that has happened through the selected date:

| Card group | What it shows |
|-----------|--------------|
| **Your shares** | Value today (vested shares at current FMV + unvested shares at cost basis), total cost basis, current share price, vested shares and unvested shares |
| **Earnings** | Total ordinary income recognized from vesting, total capital gains from sales, net cash received |
| **Costs** | Total amount borrowed, active loan balances in the principal breakdown, total interest accrued and estimated taxes paid |

Tap a card with a chevron to see the grant, sale, or loan details behind its figure. Open breakdowns persist across visits.

**Upcoming stock events** is a responsive milestone path
showing the next five upcoming event types by date. Same-day events of one type
share a milestone: vesting adds all tranche shares, their individual market values,
and their individual gains or income; loan payoffs add amounts due; sales add gross
proceeds. Future vesting and sale dollar figures, and those based on a projected
share price, are marked "Est."; loan amounts due come from outstanding principal.
The Events page keeps every tranche and transaction separate. On phones
it reads as a vertical path; on wider screens it becomes a horizontal horizon.
Its visual language draws from Epic's Verona campus: a hand-painted botanical,
library, observatory, and dragon panorama frames the summary without obscuring
the financial data.

On **Events**, select the tax amount on a sale to see the shares sold, cost basis, gain, tax and net proceeds. Select the tax amount again to close the detail. If the breakdown fails to load, select it again to retry. If the timeline fails, choose **Retry loading events**.

| Sale details | Ordinary tax at vesting |
| --- | --- |
| ![Sale ledger showing shares, basis, tax and net proceeds](../screenshots/events-sale-tax-light-375.png) | ![Expanded vesting tax with ordinary income and estimated tax](../screenshots/events-vesting-tax-light-375.png) |

The **Export** button in the date bar downloads a formatted Excel holdings report for the selected date, useful for financial or estate planners. The report distinguishes shares vested by the award schedule from **Shares Held** after sales and down-payment exchanges.

#### If you leave

This section appears for today or any future date. It shows what would happen if you sold all vested shares and paid off all loans on that date:

- **Estimated cash if you left** — take-home after gross proceeds, loans paid off, and estimated divest tax
- **Gross Proceeds** — total sale value at the current share price
- **Loans Paid Off** — outstanding balances that would be repaid, plus the interest and tax loans your statements have not booked yet (see below)
- **Est. Divest Tax** — estimated capital gains and income tax on liquidation

Open **Exit breakdown and earlier cash** below the headline to see proceeds, loan settlement and estimated taxes. The **Cash from exit plus earlier activity** card expands to show prior sales and modeled deduction savings. Open **What changes if I stay one more year?** to compare that date with leaving one year later.

#### Unbooked interest and tax loans

Epic books loan interest once a year: every 31 December the year's unpaid interest becomes a new Interest loan, due with that grant's purchase loan, and it accrues interest itself from then on. A vest of a zero-basis grant (Free, Catch-Up, pre-tax Bonus) is withheld through a Tax loan. Until a statement books those rows, the app projects them (`backend/app/loan_projection.py`), and the same projection feeds every figure:

- **Payoffs** — a loan's payoff owes its principal plus the projected Interest loans for its grant, the interest accrued since the last 31 December, and any projected Tax loan due the same day. Generated payoff sales are sized for all of it; **Regen payoff sales** refreshes ones sized before.
- **The exit** — *Accrued interest (projected)* is every projected Interest loan still open plus accrual through the exit date (and the payoff lag, below).
- **The dashboard** — *accrued unbooked interest* is the same accrual as of today.

Accrual is actual/365 from the loan's **Disbursed On** date (optional on the Loans form, from the loan agreement); without it, from the grant's exercise date for a new purchase loan, the vest date for a tax loan, and 1 January after the last booked Interest loan once a statement has booked one. A grant's first partial year rolls into the following 31 December, as the statements do. Importing a statement replaces projections rather than adding to them: a real Interest loan for a year covers that grant's whole projection through that year, and a real Tax loan for a grant and vest year replaces its projected one.

**Projection settings** are under **Settings → Stock, Tax & Loan Assumptions**. Set withholding under **Taxes** and the interest rate and payoff timing under **Loans**.

| Setting | Default | Used for |
|---|---|---|
| Tax withholding on zero-basis vests | 52% | Projected Tax loan = vest income × this rate, due on the grant schedule's tax due date |
| Future interest-loan rate | The latest Interest-loan rate on record | Rate on projected Interest and Tax loans |
| Loan payoff after exit | 0 days | Interest keeps accruing this long after the exit date |

A payoff whose due date has already passed is **not** settled automatically — Epic often extends these loans. The timeline marks it *past due*, the loan keeps accruing (an exit pays it with everything else), and recording its payoff on the Loans page is the explicit confirmation. The dialog asks when it was **paid on**, defaulting to the due date (Epic collects then unless the loan was extended, so a loan imported years after it was repaid needs only a click); a later date charges interest up to that day.

A recorded payoff sale uses its proceeds to cover principal and projected charges. Only the amount left after repayment and tax counts as cash received. On the payment date, your dashboard removes the settled interest from outstanding debt.

A dashboard or exit for a past date counts only what existed then: an Interest loan booked on a later statement, or a later refinance, does not change it. After a change to how payoff sales are sized, the nightly maintenance job re-sizes every account's app-owned future payoff sales once; sales you edited are left alone.

#### Optional statement reconciliation

Interest always calculates automatically; uploading statements is optional. Give any monthly or annual statement to your connected AI assistant to reconcile specific loans. The assistant previews changes, then saves a dated checkpoint only with your approval. Each checkpoint records the statement issue date, the explicit interest cutoff, the outstanding **uncapitalized** interest for that loan and an optional source label. If the cutoff is ambiguous, the assistant asks instead of assuming the issue date. It never treats an annual interest charge or interest already booked into principal as another accrued balance.

From that cutoff the statement balance replaces the estimate for that loan, then Actual/365 accrual continues. Older dates keep their original calculation, newer statements replace older checkpoints from their own cutoff, and loans absent from a statement keep calculating. Annual capitalization and imported Interest loans consume the balance once. The dashboard and connector say whether interest is calculated, partially reconciled, or reconciled through a date and estimated afterward. Checkpoints are encrypted and included in account deletion, import backups, and Excel exports (`InterestCheckpoints`, referencing the same workbook’s Loans row; keep those sheets together).

On the dashboard, choose an **As of** date and open **How these values are calculated** to see the interest amount and the reconciliation cutoff for that date.

![Fictional dashboard showing $364 of accrued interest, reconciled through November 1 and estimated afterward](../screenshots/statement-interest-reconciled-light-mobile.png)

On December 31, with catch-up throughout January, the existing notification job sends one optional statement reminder per year **only** to an account with a live equity AI connection, outstanding loans, and enabled push or email. It skips accounts already reconciled through year end and records the year only after successful delivery. Disconnecting the AI or turning off notifications suppresses the reminder. No new setup or required upload. Statements shared at other times use the same reconciliation workflow.

Implementation: `backend/app/routers/interest_checkpoints.py` provides owner-scoped HTTP CRUD; `apply_changes` supports `kind: "interest_checkpoint"` with version checks and `list_interest_checkpoints` reads the history. `backend/app/statement_reminders.py` supplies reminder eligibility to the existing scheduled notification batch. `loan_interest_checkpoints` and the user’s last delivered reminder year are added by Alembic.

#### Investment interest deduction toggle

On the dashboard, open **Your position → Earnings and borrowing costs** for the **investment interest deduction** toggle. Switch it on or off to see the estimated effect for the selected date. Choose **Apply** after the estimate loads, or **Cancel** to keep the saved setting. If the estimate fails, choose **Retry preview**. If saving fails, the estimate stays visible and you can choose **Apply** again. See [Investment Interest Deduction](#investment-interest-deduction).

| Before applying | After saving |
| --- | --- |
| ![Estimated investment interest deduction before applying](../screenshots/deduction-preview-light-375.png) | ![Saved deduction and link to customize years](../screenshots/deduction-saved-light-375.png) |

---

### Sales

| Light | Dark |
|-------|------|
| ![Sales](../screenshots/sales-light-mobile.png) | ![Sales Dark](../screenshots/sales-dark-mobile.png) |

Go to **Sales → + Sale**. When deleting a sale, a failed request leaves the original record and editor intact; a successful deletion returns you to the list.

#### Plan Sale vs. Record Sale

The form adapts based on the date you enter:

- **Plan Sale** (today or future date) — tax is a forward-looking estimate. No "actual tax paid" field.
- **Record Sale** (past date) — an **Actual tax paid** field appears so you can enter what you actually remitted. Enter **0** if you paid no tax. Leave it blank or clear a previous entry to use the estimate. The breakdown keeps the estimate for comparison. The actual payment determines historical net proceeds, dashboard totals and pre-exit cash, so modeled interest savings do not reduce that payment a second time.

[Recorded tax and net proceeds (light)](../screenshots/sale-sizing-recorded-light-mobile.png) · [Dark mode](../screenshots/sale-sizing-recorded-dark-mobile.png)

#### $ Target vs. # Shares

Two ways to size a sale:

- **$ Target** — enter the net cash you want to receive *after tax*. The app works backwards to find the share count where after-tax proceeds ≥ your target. Useful when you need a specific dollar amount (e.g. to cover a tax bill or a loan balance).
- **# Shares** — enter shares directly. Gross proceeds, estimated tax, and net proceeds update as you type.

[Target net-cash sizing (light)](../screenshots/sale-target-light-mobile.png) · [Dark mode](../screenshots/sale-target-dark-mobile.png)

[Share-count estimate at the long-term holding boundary (light)](../screenshots/sale-sizing-light-mobile.png) · [Dark mode](../screenshots/sale-sizing-dark-mobile.png)

#### NIIT and household income

The sale form starts with the selected year's saved salary and cash bonuses from
the **Compensation Calculator**. Choose a federal filing status, then add spouse
income, other household income and pretax deductions, or enter projected
household MAGI before the sale directly. The estimate adds the proposed sale's
net investment gain once and applies the filing-status NIIT threshold to the
lesser of that gain and the amount above the threshold.

If filing status or pre-sale MAGI is unavailable, the form labels the result a
**Quick quote** and conservatively assumes the entire net gain is exposed to
NIIT. Realized short- and long-term losses are netted first. The tax breakdown
shows capital-gains tax and NIIT separately, including the income and threshold
used for a threshold-based estimate.

[NIIT household assumptions (light)](../screenshots/sale-niit-light-mobile.png) · [Dark mode](../screenshots/sale-niit-dark-mobile.png)

#### Lot Selection Methods

When you sell, the app needs to know which lots are consumed first. This matters because lots held longer may qualify for the lower long-term capital gains rate.

| Method | How it works | Good for |
|--------|-------------|---------|
| **Epic LIFO** (default) | Newest short-term lots first, but exhausts all long-term lots before touching any short-term lot | Minimizing short-term capital gains tax |
| **LIFO** | Newest lots first (typically highest cost basis on rising stock) | Minimizing total gains on rising stock |
| **FIFO** | Oldest lots first | Maximizing the proportion of long-term-qualified shares |
| **Manual** | You set the share count for each lot individually | Full control — pick exactly which lots to sell |

Set the default in **Settings → Stock, Tax & Loan Assumptions → Taxes → Manual Sale Lot Method**. The sale editor uses the selected order for the estimate, share count and saved breakdown. Each new ordinary sale keeps its own method when you change the default. Older records without a saved choice continue to use the account default because their original choice is unknown. To fix an older record to a specific method, edit it, choose the method and save.

For manual sales, allocate the displayed share count across the available lots. The editor excludes the sale being edited when checking availability. Changing the lots can change the share count required for a dollar target. Check the allocation total before saving. Loan repayments still follow the program’s payoff restrictions.

A manual sale records *which* lots you chose, not a frozen copy of them. Its tax always uses each lot as it stands now: its real cost basis and holding period, and only the shares left after every earlier sale. Saving is refused if the lots don't add up to the sale's share count or no longer hold enough shares. If you later record an earlier sale, or change a grant or price, so that a chosen lot no longer holds enough shares, the missing shares are taxed like shares sold before vesting. Under **Sales**, open the saved sale’s **Estimated Tax Breakdown** to see a warning with the exact number of selected shares no longer available. Those shares are included in the ordinary-income estimate; any other potentially unvested shares have a separate warning. Edit the sale and choose the lots again. The API and MCP report the unavailable shares as `manual_lot_shortfall` and `manual_lot_missing`.

[Manual allocation and a zero payment (light)](../screenshots/sale-sizing-manual-light-mobile.png) · [Dark mode](../screenshots/sale-sizing-manual-dark-mobile.png)

[Unavailable selected shares warning (light)](../screenshots/sale-sizing-manual-shortfall-light-mobile.png) · [Dark mode](../screenshots/sale-sizing-manual-shortfall-dark-mobile.png)

> **Tax note:** The IRS may require you to elect a consistent lot identification method at time of sale. Consult a tax advisor before changing this for large or tax-sensitive sales.

#### Lot Allocation Table

As soon as you enter a date and share count (or $ target), a **Lot Allocation** table appears showing:

- Each available lot (grant year + type, vest date)
- Cost basis per share
- Available shares remaining in the lot
- How many shares will be consumed from that lot
- **LT** (long-term, green) or **ST** (short-term, amber) badge

In **Manual** mode, the Allocated column becomes an editable field. The form prevents over-allocation.

#### Tax Breakdown

After saving a sale, tap the tax amount to see the full breakdown:

- Gross proceeds
- Ordinary income component (for RSU/Bonus lots where FMV at vest was recognized as income)
- Short-term and long-term capital gains per lot
- Federal income tax, federal long-term/short-term capital gains tax, net investment income tax (3.8%), state income tax, state capital gains tax
- Estimated total tax and net proceeds

Within a sale, realized losses on vested lots offset gains from the other
holding period before estimated capital-gains tax is calculated. When a loss
reduces a gain, the breakdown shows the original gain, the loss, and the
remaining gain to which the tax rate applies. The interest deduction estimate
uses the remaining taxable gains so an offset does not use up the deduction.

[Loss offset breakdown (light)](../screenshots/sales-loss-offset-light-mobile.png) · [Dark mode](../screenshots/sales-loss-offset-dark-mobile.png)

Tax rates are captured from your Settings at the time the sale is created and stored with the sale record. Changing your tax rates later does not retroactively change a saved sale's breakdown.

---

### Loan Payoff

Each loan tied to a Purchase grant can have an auto-generated payoff sale that covers the outstanding balance (principal + accrued interest through the due date) by selling just enough shares.

Use **+ Loan** to enter the grant year, principal, interest rate, due date and actual disbursement date. The loan can generate a planned repayment sale; review the saved loan before modelling a repayment.

![Entering a fictional loan in the normal Loans editor](../screenshots/loan-entry-light.png)

On the **Loans** page choose **Calculate repayment** to preview an early or past-due payoff. The date defaults to the due date for a late loan, or today for an early repayment. Change the date to match when you actually paid, then confirm the calculated sale. If the request fails, retry from the same preview; no sale is recorded until the server accepts it. Once a sale is recorded or belongs to you, use **Sales** to manage it; the payoff calculator will not overwrite it.

| Preview before confirming | Recorded repayment |
| --- | --- |
| ![Loan payoff preview using fictional data](../screenshots/loan-payoff-preview-light.png) | ![Recorded repayment shown on the Loans page](../screenshots/loan-payoff-recorded-light.png) |

#### How the gross-up works

The app finds the smallest integer share count such that after-tax proceeds from selling those shares ≥ the outstanding balance. It only considers lots from the *originating grant* (same-tranche selection), regardless of your default lot method setting.

A sale linked to a loan is treated as a repayment, so the app accepts it only when its estimated after-tax proceeds cover the remaining balance on that date. Record any earlier principal payments first; the sale estimator and confirmation screen use that reduced balance.

The payoff sale always shows a Lot Allocation table in the Sales page so you can see exactly which lots are being consumed and whether they are long-term or short-term.

#### Auto-generated payoff sales

When you create a loan with **Payoff loan via sale** checked (the default), a payoff sale is created automatically:

- **Date** — the loan's due date
- **Shares** — gross-up calculation at the share price on or just before the due date
- **Lot selection** — same-tranche (originating grant's lots only)
- **Tax rates** — locked to your Settings at creation time

If you later change tax rates or add new share prices, the stored share count will be stale. Use **Regen payoff sales** on the Loans page to recompute all future payoff sale share counts at once (this also updates the locked tax rates to your current settings). Recording a loan payment refreshes them too, since paying down the balance changes how many shares the payoff needs.

**Once you edit one, it is yours.** Change the date, share count or price on an auto-generated payoff sale and the app stops maintaining it: regenerating, recording a payment, editing the loan, or clearing **Payoff loan via sale** will leave your figures alone, and **Execute payoff** will refuse rather than overwrite them. Refinancing a loan whose repayment sale you own is refused too, rather than deleting it quietly. Such a sale is marked **Yours** on the Sales page, and **Regen payoff sales** reports how many it left alone so a run that changes nothing does not look like a run that found nothing to change. Delete the sale if you want a freshly computed one back. Editing only the notes or a tax-rate override does not count as taking it over.

**Repayment sales that pre-date this feature are all marked Yours.** The app cannot tell which of them it generated and which you attached or edited by hand — the note that would say so is encrypted — and guessing wrong would let it overwrite your own figures. So it stops maintaining all of them rather than risk one. Delete any you would rather have the app keep current, and it will compute a fresh one.

---

### Investment Interest Deduction

Toggle the deduction estimate on the **Dashboard**. In **Settings → Stock, Tax & Loan Assumptions → Taxes**, choose the investment interest method that matches the tax treatment you want to model. The default is **Accrual**. Changing the app setting changes projections. Changes to tax assumptions require a confirmation before saving. [Review changes (light)](../screenshots/tax-confirm-light.png) · [Dark mode](../screenshots/tax-confirm-dark.png)

**Background:** Investment interest is interest paid on loans used to buy investments. Under IRS Form 4952 you can elect to deduct it against *net investment income* — and you may elect to treat net capital gains as investment income for this purpose. The trade-off: gains treated as investment income lose their preferential cap-gains rate and are taxed as ordinary income instead. For large enough interest amounts, the tax saving from reducing the gain can outweigh the rate difference; this estimate helps you model that.

**How the estimate works:**

- **Accrual** estimates interest in the year it accrues. It uses booked statement interest for the year recorded and actual/365 accrual where interest has yet to be booked. Capitalization and refinancing do not add the same charges again.
- **Cash** counts interest in the year it is paid, including repayment of an Interest loan or settlement at exit.
- It offsets only gains actually **realized** that year — sales, payoff sales and the projected liquidation. Vesting is not a realized gain (under 83(b) it is no tax event at all), so nothing is deducted against it.
- It is applied first to short-term gains, then long-term, and saves the rate of the gain it offsets. Any unused amount carries forward indefinitely.
- Use **Settings → Stock, Tax & Loan Assumptions → Taxes → Customize by year** to exclude years where you took the standard deduction; interest attributed to an excluded year is left out of the app’s estimate.

**What changes on the dashboard when enabled:**

- "Total Cap Gains" relabels to **"Cap Gains (after int. ded.)"** and shows the reduced amount.
- **Cash Received** still shows net sale proceeds. The deduction appears separately in the estimate of taxes paid and in modeled cash through a hypothetical exit.
- The Income vs. Cap Gains and Estimated Tax Liability charts update to reflect lower taxable gains.
- The dashboard shows interest booked on statements alongside the estimated tax savings through the selected exit date. For past dates it shows estimated savings on recorded activity. The toggle previews the change for the same date before saving.

**What changes on the Events timeline:**

- The "Cap Gains" column header changes to **"Cap Gains (adj.)"**.
- Events where a deduction is applied show an "adj." badge with a tooltip showing the gross amount.
- Expanding a sale shows how much of the interest pool it consumed.

> This is an estimate only, and only applies in years where you itemize deductions (not the standard deduction). Consult a tax advisor before making decisions based on it. Filing Form 4952 and electing to treat capital gains as investment income means those gains lose their preferential rate — whether this is beneficial depends on your specific situation.

---

### Smart Tips

The dashboard automatically analyzes your settings and surfaces actionable tips in a carousel above the summary cards:

- **Investment interest deduction** — shown if enabling Form 4952 would save ≥ $500 going forward. Choose **Learn more** to review eligibility and settings before enabling the deduction.
- **Lot selection method** — shown if switching to a different method would save ≥ $1,000 vs. your current method. Choose **Apply** to update the setting. If saving fails, the tip stays open so you can retry.

Each tip shows estimated savings. Interest-deduction scenarios use the same projected interest and tax loans as the dashboard and payoff schedule, including interest not yet booked on a statement. Tips can be dismissed for the session.

---

### 83(b) Election

Epic requires an 83(b) election with every purchase, so a grant bought at a price (Purchase, post-tax Bonus) is always treated as one: vesting is not a tax event, the cost basis is the price paid (less any gain deferred by shares exchanged as a down payment, whose basis carries into the new grant), and the holding period starts at exercise. The grant editor offers the checkbox only for grants you received for free, where the election is a real choice:

- **With 83(b)** — the value at grant is ordinary income on the grant date; nothing is taxed at vest, that value is the cost basis, and the holding period starts at grant. No Tax loan is projected at vest.
- **Without it** — the value of each tranche is ordinary income when it vests, withheld through a Tax loan.

For sale estimates and lot ordering, the settings value of 365 selects the standard
holding period of more than one calendar year. The sale stays short-term on the
acquisition anniversary. Other settings values use the configured number of elapsed
days. See “Holding Period” in [IRS Publication 550](https://www.irs.gov/publications/p550).

---

### Understanding the dashboard

The dashboard’s **If you leave** section shows estimated cash from leaving on the selected date, from the same exit service used by the API and connector. It excludes proceeds from prior sales. If obligations exceed liquidation proceeds, it shows **additional cash needed to settle** rather than concealing the shortfall behind a zero. Historical dates show stock equity before exit taxes instead. The separate **Total Cash Through Exit** includes modeled prior sales and deduction savings; it is not a current account balance. Gross proceeds, principal, interest and tax remain in the exit breakdown. Earnings and borrowing details are expandable. **What changes if I stay one more year?** compares two canonical exit calculations, including leap-day handling, using only saved records and prices. It shows applicable prices and explicitly excludes future grants and salary; the difference is a projection, not promised compensation. Shared viewers use the same comparison service. All amounts depend on saved records, selected dates, applicable price estimates and tax/settlement settings.
