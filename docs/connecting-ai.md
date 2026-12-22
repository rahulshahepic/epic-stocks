# Connecting your own AI

[← Project overview](../README.md) · [All guides](../README.md#guides)

### Connecting Your Own AI

Epic Stocks provides recordkeeping and scenario estimates for information only. Its output is not professional financial, investment, legal, or tax advice. Epic Stocks tracks the loan records you enter or import and estimates payoff amounts. It cannot service, refinance, or repay loans.

**Setup is public:** open [`/mcp-setup`](https://epic-stocks.com/mcp-setup) before signing in, or let an assistant fetch `/mcp/setup.json` and `/llms.txt`. The guide includes credential-free ChatGPT/Claude plugin ZIPs for the **current environment**. OAuth resource/authorization-server metadata links to the guide. Installation, sign-in and scope consent still require the user; discovering a server never grants access to private data.

After connecting, ask the assistant to help with your first import. Start with one DocuSign stock purchase agreement, Stock Loan Statement, or Eureka **Data for Stock Workbook** CSV. The assistant calls `get_import_guide` to interpret it. Enable **Equity editing** to let it show a preview, then approve the preview to save the edits. Confirmation tokens for equity changes, retirement settings, and compensation deletions expire after 30 minutes. Once the account has data, ask when your shares vest, what you owe, what you might take home if you left Epic, or how different retirement dates compare.

**Staging testing:** open `https://staging.epic-stocks.com`, sign in normally, and choose **Early career**, **Established** or **Planning an exit**. This opens an isolated writable browser workspace with invented grants, loans, prices, age and retirement assumptions; existing records, birthday and saved plans in the signed-in account stay untouched. Reopening the same profile keeps edits. Settings offers confirmed resets and profile changes. Each MCP connection uses its own independent fictional fixture. All use the normal calculation services; no authentication bypass is enabled.

Create a separate assistant app named **Epic Stocks Staging Test**, using `https://staging.epic-stocks.com/mcp` with OAuth and PKCE, or download the staging ZIP from `/mcp-setup`. Select `equity:read`, `equity:write`, `comp:read`, `comp:write` for full testing. Sign in to the same staging account. MCP initialization and result metadata mark the environment for test-only use; never copy these figures into production or personal finances. Both signed-in and public staging downloads use `epic-stocks-staging-test` in the filename, plugin name and MCP server key, display **Epic Stocks Staging Test**, and target staging. Production downloads keep the production name and endpoint.

The seed control exists only on the official staging deployment (or an explicit local E2E staging run). Both the capability flag and mutation endpoint enforce this server-side; production refuses seeding even if the client crafts a request. Local screenshots can use `APP_ENV=staging E2E_LOCAL=1 PLAYWRIGHT_SPECS=e2e/staging-mcp.spec.ts ./e2e.sh`; CI runs ordinary tests in development mode and then restarts its disposable Docker app in staging mode for this flow, retaining its existing development-only test authentication.

| Staging seed | Staging MCP connection | Public setup |
|---|---|---|
| ![Seed fictional account](../screenshots/staging-seed-light-mobile.png) | ![Staging connector](../screenshots/staging-connect-ai-light-mobile.png) | ![Public MCP setup](../screenshots/mcp-public-setup-light-mobile.png) |


Contributing a fix? Connect your own account first: an AI coding agent can then reproduce the problem against your real figures and check its fix against the same account, without anyone pasting numbers into a chat.

You can let Claude, ChatGPT, Gemini, Grok, Muse, Perplexity, Mistral Le Chat or Manus read your equity data, so you can ask about vesting and tax alongside the rest of your finances. It is off until you connect it, and you can disconnect it at any time.

**The Connect your AI page** (`/connect-ai`, linked from Settings → AI Connections and the Import page) has everything needed in one place:

- the MCP server address (`https://YOUR-DOMAIN/mcp`; staging shows its own address) with a **Copy** button — Streamable HTTP with OAuth sign-in, so there is no API key or client ID to enter;
- a dropdown of supported assistants, each with its own short setup steps, plan or workspace limits, and a link to the provider's own instructions where one exists. Claude and ChatGPT also keep their no-address plugin downloads; Muse gets a setup request to paste into a chat;
- **Request another assistant** and **… would not connect** buttons, which open the problem-report form tagged `request` so the maintainer sees what people want supported. Nothing about your account is attached unless you tick *include details*.

Public documents and environment-specific ZIPs are served by `backend/scaffold/routers/mcp_setup.py`. The staging seed service is `backend/app/staging_demo.py`, exposed by `app/routers/demo.py` and rendered by `frontend/src/app/components/StagingSeedPanel.tsx`.

The guides live in `frontend/src/scaffold/components/connectAiGuides.ts`. Supporting a new assistant is one entry there plus its OAuth callback in `DEFAULT_REDIRECT_RULES` (see [AI Connections (admin)](administration.md#ai-connections-admin)).

![Connect your AI (Claude, light)](../screenshots/connect-ai-claude-light-mobile.png)

**What this does and does not do.** The assistant can read your grants, vesting timeline, prices, loans, sales and tax estimates, and your salary and retirement settings if you allow that. Connecting means your figures are sent to the company behind the assistant (Anthropic, OpenAI, Google, xAI, Meta, Perplexity, Mistral AI or Manus) when the assistant asks for them — the same as pasting them into a chat, but without the pasting.

**Connecting grants every permission.** The assistant can read your data, add, correct and remove grants, prices, loans, sales and loan payments (`equity:write`), and update salary and retirement figures (`comp:write`). The app is not the source of truth for your equity — anything wrong can be corrected or re-imported. The connect screen says so up front; tick **Read only** there if you only want the assistant to look. Equity edits are always previewed first: the assistant shows you what will change and saves only after you agree. Disconnecting revokes access.

**Letting it keep your salary and retirement numbers current.** Two things you type by hand *can* be written, if you tick that permission when you connect: your salary and bonus history, and the account balances the retirement simulator starts from. Then *"I got a raise to $205k in April"* or *"my 401(k) is at $850k now"* updates the app as you say it, instead of becoming a note to go and do it later. These are figures nothing else is computed from, and you are looking at them on the page — which is why they are the ones that are safe to write. Salary and bonus writes add to the history rather than replacing it, and repeating a request does not double a raise.

**Getting your equity in by chatting — the easiest way in.** You don't need to know what a cost basis or a vesting schedule is. Connect ChatGPT or Claude with **Equity editing** ticked, then give it whatever you have — a purchase agreement Docusign, the Eureka CSV and loan statement, screenshots, or just what you remember. The Import page and empty dashboard lead with direct Eureka import, followed by an assistant option for complex paperwork.

The assistant reads `get_import_guide` (how to read Epic's paperwork, the fields, Epic's usual schedule as a starting point, and what your account already holds), works out the edits, and calls `apply_changes` **without** a confirm token. That is a preview: every edit is checked exactly as the app would store it, nothing is saved, and it comes back with what would change and how your position moves. The assistant walks you through it in plain words, says what it guessed, and only after you say yes calls `apply_changes` again with the preview's token. The token ties the save to exactly what you were shown — if the edits or your account changed in between, it is refused and previewed again. Every edit lands together or not at all.

- **Cash bonus DocuSign.** With compensation access, the assistant checks for an existing payment and shows the gross cash amount and payment date. Ask it to save the entry to **Planning → Compensation Calculator** when those details are right.
- **One new grant is one new grant.** Nothing else in your account is touched, and nothing is removed because a document doesn't mention it.
- **Your paperwork wins.** A grant Epic's published schedule doesn't cover — this year's, a one-off award, dates moved by a leave — keeps the dates your documents give.
- **A loan statement is the current state.** The assistant updates each loan to its balance, rate and due date on the statement. Past refinance history doesn't need re-entering; a future refinance or an early payment comes from its own document.

**What it can read:****What it can read:**

| Tool | What it answers |
|------|-----------------|
| `get_dashboard` | **Today's net Epic position**: `total_stock_value` values held vested shares at `stock_valuation_price` and already purchased unvested shares at cost; `outstanding_loan_balance` accounts for early payments and settled loans; `net_equity` subtracts that balance and accrued interest not yet booked as a separate loan. Also returns share counts, income and gains to date. A missing share price makes the stock value and net equity null; `price_is_estimate` flags an assumed price. `basis` explains the counts and loan totals |
| `list_events` | The computed timeline — vesting, price changes, loan payments, payoffs, sales — filterable by date and type |
| `list_grants` | Every grant: year, type, shares, purchase price, and its vesting dates as rows |
| `list_loans` | Loans against equity, with early payments and balance outstanding. Refinanced loans stay on the list as history, marked and zero-balance, so a chain is never read as several debts |
| `list_prices` | Real share price history and the price in effect today. Your own future estimates are kept out unless asked for, and labelled when they come |
| `list_sales` | Sales recorded and planned |
| `get_investment_interest_method` | Read the saved investment interest projection method and whether the deduction estimate is enabled |
| `set_investment_interest_method` | Under `equity:write`, save `accrual` or `cash` when you ask. This changes the estimate's accounting method |
| `estimate_sale` | Models a sale without recording it — by share count, or working back from cash needed after tax |
| `get_tax_breakdown` | The full working for one sale: lots consumed, income, short- and long-term gains |
| `explain` | How this scheme works — vesting, grant types, tax, lots, the two prices. Worth asking for first; several ordinary RSU rules do not apply here |
| `get_import_guide` | How to enter equity from a purchase agreement, loan statement or Eureka file, and how to record a cash bonus from a DocuSign notice |
| `get_compensation` | Salary and bonus history (needs the compensation permission) |
| `get_retirement_params` | Saved retirement simulator settings (needs the compensation permission) |

**What it can write:**

| Tool | What it changes |
|------|-----------------|
| `add_compensation` | Adds salary-change and bonus entries to the compensation history. Adds rather than replaces, and skips an entry identical to one already stored |
| `remove_compensation` | Previews deleting compensation entries by ID. Repeat with the preview token to delete the entries after approval. |
| `set_retirement_accounts` | Previews the named 401(k)/traditional IRA, Roth, taxable brokerage and cost basis updates. Repeat with the confirmation token after approval to save the balances |
| `apply_changes` | Under `equity:write`, adds, corrects or removes any number of grants, loans, prices, sales and loan payments in one all-or-nothing step, through the same checks as the app's own forms. Without a confirm token it only previews; saving needs the token from the preview you agreed to. Corrections and removals need each row's current version |

**In Claude** — add a custom connector with the server address, or from **Connect your AI → Claude** download the Claude ZIP on your phone. In Claude, open **Customize → Plugins**, upload the file, and sign in to Epic Stocks. The ZIP contains the MCP address, not credentials; you do not type or paste an address. On the official staging site it is explicitly named Staging Test and targets staging test account data. A self-hosted fork with `DOMAIN` configured downloads a package for its own domain. Workspace policy may restrict custom plugin uploads.

**In Muse** — ask for a custom connector in a chat. A [standalone Muse setup guide](muse-connector.md) includes the same steps:

1. On **Connect your AI**, choose **Muse** and send the pre-filled setup request. It already includes the correct address for this site, so there is no URL to look up or edit:

   > Create a custom connector named Epic Stocks for the remote MCP server at https://YOUR-DOMAIN/mcp. It uses Streamable HTTP and OAuth with PKCE and dynamic client registration. Guide me through signing in to Epic Stocks and approving the connection. Then list its tools, use get_dashboard to check the connection, and save it for future chats.

2. Follow Muse's sign-in link, sign in to Epic Stocks, and review the consent screen. Requested permissions start checked. In **Equity** and **Compensation**, check or uncheck individual permissions, or use **Select all / Clear all** for a section. Keep only the read permissions if you want answers without changes.
3. Let Muse check the connection and save it for future chats. Ask “Use Epic Stocks to show what vests in the next six months.” Manage the custom connector under Muse's **Settings → Connectors**, or revoke it here in **Settings → AI Connections**.

**If registration is blocked:** Muse's callbacks (`agent.meta.ai` and `muse.ai`, `/api/hatch/oauth/callback`) are allowed by default. If any assistant reports that this server does not accept its redirect address, the refusal is already logged for the administrator under **Admin → AI Connections → Refused redirect addresses**; use **… would not connect** on Connect your AI to say which assistant it was. The server address is this site's `/mcp`; the callback is where the assistant receives the OAuth response, and is a different address. No API key or account session token is needed.

Muse's [official connector guide](https://www.meta.com/help/artificial-intelligence/1687253048996149/) documents asking in chat to create a custom connector and storing credentials securely. The prompt above supplies this server's MCP/OAuth details; Muse's exact sign-in UI can vary. This walkthrough has not yet been verified end to end in Muse. Meta does not review custom connectors.

**In Claude.** Epic’s Claude Enterprise workspace currently blocks custom connectors. Personal Claude Free accounts can add one custom connector. Under **Customize → Connectors**, use **Add custom connector** (or **Add → Custom → Web**, depending on the menu). You can also [import your documents directly](https://epic-stocks.com/import). See [Claude plan and workspace requirements](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp).

**In ChatGPT.** Epic’s ChatGPT Enterprise workspace currently blocks custom connectors. ChatGPT Free cannot add custom connectors. You can still import your Eureka CSV or Stock Loan Statement directly in Epic Stocks. OpenAI lists [plan and workspace requirements](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt).

If your workspace allows custom MCP servers, open [Plugins](https://chatgpt.com/plugins) in ChatGPT on the web. Choose **+ → Add custom MCP server** to enter the address, or download the ZIP from **Connect your AI → ChatGPT** and follow these steps.

1. Tap **+ → Upload plugin** and select the downloaded ZIP.
2. Review the package's MCP connection, sign in to Epic Stocks, choose the permissions you want and install it. The address is embedded, but no credential is; you do not copy or paste either.

**Choose permissions when connecting.** The consent screen always offers every account permission, even if the assistant asks only for read access. Requested permissions start checked. If the connector requests no permissions, only the two read permissions start checked. Other permissions are available as individual choices. Use **Select all / Clear all** above **Equity** or **Compensation**, or change each checkbox. Equity editing also needs equity read access. The connection grants exactly your selection, including after token refresh. Existing connections keep their permissions until you reconnect. Admin diagnostics belong to a separate MCP connection and never appear on the account consent screen.

| Account permissions (mobile) | Account permissions (dark, desktop) |
| --- | --- |
| ![Selectable account permissions](../screenshots/oauth-permissions-light-mobile.png) | ![Selectable account permissions in dark mode](../screenshots/oauth-permissions-dark-desktop.png) |

After a backup recovery, reconnecting may ask you to sign in to Epic Stocks and approve access again. If your browser still has the expired sign-in cookies, the connection flow clears them and returns you to the same authorization request after sign-in.

**The consent lifecycle, end to end.** Choosing **Cancel** on the consent screen sends the assistant back with `error=access_denied`: no authorization code is issued and nothing appears under Settings → AI Connections. Choosing **Connect** grants exactly the permissions left ticked — narrowing the selection really does narrow the connection, so a salary-only connection can call the compensation tools but is refused, on the spot, if it asks for your grants, and the refusal is recorded in Recent activity next to the reads that were allowed. An authorization code can be exchanged once, only by the client it was issued to and only with the PKCE verifier from the same attempt; replaying it or guessing the verifier fails. Disconnecting (below) ends access on the assistant's very next request, and reconnecting is a fresh consent and a fresh code, not a revival of the old token. An assistant can only be sent back to a redirect address it registered, and registration itself is limited to the provider allowlist an administrator controls — an unregistered address is refused on the server, in the browser, without the sign-in code ever leaving.

Both Claude and ChatGPT can render the shared MCP Apps cards. The existing portfolio cards have been verified in Claude by a user; retirement controls require a separate real-host test. Other connected assistants receive normal MCP tool results unless their inline MCP Apps support is verified. See [MCP Apps compatibility](mcp-apps.md).

The two ZIP formats differ: ChatGPT uses the portable Agent Plugins manifest and MCP config with OAuth dynamic registration; Claude uses its own plugin manifest and HTTP MCP config. Downloads are generated by `backend/scaffold/routers/plugin_downloads.py` from the existing `plugins/epic-stocks/` source. Host-side upload and OAuth still need a phone acceptance test before calling either path verified.

Then name the connector when you ask a question. Both assistants do better when told which tool to use than when left to guess.

> **Getting "registration endpoint returned 403"?** Check the Cloudflare security event for that request. A custom challenge rule can block `/oauth/register` or `/admin-oauth/register` before it reaches the app. See [OPERATIONS.md §1](../OPERATIONS.md#cloudflares-ai-bot-blocking-breaks-ai-connectors).

**Interactive MCP Apps portfolio (ChatGPT and Claude).** Ask “Show my Epic Stocks portfolio” to open an inline card with the app's current net equity, shares, loans and upcoming events. Browse grants and loan history, narrow the event dates, refresh, or ask the assistant to explain the view. Expand, sidebar and conversation-panel entrypoints are available where the host supports them. Missing prices stay unknown and projected money is labelled. The card needs only `equity:read`; existing chat edits still require separate write permissions. After deploying this version, refresh the plugin's tools in ChatGPT or register your deployed `/mcp` URL as a custom OAuth plugin. See [MCP Apps host compatibility and acceptance checks](mcp-apps.md) and [ChatGPT-specific setup](chatgpt-plugin.md) and [portable packaging](../plugins/epic-stocks/README.md).

When you use the keyboard to switch portfolio views or compare dates in the retirement card, focus stays on the action while the card loads. If the request fails, you can correct the connection or comparison option and retry from the card.

**Import inside ChatGPT or Claude.** Attach your documents in the chat and ask the assistant to enter them; it previews with `apply_changes` and saves once you agree, as above. The portfolio card shows each grant's vesting dates.

| Inline portfolio (synthetic, mobile) | Dark mode (synthetic, desktop) |
| --- | --- |
| ![ChatGPT inline portfolio](../screenshots/chatgpt-plugin-light-mobile.png) | ![ChatGPT portfolio in dark mode](../screenshots/chatgpt-plugin-dark-desktop.png) |

**One debt, counted once — as of the date you are asking about.** A recorded `disbursed_on` date keeps a loan out of outstanding principal and marks it `not_yet_drawn` until that date, including a draw later in the current year. Without a disbursement date, the loan year remains the fallback. The dashboard requests one server snapshot for its selected **As of** date. The headline, cards, grant breakdowns and active loans use the same server accounting as the connector, including drawn dates, recorded payments, consumed share lots and accrued unbooked interest. Net worth subtracts both outstanding principal and accrued interest. Date changes hide the previous totals until the new snapshot arrives; a failed request offers **Retry** instead of showing old amounts under the new date. Shared viewers use the same dated endpoint and access checks. Interest and tax charts load separately from `/api/dashboard/charts` and remain visible while the card date changes. Dated card requests use `include_charts=false` to avoid recalculating date-independent chart series. Chart data refreshes after tax settings change. Interest uses the shared daily-accrual and compounding projection. A future refinance does not replace the existing debt before it is drawn. When a loan is refinanced the old row stays on file — it is history, not money still owed. Every total the app and the connector report counts only the live link in each chain. "Live" is judged against the date of the figure, though: a refinance scheduled for 2030 has not relieved anything you owe today, so it does not shrink today's totals, and interest keeps accruing on the old loan right up to the year the refinance lands rather than vanishing from the record. A loan the schedule replaces before its own maturity shows a $0 "Refinanced" step instead of a payoff, and never gets a payoff sale alongside it. A loan also has to hang off a grant you actually hold: the app refuses one that does not, whether you type it into the Loans form or bring it in on a spreadsheet, because a loan attached to nothing is invisible to your payoff schedule while still showing up as money you owe.

**Your projections stay yours.** The future prices you enter are planning assumptions, and the app's own planner is where they belong. The connector will not hand one to an assistant as a valuation: `list_prices` reports the price in effect today and leaves projections out unless they are explicitly requested, `get_dashboard` reports today rather than the end of a timeline that may run a decade out, and future events or events using an estimated price come back marked `valuation_is_projected`. Each event also carries `price_is_estimate` to distinguish an explicit planning price from a real price carried forward. A real price remains valid after its effective date until replaced; completed events using it are not projections. `priced_to` reports the newest real price effective date, not an expiry date. Future vesting dates and share counts are facts and are reported plainly — it is the money attached to them that is an assumption.

**Canceling consent.** Choose **Cancel** on the permission screen to return to the assistant without granting access. The assistant controls the message you see on return. You can retry by starting a new connection there.

**Disconnecting.** In Settings → AI Connections, choose **Disconnect**, then **Confirm**. Access ends on the assistant's next request. Choose **Cancel** in the confirmation to keep the connection. When the last connection has been revoked, the section shows **Nothing connected yet**, as pictured below. Signing out everywhere also disconnects all assistants.

**Recent activity.** The same section keeps a log of what each assistant asked for and when — tool names and times, so you can tell whether it read your salary or only your vesting dates. It records **no figures at all**: your share counts, prices and balances are never written to it, so it cannot leak them. Entries are kept for 90 days.

| AI Connections in Settings (light) | Connect your AI — ChatGPT (dark) | Connect your AI — Muse |
|------------------------|----------------------------|----|
| ![AI Connections settings](../screenshots/settings-ai-connections-light-mobile.png) | ![ChatGPT walkthrough](../screenshots/connect-ai-chatgpt-dark-mobile.png) | ![Muse walkthrough](../screenshots/connect-ai-muse-light-mobile.png) |

With a live connection, the same section lists the assistant, what it may read or change, and when it was last used:

![AI Connections in Settings with an active connection](../screenshots/settings-ai-connections-active-light-mobile.png)

The section is hidden entirely if an administrator has switched AI connections off — instructions for something that cannot work are worse than no instructions.

---

### Public MCP discovery at Cloudflare

The public `/llms.txt` lists the main website features and the signed-in menus so assistants can guide people using the browser. The feature overview also appears on `/mcp-setup` and in `/mcp/setup.json`. Connected assistants get tool descriptions and a pointer to the website calculator through the MCP server.


`robots.txt` points to a sitemap containing the public `/mcp-setup` guide; `/llms.txt` links to the guide and setup JSON. These files advertise public instructions only. They neither disable OAuth nor grant tools access.

`ops/cloudflare_mcp_discovery.json` records the exact edit to the existing **No bots on non mcp** custom challenge rule. The exception is limited to GET/HEAD on eight exact public document/download paths on the production, www and staging hostnames. It does not change existing MCP/OAuth exclusions, managed WAF, rate limits, private API routes, Bot Fight Mode, training preferences or other hosts. Apply only after comparing the recorded previous expression/version with the live rule; preserve concurrent edits. Verify each public URL returns content rather than a challenge, while account APIs and `/mcp` still require authorization. `robots.txt` is crawler guidance, not firewall configuration.

Browser Integrity Check is a separate Cloudflare setting. A 403 with error 1010 on a discovery URL can occur even when the managed challenge excludes that URL. The same plan records the **Browser Integrity Check exception for public MCP discovery** rule. It skips only Browser Integrity Check and uses the same exact host, method and path filter. Verify discovery on staging and production with ordinary curl and Python's default `urllib.request` client. A successful `robots.txt` request alone does not exercise the other discovery routes.

OpenAI verifies domain ownership by fetching `/.well-known/openai-apps-challenge` without signing in. See [OpenAI plugin domain verification](../OPERATIONS.md#openai-plugin-domain-verification) for the Cloudflare exception and token rotation.

### Testing the staging MCP safely

The staging `/mcp` endpoint refuses every financial operation until that OAuth
connection has a synthetic account. Existing connections need no new grant or
reconnection: call `get_account_context`, `list_test_scenarios`, then
`setup_test_account` with `early`, `established`, or `exit`. These are the same
fictional profiles as the anonymous demo, persisted as a separate writable
account with its own encryption key. Responses and portfolio/retirement cards
prominently identify fictional data. Ordinary read/write scopes still apply.
No actual financial records are copied, altered or exposed by staging MCP tools.

The staging website also uses an isolated browser workspace. After signing in,
choose **Early career**, **Established**, or **Planning an exit**. Existing grants,
compensation, birthday and saved plans in the signed-in account are never read or
replaced by this setup. The login identity stays unchanged for authentication,
admin access and OAuth; financial API requests use the browser fixture and its
own encryption key. Financial pages wait for setup, and their APIs refuse access
before a fixture exists. The birthday returned by `/api/me` is the fixture's.

Reopening the same profile preserves edits across reloads and later sign-ins.
In **Settings**, choose a different profile or **Reset current fictional profile**,
then explicitly confirm **Reset fictional workspace** to discard testing edits.
Reset previews save nothing; confirmation tokens become stale after a reset.
The browser workspace and each MCP connection have independent fictional data.
Sharing and device/email notifications are disabled in fictional workspaces so
testing cannot expose shared real records or move a real device subscription.
Account deletion is also disabled there; admins retain their ordinary identity.

![Confirm a fictional workspace reset](../screenshots/staging-workspace-reset-dark-mobile.png)

Setup failures and invalid or stale reset confirmations appear in Admin errors as
`StagingSetupRefused`, with a fixed reason code and a reference attached to the
browser's problem-report trail. No stored financial values enter the diagnostic;
repeated attempts reuse an unresolved diagnostic for the same account and reason.

Repeated setup with the same scenario preserves testing edits. To discard edits
or change scenarios, call `reset_test_account` without `confirm`, obtain explicit
confirmation, and repeat with the returned token. Reset invalidates outstanding
import previews. Separate OAuth connections have separate test accounts.
Read tools and widget refreshes can run concurrently on the same owner's test
accounts. Writes, setup, reset, disconnect and cleanup require exclusive access;
conflicting operations receive a retryable busy error. PostgreSQL lock connections
use separate bounded budgets (16 reads and 2 exclusive operations per worker),
so parallel reads do not consume the exclusive-operation budget or exhaust the
financial connection pool. Capacity limits also return a retryable busy error.
Browser API requests retry up to twice when the server explicitly supplies the
one-second busy hint; version conflicts and stale confirmations are not retried.
Editing again cancels a superseded autosave and its retries, preserving the newer edit.

Provisioning and reset are available only when trusted server configuration has
`DOMAIN=staging.epic-stocks.com` and `APP_ENV` is not `production`; request headers
cannot enable them. Production financial routing and admin MCP remain unchanged.
Test users cannot log in as ordinary users and are excluded from notification
recipients and the ordinary admin user list. Disconnecting a connection or deleting
its owner removes its synthetic financial rows through the canonical deletion
service. Nightly connector cleanup also removes orphaned fixtures and fixtures
idle for 30 days; expired fixtures require setup again. The PostgreSQL race tests use the test-only `TEST_POSTGRES_URL` supplied by
the backend CI service; without it those cases skip locally. The implementation lives
in `scaffold/synthetic_accounts.py` (isolation/lifecycle),
`scaffold/web_test_accounts.py` (browser request routing), and
`app/mcp/test_account_tools.py` (shared fixture persistence and MCP tools).
Browser bindings use a null OAuth grant with one per owner enforced by a partial
unique index; the normal Alembic deployment applies this schema change.

The ordinary E2E suite runs in development mode. CI then restarts its disposable
backend with `E2E_APP_ENV=staging` and runs `staging-mcp.spec.ts`, including mobile
taps, persistence and confirmed profile changes, and uploads staging screenshots.
Local targeted runs use `E2E_LOCAL=1 APP_ENV=staging PLAYWRIGHT_SPECS=e2e/staging-mcp.spec.ts ./e2e.sh`.
The local E2E exception requires `E2E_TEST=1` and no domain. Use
`APP_ENV=development` or `APP_ENV=test` for local testing. The disposable E2E
runners set `E2E_LOCAL_STAGING=1` when testing with `APP_ENV=staging`.
This exception leaves MCP provisioning restricted to the official staging domain.

Synthetic staging MCP cards (fictional fixtures only):

![Fictional portfolio](../screenshots/mcp-synthetic-portfolio-light-mobile.png)
![Fictional retirement plan](../screenshots/mcp-synthetic-retirement-dark-mobile.png)
