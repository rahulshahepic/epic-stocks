# Account, notifications, sharing and privacy

[← Project overview](../README.md) · [All guides](../README.md#guides)

### Notifications

| Saved notification preferences | Test push delivery failure |
|---|---|
| ![Reminder timing, annual summary, and notice preferences](../screenshots/notification-preferences-light-mobile.png) | ![A test notification could not be delivered](../screenshots/push-test-failed-light-mobile.png) |

Go to **Settings → Notifications** to configure.

- **Push** — **per device, always.** A browser can only create a push subscription for itself, and only after you allow notifications on that device, so the toggle in Settings shows the state of *the device you are looking at* — never your account. Devices you have already enabled appear underneath as "also on N other devices". Tap **Send test** to check delivery without waiting for a real event. If delivery fails, you can retry from the same control. To stop push on this device, tap **Disable**. The app keeps it off across reloads even if your browser still allows notifications.

  Settings tells you which of five situations this device is in: on, off (tap **Enable**), blocked (you declined before — only your device settings can undo that), not available, or, on an iPhone or iPad, *add the app to your home screen first* — iOS only allows notifications for an installed app, never for a tab in Safari.

  If you have enabled push anywhere before, a new device offers a **Turn on notifications for this device?** banner. "Don't ask again" stops the offer everywhere without unsubscribing any device that already works.
- **Email** — enable the toggle to receive notification emails. All notification emails include an unsubscribe link in the footer, and the `List-Unsubscribe` header that puts an Unsubscribe button in Gmail and Outlook next to the sender.
- **System-wide notices** — included by default when email notifications are on. Under **Settings → Notifications**, uncheck **System-wide notices** to keep other notification emails. The link in each notice offers both choices.

**Advance timing** — choose when to be notified: day-of (default), 3 days before, or 1 week before. This applies to both push and email. Advance event reminders omit “today”. The annual stock summary uses your enabled channels. If you disable every channel, the app saves your annual summary choice and pauses delivery until you turn one back on.

**Which events trigger a notification:**

| Event | Notified? |
|-------|-----------|
| Vesting | Yes |
| Exercise | Yes |
| Loan Payoff | Yes |
| Planned sale (loan payoff) | Yes |
| Share price update (applicable date) | No |
| Tentative price still unconfirmed after its expected announcement date | Yes, once — asks you to enter the announced price |
| Down payment exchange | No |

**What the notification contains:** Only event counts and types — no dollar amounts, share counts, or any financial data. Example: *"You have 2 events today: 1 Loan Repayment, 1 Vesting."* Tapping the notification opens the relevant page.

---

### Signing Out

**Sign Out** (Settings → Account) clears the session on this device only — other browsers or devices stay signed in.

**Sign Out Everywhere** (Settings → Account) revokes every active session for your account in one action. Use this if you've signed in on a device you no longer have access to, or if you want to force every browser to re-authenticate. After confirming, every existing session token is invalidated immediately and you'll be sent to the login page. Any AI connection (below) is cut loose at the same time — a connector is a signed-in thing, and losing a phone should disconnect the assistant along with the browsers.

If revocation fails, you remain signed in and can retry. Do not assume other devices have been signed out until the server confirms the request.

Resetting data or deleting the account also requires confirmation. A rejected request leaves the account intact and displays a retryable error.

![Account deletion confirmation after a fictional service failure](../screenshots/account-delete-retry-light.png)

Sessions otherwise last 30 days, with a sliding refresh — the app silently extends your session each time you open it, so an installed PWA stays signed in indefinitely as long as you keep using it.

---

### Sharing Your Data

| Sharing settings | Invite landing |
|-----------------|----------------|
| ![Sharing Settings](../screenshots/settings-sharing-light-mobile.png) | ![Invite Landing](../screenshots/invite-landing-light-mobile.png) |

Invite someone (a financial advisor, accountant, or family member) to view your data read-only from **Settings → Sharing**.

The recipient can open the emailed link or enter the invitation code in **Settings → Sharing**. A verified sign-in with the invited email gives immediate access, including on a first visit.

When the recipient accepts directly, the app attempts to notify the sender by email and on the sender’s registered push devices. A failed email leaves the push attempt and the saved invitation acceptance intact.

If the address differs or we cannot verify a match, the recipient can select **Request access** to show the sender their account email. Canceling leaves the invitation unused. A request alone grants no access.

In **Settings → Sharing**, compare the requesting account with the address you invited. Check with the recipient if you are unsure. **Approve access** lets that account view and export your data. **Deny access** cancels the invitation. If the request expires, deny it and send a new invitation.

| Recipient confirms the account | Sender reviews the request |
|---|---|
| ![Request access from a different account](../screenshots/invite-landing-request-light-mobile.png) | ![Approve or deny the requesting account](../screenshots/invite-landing-decision-light-mobile.png) |

**What a viewer can see:** Dashboard, Events, Grants, Loans, Prices, and Sales — all read-only. They can also download your data as Excel.

**What a viewer cannot do:** Create or modify any data, see your Smart Tips, or use What If scenarios (enforced on the backend).

Open the **account switcher** in the header and choose the sender to see their records. The read-only banner identifies the account you are viewing. Choose **Back to my data** to return to your own records.

In **Settings → Sharing**, select **revoke** next to an invitation you sent to end the recipient’s access. If they open the old link, they’ll see that the invitation was revoked.

![A previously accepted invitation after the sender revoked access](../screenshots/invite-revoked-light-mobile.png)

In **Settings → Sharing → Data shared with me**, use **notify** to choose whether to receive event notifications for that account. Use **remove** to end your access. The sender can grant access again with a new invitation.

| Received shares | Shared records |
|---|---|
| ![Notifications and removal controls for a received share](../screenshots/received-sharing-light-mobile.png) | ![Read-only grants for a shared account](../screenshots/readonly-sharing-light-mobile.png) |

[Invitation landing in dark mode](../screenshots/invite-landing-dark-mobile.png). Both the inviter and the viewer can revoke access at any time. If a pending invitation expires after seven days, use **Resend** in **Settings → Sharing**. The latest email contains a fresh link, and the existing invitation code works again. All invitation emails include an unsubscribe link. Recipients can opt out of invitation emails without an account.

---

### Privacy & Data Security

This application stores sensitive financial data. Read **[PRIVACY.md](../PRIVACY.md)** before deploying for others.

- **BFF auth / XSS protection** — the JWT is stored in an `HttpOnly; Secure; SameSite=Lax` session cookie, not in `localStorage` or a JS variable. JavaScript cannot read it, so a successful XSS attack cannot exfiltrate the credential and replay it from an external origin.
- **Data isolation** — every API query filters by authenticated user ID. Users cannot see each other's data.
- **Encryption at rest** — all sensitive user data is encrypted per-user with AES-256-GCM: grants, loans, prices, sale prices, sale notes, sale household-income estimates used for NIIT, actual tax paid, loan payment amounts, loan payment notes, tax rates, date of birth, retirement scenario parameters, and import backup snapshots. Two-level key hierarchy: `KEY_ENCRYPTION_KEY` (env var, set once) wraps an operational master key stored encrypted in the database. The master key and private support keys use versioned AES-GCM wrapping with a fresh salt and scrypt for each key. Each user gets a unique key wrapped by the master key. The master key can be rotated live from the admin panel; all replicas pick it up automatically within seconds.
- **Open source** — users can audit the code, self-host, or fork.
- **Data portability** — users can export their financial records to Excel at any time; account preferences are not a complete part of this export.

If you run an instance for others: use HTTPS, set `KEY_ENCRYPTION_KEY`, and keep your secrets safe. See **[OPERATIONS.md](../OPERATIONS.md)** for the full security and ops checklist, including the active Railway/Cloudflare security configuration and separate legacy VPS self-hosting guidance.

#### Renaming and the affiliation disclaimer

The name and the disclaimer are app-level copy, not scaffold — nothing in `scaffold/`
hard-codes either. Five strings in `frontend/src/app/AppProvider.tsx` carry them:

| Field | Feeds |
|-------|-------|
| `appName` | Header wordmark, login and invitation headings, `<title>` (mirror it in `frontend/index.html` and `frontend/public/manifest.json`) |
| `appNameBadge` | The `UnofficialBadge` pill beside the name, everywhere the name appears |
| `appDisclaimerTitle`, `appDisclaimerBody` | The `DisclaimerNotice` block on the pre-login pages |
| `appDisclaimerShort` | The one-line version in the signed-in footer |

`APP_DISCLAIMER` in `backend/scaffold/email_sender.py` is the email copy. Setting
`appNameBadge` or `appDisclaimerBody` to `undefined` renders that element nowhere.

**Keep both if your fork is named after an employer, or reads as belonging to one.** A
name like this one is the thing that creates the confusion, so the disclaimer is not a
footnote — it is why the name is safe to use. The badge exists so the name cannot appear
without it.

The built-in privacy page (`/privacy`) lists the third-party services used by the reference deployment. If you use different infrastructure or identity providers, update the `privacyDataCollected` and `privacyThirdParties` props in `frontend/src/app/AppProvider.tsx` — no scaffold files need to change.

---

### Optional onboarding measurement

Admin → Onboarding attempts reports explicitly opted-in import attempts from `/try` and signed-in imports. Counting is off by default and honors Do Not Track. A random tab key groups retries and the preview → save → sign-in → confirmed-write journey for at most 24 hours. The server stores its hash and a different HMAC account binding for each attempt, never account IDs, IPs, filenames, document text or financial values. Account deletion erases that account's live bindings. No unique-person, cross-attempt or retention rates are inferred.

Daily UTC cohorts use the attempt's start day, so retries and midnight do not change the denominator. Usable previews, source-checked previews within five minutes, confirmed saves and enabled configured reminder channels are separate stages. Source checks compare supplied totals without warnings or stale prices; they do not independently prove current holdings or accrued-interest accuracy. Human validation remains part of the [first-use pilot](first-use-pilot.md). Recent cohorts remain provisional for 24 hours.

Temporary keys expire after 24 hours; scheduled cleanup normally removes them within another 15 minutes. Aggregate cohorts and legacy request totals expire after 180 days. Collection is capped at 10,000 active keys. Optional measurement failures have a 500 ms client deadline and never prevent importing or saving. The admin report exposes capacity, expired rows, cleanup status and fixed-code write failures. Legacy request totals remain separate and are not cohort conversion rates.

### Event reminders and annual summaries

New accounts start with email notifications **off**. After a useful dashboard, an actual upcoming vesting or loan payoff offers **Choose reminders**, which opens Settings without enabling anything. Existing notification preferences are preserved; the migration preserves prior choices to stop notification offers. The account-level **Stop offering notifications** preference also suppresses the contextual offer, including on other devices. Already-enabled channels suppress this offer; browser dismissal suppresses further offers there. Settings describes push on the current device, and the existing push flow handles permission/install requirements. Notification previews omit financial values.

If no channel accepts a personal reminder, the service retries temporary failures on the next 15-minute check that UTC day. It skips permanently rejected addresses and devices for the rest of the day. Once a push service or email provider accepts the reminder, the service skips that account on retries. Expired push subscriptions are removed. Shared-account summaries get one delivery attempt per enabled channel and device. If the email provider rejects one viewer’s summary, the service continues with the other viewers. Retrying a personal reminder does not resend shared summaries.

**Your annual stock summary** on Events uses the server’s last completed calendar year, avoiding browser time-zone rollover errors, and compares December 31 positions reconstructed through the canonical dated dashboard service. It labels estimates, tentative prices, missing figures, and historical changes caused by corrected records. The optional **annual stock summary** checkbox in Settings is off by default, independent of email/push channel opt-in. When selected, the scheduler offers a January reminder through enabled channels, marks the year only after delivery succeeds, and catches up later in January. Prior statements are never treated as proof of current accrued-interest balances; year-end reconciliation keeps using the existing checkpoint/reminder service.

If the summary fails to load, choose **Retry summary**. Focus returns to the disclosure, so keyboard users can tab directly into the comparison table when it loads.

![Fictional annual stock summary comparing December 31 holdings, debt and cash across two years](../screenshots/annual-stock-summary-light-mobile.png)

Implementation: `app/annual_summary.py`, the existing event/notification routers and scheduler, `ReminderOffer` and `AnnualStockSummary`. No new notification loop or server LLM is introduced.

| Import evidence | Dashboard and reminders |
|---|---|
| ![Import checks](../screenshots/import-evidence-light-mobile.png) | ![Rollout dashboard](../screenshots/rollout-dashboard-light-mobile.png) |

![Anonymous attempt counts](../screenshots/trial-metrics-light-mobile.png)

### Employee rollout readiness

Before advertising broadly, use [the launch evidence checklist](employee-rollout-readiness.md) and [the first-use pilot protocol](first-use-pilot.md). The checklist separates tested source behavior from live deployment evidence and human decisions. A passing unit suite does not certify backup restoration, campus traffic capacity or company permission.

Privacy screenshots: [light mobile](../screenshots/privacy-light-mobile.png), [dark mobile](../screenshots/privacy-dark-mobile.png), [light desktop](../screenshots/privacy-light-desktop.png), [dark desktop](../screenshots/privacy-dark-desktop.png).

Maintenance and Epic-mode middleware run their synchronous database checks in worker threads. Waiting for a database-pool slot must not block the event loop that releases active request sessions. A one-slot pool regression verifies cleanup can proceed and each guard still denies the request.
