# Epic Stocks (Unofficial)

Track your Epic stock grants, vesting, loans, share prices and estimated taxes, and explore compensation and retirement scenarios. The mobile-first web app works on your phone and desktop.

**[Open Epic Stocks](https://epic-stocks.com)** · **[Try a fictional demo](https://epic-stocks.com/demo)** · **[Preview your Eureka files without signing in](https://epic-stocks.com/try)**

> **Unofficial — this is not an Epic site.** This is an independent personal project, not built, endorsed or supported by Epic Systems Corporation. Everything shown is an estimate based on data you enter or import. Your official grant, loan and share-price records come from Epic; the app is not financial or tax advice. See the [privacy policy](https://epic-stocks.com/privacy) and [terms](https://epic-stocks.com/terms).

## How to use

1. **Import:** upload your Eureka Data for Stock Workbook and Stock Loan Statement, review the proposed changes, and confirm. Or try the demo, enter an initial grant, or restore an exported workbook.
2. **Track your position:** view dated stock value, outstanding loans, estimated cash if you leave, vesting events and price history. Keep announced prices and loan statements current.
3. **Plan a sale or loan payoff:** compare lots, taxes and estimated proceeds before recording what happened.
4. **Compare compensation and retirement:** review total compensation; simulate retirement, household spending and major purchases, and compare alternate exit dates without changing saved inputs.
5. **Connect your AI:** use a scoped MCP connection to ask about your own records or preview changes for confirmation. The web app works without an AI connection.

### Import and dashboard

| Review your import | See your position |
| --- | --- |
| ![Review proposed import changes](screenshots/import-review-light-mobile.png) | ![Dated equity dashboard](screenshots/dashboard-light-mobile.png) |

### Plan sales and retirement

| Plan a sale | Compare retirement dates |
| --- | --- |
| ![Sale planning and tax estimate](screenshots/sale-target-light-mobile.png) | ![Retirement date comparison](screenshots/retirement-date-comparison-light-mobile.png) |

[See the compensation calculator](docs/retirement-and-compensation.md#total-comp-calculator) · [Connect your AI](docs/connecting-ai.md#connecting-your-own-ai)

## Guides

Detailed instructions and workflow screenshots live in the area where they are useful, rather than on this front page.

| Guide | Topics |
| --- | --- |
| [Getting started and importing](docs/getting-started.md) | Demo, trial, Eureka import, grants, workbook restore/export, reporting a problem |
| [Equity, sales and loans](docs/equity.md) | Vesting, prices, dashboard, taxes, lot selection, payoff and interest |
| [Retirement and compensation](docs/retirement-and-compensation.md) | Compensation calculator, simulator, comparison, life events and purchase planning |
| [Account, notifications and privacy](docs/account-and-privacy.md) | Settings, notifications, account sharing, sign-out, privacy and consent |
| [Connecting your own AI](docs/connecting-ai.md) | User MCP setup, permissions, supported assistants and staging test accounts |
| [Administration](docs/administration.md) | Content/Site Admin, email, reports, user management, reviewer accounts and backups |
| [Development and deployment](docs/development-and-operations.md) | Local setup, environment variables, testing, screenshot generation, API, deployment, architecture and publication |

## Contributing and review

Read [AGENTS.md](AGENTS.md) and [REVIEW_POLICY.md](REVIEW_POLICY.md) from trusted staging. Develop against `staging`, use independent review and required CI, and promote staging to main through a reviewed PR. Only Rahul approves production deployment. The hosted staging and production environments run on Railway behind Cloudflare private origin tunnels; VPS/Compose instructions are for legacy recovery or independent self-hosting. See [current operations](OPERATIONS.md).

[Local setup](docs/development-and-operations.md#quick-start-local-development) · [Running tests](docs/development-and-operations.md#running-tests) · [Screenshot generation](docs/development-and-operations.md#regenerating-screenshots) · [Operations](OPERATIONS.md) · [Specification](SPEC.md) · [Fork guide](FORK_GUIDE.md)

## Reference links

These destinations preserve useful links to the former single-page manual.

- [Understanding your equity](docs/equity.md#understanding-your-equity)
- [Getting started](docs/getting-started.md#getting-started) and [importing from Eureka](docs/getting-started.md#importing-from-eureka)
- [Total comp calculator](docs/retirement-and-compensation.md#total-comp-calculator) and [retirement simulator](docs/retirement-and-compensation.md#retirement-simulator)
- [Renaming and the affiliation disclaimer](docs/account-and-privacy.md#renaming-and-the-affiliation-disclaimer)
- [AI Connections (admin)](docs/administration.md#ai-connections-admin)
- [Testing the staging MCP safely](docs/connecting-ai.md#testing-the-staging-mcp-safely)
- [Directory reviewer accounts](docs/administration.md#directory-publication-and-fictional-reviewers) and [internal test users](docs/administration.md#internal-test-users)
- [Publication packages](docs/development-and-operations.md#publication-packages)
