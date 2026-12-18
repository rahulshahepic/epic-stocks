import { defineConfig } from '@playwright/test'

// Most spec files use unique user emails (or per-test testId emails) and write
// only to user-scoped data, so different files can safely run in parallel
// against the single backend instance. Three specs are the exception:
// epic-mode.spec.ts (while a test is running, the global epic_mode flag is
// on, which makes every other user's grant/loan/price writes return 403)
// and admin-maintenance.spec.ts (it enables global maintenance mode —
// every other user's financial routes answer 503 — and rotates/restores
// the global encryption key), and content-program.spec.ts (it changes global
// down-payment and loan policies). Each runs alone in its own project after
// the parallel "main" project completes, and the global-state
// projects are chained (global-admin depends on epic-mode, which
// depends on main) so they can never overlap each other either: with
// several workers, sibling projects that only share the "main"
// dependency are allowed to run concurrently.
export default defineConfig({
  testDir: './e2e',
  timeout: 30000,
  retries: 1,
  workers: process.env.CI ? 4 : 1,
  fullyParallel: false,
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:5173',
    viewport: { width: 375, height: 812 },
    browserName: 'chromium',
  },
  projects: [
    {
      name: 'main',
      testIgnore: ['**/epic-mode.spec.ts', '**/admin-maintenance.spec.ts', '**/content-program.spec.ts'],
    },
    {
      name: 'epic-mode',
      testMatch: ['**/epic-mode.spec.ts'],
      dependencies: ['main'],
    },
    {
      name: 'global-admin',
      testMatch: ['**/admin-maintenance.spec.ts'],
      dependencies: ['epic-mode'],
    },
    // Program settings are global, so their real writes run after all other specs.
    {
      name: 'global-content',
      testMatch: ['**/content-program.spec.ts'],
      dependencies: ['global-admin'],
    },
  ],
})
