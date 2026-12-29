import { AppContext } from '../scaffold/contexts/AppContext.tsx'
import AppSettingsSections from './components/AppSettingsSections.tsx'

// ── Helpers reused for privacy policy content ────────────────────────────────

function P({ children }: { children: React.ReactNode }) {
  return <p className="mb-3 text-sm leading-relaxed text-cs-text-2">{children}</p>
}

function Ul({ children }: { children: React.ReactNode }) {
  return <ul className="mb-3 list-disc space-y-1 pl-5 text-sm text-cs-text-2">{children}</ul>
}

function Sub({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mb-4">
      <h3 className="mb-2 font-medium text-cs-text">{title}</h3>
      {children}
    </div>
  )
}

// ── Privacy: what data this app collects ─────────────────────────────────────

const PrivacyDataCollected = (
  <>
    <Sub title="Financial data (entered by you)">
      <P>You manually enter the following, which is stored in the application database:</P>
      <Ul>
        <li>Equity grants — year, type, share count, exercise price, vesting schedule</li>
        <li>Stock loans — loan type, amount, interest rate, due date, optional loan number</li>
        <li>Share prices — effective date and price per share</li>
        <li>Sales / dispositions — date, share count, sale price, optional notes, optional per-sale tax-rate overrides, optional manual lot allocations</li>
        <li>Loan payments — early cash payments you record against a loan (date, amount, optional notes)</li>
        <li>Tax settings — federal and state income, long- and short-term capital gains rates, NIIT, long-term holding period, lot-selection method, loan-payoff method, and the investment-interest deduction toggle</li>
      </Ul>
    </Sub>
    <Sub title="Profile and saved preferences (entered by you)">
      <P>The Retirement Simulator and other personalisation features also save the following per-user data:</P>
      <Ul>
        <li>Date of birth — used by the Retirement Simulator to time Social Security claim eligibility and Medicare (age 65). Optional.</li>
        <li>Retirement scenario inputs — your saved retirement plan: portfolio amounts, allocation, default/min spend, health-insurance estimate, refill tax drag, return scenario, simulation horizon, retirement date, your Social Security FRA monthly benefit and claim age, and (optionally, with the spouse toggle) your spouse's date of birth, FRA monthly benefit, and claim age</li>
        <li>Dashboard preferences — date mode, date range, and which sections are expanded</li>
        <li>Notification preferences — email-notification opt-in, advance-warning days, registered Web Push subscriptions, and per-inviter notification opt-ins on shared accounts</li>
        <li>Optimization tip acceptance — which optimization tips you have accepted on the Dashboard</li>
      </Ul>
    </Sub>
    <Sub title="Computed data and caches">
      <P>
        The event timeline (vesting events, income, capital gains) is computed from your
        grants, loans, and prices. Events are not database records. Computed timelines may
        be cached per account in server memory and in password-protected Redis for up to
        24 hours. The intended configuration is memory-only, but the current hosted Redis configuration can write cached results to persistent storage. A persisted snapshot can retain results beyond the live cache's expiry or account deletion until the snapshot or its storage is replaced or retired. We are correcting the hosting configuration. Redis financial results do not use database column encryption. In-process
        cache entries may remain until replaced or the process restarts; Redis entries
        can remain until expiry after reset/deletion. Authentication and data-hash checks
        prevent these caches from granting access to a deleted account.
      </P>
    </Sub>
    <Sub title="Problem reports">
      <P>
        Use GitHub for general bugs and suggestions. GitHub issues are public.
        Keep financial information, Epic share prices, documents and unredacted screenshots out of them.
        Use <strong>Report a problem</strong> in the app for private support, including when you cannot sign in.
      </P>
      <P>
        A private report starts anonymous. It includes your message, page, build, safe import rule codes
        and a server error reference when available. You can add a reply email. An ordinary report can store
        a one-way IP fingerprint for abuse prevention. Separate access logs depend on operator configuration.
      </P>
      <P>
        Optional checkboxes let you include the signed-in account, browser and recent actions, and
        available inputs and financial details from the affected workflow, or attach selected originals
        from a failed import. The choices are independent and start off. The selected files are sent to
        support storage only when you submit.
      </P>
      <P>
        The administrator and authorized administrator-connected AI assistants can read this material.
        The app encrypts it, audits access, expires it after 30 days and removes it earlier upon linked
        account deletion or admin removal. It is excluded from scheduled off-site database backups.
        Admin notifications contain only a report number and a link to Admin.
      </P>
    </Sub>
    <Sub title="Anonymous counts (no account needed)">
      <P>
        Linking import steps is off until you opt in on the upload form. If enabled, a random key in this tab joins an import attempt’s parse, preview, sign-in, confirmed save and reminder steps for up to 24 hours. The server stores only a hash of that key, stage flags, timing and fixed error categories. At sign-in it uses a per-attempt keyed digest to prevent another account claiming the same attempt; no account ID, email, IP, device details, file text, document fingerprint or financial values are kept in measurement tables. This is temporary attempt linkage, not a profile across visits or attempts.
        Turning optional linkage off stops linked measurement and deletes the temporary key. Do Not Track is respected. Keys stop working after 24 hours and expired rows are deleted on the next scheduled cleanup (normally within 15 minutes). Anonymous daily start-day cohorts remain for 180 days; opting out does not subtract already aggregated counts. Admins and a separately consented admin AI connection can see aggregate reports and manage collection, never individual attempt keys. Separate anonymous preview and demo counters record daily event totals for 180 days, including page opens, import attempts and outcomes. They honor Do Not Track and Global Privacy Control and contain no visitor keys.

      </P>
    </Sub>
    <Sub title="Signed-in usage counts">
      <P>
        For product reporting we record a fixed feature category, UTC day and account ID when you get a result or use a core feature on your account. We retain at most one marker per category per day for 90 days and erase markers on account deletion. We honor Do Not Track and Global Privacy Control. Admin reports show totals only. The markers do not include financial figures, file contents, IPs or device identifiers.
      </P>
    </Sub>
    <Sub title="What we don't collect">
      <Ul>
        <li>Passwords (authentication is handled entirely by your identity provider)</li>
        <li>Cross-site tracking or third-party analytics services</li>
        <li>The files you upload to the preview — they are read, computed from, and discarded; nothing from them is stored unless you sign up and save</li>
        <li>Cookies beyond the authentication session token</li>
        <li>Data from other users</li>
        <li>Any identity provider data beyond the profile fields listed above</li>
      </Ul>
    </Sub>
  </>
)

