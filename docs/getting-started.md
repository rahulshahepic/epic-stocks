# Getting started and importing

[← Project overview](../README.md) · [All guides](../README.md#guides)

A mobile-first web app for Epic employees to track their own equity compensation — grants, vesting schedules, stock loans, share price history, and estimated tax impact over time. Built as a PWA so it works on any device, including your phone.

> **⚠️ Unofficial — this is not an Epic site.** Epic Stocks is an independent, personal
> project. It is not built, endorsed, or supported by Epic Systems Corporation, and Epic is
> not responsible for it. The name describes whose equity it tracks, not who makes it.
>
> Every figure it shows is an estimate computed from data you entered or imported yourself.
> **Your official grant, loan, and share-price records are the ones Epic gives you — not these.**
>
> The app carries this itself, in three places, and none of them are optional:
> 1. An **"Unofficial" badge beside the name** everywhere the name appears — header, login,
>    invitation landing, unsubscribe page — so the name is never shown bare.
> 2. The **full notice** on every page reachable before signing in (login, invitation
>    landing, privacy policy), above the sign-in buttons, plus a one-line version in the
>    signed-in footer.
> 3. A **plain-language disclaimer in every user-facing email** — invitations especially,
>    since an invite is a cold message asking someone to click a link and sign in with a
>    work account, which is the shape of a phishing mail.
>
> If you fork or rename this, see [Renaming and the affiliation disclaimer](account-and-privacy.md#renaming-and-the-affiliation-disclaimer).

> **Epic campus deployment:** This app has an **Epic Mode** designed for deployment on Epic's internal campus network, which changes several behaviors (read-only historical data, Request Payoff flow, cache-invalidation webhook, Epic-specific env vars and admin controls). See **[EPIC_DEPLOYMENT.md](../EPIC_DEPLOYMENT.md)** for details.

---

## First import and retirement comparison

The welcome page puts **Try the demo**, **Import my files**, and **Sign in**
before the campus artwork. After reading Eureka files, import opens a review
with the share count, statement date and any outdated or missing evidence.
**Review and save** previews the selected changes before confirmation.
**Replace files** opens the file picker, **What the files could verify** shows
the evidence checks, and **Review individual records** changes the selection.
[Mobile import review](../screenshots/import-review-light-mobile.png).

The trial shows **Stock value before loans and taxes**. The saved dashboard
also shows **Estimated cash if you left today**, with the applicable price date
and whether the price is tentative. The trial reports an unavailable loan
balance when a statement is missing. An announced price entered in preview takes effect January 1 and carries through signup. Update an announced price from Prices,
or from the dashboard if the applicable price needs attention.

Retirement opens on the result once a run completes. **Compare one year later**
uses the same market paths and keeps spending and account assumptions steady.
The comparison summarizes the change in shortfall risk and shows stock exit
cash, starting assets and purchase odds. Automatic exit cash is projected for
each date, and saved inputs stay in place.
[Mobile date comparison](../screenshots/retirement-date-comparison-light-mobile.png).

For an automatic Epic exit, **Compare with hypothetical Epic appreciation**
can compare a different retirement date and annual growth assumption against
the completed plan on the same market paths. The modeled valuations take
effect January 1, compound from the latest applicable confirmed valuation by
calendar year, and reprice scheduled payoff sales. The comparison leaves
saved prices and the retirement plan in place.
[Mobile appreciation comparison](../screenshots/retirement-appreciation-light-mobile.png).

## For Users

### Getting Started

**No files handy? Open `/demo` from the sign-in page.** Pick a fictional employee with 3, 10 or 20 years of grants. Explore the dated dashboard and exit breakdown, stock events, a sale quote and a retirement scenario without signing in or uploading anything. All prices and compensation are invented. The overview uses the account calculation services; retirement uses the same simulator with 2,000 deterministic paths in a browser worker. Profile, date and spending changes stay in memory; **Reset demo** restores the defaults. A sale is a quote only and does not change the retirement scenario. **Use my own files** opens the separate Eureka import flow; demo records never become a signup draft or account rows.

The demo starts on a fixed fictional date (November 24, 2026) and supports exploration through 2042. Profile assumptions disclose cash-funded older purchases, Wisconsin tax defaults and estimated future prices. It does not represent actual Epic compensation or personal retirement advice. No feature flags, demo accounts, credentials or production test-login switch are needed; the same anonymous workflow is available in staging.

| Fictional overview | Sale quote | Retirement |
|---|---|---|
| ![Demo overview](../screenshots/demo-overview-light-mobile.png) | ![Demo sale](../screenshots/demo-sale-light-mobile.png) | ![Demo retirement](../screenshots/demo-retirement-light-mobile.png) |


The empty dashboard recommends **Import from Eureka**; expand **Other ways to start** for an assistant, a first offer, manual entry or workbook restore. Accounts without a price show share counts and a single **Add a price** step; empty financial charts and exit placeholders stay hidden. Annual summaries appear once the account has stock events from a completed year.

Not ready to create an account? Go to **/try** and upload your **Data for Stock Workbook** and **Stock Loan Statement** straight from Eureka — no sign-in, no email. Without a loan statement, the preview labels its headline **Stock value (loans not included)** and keeps the loan balance unknown. The headline also warns that sold shares cannot be subtracted from these files.

What you get is the app itself, running on your numbers in that browser tab:

- a **Dashboard** tab — stock equity (or stock value when loans are unknown), vested shares, share price, value, cost basis, income, capital gains, loan balance, estimated tax, next event, and the shares / income-and-gains / share-price charts;
- an **Events** tab — the full computed timeline, with everything after your as-of date dimmed as projection;
- an **as-of date control** (with Today and Last event shortcuts) that moves the whole position to any date you pick.

Tax figures use the same default rates a new account starts with, read straight off the model, so nothing shifts underneath you when you sign up. Nothing is written anywhere — refreshing clears it. If you like what you see, one button carries the computed data into sign-up, so you don't re-upload; it lands in your new account already imported.

First-use checks: [partial preview](../screenshots/first-use-trial-light-mobile.png), [empty account](../screenshots/first-use-empty-light-mobile.png), [unpriced account](../screenshots/first-use-sparse-light-mobile.png).

The preview then says what an account adds that a one-off read cannot: notifications before each vest and payoff, the retirement simulator, the total-comp calculator, your own tax rates, sales history — and [connecting ChatGPT or Claude](connecting-ai.md#connecting-your-own-ai) to the numbers you are looking at. The sign-in page lists the same things, so the choice between previewing and signing up is answerable before you do either.

| Upload | Preview dashboard | Preview events |
|--------|-------------------|----------------|
| ![Try it](../screenshots/try-light-mobile.png) | ![Preview dashboard](../screenshots/try-preview-light-mobile.png) | ![Preview events](../screenshots/try-preview-events-light-mobile.png) |

1. **Sign in** — click the sign-in button for your organization's identity provider (Google, Azure AD, or whatever your admin has configured). Your data is tied to that account; you can export everything at any time. Signing out is final on that device: the server ends that session itself, so a background refresh already under way in any tab of the browser cannot sign you back in afterwards. Your sessions on other devices stay signed in unless you choose "sign out everywhere". (Sessions started before this protection existed join it at their first refresh after the update; signing one out before that first refresh clears the browser, as it always did.)

   | Light | Dark |
   |-------|------|
   | ![Login](../screenshots/login-light-mobile.png) | ![Login Dark](../screenshots/login-dark-mobile.png) |

   The welcome garden has separate phone and desktop compositions, each with resolution-aware WebP sizes. [Desktop preview](../screenshots/login-light-desktop.png).
   The app mark beside the name on this page and in the signed-in header uses the same artwork as the favicon.

2. **Enter your data** — with no grants yet, the dashboard shows **Get your stock in** with every way in on one screen, easiest first:
   - **Let your AI assistant do it** — connect Claude, ChatGPT, Gemini or another assistant on the **Connect your AI** page (Settings → AI Connections → **Connect an assistant**, with Equity editing ticked), then hand it your purchase agreement, loan statement, Eureka files or screenshots. It shows you exactly what it will add or change, in plain words, and saves only when you say yes. See [Connecting Your Own AI](connecting-ai.md#connecting-your-own-ai).
   - **Import from Eureka** — upload **Data for Stock Workbook** and your latest **Stock Loan Statement** as they download. The app lists every change the files imply on one screen; untick anything you don't want, **Check**, then **Save**. See [Importing from Eureka](#importing-from-eureka).
   - **Enter it yourself** — add each grant on the **Grants** page. Give the first vesting date and number of yearly parts and the app splits the shares the way Epic's agreements do: each part rounded down, the rest on the last date.
   - **Restore a workbook** — upload a `Vesting.xlsx` exported from this app on the Import page.
     For manually entered payments and payoff sales, use a **Loan #** matching exactly one loan in the workbook, or in your account if you omit the Loans sheet. Exports use **Loans Row** when a number is blank or shared. Keep the original Loans sheet in the same order with those rows. Leave both fields blank for an ordinary sale. Remove the example payment if you remove its loan from the template.
     Before replacing just payments or sales, give the loans they currently reference unique numbers. A partial backup uses those numbers to reconnect the records. If a match is missing or ambiguous, the import or restore leaves your records unchanged. Correct the workbook or restore the matching loans first, then retry. For an older backup without loan numbers, use the original account with its unchanged loans or a full backup containing both loans and transactions.

   **First stock offer?** Start with a single proposed grant; a full history is not required. The empty dashboard links to total compensation. Expand the term explanations on Grants, Dashboard or Comp Calc for vesting, basis, loans, tax estimates and price uncertainty. These are explanations of the model; the grant agreement and official records govern the actual offer.

   **Vesting is a list of dates.** Each grant's schedule is stored as its own rows — one date and share count per vesting. Epic's usual schedule is only where a new grant starts: edit a grant and move any date (a leave of absence), change any split, or add and remove dates. Nothing recomputes them afterwards, and re-importing your Eureka files leaves a moved schedule alone.

   | Get started | Vesting dates |
   |-------------|---------------|
   | ![Get started](../screenshots/get-started-light-mobile.png) | ![Vesting editor](../screenshots/vesting-editor-light-mobile.png) |

3. **Add share prices** — go to **Prices** and enter the annual share price (Epic announces this each March). Without an applicable price, share counts still appear, but valuations show **Price not entered** with a link to Prices. Retirement inputs continue saving; the automatic Epic exit is temporarily $0 until you add a price for the retirement date. Other exit projection failures pause simulation, while spending and other inputs still save. Use **+ Estimate** to project future prices at an annual % growth rate — useful for modeling expected increases before they're officially announced. Estimates appear in italics with an "est." badge and are automatically removed when the real price for that date is added.

   | Missing price on the dashboard | Retirement inputs still save |
   | --- | --- |
   | ![Missing dashboard price](../screenshots/missing-price-dashboard-light-mobile.png) | ![Retirement without a price](../screenshots/missing-price-retirement-light-mobile.png) |

4. **View the Dashboard** — once you have grants, the dashboard shows your full financial picture. See [The Dashboard](equity.md#the-dashboard) below.

5. **Explore the Events timeline** — the **Events** page shows the full computed timeline: every vesting tranche, exercise date, loan payoff, and recorded sale, with income, capital gains, and running totals for each event. Use **Today** or **Go to date** to jump to the first visible event on or after that date (or the last event if none follow).

   ![Events Timeline](../screenshots/events-light-mobile.png)

6. **Plan or record a sale** — go to **Sales → + Sale**. See [Sales](equity.md#sales) below.

7. **Set up notifications** — go to **Settings → Notifications**. Enable push (browser) or email, then choose how far in advance to be notified: day-of, 3 days before, or 1 week before your events. Tap **Send test** to confirm push is working.

8. **Share your data** — invite a financial advisor or family member by email from **Settings → Sharing**. They see your data read-only; you can revoke access at any time.

9. **Compare to a salary offer** — choose **Planning → Compensation Calculator** or **See total compensation** under **Earnings and borrowing costs** on Dashboard to translate your stock-loan program into a single comparable comp number. See [Total Comp Calculator](retirement-and-compensation.md#total-comp-calculator) below.

10. **Stress-test retirement** — go to **Retirement** to run a 100,000-path simulation of your retirement using your Epic exit value plus other assets. Each path samples real months of 1928–2023 U.S. stock + bond history (block bootstrap) so crash shapes and recoveries are realistic. See [Retirement Simulator](retirement-and-compensation.md#retirement-simulator) below.

11. **Export your data** — go to **Import/Export → Download Vesting.xlsx** for a full export at any time.

**Find a setting.** On a phone, open **Settings**, tap a category, and use **Back to Settings** to return. On desktop the category list stays beside the open section. **Stock, Tax & Loan Assumptions** has separate pages for taxes, loans, and stock down payment when available.

| Settings on a phone | Settings on desktop |
| --- | --- |
| ![Settings categories on a phone](../screenshots/settings-light-mobile.png) | ![Loan assumptions with the desktop Settings sidebar](../screenshots/settings-loans-light-desktop.png) |

---

### Importing from Eureka

![Import / Export](../screenshots/import-export-mobile.png)

Start with **Data for Stock Workbook** from Eureka. Add the latest **Stock Loan Statement** if you have loans; no loans means no statement is needed. Either file can be previewed alone, but a missing statement does not prove a zero loan balance.

| Document | What is read from it |
|----------|----------------------|
| **Data for Stock Workbook** (.csv, or the same sheet saved as .xlsx) | Shares granted and sold per grant, cost basis, 83(b) shares |
| **Stock Loan Statement** (.pdf) — the latest one | Every loan: number, name, principal balance, interest rate, due date |

Then go to **Import/Export → Import from Eureka** and upload either or both, exactly as they downloaded. There is no need to open or edit them first.

**Your figures come from the files; dates start from Epic's schedule.** Vest dates, vesting periods and exercise dates for a grant start from the schedule a content admin maintains — see [For Content Admins](administration.md#for-content-admins). Change any of them afterwards on the Grants page; a re-import leaves a moved schedule alone.

**Review the import checks.** The import leads with separate evidence for grant/share rows, statement principal, vested holdings and accrued interest. A missing printed total is **Not available**, never a match. A statement over 90 days old is **Stale**. Vested holdings depend on schedules and sales; statement interest-to-date is not assumed to be outstanding accrued interest. Loans absent from a new statement are offered for removal **unchecked**, so you must deliberately select them after confirming payoff or refinance.

**The files check each other.** Before anything is shown, the app verifies the statement adds up to its own printed subtotals and total, that the loans it attributes to each grant reproduce that grant's loan balance and annual interest in the CSV, and that share counts and rates agree with what is on record.

**The two files disagreeing about loans is normal.** Epic regenerates the loan statement on demand but refreshes the stock workbook on its own slower cycle, so a payoff or a refinance lands on the statement while the workbook still carries the old balance. That is why the loan-balance and annual-interest checks (`C3`, `C4`) are warnings, not errors, and why their message says which cause to check first. Only the statement failing to add up to its *own* printed totals blocks an import — that means a row was misread, and nothing downstream can be trusted.

**Shares Epic reports as sold are reconciled before they are called sales.** Epic's CSV puts shares handed back to cover a later purchase's down payment in the same `Shares Sold` column as shares actually sold, and never says which is which. The arithmetic does: the gap between a grant's cost basis and its purchase loan is the down payment, and one paid in stock is a whole number of shares at that year's price — the policy minimum rounded up to the next whole share. When those add up to exactly the shares reported gone, they are recorded as share exchanges at exercise (not taxable disposals, no sales created) and the import says which grants they paid for. A larger-than-minimum down payment, or a loan that has been paid down since, reads as unexplained shares rather than being quietly reclassified.

**Shares that left a grant.** An unexplained share count can be down-payment exchanges, sales, or both, and the files never give a sale's date or price. The import lists those shares and asks: fill in the date and price of each real sale and it is added with the rest; leave it blank and nothing is saved for it. Sales are matched one-for-one on date, quantity and price, so re-importing the same files adds none.

**A loan statement is the current state of your loans.** Each loan on the statement updates the matching one in the app (by loan number) to its balance, rate and due date. A loan the app has under that grant that the statement no longer lists — paid off, or an earlier link of a refinance — is listed for removal on its own line, so you can untick it.

#### When it does not add up

The app never calls a language model and never sends your figures anywhere. Instead it hands you a prompt to paste into whichever assistant you already use — ChatGPT, Claude, whatever — containing the draft so far, exactly which figures failed to reconcile, the format to reply in, and the company schedule the assistant must not change. Attach your CSV and PDF to that chat, paste the reply back into the app, and it is checked exactly the same way. Repeat until it comes back clean.

Your figures go to whichever assistant you choose, by your own hand and on your own account. The app is not in that loop.

The reply can come back three ways: pasted into the box, uploaded as a `.json` file, or as a filled copy of the app's own `Vesting.xlsx` workbook.

The pasted reply, checked the same way as the files and ready to save:

![Import repair](../screenshots/import-repair-light-mobile.png)

#### Saving

The import lists every change on one screen — grants and loans to add, figures to update, loans to remove — each with a tick box. Untick anything you don't want and press **Check**: the changes run exactly as they would be saved, nothing is written, and you see your stock value, loans and net equity before and after. **Save** then writes them together, or none of them if anything is refused. Grants the files don't mention are never touched.

| Changes to check | Checked, ready to save |
|------------------|------------------------|
| ![Import changes](../screenshots/import-changes-light-mobile.png) | ![Import checked](../screenshots/import-changes-checked-light-mobile.png) |

- **A misread statement blocks.** A statement that does not match its own totals stops the import — something was misread. Differences between the two files and unusual loan rates are shown but do not block, because Epic's paperwork can disagree with itself.
- **A refused save writes nothing, and the retry starts from a fresh check.** If the save is refused — because the account changed after you checked, or the write itself failed — none of the proposed changes are written — your existing rows stay exactly as they were — and the import returns to the review with its error showing. Check again and save; the fresh check is what makes the retry safe to repeat, and nothing is ever written twice.

![Import confirmation refused, ready to check again](../screenshots/import-retry-light-mobile.png)
- **There is no automatic check on share counts.** The CSV's `Shares Granted` is the only source for them, so you are the check: read the list before saving.

#### Saving your trial preview

Trying the app with your own files needs no account. Your files are sent to the server to compute the preview, and that analysis is transient: nothing is written to an account, and the server keeps nothing from it. The computed preview itself is held only on this device. When you choose **Save & sign up**, the preview waits on this device — in this tab, for up to 30 minutes — while you sign in, and signing in saves it to your account. Only records that are new are added; anything your account already has is left exactly as it is.

![Sign in while your preview waits](../screenshots/sign-in-preview-waiting-light-mobile.png)

If that automatic save fails — a dropped connection, a preview that needs review — the preview is not lost and it is not silently replayed later. It stays on this device, kept for the account that tried to save it, and your dashboard offers the choice explicitly: **Retry saving my preview**, or **Discard the preview**. Signing in as a different account on the same tab never triggers someone else's preview, importing your files yourself replaces it, and signing out discards it.

![Preview recovery on the dashboard](../screenshots/dashboard-preview-recovery-light-mobile.png)

When the sign-in save succeeds, the dashboard says so once — **Your import is saved.** — and the records are in your account:

![The saved outcome on the dashboard](../screenshots/dashboard-preview-saved-light-mobile.png)

The computed preview never leaves this device until you sign in and save it. Closing the tab, or letting 30 minutes pass, removes it — the account binding and failure record go with it; choose your files again to make a fresh one.

---

### Exporting Your Data

Go to **Import/Export → Download Vesting.xlsx** to export all your grants, prices, loans, and sales at any time. The same file can be re-imported to restore or transfer your data.

The **Import** page also keeps the last 3 backup snapshots from previous imports — you can restore any of them if an import goes wrong. They are listed under **Import backups** on the same page, each with the date it was saved and what it holds (a backup holds the sheets the import that made it replaced). **Restore** asks first: **Cancel** leaves your data exactly as it is, **Confirm restore** replaces the groups the backup holds with what it holds (a group it holds empty comes back empty), leaves the groups it does not hold as they are, and reports what was restored. One exception follows the loans: a backup that holds Loans also restores the loan payments, sales and interest checkpoints that belong to them — your current payments, sales and checkpoints are replaced and cleared even when the backup holds none of those records, which is exactly what an older Loans-only backup does. If a restore cannot be completed — for example a backup whose loans can no longer be verified — the page shows why and the backup stays listed so you can try again.

![Import backups on the Import page](../screenshots/import-backups-light-mobile.png)

The confirmation lists every group in the backup before you decide: what will be replaced, what will be cleared because the backup holds none of it, and what is not in the backup and stays as it is. Restoring cannot be undone, and it does not save a backup of what you have now.

![Restore confirmation listing exactly what will change](../screenshots/import-backups-confirm-light-mobile.png)

![The restored result, announced on the page](../screenshots/import-backups-restored-light-mobile.png)

If an Excel import itself fails, the page keeps the file you picked and offers **Retry import**. Retry is for a transient failure — the same file, run again once the problem behind it (a busy moment, a dropped connection) has passed. If the file itself is at fault — one bad price date is enough — fix the workbook and pick the corrected file instead; retrying the unchanged file will fail the same way. The same applies to a failed export: the **Export to Excel** button simply runs it again.

### Reporting a Problem

**Report a problem** sits in the footer of every page once you are signed in, and on every page you can reach without an account — login, invitation landing, and both stages of `/try` (the upload screen and the preview dashboard it computes). Someone who cannot get past sign-in, or who is looking at numbers the preview got wrong, is exactly the person who most needs to be able to say so. The app also offers it at the moment something fails:

- **A red error toast** carries a **Report** button.
- **A crash** shows a recovery screen with **Reload** and **Report this**, instead of a blank page.
- **An import that comes back with errors** offers **Report this import problem**. If Epic Stocks cannot verify the totals in your document, that message also explains how to ask a coding agent to compare your document with the importer and suggest a fix through GitHub using a fictional example.

Use a [public GitHub issue](https://github.com/rahulshahepic/epic-stocks/issues/new/choose) for general bugs and feature requests so you can follow progress. Keep financial figures, Epic share prices, documents and unredacted screenshots out of GitHub.

Choose **Send a private report** for account-specific problems or to report without GitHub. It starts anonymous and includes your description, page, build and server reference if available. Import reports include safe rule codes. You can add a reply email.

**Include account and diagnostic details** shares your signed-in account, browser, recent actions and available inputs and financial details from the affected workflow. Use **Show what gets sent** to review them. **Attach the original import files** is a separate choice. Select it to see the originals still available from the failure, then remove any files you want to keep private. Both choices start off. The administrator and their authorized AI assistants can access shared material for up to 30 days.

| Light | Dark |
|-------|------|
| ![Report a problem](../screenshots/report-light-mobile.png) | ![Report a problem Dark](../screenshots/report-dark-mobile.png) |

![Selecting original import files for a private report](../screenshots/report-import-files-mobile.png)

![Reporting an import blocker from the preview](../screenshots/try-import-blocker-light-mobile.png)

---

### Rollout follow-up and first-use fixes

An empty stock account can save retirement inputs with a $0 automatic Epic
exit; importing stock later supplies the projection. Existing holdings whose
projection fails still require a retry or explicit manual exit amount.
The anonymous demo has its own retirement date (initially January 1, 2032),
separate from its stock overview date. Its chart legend identifies the three
percentile paths; cleared/out-of-range dates keep the last valid selection.
The landing-page hero links directly to the demo.
Annual-summary opt-in requires an enabled email or push channel. An existing
opt-in is retained when all channels are off, with a visible delivery-paused
explanation. Ordinary production Disconnect and account deletion use no
synthetic lock slot; staging and historical fixture cleanup retain isolation.

The [first-use pilot](first-use-pilot.md) includes a strict de-identified
observation schema and `ops/score_first_use_pilot.py` aggregate scorer. It counts
first attempts, retries, coaching, verified accuracy, stage completion and
blockers separately. The [readiness register](employee-rollout-readiness.md)
lists the live operational and human evidence still required before rollout.

| Empty-account retirement | Summary awaiting a channel |
|---|---|
| ![Retirement inputs without stock](../screenshots/retirement-empty-light-mobile.png) | ![Summary delivery eligibility](../screenshots/summary-no-channel-dark-mobile.png) |

First imports return directly to a refreshed dashboard after saving. Import checks
separate **Needs you** from collapsed **FYI** notes, and repeat imports collapse
checks when nothing needs saving. Generated loan repayment sales are labelled as
app plans, with a link to repayment settings. The exit headline shows liquidation
proceeds less loans, accrued interest, projected obligations and estimated tax;
the separate total includes earlier activity and modeled deduction savings.
Deduction suggestions link to eligibility information before a setting is changed.
Empty-account MCP dashboards return `account_empty`, a null price and an import
next step; the public setup guide leads with per-assistant instructions and keeps
protocol details under a disclosure. Displayed record dates use month names;
the event timeline initially jumps to today while retaining its history.

Import walkthrough screenshots: [review](../screenshots/import-review-light-mobile.png),
[saved dashboard](../screenshots/import-saved-light-mobile.png), and
[dark dashboard](../screenshots/import-saved-dark-mobile.png).

### A position you can act on

Choose or drop your stock workbook and optional loan statement together, in
either order. The importer names the files it received and groups the proposed
additions, corrections and removals under **What changed**. Checking the changes
shows the before-and-after position; saving remains an explicit confirmation.
**Where do I find these?** describes the document titles to search for in Eureka.
Eureka menus vary; this is a document finder guide, not a verified screenshot of
Epic's current internal interface. The remaining verified navigation and image
evidence is tracked in #664 and #714.

After import, **In plain words** describes held shares, recorded loans and the
estimated cash from leaving. It uses the dashboard and exit services, including
partial-data and tentative-price notices. The same `summary_sentences` and
amount-free `starter_questions` are returned by MCP `get_dashboard`; they never
require compensation permission or expose retirement settings through equity
reads. Copyable starter questions also appear on Connect your AI. Secondary
dashboard charts and cumulative exit details expand on request. The garden path
and campus artwork remain part of the dashboard.

The yearly **Record announced price** flow is available on Prices and inline on
the dashboard outside company-managed Epic mode. Dashboard **Add a price** prompts
open and focus that editor in place. It checks a blank, user-entered price against
the current position before an explicit save, confirms the record
applicable from January 1, and preserves a known actual announcement date. Its
before/after comparison holds the account records constant; it is not presented
as a year's investment return. Existing notification preferences control annual
price reminders, including accounts without future estimates. A reminder says
the announcement is expected, never that Epic has announced a price. The new
nullable `users.price_reminder_year` marker is written only after delivery;
normal Alembic deployment applies the migration.

Retirement chooses a suggested date at least five years away (or age 55 if later)
only when no date was saved. Saved dates and manual exit values remain choices.
A funded plan with a birthday runs its first simulation in a worker and opens
on results; **Edit plan assumptions** returns to the inputs. Empty portfolios
invite stock or savings entry. The basic spending summary describes the same
effective capped floor the simulator uses, without changing the saved floor.

A trial preview waiting for signup gets a focused sign-in screen and a back link
to its tab-local preview. After sign-in, addition-only carryover reports saved,
already-matching, review-needed or failed status. Existing rows are preserved;
corrections require the normal reviewed import. Preview carryover expires after
30 minutes. Choosing Connect AI, Import, Retirement or Comp before sign-in returns
to that page. Dashboard, Planning and Settings are the three primary tabs on phones
and desktop.
**Planning** includes Planned Expenses, Retirement, and the Compensation Calculator. In Retirement, edit assumptions by section and run the simulation from the summary while you work. **More** contains Stock Records and the Admin tools available to your account. Filter or sort Grants, Loans, and Sales from each list. Open a grant’s vesting summary to see the individual dates and share counts. The stock-record tabs scroll horizontally on small screens.
Stock Records includes Events, Grants, Sales, Loans, Prices and Import / Export. The Dashboard also links directly to the holdings,
price, loan or upcoming event behind a figure. Connect an assistant from **Settings → AI Connections** or from the Import page. Successful record
edits show a result with links to the updated position and retirement.

[Saved-record result (light)](../screenshots/sale-outcome-light-mobile.png) · [Dark mode](../screenshots/sale-outcome-dark-mobile.png)

Release walkthroughs: [More navigation](../screenshots/navigation-more-light-mobile.png),
[position](../screenshots/magic-position-light-mobile.png),
[retirement results](../screenshots/magic-retirement-dark-mobile.png),
[announced price](../screenshots/magic-price-light-mobile.png), and
[focused signup](../screenshots/magic-signup-light-mobile.png).
