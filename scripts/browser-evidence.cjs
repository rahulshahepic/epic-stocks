// Playwright reporter for the four CI invocations. No network data, error
// messages, traces or browser storage belong in the uploaded attempt log.
const fs = require('node:fs')
const path = require('node:path')

const themed = (...names) => names.flatMap(name => ['light', 'dark'].map(theme => name + '-' + theme))
const mobile = (...names) => themed(...names).map(name => name + '-mobile')
const both = (...names) => themed(...names).flatMap(name => [name + '-mobile', name + '-desktop'])
const expected = {
  normal: [
    ...themed('loan-payoff-preview', 'loan-payoff-recorded', 'loan-entry', 'admin-report-retry',
      'account-delete-retry', 'content-rate-retry', 'growth-retry', 'tax-confirm',
      'compensation-fictional', 'compensation-pay'),
    ...themed('content-templates-edit', 'content-variants-edit', 'content-refinances-edit',
      'content-tax-duplicate', 'content-program-saved', 'content-downstream-loan'),
    'compensation-ordinary-light',
    ...mobile('sale-sizing', 'sale-target', 'sale-outcome', 'reviewer-reset-confirm',
      'invite-landing', 'invite-landing-admin', 'system-wide-notice-unsubscribe',
      'mcp-card-recovery-cooldown', 'mcp-card-recovery-unconfirmed'),
    ...both('admin-active-pauses', 'admin-usage', 'admin-blocked-sender', 'admin-ai-rule-retry',
      'invite-landing-request', 'invite-landing-sent', 'invite-landing-decision', 'invite-landing-outcome',
      'retirement-social-security', 'sales-loss-offset', 'sale-sizing-manual', 'sale-sizing-recorded',
      'grant-sale-preview', 'grant-sale-error', 'grant-create', 'grant-edit-retry',
      'grant-custom-vesting', 'grant-linked-sale-preview', 'grant-linked-sale-saved'),
  ],
  cards: [...both('mcp-apps-retirement'), 'mcp-apps-retirement-comparison-light-desktop',
    ...mobile('mcp-retirement-risk-details', 'settings')],
  staging: [...both('staging-seed', 'staging-connect-ai', 'mcp-public-setup', 'staging-admin-review-consent'),
    ...mobile('oauth-registration-recovery', 'staging-review-pair'), 'staging-workspace-reset-dark-mobile'],
  reporting: [],
}

function skipDestination(test) {
  switch (path.basename(test.location.file)) {
    case 'screenshots.spec.ts':
      return /MCP Apps retirement card|settings page - (light|dark) - mobile/.test(test.title)
        ? 'cards' : 'optional'
    case 'submission-demo.spec.ts':
      return 'optional'
    case 'reporting.spec.ts':
      return 'reporting'
    case 'staging-mcp.spec.ts':
      if (test.title.startsWith('staging fake account and MCP setup ') ||
          test.title === 'mobile fictional workspace persists edits and confirms profile changes' ||
          /^staging review browser pairing (light|dark)$/.test(test.title) ||
          /^staging admin review consent (light|dark) (mobile|desktop)$/.test(test.title)) {
        return 'staging'
      }
  }
}

function checkDeferred(output, phase, attempts) {
  try {
    const normal = JSON.parse(fs.readFileSync(path.join(output, 'normal.json'), 'utf8'))
    if (normal.phase !== 'normal' || normal.sha !== process.env.GITHUB_SHA) {
      return ['Normal evidence does not match this build']
    }
    const required = normal.attempts.filter(a => a.deferredTo === phase)
    if (!required.length) return ['No normal cases mapped to ' + phase]
    const outcomes = new Map(attempts.map(a => [a.id, a.status]))
    return required.filter(a => outcomes.get(a.id) !== 'passed')
      .map(a => 'Deferred test did not pass in ' + phase + ': ' + a.id)
  } catch {
    return ['Missing or invalid normal evidence']
  }
}

function captures(dir) {
  const found = new Map()
  if (fs.existsSync(dir)) {
    for (const file of fs.readdirSync(dir, { recursive: true })) {
      if (!file.endsWith('.png')) continue
      const full = path.join(dir, file)
      const stat = fs.lstatSync(full, { bigint: true })
      if (stat.isFile()) found.set(full, String(stat.mtimeNs))
    }
  }
  return found
}

class Evidence {
  constructor(phase = process.env.EVIDENCE_PHASE, root = path.resolve(__dirname, '..')) {
    // Playwright passes reporter options as the first argument.
    this.phase = typeof phase === 'string' ? phase : process.env.EVIDENCE_PHASE
    this.root = root
    this.dir = path.join(root, this.phase === 'normal' ? 'frontend/test-results' : 'screenshots')
    this.attempts = []
    this.errors = []
  }

  onBegin() {
    this.before = captures(this.dir)
  }

  onTestEnd(test, result) {
    const file = path.basename(test.location.file)
    const skipped = result.status === 'skipped'
    const destination = skipped && this.phase === 'normal' ? skipDestination(test) : undefined
    const deferredTo = destination === 'optional' ? undefined : destination
    this.attempts.push({ file, line: test.location.line, id: test.id, retry: result.retry,
      status: result.status, duration: result.duration, deferredTo })
    if (skipped && !destination) {
      this.errors.push('Unexpected skip: ' + file + ':' + test.location.line)
    }
  }

  onEnd() {
    try {
      const names = expected[this.phase]
      if (!Array.isArray(names)) throw new Error('Unknown evidence phase')
      if (!this.attempts.some(a => a.status === 'passed')) this.errors.push('No passing tests')
      const fresh = new Set()
      for (const [file, time] of captures(this.dir)) {
        if (this.before.get(file) === time) continue
        const png = fs.readFileSync(file)
        if (png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
            png.subarray(-12).toString('hex') === '0000000049454e44ae426082') {
          fresh.add(path.basename(file))
        }
      }
      const missing = names.map(name => name + '.png').filter(file => !fresh.has(file))
      if (missing.length) this.errors.push('Missing or stale screenshots: ' + missing.join(', '))
      const output = path.join(this.root, 'browser-evidence')
      if (this.phase !== 'normal') {
        this.errors.push(...checkDeferred(output, this.phase, this.attempts))
      }
      fs.mkdirSync(output, { recursive: true })
      fs.writeFileSync(path.join(output, this.phase + '.json'), JSON.stringify({
        sha: process.env.GITHUB_SHA, phase: this.phase, attempts: this.attempts, missing,
        errors: this.errors,
      }, null, 2))
      if (this.errors.length) throw new Error(this.errors.join('\n'))
      console.log(this.phase + ': verified ' + names.length + ' fresh screenshots')
    } catch (error) {
      console.error(error.message)
      return { status: 'failed' }
    }
  }
}

module.exports = Evidence
module.exports.expected = expected