// ── Privacy: third-party infrastructure ──────────────────────────────────────

const PrivacyThirdParties = (
  <>
    <P>The site operator uses the following infrastructure:</P>
    <Ul>
      <li><strong>Identity providers (Google, Microsoft, etc.)</strong> — verify your identity. Your provider receives your credentials; we receive only your profile fields.</li>
      <li><strong>Railway</strong> — current hosting for the application, database, cache and background services. Railway may have technical access to its hosting environment.</li>
      <li><strong>Hetzner</strong> — former VPS hosting. Retained, isolated pre-migration copies may still contain account data until authorized retirement; Hetzner no longer serves the live application.</li>
      <li><strong>Cloudflare</strong> — DDoS protection, DNS, private origin tunnels and encrypted off-site backups and deletion-ledger storage in R2. When used as a TLS-terminating proxy, Cloudflare can process request contents as well as connection metadata.</li>
      <li><strong>Porkbun</strong> — domain registrar. No access to application data.</li>
      <li><strong>Resend</strong> — email notifications and invitation emails (if enabled). Notification content contains no financial data — only an event count and a login link. Invitation emails contain the inviter's display name and a one-time token — no financial data.</li>
      <li><strong>Push notifications</strong> — delivered via Web Push through your browser's push service. Content contains no financial data.</li>
    </Ul>
    <P>
      Hosting providers and a TLS-terminating proxy can have technical access to request
      contents or server data. Email and push messages omit financial amounts. We do not sell your data.
    </P>
  </>
)

// ── Affiliation disclaimer ───────────────────────────────────────

// The app is named after an employer that has nothing to do with it, so the
// name never appears without the badge, and every page reachable before sign-in
// carries the full notice. People arrive here from an invitation email and are
// asked to sign in with a work account — they have to be able to tell whose app
// this is before they do.

const NAME_BADGE = 'Unofficial'

const DISCLAIMER_TITLE = 'Unofficial — this is not an Epic site'

const FINANCIAL_NOTICE = 'Epic Stocks provides recordkeeping and scenario estimates for information only. Its output is not professional financial, investment, legal, or tax advice.'

const DISCLAIMER_SHORT =
  'An independent project — not affiliated with or endorsed by Epic Systems Corporation. ' + FINANCIAL_NOTICE

const DisclaimerBody = (
  <>
    <p>
      Epic Stocks is an independent, personal project: a tool Epic employees can use to track
      their own equity. It is not built, endorsed, or supported by Epic Systems Corporation,
      and Epic is not responsible for it.
    </p>
    <p>
      Every figure here is an estimate, computed from data you entered or imported yourself.
      Your official grant, loan, and share-price records are the ones Epic gives you — not
      these.
    </p>
    <p>{FINANCIAL_NOTICE}</p>
  </>
)

// ── Nav items ─────────────────────────────────────────────────────────────────

const NAV_ITEMS = [
  { to: '/', label: 'Dashboard' },
  { to: '/planning', label: 'Planning' },
  { to: '/events', label: 'Events' },
  { to: '/grants', label: 'Grants' },
  { to: '/sales', label: 'Sales' },
  { to: '/loans', label: 'Loans' },
  { to: '/prices', label: 'Prices' },
  { to: '/import', label: 'Import' },
]

// ── Admin notify templates ────────────────────────────────────────────────────

const NOTIFY_TEMPLATES = {
  custom: { label: 'Custom', title: 'Test from admin', body: 'This is a test notification from the Epic Stocks admin panel.' },
  vesting: { label: 'Vesting event', title: 'Epic Stocks', body: 'You have 1 event today: 1 Vesting' },
  exercise: { label: 'Exercise event', title: 'Epic Stocks', body: 'You have 1 event today: 1 Exercise' },
  loan_repayment:{ label: 'Loan Repayment event', title: 'Epic Stocks', body: 'You have 1 event today: 1 Loan Repayment' },
}

// ── Provider ──────────────────────────────────────────────────────────────────

export function AppProvider({ children }: { children: React.ReactNode }) {
  return (
    <AppContext.Provider value={{
      appName: 'Epic Stocks',
      appTagline: 'For Epic employees tracking their own equity — grants, vesting, stock loans, and taxes in one place.',
      appNameBadge: NAME_BADGE,
      appDisclaimerTitle: DISCLAIMER_TITLE,
      appDisclaimerBody: DisclaimerBody,
      appDisclaimerShort: DISCLAIMER_SHORT,
      navItems: NAV_ITEMS,
      viewerHiddenRoutes: new Set(['/import', '/wizard']),
      epicModeHiddenRoutes: new Set(['/import']),
      settingsSections: <AppSettingsSections />,
      privacyLastUpdated: '2026-12-29',
      privacyDataCollected: PrivacyDataCollected,
      privacyThirdParties: PrivacyThirdParties,
      notifyTemplates: NOTIFY_TEMPLATES,
    }}>
      {children}
    </AppContext.Provider>
  )
}
